import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {IsolatedBackupHost} from '../host/isolated-backup-host.mjs';
import {MaintenanceIO} from '../host/maintenance-io.mjs';
import {TabletBackupReadPort} from '../host/tablet-backup-read.mjs';
import {backupReadFixture, markerHash, token} from './fixtures/tablet-backup-read.mjs';

const scan = {version: 1, action: 'scan'};
const status = operation => ({version: 1, action: 'status', operation});
const select = (inspection, choice) => ({version: 1, action: 'select', inspection, choice});

async function hostFixture(t, size) {
  const fixture = backupReadFixture(size);
  const io = new MaintenanceIO();
  const port = new TabletBackupReadPort({observer: fixture.observer, io});
  const host = new IsolatedBackupHost({openTabletRead: signal => port.open(signal),
    downloadSelection: () => ({status: 'unavailable', inspection: null, cleanupPending: false})});
  t.after(() => host.dispose());
  await port.observe(() => fixture.observer.observe());
  async function settle(query) {
    const started = await host.request(query);
    for (let i = 0; i < 25; i++) {
      await nextTurn();
      const result = await host.request(status(started.operation));
      if (!['scanning', 'selecting', 'downloading'].includes(result.status)) return result;
    }
    assert.fail('Backup request did not settle');
  }
  return {...fixture, port, io, host, settle};
}

test('wired catalogue consumes all pages and selects only the original marker', async t => {
  const h = await hostFixture(t, 65);
  const result = await h.settle(scan);
  assert.equal(result.status, 'observed');
  const [{revisions}] = result.backups;
  assert.equal(revisions.length, 65);
  assert.equal(revisions.at(-1).reference, h.catalogue[0].reference);
  assert.equal(revisions.at(-1).newestObserved, true);
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].cursor, h.catalogue[63].reference);
  assert.equal(h.requests[1].operation, h.requests[0].operation);
  assert.ok(h.requests[1].budget_ms <= h.requests[0].budget_ms);
  const choice = h.catalogue.at(-1).reference;
  assert.equal((await h.host.request(select(result.operation, 'a'.repeat(64)))).status, 'invalidated');
  const selected = await h.settle(select(result.operation, choice));
  assert.deepEqual(selected.selection, {backup: result.backups[0].backup, device: result.backups[0].device, reference: choice, sha256: markerHash});
  assert.notEqual(h.requests[2].operation, h.requests[0].operation);
  assert.ok(!JSON.stringify({result, selected}).includes(token.sha256));
  const capture = h.host.captureDownload(selected.operation, choice);
  assert.equal(capture.selection.marker.sha256, markerHash);
  assert.equal(capture.binding, undefined);
  assert.equal(typeof capture.selection.transfer, 'function');
  assert.equal((await h.settle({version: 1, action: 'download', operation: selected.operation, reference: choice})).status, 'unavailable');
  h.port.disconnect();
  assert.equal((await h.host.request(status(selected.operation))).status, 'invalidated');
  assert.equal((await h.settle(scan)).status, 'invalidated');
  assert.equal(h.requests.length, 3);
});

test('reports older, unqualified, expired, unavailable, busy and empty tablets separately', async t => {
  const h = await hostFixture(t, 0);
  for (const [scenario, expected] of [['old', 'unsupported'], ['unqualified', 'unqualified'],
    ['authorization-required', 'authorization-required'], ['unavailable', 'unavailable'], ['busy', 'tablet-busy'],
    ['inspect-busy', 'tablet-busy'], ['local', 'unsupported'], ['available', 'empty']]) {
    h.setScenario(scenario);
    const result = await h.settle(scan);
    assert.equal(result.status, expected, scenario);
    assert.deepEqual(result.backups, []);
  }
});

test('discards the whole scan when a later page repeats or changes identity', async t => {
  const h = await hostFixture(t, 65);
  for (const alter of [
    frame => { frame.revisions[0] = h.catalogue[0]; },
    frame => { frame.epoch = '77000000-0000-0000-0000-000000000001'; },
    frame => { frame.operation = '77000000-0000-0000-0000-000000000001'; },
  ]) {
    h.adjust((frame, input) => { if (input.cursor) alter(frame); return frame; });
    const result = await h.settle(scan);
    assert.equal(result.status, 'invalid');
    assert.deepEqual(result.backups, []);
  }
});

