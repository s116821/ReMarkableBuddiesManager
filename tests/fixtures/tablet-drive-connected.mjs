import assert from 'node:assert/strict';
import {fixture, hash, id} from './tablet-drive-setup.mjs';

export const fixtureScope = 'https://www.googleapis.com/auth/drive.appdata';

export function connectedDriveFixture({loseFinish = false, isolated = false, localWithGrant = false,
  missingTabletGrant = false, wrongAccount = false, fullLegacyBindings = false} = {}) {
  const f = fixture({present: (localWithGrant || isolated) && !missingTabletGrant, isolated});
  if (fullLegacyBindings) {
    const bindings = Array.from({length: 8}, (_, index) => ({
      connection_id: hash(`past connection ${index}`), device: id(100 + index),
      collection: id(200 + index), binding_sha256: hash(`past binding ${index}`),
    }));
    assert.equal(f.store.saveTabletDriveOperations({version: 1, originals: [], bindings}, null).committed, true);
  }
  const run = f.observer.run.bind(f.observer);
  const actions = [];
  let callback, originalOperation, retainedSlot;
  const installedSlot = structuredClone(f.original.slot);
  const originalStore = structuredClone(f.store.value);
  const state = 'a'.repeat(64);
  f.observer.observe = async function () {
    return {contract_version: 1, status: 'observed', observation: structuredClone(this.lastObservation)};
  };
  f.observer.cancel = () => ({contract_version: 1, status: 'cancelled', observation: null});
  f.observer.run = async (action, envelope) => {
    const input = envelope.input_base64 && JSON.parse(Buffer.from(envelope.input_base64, 'base64'));
    if (localWithGrant && envelope.selector === 'choose') {
      const {device, mode_token: expected, slot} = f.original;
      const choice = {kind: 'isolated-backup', binding_sha256: slot.binding_sha256};
      assert.equal(f.original.mode.kind, 'local-only');
      assert.deepEqual(input.expected, expected);
      assert.deepEqual(input.choice, choice);
      assert.deepEqual(f.calls.map(call => call.request), [null,
        {control_version: 1, action: 'inspect', expected_mode: expected},
        {control_version: 1, action: 'inspect', expected_mode: expected}]);
      const mode = {...choice, backup: id(5)}, epoch = id(6);
      const token = {...expected, sha256: hash('isolated mode')};
      const receipt = {operation: input.operation, expected: expected.sha256, mode, epoch,
        request_sha256: hash(JSON.stringify([expected.actor, expected.sha256, choice]))};
      Object.assign(f.original, {mode, epoch, mode_token: token});
      const report = {report_version: 1, operation: 'choose', status: 'ok', incomplete: false,
        activation_performed: false, data: {current_snapshot: {device, mode, epoch, token}, receipt, receipt_status: 'current'}};
      return {contract_version: 1, status: 'observed', observation: structuredClone(f.observer.lastObservation),
        local_mode_raw: {status: 'reported', stdout_base64: Buffer.from(JSON.stringify(report) + '\n').toString('base64')}};
    }
    if (envelope.selector !== 'drive-credential' ||
        !['begin-consent', 'finish-consent', 'cancel-consent', 'check-connection'].includes(input.action)) return run(action, envelope);
    const report = {report_version: 1, action: input.action, operation: input.operation ?? null,
      current: null, outcome: 'unavailable', disk_readback_verified: false};
    const observe = outcome => Object.assign(report, {outcome, current: structuredClone(f.original), disk_readback_verified: true});
    const stateReport = providerVerified => {
      observe(providerVerified ? 'verified' : 'observed');
      report.connection = {
        account_verified: providerVerified, account_label: providerVerified ? 'Synthetic tablet account' : null,
        backup: f.original.mode.kind === 'isolated-backup' ? {
          mode: 'isolated-backup', last_reported_status: 'current',
          last_reported_at_unix_seconds: 1800000010, last_reported_age_seconds: 120,
          latest_verified: {marker_sha256: hash('example-backup'), complete_media: true, verified_at_unix_seconds: 1800000000},
        } : {mode: 'local-only', last_reported_status: null, last_reported_at_unix_seconds: null,
          last_reported_age_seconds: null, latest_verified: null},
      };
    };
    actions.push(input.action);
    assert.equal(input.control_version, 1);
    if (input.action === 'begin-consent') {
      assert.deepEqual(input.expected_mode, f.original.mode_token);
      if (f.original.mode.kind === 'isolated-backup' && f.original.slot.kind === 'absent' && !retainedSlot) {
        report.outcome = 'recovery-required';
      } else {
        originalOperation = input.operation;
        callback = `http://127.0.0.1:${input.redirect_port}/oauth/callback`;
        const authorization = new URL('https://accounts.google.com/o/oauth2/v2/auth');
        authorization.search = new URLSearchParams({
          client_id: 'synthetic-client.apps.googleusercontent.com', redirect_uri: callback,
          response_type: 'code', scope: fixtureScope, access_type: 'offline', prompt: 'consent',
          state, code_challenge: 'b'.repeat(43), code_challenge_method: 'S256',
        }).toString();
        observe('consent-required');
        report.consent = {authorization_url: authorization.href, expires_at_unix_seconds: Math.floor(Date.now() / 1000) + 600};
      }
    } else if (input.action === 'finish-consent') {
      assert.deepEqual(input, {control_version: 1, action: 'finish-consent', operation: originalOperation,
        state, code: 'one-synthetic-code'});
      if (wrongAccount) {
        report.outcome = 'conflict';
      } else {
        if (retainedSlot) f.original.slot = {...retainedSlot, sha256: hash('renewed-tablet-grant')};
        else if (f.original.mode.kind === 'local-only') f.original.slot = {kind: 'present', sha256: hash('tablet-owned-fixture'), metadata_sha256: hash('metadata'),
          binding_sha256: hash('tablet-binding'), collection: id(9)};
        if (loseFinish) throw Error('Synthetic lost Finish reply');
        stateReport(true);
      }
    } else if (input.action === 'cancel-consent') {
      assert.equal(input.operation, originalOperation);
      observe('cancelled');
    } else {
      assert.deepEqual(input, {control_version: 1, action: 'check-connection'});
      if (f.original.slot.kind === 'present') stateReport(false);
      else observe('not-connected');
    }
    return {contract_version: 1, status: 'observed', observation: structuredClone(f.observer.lastObservation),
      local_mode_raw: {status: 'reported', stdout_base64: Buffer.from(JSON.stringify(report) + '\n').toString('base64')}};
  };
  return {...f, actions, removeGrant(retained) {
    assert.equal(installedSlot.kind, 'present');
    retainedSlot = retained ? installedSlot : null;
    f.original.slot = {kind: 'absent'};
  }, verifyReconnected() {
    assert.equal(f.original.slot.kind, 'present');
    assert.equal(f.original.slot.collection, installedSlot.collection);
    assert.equal(f.original.slot.binding_sha256, installedSlot.binding_sha256);
    assert.notEqual(f.original.slot.sha256, installedSlot.sha256);
    assert.deepEqual(f.store.value, originalStore);
  }, async callback(wrongState = false) {
    assert.ok(callback, 'Tablet did not receive a loopback port');
    const url = new URL(callback);
    url.search = new URLSearchParams({state: wrongState ? 'c'.repeat(64) : state, code: 'one-synthetic-code'}).toString();
    const response = await fetch(url);
    await response.body.cancel();
    return response.status;
  }};
}
