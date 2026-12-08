import {randomBytes, randomUUID} from 'node:crypto';
import {basicUuid} from './basic-settings-protocol.mjs';
import {MaintenanceIO} from './maintenance-io.mjs';
import {localModeDigest as digest, parseLocalModeReport} from './local-mode-choice-protocol.mjs';
import {validateResult} from './observation-protocol.mjs';
import {BackupTransferFailure, receiveSelectedBackup} from './isolated-backup-transfer.mjs';
import {markerComponents} from './isolated-backup-reader.mjs';
import {strictJsonLine} from './strict-json.mjs';

const SELECTOR = 'read-isolated-backup';
const MAX_REPLY = 32 * 1024;
const MAX_MARKER = 16 * 1024;
const PAGE_SIZE = 64;
const MAX_PAGES = 64;
const BUDGET_MS = 45000;
const SELECTION_MS = 120000;
const keys = value => value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort().join() : '';
const sameTarget = (a, b) => a && b && a.connection_id === b.connection_id && a.boot_id === b.boot_id;
const sameBackup = (a, b) => a.device === b.device && a.backup === b.backup && a.epoch === b.epoch;
const sameRevision = (a, b) => a.reference === b.reference && a.marker_sha256 === b.marker_sha256;
const scanResult = (status, backups = []) => ({status, backups});
const selectionResult = (status, selection = null) => ({status, selection});

class ReadFailure extends Error {}
function fail(status = 'invalid') {
  throw new ReadFailure(status);
}

function decode(value, limit) {
  if (typeof value !== 'string' || value.length > Math.ceil(limit / 3) * 4) fail();
  const raw = Buffer.from(value, 'base64');
  if (raw.length < 1 || raw.length > limit || raw.toString('base64') !== value) {
    raw.fill(0);
    fail();
  }
  return raw;
}

function revision(value) {
  if (keys(value) !== 'marker_sha256,reference' || !digest(value.marker_sha256) || !digest(value.reference)) fail();
  return value;
}

function recoverySource(value) {
  if (keys(value) !== 'backup,device,reference' || !basicUuid(value.backup) ||
      !basicUuid(value.device) || !digest(value.reference)) fail();
  return value;
}

function pageEntries(value, field, validate) {
  const entries = value[field];
  if (!Array.isArray(entries) || entries.length > PAGE_SIZE) fail();
  entries.forEach(validate);
  if (value.next_cursor !== null && (entries.length !== PAGE_SIZE ||
      value.next_cursor !== entries.at(-1).reference)) fail();
}

function recoveryReceipt(value, request, source, actor) {
  if (request.action === 'discover') {
    if (keys(value) !== 'action,next_cursor,operation,outcome,sources' || value.outcome !== 'recovery-sources') fail();
    pageEntries(value, 'sources', recoverySource);
    return value;
  }
  const actual = recoverySource(value.source);
  if (!source || actual.reference !== source.reference || actual.backup !== source.backup || actual.device !== source.device) fail();
  if (request.action === 'list') {
    if (keys(value) !== 'action,next_cursor,operation,outcome,revisions,source' || value.outcome !== 'recovery-listed') fail();
    pageEntries(value, 'revisions', revision);
  } else if (keys(value) !== 'action,data_backup,marker_b64,operation,origin,outcome,portable_configuration,revision,source' ||
      value.outcome !== 'recovery-selected' || revision(value.revision).reference !== request.revision ||
      keys(value.origin) !== 'actor,generation' || !basicUuid(value.origin.actor) ||
      !basicUuid(value.origin.generation) || value.origin.actor === actor) fail();
  return value;
}

function disposition(status) {
  if (status === 'busy') fail('tablet-busy');
  if (status === 'conflict') fail('invalidated');
  if (status === 'unsupported') fail('unsupported');
  fail('unavailable');
}

function receipt(report, request, snapshot, source) {
  const nested = Object.hasOwn(report, 'isolated_backup_read');
  if (keys(report) !== (nested ? 'activation_performed,data,incomplete,isolated_backup_read,operation,report_version,status' :
    'activation_performed,data,incomplete,operation,report_version,status') ||
    report.report_version !== 1 || report.operation !== SELECTOR || report.data !== null ||
    report.activation_performed !== false || !['ok', 'unsupported', 'busy', 'conflict', 'unavailable', 'invalid-input', 'failed'].includes(report.status) ||
    report.incomplete !== ['unavailable', 'failed'].includes(report.status)) fail();
  if (!nested) {
    if (report.status === 'ok') fail();
    // Legacy tablets refuse the discover selector's request body.
    if (request.action === 'discover' && report.status === 'invalid-input') fail('unsupported');
    disposition(report.status);
  }
  const value = report.isolated_backup_read;
  if (value?.action !== request.action || value.operation !== request.operation) fail();
  if (report.status !== 'ok') {
    if (keys(value) !== 'action,operation,outcome') fail();
    if (report.status === 'unsupported' && value.outcome === 'provider-binding-unqualified') fail('unqualified');
    if (report.status === 'unavailable' && value.outcome === 'authorization-required') {
      fail(request.recovery ? 'recovery-authorization-required' : 'authorization-required');
    }
    fail();
  }
  if (request.recovery) return recoveryReceipt(value, request, source, request.expected_mode.actor);
  if (!sameBackup(value, snapshot)) fail();
  if (request.action === 'list') {
    if (keys(value) !== 'action,backup,device,epoch,next_cursor,operation,outcome,revisions' || value.outcome !== 'listed') fail();
    pageEntries(value, 'revisions', revision);
  } else {
    if (keys(value) !== 'action,backup,data_backup,device,epoch,marker_b64,operation,outcome,portable_configuration,revision' ||
        value.outcome !== 'selected' || revision(value.revision).reference !== request.revision) fail();
  }
  return value;
}