test('refuses a selected marker with changed bytes, selection identity, or child reference', async t => {
  const h = await hostFixture(t, 2);
  for (const alter of [
    frame => { frame.marker_b64 = Buffer.from('{}').toString('base64'); },
    frame => { frame.revision.marker_sha256 = 'a'.repeat(64); },
    frame => { frame.portable_configuration.bytes++; },
  ]) {
    h.adjust(frame => { if (frame.outcome === 'selected') alter(frame); return frame; });
    const scanned = await h.settle(scan);
    const result = await h.settle(select(scanned.operation, h.catalogue.at(-1).reference));
    assert.equal(result.status, 'invalid');
    assert.equal(result.selection, null);
  }
});

test('disconnect discards a pending read and keeps local ownership until the original command settles', async t => {
  const h = await hostFixture(t);
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  const original = h.observer.run;
  let stops = 0;
  h.observer.cancel = () => { stops++; };
  h.observer.run = async (...args) => {
    if (args[1].selector === 'read-isolated-backup') {
      arrived.resolve();
      await release.promise;
    }
    return original(...args);
  };
  const started = await h.host.request(scan);
  await arrived.promise;
  try {
    h.port.disconnect();
    h.host.invalidate();
    assert.equal(stops, 1);
    assert.equal((await h.host.request(status(started.operation))).status, 'invalidated');
    assert.equal(h.io.acquire('other', 'operation', 'read'), null);
  } finally { release.resolve(); }
  await nextTurn();
  const successor = h.io.acquire('other', 'operation', 'read');
  assert.ok(successor);
  h.io.release(successor);
});

test('replacement catalogue keeps prior roots distinct from the wired destination and pins selection to one root', async t => {
  const h = await hostFixture(t, 65);
  h.setScenario('unset-recovery');
  const sources = await h.settle(scan);
  assert.equal(sources.status, 'sources');
  assert.equal(sources.backups.length, 2);
  const original = h.recoverySources[1];
  const selectedRoot = sources.backups[1];
  assert.equal(selectedRoot.backup, original.backup);
  assert.notEqual(selectedRoot.reference, original.reference);
  const choose = choice => ({version: 1, action: 'choose-source', inspection: sources.operation, choice});
  assert.equal((await h.host.request(choose(original.reference))).status, 'invalidated');
  const listed = await h.settle(choose(selectedRoot.reference));
  assert.equal(listed.status, 'observed');
  assert.equal(listed.backups[0].device, original.device);
  assert.equal(listed.backups[0].revisions.length, 65);
  assert.equal((await h.host.request(choose(sources.backups[0].reference))).status, 'invalidated');
  const revision = h.catalogue.at(-1).reference;
  const requested = select(listed.operation, revision);
  h.adjust(frame => frame.outcome === 'recovery-selected' ? {...frame, source: h.recoverySources[0]} : frame);
  assert.equal((await h.settle(requested)).status, 'invalid');
  assert.deepEqual(h.requests.map(row => row.recovery), [{}, ...Array(3).fill({source_reference: original.reference})]);

  h.adjust(frame => frame);
  const rediscovered = await h.settle(scan);
  const revisions = await h.settle({...choose(rediscovered.backups[1].reference), inspection: rediscovered.operation});
  const selection = await h.settle(select(revisions.operation, revision));
  assert.equal(selection.status, 'selected');
  assert.equal(selection.selection.backup, original.backup);
  const captured = h.host.captureDownload(selection.operation, revision);
  assert.equal(captured.selection.recovery.sourceReference, original.reference);
  assert.deepEqual(captured.selection.recovery.destinationMode, token);
  assert.ok(!JSON.stringify({sources, listed, selection}).includes(original.reference));
  h.port.disconnect();
  assert.equal(h.host.captureDownload(selection.operation, revision), null);
});
