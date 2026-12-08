import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {STAGE_INVENTORY_DOMAIN} from '../../host/isolated-stage-transport.mjs';
import {tablet} from './first-configuration.mjs';
import {fixture as driveSetupFixture} from './tablet-drive-setup.mjs';
import {replacementNotebookReport} from './notebook-restore.mjs';
import {restorePathHash} from '../../host/ordinary-restore-private.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const identity = {device: '11000000-0000-0000-0000-000000000001',
  backup: '22000000-0000-0000-0000-000000000001', epoch: '33000000-0000-0000-0000-000000000001'};
export const token = {actor: '44000000-0000-0000-0000-000000000001', sha256: 'e'.repeat(64)};
const recoverySources = [
  {device: identity.device, backup: identity.backup, reference: sha256('previous RM1')},
  {device: '11000000-0000-0000-0000-000000000002', backup: '22000000-0000-0000-0000-000000000002',
    reference: sha256('previous RM2')},
];
const data_backup = {bytes: 147, sha256: 'c'.repeat(64)};
const portable_configuration = {bytes: 312, sha256: 'd'.repeat(64)};
const marker = Buffer.from(JSON.stringify({portable_configuration, isolated_backup_version: 1, data_backup}, null, 1) + '\n');
export const markerHash = sha256(marker);

const response = (value, status = 'reported') => ({contract_version: 1, status: 'observed', observation: tablet,
  local_mode_raw: {status, stdout_base64: value ? Buffer.from(JSON.stringify(value) + '\n').toString('base64') : null}});
const base = (operation, status, data = null) => ({report_version: 1, operation, status, incomplete: status === 'unavailable',
  activation_performed: false, data});

function replacementCorpus() {
  // Synthetic format 6 using the retained real notebook records and media.
  // The packaged Buddy oracle independently verifies the complete closure.
  const root = new URL('./notebook-archive-interop/format4-archive/', import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL('backup.json', root)));
  delete manifest.config_snapshot;
  manifest.format = 6;
  manifest.target_feature = {format: 1, feature: {format: 1, operation: '66000000-0000-0000-0000-000000000001',
    actor: manifest.origin_actor, generation: manifest.origin_generation, source_family: 4, base_kind: 'ordinary-notebook',
    source_sha256: sha256('source'), config_sha256: sha256('config'), mode_sha256: sha256('mode'),
    contract_sha256: 'fbff2f2e8f7c5c278ed4d22c55ab31f7736b25110cc583d75dde0dd03fd7defc'}};
  const data = Buffer.from(JSON.stringify(manifest));
  const preferences = readFileSync(new URL('./isolated-backup-actual/complete/portable-configuration.json', import.meta.url));
  const ref = bytes => ({bytes: bytes.length, sha256: sha256(bytes)});
  const marker = Buffer.from(JSON.stringify({isolated_backup_version: 1, data_backup: ref(data),
    portable_configuration: ref(preferences)}));
  return {marker, members: [data, ...manifest.objects.map(row => row.sha256).sort().map(id =>
    readFileSync(new URL('objects/' + id, root))), preferences, marker],
    manifests: manifest.manifests.length, origin: {actor: manifest.origin_actor, generation: manifest.origin_generation}};
}

