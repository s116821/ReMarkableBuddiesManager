import {createHash, randomUUID} from 'node:crypto';
import {strictJsonLine} from './strict-json.mjs';
import {localModeDigest as digest} from './local-mode-choice-protocol.mjs';
import {STAGE_INVENTORY_DOMAIN} from './isolated-stage-transport.mjs';

const SELECTOR = 'download-isolated-backup';
const CHUNK = 64 * 1024;
const HEADER_BYTES = 16384;
const keys = value => value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort().join() : '';

export class BackupTransferFailure extends Error {}
function fail(status = 'invalid') { throw new BackupTransferFailure(status); }

class Stream {
  #iterator;
  #rest = Buffer.alloc(0);
  constructor(input) { this.#iterator = input[Symbol.asyncIterator](); }

  async #next() {
    if (this.#rest.length) return true;
    const {done, value} = await this.#iterator.next();
    if (done) return false;
    if (!Buffer.isBuffer(value) || value.length === 0) fail();
    this.#rest = value;
    return true;
  }

  #take(count) {
    const value = this.#rest.subarray(0, count);
    this.#rest = this.#rest.subarray(count);
    return value;
  }

  async line() {
    const chunks = [];
    let size = 0;
    while (await this.#next()) {
      const newline = this.#rest.indexOf(10);
      const chunk = this.#take(newline === -1 ? this.#rest.length : newline + 1);
      size += chunk.length;
      if (size > HEADER_BYTES) fail();
      chunks.push(chunk);
      if (newline !== -1) return strictJsonLine(Buffer.concat(chunks, size));
    }
    fail('incomplete');
  }

  async *chunks(bytes) {
    while (bytes > 0) {
      if (!await this.#next()) fail('incomplete');
      const chunk = this.#take(Math.min(bytes, this.#rest.length, CHUNK));
      bytes -= chunk.length;
      yield chunk;
    }
  }

  async end() {
    if (await this.#next()) fail();
  }

  async close() { await this.#iterator.return?.(); }
}

function refusal(report, operation, recovery) {
  const nested = Object.hasOwn(report, 'isolated_backup_read');
  if (keys(report) !== (nested ? 'activation_performed,data,incomplete,isolated_backup_read,operation,report_version,status' :
    'activation_performed,data,incomplete,operation,report_version,status') ||
    report.data !== null || report.activation_performed !== false ||
    !['busy', 'unsupported', 'unavailable', 'conflict', 'invalid-input', 'failed'].includes(report.status) ||
    report.incomplete !== ['unavailable', 'failed'].includes(report.status)) fail();
  if (nested) {
    const read = report.isolated_backup_read;
    if (keys(read) !== 'action,operation,outcome' || read.action !== 'download' || read.operation !== operation) fail();
    if (report.status === 'unavailable' && read.outcome === 'authorization-required') {
      return recovery ? 'recovery-authorization-required' : 'authorization-required';
    }
    if (report.status === 'unsupported' && read.outcome === 'provider-binding-unqualified') return 'unqualified';
    fail();
  }
  if (report.status === 'busy') return 'tablet-busy';
  if (report.status === 'conflict') return 'invalidated';
  return report.status === 'unsupported' ? 'unsupported' : 'unavailable';
}

function header(value, operation, selected) {
  const {recovery} = selected;
  const fields = recovery
    ? 'backup,device,inventory_sha256,object_count,operation,origin,payload_bytes,report_version,request_operation,revision,source_reference,status'
    : 'backup,device,epoch,inventory_sha256,object_count,operation,payload_bytes,report_version,request_operation,revision,status';
  if (keys(value) !== fields ||
      value.request_operation !== operation || value.backup !== selected.backup || value.device !== selected.device ||
      (recovery ? value.source_reference !== recovery.sourceReference || keys(value.origin) !== 'actor,generation' ||
        value.origin.actor !== recovery.origin.actor || value.origin.generation !== recovery.origin.generation
        : value.epoch !== selected.epoch) || keys(value.revision) !== 'marker_sha256,reference' ||
      value.revision.reference !== selected.reference || value.revision.marker_sha256 !== selected.marker.sha256 ||
      !digest(value.inventory_sha256) || !Number.isSafeInteger(value.object_count) ||
      value.object_count < 0 || value.object_count > 4096 || !Number.isSafeInteger(value.payload_bytes) ||
      value.payload_bytes < 0 || value.payload_bytes > 512 * 1024 * 1024) fail();
  return value;
}

// The consumer supplies the members from the verified marker and manifest.
// Descriptors never choose what gets opened in the staging broker.
export async function receiveSelectedBackup(observer, target, selected, expected_mode, options, consume) {
  if (typeof observer.streamIsolatedBackup !== 'function') fail('unsupported');
  const operation = randomUUID();
  const body = {control_version: 1, operation, action: 'download', expected_mode,
    revision: selected.reference, marker_sha256: selected.marker.sha256};
  if (selected.recovery) body.recovery = {source_reference: selected.recovery.sourceReference};
  let value, disposition;
  const result = await observer.streamIsolatedBackup({...target, body}, options, async input => {
    const stream = new Stream(input);
    try {
      const report = await stream.line();
      if (report?.operation !== SELECTOR || report.report_version !== 1) fail();
      if (report.status !== 'streaming') {
        disposition = refusal(report, operation, selected.recovery);
        await stream.end();
        return;
      }
      const frame = header(report, operation, selected);
      const count = Buffer.alloc(4);
      count.writeUInt32BE(frame.object_count);
      const hash = createHash('sha256').update(STAGE_INVENTORY_DOMAIN).update(count);
      let members = 0, payload = 0;
      value = await consume(frame, async function* (ref) {
        if (++members > frame.object_count + 3 || (payload += ref.bytes) > frame.payload_bytes) fail();
        const bytes = [];
        for await (const chunk of stream.chunks(40)) bytes.push(chunk);
        const descriptor = Buffer.concat(bytes, 40);
        if (descriptor.readBigUInt64BE() !== BigInt(ref.bytes) || descriptor.subarray(8).toString('hex') !== ref.sha256) fail();
        hash.update(descriptor);
        yield* stream.chunks(ref.bytes);
      });
      if (members !== frame.object_count + 3 || payload !== frame.payload_bytes ||
          hash.digest('hex') !== frame.inventory_sha256) fail();
      await stream.end();
    } finally { await stream.close(); }
  });
  if (!result?.streamed || !result.wrote) fail('incomplete');
  if (disposition) fail(disposition);
  return value;
}
