import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {
  parseTabletDriveOriginal, parseTabletDriveRequest, parseTabletDriveReport
} from '../host/tablet-drive-credential-protocol.mjs';

const actor = '11111111-1111-4111-8111-111111111111';
const device = '22222222-2222-4222-8222-222222222222';
const epoch = '33333333-3333-4333-8333-333333333333';
const collection = '44444444-4444-4444-8444-444444444444';
const operation = '55555555-5555-4555-8555-555555555555';
const credential = {
  credential_version: 1, client_id: 'synthetic-desktop-client', client_secret: null,
  access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_at: 2100000000,
  scopes: ['https://www.googleapis.com/auth/drive.appdata'], account_permission_id: 'fixture-account', collection
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const binding = hash('["synthetic-desktop-client","fixture-account","44444444-4444-4444-8444-444444444444"]');
const bytes = Buffer.from(JSON.stringify(credential));
const credential_b64 = bytes.toString('base64');
const desired = {kind: 'present', sha256: hash(bytes), binding_sha256: binding, collection};
const installed = {...desired, metadata_sha256: 'f'.repeat(64)};
const absent = {kind: 'absent'};
const mode_token = {actor, sha256: 'a'.repeat(64)};
const original = {device, epoch, mode_token, mode: {kind: 'local-only'}, slot: absent,
  config_sha256: 'b'.repeat(64), credential_path_sha256: 'c'.repeat(64), parent_identity_sha256: 'd'.repeat(64)};
const inspect = {control_version: 1, action: 'inspect', expected_mode: mode_token};
const create = {control_version: 1, action: 'apply', operation, original,
  change: {kind: 'create', collection, binding_sha256: binding, credential_b64}};
const readback = {control_version: 1, action: 'readback', operation, original, desired};
const response = (action, outcome, current = null) => ({report_version: 1, action, operation: ['apply', 'readback'].includes(action) ? operation : null,
  outcome, current, disk_readback_verified: current !== null});
const frame = v => Buffer.from(JSON.stringify(v) + '\n');
const refused = /Tablet Drive credential protocol refused/;

const removal = {...create, original: {...original, slot: installed},
  change: {kind: 'remove', collection, binding_sha256: binding}};
const legacyReplace = {...create, original: {...original, slot: installed},
  change: {...create.change, kind: 'replace'}};

test('accepts inspection, bound removal and historical redacted readback', () => {
  assert.deepEqual(parseTabletDriveOriginal(original), original);
  assert.deepEqual(parseTabletDriveRequest(frame(inspect)), inspect);
  assert.deepEqual(parseTabletDriveRequest(removal), removal);
  assert.deepEqual(parseTabletDriveRequest(readback), readback);
  const afterRemoval = response('apply', 'verified', original);
  assert.deepEqual(parseTabletDriveReport(afterRemoval, removal), afterRemoval);
});

test('refuses credential injection, malformed input and mismatched bindings', () => {
  for (const request of [
    create, legacyReplace,
    {...removal, change: {...removal.change, credential_b64}},
    {...removal, original},
    {...removal, original: {...removal.original, mode: {kind: 'shared-group'}}},
    {...removal, change: {...removal.change, binding_sha256: 'f'.repeat(64)}},
    {...inspect, expected_mode: {...mode_token, actor: actor + '\n'}},
    {...readback, desired: absent},
    {...readback, desired: {...desired, credential_b64}},
    {...readback, original: {...original, slot: installed}}
  ]) assert.throws(() => parseTabletDriveRequest(request), refused);
  assert.throws(() => parseTabletDriveRequest(Buffer.from('{"action":"inspect","action":"readback"}')), refused);
  assert.throws(() => parseTabletDriveRequest(Buffer.concat([frame(inspect), Buffer.alloc(68 * 1024)])), refused);
});

test('accepts only action, operation, custody and revision matched evidence', () => {
  const current = {...original, slot: installed};
  const removed = original;
  const good = response('apply', 'verified', removed);
  assert.deepEqual(parseTabletDriveReport(frame(good), removal), good);
  assert.deepEqual(parseTabletDriveReport(response('inspect', 'observed', original), inspect).current, original);
  assert.deepEqual(parseTabletDriveReport(response('readback', 'desired-state-observed', current), readback).current, current);
  assert.deepEqual(parseTabletDriveReport(response('readback', 'original-state-observed', original), readback).current, original);
  for (const changed of [
    {...good, operation: epoch}, {...good, action: 'inspect'}, {...good, disk_readback_verified: false},
    {...good, current: {...removed, device: actor}}, {...good, current: {...removed, epoch: actor}},
    {...good, current: {...removed, parent_identity_sha256: '1'.repeat(64)}},
    {...good, current: {...removed, mode_token: {...mode_token, sha256: '1'.repeat(64)}}},
    {...good, current: {...removed, slot: {...installed, sha256: '1'.repeat(64)}}},
    {...good, current: {...removed, slot: {...installed, credential_b64}}},
    {...good, credential_b64}
  ]) assert.throws(() => parseTabletDriveReport(changed, removal), refused);
  assert.throws(() => parseTabletDriveReport(response('inspect', 'observed', {...original,
    mode_token: {...mode_token, actor: device}}), inspect), refused);
  assert.throws(() => parseTabletDriveReport(response('readback', 'original-state-observed', current), readback), refused);
});

test('supports sanitized refusals and rejects false evidence and incomplete frames', () => {
  const refusals = [[null, 'invalid-input', removal], [null, 'unsupported', inspect],
    ['apply', 'busy', removal], ['apply', 'outcome-unknown', removal], ['readback', 'unresolved', readback]];
  for (const [action, outcome, request] of refusals) {
    assert.deepEqual(parseTabletDriveReport(response(action, outcome), request), response(action, outcome));
  }
  for (const v of [response(null, 'busy'), response('apply', 'outcome-unknown', original),
    response('apply', 'unresolved'), response('apply', 'verified')]) {
    assert.throws(() => parseTabletDriveReport(v, removal), refused);
  }
  const valid = frame(response('apply', 'verified', original));
  for (const raw of [valid.subarray(0, -1), Buffer.concat([valid, valid]), Buffer.alloc(16 * 1024 + 1),
    Buffer.from('{"report_version":1,"report_version":1}' + '\n'), Buffer.from([0xff, 10])]) {
    assert.throws(() => parseTabletDriveReport(raw, removal), refused);
  }
});

test('only a mode-scoped Drive connection check accepts a provider-verified account', () => {
  const read = {control_version: 1, action: 'check-connection'};
  const scoped = {...read, expected_mode: mode_token};
  const report = {...response('check-connection', 'verified', {...original, slot: installed}),
    connection: {account_verified: true, account_label: 'Synthetic account',
      backup: {mode: 'local-only', last_reported_status: null, last_reported_at_unix_seconds: null,
        last_reported_age_seconds: null, latest_verified: null}}};
  assert.deepEqual(parseTabletDriveReport(report, scoped), report);
  assert.throws(() => parseTabletDriveReport(report, read));
  assert.throws(() => parseTabletDriveReport(report, {...scoped, expected_mode: {...mode_token, sha256: 'b'.repeat(64)}}));
  assert.throws(() => parseTabletDriveReport({...report, connection: {...report.connection, account_verified: false}}, scoped));
});