export function backupReadFixture(size = 2, corpusName = null) {
  const recovery = corpusName === 'replacement' ? replacementCorpus() : null;
  const root = corpusName && !recovery ? new URL('./isolated-backup-actual/' + corpusName + '/', import.meta.url) : null;
  const read = name => readFileSync(new URL(name, root));
  const originalMarker = recovery?.marker ?? (root ? read('isolated-backup.json') : marker);
  const refs = JSON.parse(originalMarker);
  const selectedHash = sha256(originalMarker);
  const members = recovery?.members ?? (root ? [
    read('data/backup.json'),
    ...JSON.parse(read('data/backup.json')).objects.map(row => row.sha256).sort().map(id => read('data/objects/' + id)),
    read('portable-configuration.json'), originalMarker,
  ] : []);
  const origin = recovery?.origin ?? {actor: '55000000-0000-0000-0000-000000000001', generation: identity.epoch};
  const historical = () => recovery !== null || ['recovery', 'unset-recovery'].includes(scenario);
  const downloads = [];
  const requests = [];
  let scenario = 'available';
  let adjust = value => value;
  let source;
  const catalogue = Array.from({length: size}, (_, ordinal) => ({
    reference: sha256('revision ' + ordinal), marker_sha256: ordinal === size - 1 ? selectedHash : sha256('marker ' + ordinal),
  }));

  const observer = {
    lastObservation: null,
    async observe() {
      this.lastObservation = structuredClone(tablet);
      return {contract_version: 1, status: 'observed', observation: this.lastObservation};
    },
    cancel() { return {contract_version: 1, status: 'cancelled', observation: null}; },
    async run(action, request) {
      assert.equal(action, 'local-mode-choice');
      assert.equal(request.connection_id, tablet.connection_id);
      assert.equal(request.boot_id, tablet.boot_id);
      if (request.selector === 'inspect') {
        assert.equal(request.input_base64, null);
        const mode = scenario === 'unset-recovery' ? null :
          scenario === 'local' || historical() ? {kind: 'local-only'} :
            {kind: 'isolated-backup', backup: identity.backup, binding_sha256: 'f'.repeat(64)};
        const data = {receipt: null, receipt_status: null, current_snapshot: {device: mode ? identity.device : null, epoch: mode ? identity.epoch : null, token, mode}};
        return response(base('inspect', scenario === 'inspect-busy' ? 'busy' : 'ok', scenario === 'inspect-busy' ? null : data));
      }
      assert.equal(request.selector, 'read-isolated-backup');
      const input = JSON.parse(Buffer.from(request.input_base64, 'base64'));
      assert.equal(input.control_version, 1);
      assert.deepEqual(input.expected_mode, token);
      assert.ok(input.budget_ms > 0 && input.budget_ms < request.budget_ms);
      requests.push(input);
      if (scenario === 'old') return response(null, 'unsupported');
      if (scenario === 'local') {
        assert.equal(input.action, 'discover');
        return response(base(request.selector, 'invalid-input'));
      }

      const bound = {action: input.action, operation: input.operation};
      if (scenario === 'unqualified') return response({...base(request.selector, 'unsupported'),
        isolated_backup_read: {...bound, outcome: 'provider-binding-unqualified'}});
      if (scenario === 'authorization-required') return response({...base(request.selector, 'unavailable'),
        isolated_backup_read: {...bound, outcome: 'authorization-required'}});
      if (scenario === 'busy') return response(base(request.selector, 'busy'));
      if (scenario === 'unavailable') return response(base(request.selector, 'unavailable'));
      let result;
      if (input.action === 'discover') {
        assert.ok(historical());
        assert.deepEqual(input.recovery, {});
        result = {...bound, outcome: 'recovery-sources', sources: recoverySources, next_cursor: null};
      } else {
        if (historical()) {
          source = recoverySources.find(row => row.reference === input.recovery?.source_reference);
          assert.ok(source);
        } else assert.equal(input.recovery, undefined);
      }
      if (input.action === 'list') {
        assert.equal(input.revision, undefined);
        const offset = input.cursor ? catalogue.findIndex(row => row.reference === input.cursor) + 1 : 0;
        if (input.cursor) assert.ok(offset > 0);
        const revisions = catalogue.slice(offset, offset + 64);
        result = {...bound, ...(source ? {source, outcome: 'recovery-listed'} : {...identity, outcome: 'listed'}), revisions,
          next_cursor: offset + revisions.length < catalogue.length ? revisions.at(-1).reference : null};
      } else if (input.action === 'select') {
        assert.equal(input.cursor, undefined);
        assert.equal(input.revision, catalogue.at(-1).reference);
        result = {...bound, ...(source ? {source, origin, outcome: 'recovery-selected'} : {...identity, outcome: 'selected'}),
          revision: catalogue.at(-1), marker_b64: originalMarker.toString('base64'),
          data_backup: refs.data_backup, portable_configuration: refs.portable_configuration};
      }
      return response({...base(request.selector, 'ok'), isolated_backup_read: adjust(structuredClone(result), input)});
    },
    async streamIsolatedBackup(request, bounds, receive) {
      assert.ok(root || recovery);
      assert.equal(request.connection_id, tablet.connection_id);
      assert.equal(request.boot_id, tablet.boot_id);
      const body = request.body;
      assert.deepEqual(body, {control_version: 1, action: 'download', operation: body.operation, expected_mode: token,
        revision: catalogue.at(-1).reference, marker_sha256: selectedHash,
        ...(source ? {recovery: {source_reference: source.reference}} : {})});
      downloads.push(body.operation);
      const count = Buffer.alloc(4);
      count.writeUInt32BE(members.length - 3);
      const inventory = createHash('sha256').update(STAGE_INVENTORY_DOMAIN).update(count);
      const descriptors = members.map(bytes => {
        const descriptor = Buffer.alloc(40);
        descriptor.writeBigUInt64BE(BigInt(bytes.length));
        descriptor.write(sha256(bytes), 8, 32, 'hex');
        inventory.update(descriptor);
        return descriptor;
      });
      const header = {report_version: 1, operation: 'download-isolated-backup', status: 'streaming',
        request_operation: body.operation,
        ...(source ? {device: source.device, backup: source.backup, source_reference: source.reference, origin} : identity),
        revision: catalogue.at(-1),
        inventory_sha256: inventory.digest('hex'), object_count: members.length - 3,
        payload_bytes: members.reduce((size, bytes) => size + bytes.length, 0)};
      if (scenario === 'transfer-mismatched') {
        if (source) header.source_reference = recoverySources.find(row => row !== source).reference;
        else header.epoch = token.actor;
      }
      const wire = scenario === 'transfer-auth' ? Buffer.from(JSON.stringify({
        ...base('download-isolated-backup', 'unavailable'),
        isolated_backup_read: {operation: body.operation, action: 'download', outcome: 'authorization-required'},
      }) + '\n') : Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'),
        ...members.flatMap((bytes, index) => [descriptors[index], bytes])]);
      async function* chunks() {
        const bytes = scenario === 'transfer-short' ? wire.subarray(0, -1) : wire;
        for (let offset = 0; offset < bytes.length; offset += 73) {
          bounds.signal.throwIfAborted();
          yield bytes.subarray(offset, offset + 73);
        }
        if (scenario === 'transfer-trailing') yield Buffer.from('trailer');
      }
      await receive(chunks());
      return {wrote: true, streamed: scenario !== 'transfer-exit-failure'};
    },
  };
  return {observer, requests, catalogue, downloads, selectedHash, recoverySources,
    package: recovery ? {members, origin, manifests: recovery.manifests, dataHash: refs.data_backup.sha256} : null,
    setScenario: value => { scenario = value; source = null; }, adjust: callback => { adjust = callback; }};
}

