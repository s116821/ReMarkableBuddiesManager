import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {TabletDriveSetupHost} from '../host/tablet-drive-setup.mjs';
import {connectedDriveFixture} from './fixtures/tablet-drive-connected.mjs';
import {identity} from './fixtures/tablet-drive-setup.mjs';

async function settled(host, reference) {
  const request = {action: 'poll', reference, ...identity};
  for (let i = 0; i < 100; i++) {
    const {tablet_drive} = await host.request(request);
    if (tablet_drive.state !== 'authorizing') return tablet_drive;
    await delay(10);
  }
  assert.fail('Consent did not settle');
}

for (const loseFinish of [false, true]) {
  test(`connected tablet owns Drive exchange (lost reply ${loseFinish})`, async t => {
    const peer = connectedDriveFixture({loseFinish});
    const host = new TabletDriveSetupHost({observer: peer.observer, connectedConsent: true, store: peer.store});
    t.after(() => host.dispose());
    const check = {action: 'check-connection', ...identity};
    assert.equal((await host.request(check)).tablet_drive.state, 'not-connected');
    const result = await host.request({action: 'begin', intent: 'connect', ...identity});
    const begin = result.tablet_drive;
    assert.equal(begin.state, 'authorizing');
    assert.equal(host.ownsAuthorizationUrl(begin.authorizationUrl), true);
    assert.equal(await peer.callback(true), 400);
    assert.deepEqual(peer.actions, ['check-connection', 'begin-consent']);
    assert.equal(await peer.callback(), 200);
    const completed = await settled(host, begin.reference);
    assert.equal(completed.state, loseFinish ? 'finish-unconfirmed' : 'status-verified');
    if (loseFinish) {
      const second = await host.request({action: 'begin', intent: 'connect', ...identity});
      assert.equal(second.tablet_drive.state, 'finish-unconfirmed');
      const cancel = await host.request({action: 'cancel', reference: begin.reference});
      assert.equal(cancel.tablet_drive.state, 'finish-unconfirmed');
    }
    const readBack = (await host.request(check)).tablet_drive;
    assert.equal(readBack.state, 'status-observed');
    assert.equal(readBack.connection.account_verified, false);
    assert.equal(readBack.connection.account_label, null);
    assert.equal(peer.calls.filter(call => call.selector === 'inspect').length, 1,
      'Only Begin inspects the mode token; Check sends one read-only status command');
    assert.equal(readBack.connection.backup.last_reported_status, null);
    assert.deepEqual(peer.actions, ['check-connection', 'begin-consent', 'finish-consent', 'check-connection']);
    assert.equal(peer.auth.takes, 0);
    assert.equal(peer.applyCount, 0);
  });
}

test('connected cancellation retires only the original tablet consent operation', async t => {
  const peer = connectedDriveFixture();
  const host = new TabletDriveSetupHost({observer: peer.observer, connectedConsent: true, store: peer.store});
  t.after(() => host.dispose());
  const {tablet_drive} = await host.request({action: 'begin', intent: 'connect', ...identity});
  assert.equal(tablet_drive.state, 'authorizing');
  const canceled = await host.request({action: 'cancel', reference: tablet_drive.reference});
  assert.equal(canceled.tablet_drive.state, 'cancelled');
  assert.equal(host.ownsAuthorizationUrl(tablet_drive.authorizationUrl), false);
  assert.deepEqual(peer.actions, ['begin-consent', 'cancel-consent']);
});

test('isolated backup reconnect asks the tablet even when legacy desktop bindings are full', async t => {
  const peer = connectedDriveFixture({isolated: true, wrongAccount: true, fullLegacyBindings: true});
  const grant = structuredClone(peer.original.slot);
  const old = structuredClone(peer.store.value);
  const host = new TabletDriveSetupHost({observer: peer.observer, connectedConsent: true, store: peer.store});
  t.after(() => host.dispose());
  const {tablet_drive} = await host.request({action: 'begin', intent: 'connect', ...identity});
  assert.equal(tablet_drive.state, 'authorizing');
  assert.equal(await peer.callback(), 200);
  const result = await settled(host, tablet_drive.reference);
  assert.equal(result.state, 'refused');
  assert.equal(result.account, null);
  assert.deepEqual(peer.actions, ['begin-consent', 'finish-consent']);
  assert.deepEqual(peer.calls.map(call => call.selector), ['inspect']);
  assert.deepEqual(peer.original.slot, grant);
  assert.deepEqual(peer.store.value, old);
  assert.equal(peer.auth.takes, 0);
});

test('isolated backup without a retained tablet binding requires recovery', async t => {
  const peer = connectedDriveFixture({isolated: true, missingTabletGrant: true});
  const host = new TabletDriveSetupHost({observer: peer.observer, connectedConsent: true, store: peer.store});
  t.after(() => host.dispose());
  const {tablet_drive} = await host.request({action: 'begin', intent: 'connect', ...identity});
  assert.equal(tablet_drive.state, 'recovery-required');
  assert.equal(tablet_drive.authorizationUrl, null);
  assert.deepEqual(peer.actions, ['begin-consent']);
  assert.deepEqual(peer.calls.map(call => call.selector), ['inspect']);
  assert.equal(peer.store.value, null);
});

test('initial wired mode refusals pass through without starting tablet consent', async t => {
  for (const disposition of ['busy', 'unsupported']) {
    const peer = connectedDriveFixture();
    const run = peer.observer.run.bind(peer.observer);
    const selectors = [];
    peer.observer.run = async (action, envelope) => {
      selectors.push(envelope.selector);
      if (envelope.selector !== 'inspect') return run(action, envelope);
      const report = {report_version: 1, operation: 'inspect', status: disposition,
        incomplete: true, activation_performed: false, data: null};
      return {contract_version: 1, status: 'observed', observation: structuredClone(peer.observer.lastObservation),
        local_mode_raw: {status: 'reported', stdout_base64: Buffer.from(JSON.stringify(report) + '\n').toString('base64')}};
    };
    const host = new TabletDriveSetupHost({observer: peer.observer, connectedConsent: true, store: peer.store, io: peer.io});
    t.after(() => host.dispose());
    const {tablet_drive} = await host.request({action: 'begin', intent: 'connect', ...identity});
    assert.equal(tablet_drive.state, disposition);
    assert.equal(tablet_drive.authorizationUrl, null);
    assert.deepEqual(selectors, ['inspect']);
    assert.deepEqual(peer.actions, []);
    const next = peer.io.acquire('fixture', 'next', 'read');
    assert.ok(next);
    peer.io.release(next);
  }
});

test('connected preflight and consent creation share the wired deadline', async t => {
  const peer = connectedDriveFixture();
  const run = peer.observer.run.bind(peer.observer);
  let time = 0;
  peer.observer.run = async (action, envelope) => {
    const report = await run(action, envelope);
    if (envelope.selector === 'inspect') time = 999.9;
    return report;
  };
  const host = new TabletDriveSetupHost({observer: peer.observer, connectedConsent: true, store: peer.store,
    budgetMs: 1000, now: () => time});
  t.after(() => host.dispose());
  const {tablet_drive} = await host.request({action: 'begin', intent: 'connect', ...identity});
  assert.equal(tablet_drive.state, 'unavailable');
  assert.deepEqual(peer.actions, []);
});