// Each list/selection has local maintenance ownership, a single deadline and
// a boot-pinned connection. Only the tablet uses its provider grant.
class TabletBackupReader {
  #snapshot = null;
  #revisions = new Map();
  #sources = new Map();
  #source = null;
  #selected = null;

  constructor(observer, io, target, signal, current) {
    Object.assign(this, {observer, io, target, signal, current});
  }

  async #owned(handler) {
    const operation = randomUUID();
    if (!this.current()) fail('invalidated');
    const token = this.io.acquire('tablet-backup-read', operation, 'read', {joined: true});
    if (!token) fail('tablet-busy');
    const stop = () => { if (this.io.owns(token)) this.observer.cancel(); };
    this.signal.addEventListener('abort', stop, {once: true});
    try { return await handler(operation, performance.now() + BUDGET_MS); }
    finally {
      this.signal.removeEventListener('abort', stop);
      this.io.release(token);
    }
  }

  async #raw(selector, request, deadline) {
    if (!this.current()) fail('invalidated');
    const budget_ms = Math.min(selector === 'inspect' ? 12000 : BUDGET_MS, Math.floor(deadline - performance.now()));
    if (budget_ms < 2000) fail('incomplete');
    const input_base64 = request ? Buffer.from(JSON.stringify({...request, budget_ms: budget_ms - 1500})).toString('base64') : null;
    const {connection_id, boot_id} = this.target;
    const value = await this.observer.run('local-mode-choice', {selector, input_base64, budget_ms, connection_id, boot_id});
    if (!this.current()) fail('invalidated');
    if (performance.now() >= deadline || value?.status === 'timeout') fail('incomplete');
    if (keys(value) !== 'contract_version,local_mode_raw,observation,status') fail();
    validateResult({contract_version: value.contract_version, status: value.status, observation: value.observation});
    if (value.status !== 'observed') {
      if (['cancelled', 'cable-lost', 'disconnected'].includes(value.status)) fail('invalidated');
      fail('unavailable');
    }
    if (!sameTarget(value.observation, this.target)) fail('invalidated');
    const raw = value.local_mode_raw;
    if (keys(raw) !== 'status,stdout_base64') fail();
    if (raw.status !== 'reported') {
      if (raw.stdout_base64 !== null) fail();
      disposition(raw.status);
    }
    const bytes = decode(raw.stdout_base64, selector === 'inspect' ? MAX_MARKER : MAX_REPLY);
    try {
      return strictJsonLine(bytes);
    } finally { bytes.fill(0); }
  }

  #read(action, operation, fields, deadline) {
    const {mode, token} = this.#snapshot;
    const request = {control_version: 1, operation, action, expected_mode: token, ...fields};
    if (action === 'discover') request.recovery = {};
    else if (this.#source) request.recovery = {source_reference: this.#source.reference};
    return this.#raw(SELECTOR, request, deadline).then(report => receipt(report, request, mode, this.#source));
  }

  async #pages(action, field, operation, deadline) {
    const entries = new Map();
    let cursor = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await this.#read(action, operation, cursor ? {cursor} : {}, deadline);
      if (cursor && result[field].length === 0) fail('incomplete');
      for (const row of result[field]) {
        if (entries.has(row.reference)) fail('invalid');
        entries.set(row.reference, row);
      }
      cursor = result.next_cursor;
      if (cursor === null) return entries;
    }
    fail('incomplete');
  }

  async #list(operation, deadline) {
    const entries = await this.#pages('list', 'revisions', operation, deadline);
    this.#revisions = entries;
    if (entries.size === 0) return scanResult('empty');
    const {backup, device} = this.#source ?? this.#snapshot.mode;
    const revisions = [...entries.values()].reverse().map((row, index, all) => ({
      reference: row.reference, sha256: row.marker_sha256, predecessorReference: all[index - 1]?.reference ?? null,
      newestObserved: index === all.length - 1,
    }));
    return scanResult('observed', [{backup, device, revisions}]);
  }

  async inspect() {
    try {
      return await this.#owned(async (operation, deadline) => {
        const mode = parseLocalModeReport(await this.#raw('inspect', null, deadline), 'inspect');
        if (mode.status !== 'ok') disposition(mode.status);
        this.#snapshot = {mode: mode.current, token: mode.token};
        if (mode.current.kind === 'isolated-backup') return this.#list(operation, deadline);
        if (!['local-only', 'unconfigured'].includes(mode.current.kind)) fail('mode-required');
        const sources = await this.#pages('discover', 'sources', operation, deadline);
        const summaries = [...sources.values()].map(source => {
          const reference = randomBytes(32).toString('hex');
          this.#sources.set(reference, source);
          return {backup: source.backup, device: source.device, reference, revisions: []};
        });
        return summaries.length ? scanResult('sources', summaries) : scanResult('empty');
      });
    } catch (error) { return scanResult(error instanceof ReadFailure ? error.message : 'invalid'); }
  }

  async inspectSource(reference) {
    try {
      return await this.#owned((operation, deadline) => {
        const source = this.#sources.get(reference);
        if (!source) fail('invalidated');
        this.#sources.clear();
        this.#source = source;
        return this.#list(operation, deadline);
      });
    } catch (error) { return scanResult(error instanceof ReadFailure ? error.message : 'invalid'); }
  }

  async select(reference) {
    this.#dropSelection();
    try {
      const original = this.#revisions.get(reference);
      if (!original) fail('invalidated');
      return await this.#owned(async (operation, deadline) => {
        const result = await this.#read('select', operation, {revision: reference}, deadline);
        if (!sameRevision(result.revision, original)) fail();
        const marker = decode(result.marker_b64, MAX_MARKER);
        try {
          const components = markerComponents(marker, {sha256: original.marker_sha256, bytes: marker.length});
          for (const [expected, reported] of [[components.data, result.data_backup], [components.preferences, result.portable_configuration]]) {
            if (keys(reported) !== 'bytes,sha256' || reported.bytes !== expected.bytes || reported.sha256 !== expected.sha256) fail();
          }
          const {device, backup} = result.source ?? result;
          const scope = this.#source
            ? {recovery: {sourceReference: this.#source.reference, origin: result.origin, destinationMode: this.#snapshot.token}}
            : {epoch: result.epoch};
          this.#selected = {reference, deadline: performance.now() + SELECTION_MS, markerBytes: Buffer.from(marker),
            components, marker: {bytes: marker.length, sha256: original.marker_sha256},
            device, backup, ...scope};
        } finally { marker.fill(0); }
        const {backup, device} = this.#selected;
        return selectionResult('selected', {backup, device, reference, sha256: original.marker_sha256});
      });
    } catch (error) {
      return selectionResult(error instanceof ReadFailure ? error.message : error.message === 'unsupported' ? 'unsupported' : 'invalid');
    }
  }

  isSelectionCurrent(reference) {
    if (this.#selected && performance.now() >= this.#selected.deadline) this.#dropSelection();
    return this.current() && this.#selected?.reference === reference;
  }

  selectionSignal(reference) {
    return this.isSelectionCurrent(reference) ? this.signal : null;
  }

  readSelection(reference) {
    if (!this.isSelectionCurrent(reference)) return null;
    const selection = this.#selected, token = this.#snapshot.token;
    const current = () => this.isSelectionCurrent(reference) && this.#selected === selection;
    return {...selection, signal: this.signal,
      transfer: async ({signal, timeoutMs}, consume) => {
        if (!current()) throw new BackupTransferFailure('invalidated');
        const ownership = this.io.acquire('tablet-backup-read', reference, 'download', {joined: true});
        if (!ownership) throw new BackupTransferFailure('tablet-busy');
        const deadline = Math.min(selection.deadline, performance.now() + timeoutMs);
        const bounds = {signal: AbortSignal.any([signal, this.signal]), current,
          remainingMs: () => deadline - performance.now()};
        const {connection_id, boot_id} = this.target;
        try { return await receiveSelectedBackup(this.observer, {connection_id, boot_id}, selection, token, bounds, consume); }
        finally { this.io.release(ownership); }
      }};
  }

  #dropSelection() {
    this.#selected?.markerBytes.fill(0);
    this.#selected = null;
  }

  async dispose() {
    this.#dropSelection();
    this.#snapshot = null;
    this.#revisions.clear();
    this.#sources.clear();
    this.#source = null;
  }
}

// The host records a successful ordinary wired observation. A renderer cannot
// provide the physical target, token, command, pagination input, or grant.
export class TabletBackupReadPort {
  #target = null;
  #generation = 0;

  constructor({observer, io = new MaintenanceIO()}) {
    Object.assign(this, {observer, io});
  }

  async observe(read) {
    const generation = this.#generation;
    const value = await read();
    const target = value.status === 'observed' ? value.observation : null;
    if (generation === this.#generation && !sameTarget(target, this.#target)) this.#target = target;
    return value;
  }

  disconnect() {
    this.#generation++;
    this.#target = null;
  }

  open(signal) {
    const target = this.#target;
    const current = () => this.#target === target && !signal.aborted && sameTarget(target, this.observer.lastObservation);
    if (!current()) return {status: 'invalidated'};
    return {status: 'qualified', reader: new TabletBackupReader(this.observer, this.io, target, signal, current), current};
  }
}