export function replacementRestorePeer(fixture) {
  const {members, manifests, dataHash} = fixture.package;
  const stages = [], restores = [];
  const state = {apply: 'unknown', status: 'unresolved'};
  let receipt;
  const line = value => Buffer.from(JSON.stringify(value) + '\n');
  const binding = request => {
    assert.equal(request.connection_id, tablet.connection_id);
    assert.equal(request.boot_id, tablet.boot_id);
  };
  async function runIsolatedStage(request, bounds, writeFrame) {
    binding(request);
    assert.ok(bounds.current());
    const {selector} = request;
    stages.push(selector);
    let settlement;
    if (selector === 'receive-isolated-stage') {
      assert.equal(receipt, undefined);
      const {header} = request;
      assert.equal(header.marker_sha256, fixture.selectedHash);
      assert.equal(header.object_count, members.length - 3);
      const chunks = [];
      await writeFrame(async part => { chunks.push(Buffer.from(part)); }, bounds.signal, bounds.remainingMs);
      const wire = Buffer.concat(chunks);
      let offset = 0;
      for (const bytes of members) {
        assert.equal(wire.readBigUInt64BE(offset), BigInt(bytes.length));
        assert.equal(wire.subarray(offset + 8, offset + 40).toString('hex'), sha256(bytes));
        offset += 40;
        assert.ok(wire.subarray(offset, offset + bytes.length).equals(bytes));
        offset += bytes.length;
      }
      assert.equal(wire.length, offset);
      receipt = {version: 1, stage_id: header.stage_id, boot_id: header.boot_id,
        marker_sha256: header.marker_sha256, inventory_sha256: header.inventory_sha256, custody_sha256: sha256('custody'),
        root: '/home/root/.local/share/.remarkable-buddies-restore-stage-v1/restore-v1-' + header.stage_id};
      settlement = 'sealed';
    } else {
      assert.ok(receipt);
      assert.deepEqual(JSON.parse(Buffer.from(request.input_base64, 'base64')), receipt);
      assert.ok(['check-isolated-stage', 'release-isolated-stage'].includes(selector));
      settlement = selector === 'check-isolated-stage' ? 'verified' : 'released';
    }
    const report = {...base(selector, 'ok'), data: {settlement, receipt}};
    if (settlement === 'released') receipt = undefined;
    return {wrote: true, dispatch: 'possible', stdout: line({contract_version: 1, status: 'observed',
      observation: this.lastObservation, dispatch: 'possible', stdout_base64: line(report).toString('base64')})};
  }
  async function runRestore(request) {
    binding(request);
    const {selector} = request;
    assert.ok(selector.endsWith('-replacement'));
    const input = JSON.parse(Buffer.from(request.input_base64, 'base64'));
    if (selector !== 'status-replacement') assert.equal(input.source, receipt.root + '/data');
    restores.push({selector, input});
    const report = replacementNotebookReport(selector, input, state);
    const summary = {manifests, objects: members.length - 3, complete_media: true, configuration_included: false};
    if (selector === 'prepare-replacement') {
      Object.assign(report.data.intent, {actor: token.actor, mode_sha256: token.sha256, archive_sha256: dataHash,
        source_path_sha256: restorePathHash('source', input.source)});
      Object.assign(report.data.preview, {source: summary, target: summary, additional_manifests: summary.manifests});
    } else if (report.data) {
      report.data.inspection = summary;
    }
    return {contract_version: 1, status: 'observed', observation: this.lastObservation,
      ordinary_restore_raw: {status: 'reported', stdout_base64: line(report).toString('base64')}};
  }
  return {runIsolatedStage, runRestore, state, snapshot: () => ({stages, restores, staged: !!receipt})};
}

export function recoveryAuthorizationFixture() {
  const fixture = backupReadFixture(2, 'replacement');
  const {original} = driveSetupFixture({present: true});
  const installed = original.slot;
  original.mode_token = token;
  let grant, pending;
  const checks = [];
  const {observer} = fixture;
  const run = observer.run;
  observer.run = async (action, request) => {
    if (request.selector !== 'drive-credential') return run(action, request);
    const input = JSON.parse(Buffer.from(request.input_base64, 'base64'));
    const expected = {control_version: 1, action: 'check-connection'};
    if (Object.hasOwn(input, 'expected_mode')) expected.expected_mode = token;
    assert.deepEqual(input, expected);
    checks.push(input);
    if (pending && input.expected_mode) await pending.promise;
    const outcome = grant === 'absent' ? 'not-connected' : input.expected_mode ? 'verified' : 'observed';
    if (outcome === 'verified') {
      original.slot = {...original.slot, sha256: sha256('renewed')};
      fixture.setScenario('available');
    }
    const report = {report_version: 1, action: 'check-connection', operation: null, outcome,
      current: structuredClone(original), disk_readback_verified: true};
    if (outcome !== 'not-connected') report.connection = {
      account_verified: outcome === 'verified', account_label: outcome === 'verified' ? 'Synthetic account' : null,
      backup: {mode: 'local-only', last_reported_status: null, last_reported_at_unix_seconds: null,
        last_reported_age_seconds: null, latest_verified: null},
    };
    return response(report);
  };
  const setGrant = value => {
    grant = value;
    original.slot = value === 'absent' ? {kind: 'absent'} : installed;
    fixture.setScenario('authorization-required');
  };
  setGrant('expired');
  return {observer, checks, setGrant, scans: () => fixture.requests.filter(row => row.action === 'discover').length,
    holdCheck: () => { pending = Promise.withResolvers(); },
    finishCheck: () => { pending?.resolve(); pending = null; }};
}
