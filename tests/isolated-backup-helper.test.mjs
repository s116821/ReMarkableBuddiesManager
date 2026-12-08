import {fixtureBackupReadPort} from './fixtures/detached-backup-read-port.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {request as httpRequest} from 'node:http';
import {mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {startHelper} from '../host/browser-helper.mjs';
import {IsolatedBackupPreferences} from '../host/isolated-backup-preferences.mjs';
import {IsolatedBackupHost} from '../host/isolated-backup-host.mjs';
import {OrdinaryRestoreHost} from '../host/ordinary-restore.mjs';
import {parseBackupPreferencesResult, parseBackupRestoreResult, parseIsolatedBackupResult} from '../host/isolated-backup-protocol.mjs';
import {backupPreferencesFixture, identity} from './fixtures/isolated-backup-preferences.mjs';

// Source-derived synthetic frames. This exercises the actual loopback bridge;
// it is neither a live Drive account nor a Rust-produced package fixture.
const json = value => Buffer.from(JSON.stringify(value));
const sha = value => createHash('sha256').update(value).digest('hex');
const backup = 'db766c9e-d346-41fd-aad4-17d754fd50c7';
const device = '3696d8c3-8889-4b67-917d-ea52b54cefe1';
const raw = json({isolated_backup_version: 1, data_backup: {bytes: 20, sha256: 'a'.repeat(64)},
  portable_configuration: {bytes: 10, sha256: 'b'.repeat(64)}});
const file = (id, size, properties) => ({id, size: String(size), spaces: ['appDataFolder'],
  mimeType: 'application/octet-stream', trashed: false,
  appProperties: {buddy_isolated: '1', root: 'PrivateRoot', backup, ...properties}});
const root = file('PrivateRoot', 0, {kind: 'root', device, grant: 'c'.repeat(64)});
const marker = file('PrivateMarker', raw.length, {kind: 'marker', predecessor: root.id, sha256: sha(raw)});
const scan = {version: 1, action: 'scan'};
const status = operation => ({version: 1, action: 'status', operation});
const cancel = operation => ({version: 1, action: 'cancel', operation});

test('loopback preferences pins the caller and target and retires an abandoned preview', {timeout: 10000}, async t => {
  const parent = await realpath(os.tmpdir());
  const directory = await mkdtemp(path.join(parent, 'manager-backup-preferences-'));
  const retirement = Promise.withResolvers(), released = Promise.withResolvers();
  const f = await backupPreferencesFixture(directory, {beforeRelease: async () => {
    retirement.resolve();
    await released.promise;
  }});
  let helper;
  t.after(async () => {
    released.resolve();
    try { await helper?.close(); }
    finally { await f.close(); await removeFixtureDirectory(parent, directory); }
  });
  await writeFile(path.join(directory, 'index.html'), '<main>fixture</main>');
  helper = await startHelper({root: directory, backupComposition: f.composition, observer: f.observer});
  const endpoint = helper.origin + '/manager-isolated-backup';
  const page = await fetch(helper.origin + '/preview/');
  const headers = {Origin: helper.origin, Cookie: page.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json'};
  await page.text();
  const send = (body, options = {}) => fetch(endpoint, {method: 'POST', headers, body: JSON.stringify(body), ...options});
  const invoke = async body => {
    const response = await send(body);
    assert.equal(response.status, 200);
    return response.json();
  };
  async function completed(operation, expected) {
    const deadline = performance.now() + 2000;
    do {
      const value = await invoke(status(operation));
      if (value.status === expected) return value;
      assert.ok(['scanning', 'selecting', 'downloading'].includes(value.status));
      await new Promise(resolve => setTimeout(resolve, 5));
    } while (performance.now() < deadline);
    assert.fail('Original backup did not settle');
  }
  const started = await invoke(scan);
  const list = await completed(started.operation, 'observed');
  const selected = await invoke({version: 1, action: 'select', inspection: started.operation,
    choice: list.backups[0].revisions[0].reference});
  const {operation, selection} = await completed(selected.operation, 'selected');
  const {reference} = selection;
  await invoke({version: 1, action: 'download', operation, reference});
  await completed(operation, 'verified');

  const request = {version: 1, action: 'preview-preferences', operation, reference, ...identity};
  assert.equal((await send({...request, path: 'refused'})).status, 400);
  assert.equal((await send(request, {headers: {...headers, Origin: 'http://127.0.0.1:1'}})).status, 403);
  const wrongTarget = {...request, connection_id: 'f'.repeat(64)};
  assert.equal(parseBackupPreferencesResult(await invoke(wrongTarget), wrongTarget).status, 'invalidated');
  assert.equal(f.composition.isolatedBackup.canHandoff(operation, reference), true);
  assert.deepEqual(f.snapshot().selectors, []);

  const aborted = new AbortController();
  const selectionSignal = f.composition.isolatedBackup.selectionSignal(operation, reference);
  assert.ok(selectionSignal);
  const invalidated = Promise.withResolvers();
  selectionSignal.addEventListener('abort', invalidated.resolve, {once: true});
  const preview = send(request, {signal: aborted.signal});
  void preview.catch(() => {});
  await retirement.promise;
  aborted.abort();
  await assert.rejects(preview, {name: 'AbortError'});
  await invalidated.promise;
  released.resolve();
  const retired = await invoke(status(operation));
  assert.equal(retired.status, 'invalidated');
  assert.equal(retired.cleanupPending, false);
  assert.deepEqual(f.snapshot().selectors, ['inspect', 'prepare']);
  assert.equal(f.snapshot().releases, 1);
  assert.equal((await invoke(request)).preview, null);
});

test('non-retryable Capacity retires the original verified stage without a renderer cancel', {timeout: 10000}, async t => {
  const parent = await realpath(os.tmpdir());
  const directory = await mkdtemp(path.join(parent, 'manager-preferences-capacity-'));
  const f = await backupPreferencesFixture(directory);
  t.after(async () => { await f.close(); await removeFixtureDirectory(parent, directory); });
  const {isolatedBackup} = f.composition;
  const callerCurrent = () => true, document = Symbol();
  const owner = new IsolatedBackupPreferences({composition: f.composition, isolatedBackup, observer: f.observer,
    portable: {prepareHandoff: async () => ({status: 'capacity', preview: null, cleanupPending: false})}});
  const [operation, reference] = await fixtureSelection(isolatedBackup);
  const request = {version: 1, action: 'preview-preferences', operation, reference, ...identity};
  assert.equal(isolatedBackup.canHandoff(operation, reference), true);
  const reply = owner.deliver(await owner.request(request, {document, callerCurrent}), request, callerCurrent);
  assert.throws(() => parseBackupPreferencesResult({...reply, retryable: true}, request), /frame refused/);
  assert.throws(() => parseBackupPreferencesResult({...reply, operation: '0'.repeat(64)}, request), /frame refused/);
  assert.throws(() => parseBackupPreferencesResult({...reply, preview: {}}, request), /frame refused/);
  assert.equal(reply.status, 'capacity');
  assert.equal(reply.retryable, false);
  assert.equal(isolatedBackup.canHandoff(operation, reference), false);
  assert.equal(f.snapshot().releases, 1);
  assert.deepEqual(f.snapshot().selectors, []);
});

async function removeFixtureDirectory(parent, directory) {
  assert.equal(await realpath(directory), directory);
  assert.equal(path.dirname(directory), parent);
  await rm(directory, {recursive: true});
}

async function fixtureSelection(host) {
  async function wait(operation, expected) {
    const deadline = performance.now() + 2000;
    do {
      const value = await host.request(status(operation));
      if (value.status === expected) return value;
      assert.ok(['scanning', 'selecting', 'downloading'].includes(value.status));
      await new Promise(resolve => setTimeout(resolve, 5));
    } while (performance.now() < deadline);
    assert.fail('Original backup did not settle');
  }
  const started = host.request(scan);
  const list = await wait(started.operation, 'observed');
  const selected = host.request({version: 1, action: 'select', inspection: started.operation,
    choice: list.backups[0].revisions[0].reference});
  const {operation, selection} = await wait(selected.operation, 'selected');
  host.request({version: 1, action: 'download', operation, reference: selection.reference});
  await wait(operation, 'verified');
  return [operation, selection.reference];
}

async function open(t, {qualified = false, delayed = false, downloads, backupDrain, backupOperations,
  shutdownFails = false} = {}) {
  const parent = await realpath(os.tmpdir());
  const directory = await mkdtemp(path.join(parent, 'manager-backup-helper-'));
  await writeFile(path.join(directory, 'index.html'), '<main>fixture</main>');
  const authority = new AbortController(), reads = [], captures = [];
  let tabletCalls = 0, driveDisposals = 0;
  const driveAuth = {
    openBackupRead(signal) {
      captures.push(signal);
      if (!qualified) return {status: 'unqualified'};
      const combined = AbortSignal.any([signal, authority.signal]);
      const binding = {
        isCurrent: () => !combined.aborted,
        list(query) {
          reads.push(query);
          if (delayed) return new Promise(resolve => query.signal.addEventListener('abort', resolve, {once: true}));
          return json({files: [query.kind === 'root' ? root : marker], incompleteSearch: false});
        },
        readMetadata: query => json(query.kind === 'root' ? root : marker),
        readMarker: () => raw,
      };
      return {status: 'qualified', binding, signal: combined};
    },
    dispose() { driveDisposals++; authority.abort(); },
  };
  const observer = {generation: 0, cancel() {}, observe() { tabletCalls++; throw Error('Unexpected tablet access'); }};
  const isolatedBackup = new IsolatedBackupHost({openTabletRead: fixtureBackupReadPort(driveAuth), ...backupOperations});
  const backupComposition = {isolatedBackup, async dispose() {
    const joined = isolatedBackup.dispose();
    driveAuth.dispose();
    const [, result] = await Promise.all([joined, backupDrain]);
    return result;
  }};
  const helper = await startHelper({root: directory, observer, downloads, backupComposition});
  const {close} = helper;
  t.after(async () => {
    if (shutdownFails) await assert.rejects(close(), /shutdown failed/);
    else await close();
    assert.equal(tabletCalls, 0);
    assert.equal(await realpath(directory), directory);
    assert.equal(path.dirname(directory), parent);
    await rm(directory, {recursive: true});
  });
  const page = await fetch(helper.origin + '/preview/');
  const headers = {Origin: helper.origin, Cookie: page.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json'};
  await page.text();
  const send = (value, route = '/manager-isolated-backup', override = {}) => fetch(helper.origin + route, {
    method: 'POST', headers: {...headers, ...override}, body: typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value),
  });
  const result = async value => {
    const response = await send(value);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return parseIsolatedBackupResult(await response.json(), value);
  };
  const settle = async operation => {
    for (let i = 0; i < 100; i++) {
      const value = await result(status(operation));
      if (!['scanning', 'selecting'].includes(value.status)) return value;
    }
    assert.fail('Original operation did not settle');
  };
  return {
    origin: helper.origin, server: helper.server, headers, send, result, settle, reads, captures, authority, close,
    get driveDisposals() { return driveDisposals; },
  };
}

async function navigate(h) {
  await new Promise((resolve, reject) => {
    const request = httpRequest(h.origin + '/preview/', {headers: {'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document'}}, response => {
      response.resume(); response.on('end', resolve);
    });
    request.on('error', reject); request.end();
  });
}

test('actual backup bridge enforces origin/session/closed bytes before admission and stays unqualified by default', async t => {
  const h = await open(t);
  assert.equal((await h.send(scan, undefined, {Origin: 'http://other.invalid'})).status, 403);
  assert.equal((await h.send(scan, undefined, {Cookie: 'wrong'})).status, 403);
  assert.equal((await h.send(scan, undefined, {'Content-Type': 'text/plain'})).status, 403);
  assert.equal((await h.send(scan, '/manager-isolated-backup?qualification=true')).status, 403);
  assert.equal((await fetch(h.origin + '/manager-isolated-backup')).status, 403);
  for (const input of [null, {...scan, authorizationId: 'a'.repeat(64)}, {...scan, path: '/private'},
    '{"version":1,"action":"scan","action":"scan"}', Buffer.from([255])]) {
    assert.equal((await h.send(input)).status, 400);
  }
  assert.equal((await h.send(' '.repeat(513))).status, 413);
  assert.equal(h.captures.length, 0);
  const begun = await h.result(scan);
  assert.equal(begun.status, 'scanning');
  assert.equal((await h.settle(begun.operation)).status, 'unqualified');
  assert.equal(h.captures.length, 1);
});

test('helper close waits for both original restore owners and preserves reduced uncertainty', {timeout: 5000}, async t => {
  for (const outcome of ['clean', 'destination', 'source', 'owner-fails', 'uncertain-owner-fails']) {
    await t.test(outcome, async t => {
      const backup = Promise.withResolvers(), download = Promise.withResolvers();
      const ordinary = Promise.withResolvers(), notebook = Promise.withResolvers();
      const calls = [];
      const shutdownFails = outcome.endsWith('owner-fails');
      t.mock.method(OrdinaryRestoreHost.prototype, 'dispose', function () {
        assert.ok(!calls.includes(this));
        calls.push(this);
        if (calls.length === 1 && outcome === 'uncertain-owner-fails') {
          throw Object.assign(Error('PRIVATE remote path'), {cleanupPending: true});
        }
        return calls.length === 1 ? ordinary.promise : notebook.promise;
      });
      const h = await open(t, {backupDrain: backup.promise, shutdownFails, downloads: {
        active: {promise: download.promise}, dispose() {},
      }});
      let settled = false;
      const first = h.close();
      const completed = first.then(
        result => { settled = true; return {result}; },
        error => { settled = true; return {error}; },
      );
      try {
        assert.equal(h.close(), first);
        await assert.rejects(h.send(scan), TypeError);
        assert.equal(calls.length, 2);
        backup.resolve({cleanupPending: outcome === 'source'});
        download.resolve();
        if (outcome === 'owner-fails') ordinary.reject(Error('PRIVATE remote path'));
        else ordinary.resolve(outcome === 'destination');
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(settled, false);
        notebook.resolve(outcome === 'owner-fails');
        const {result, error} = await completed;
        if (shutdownFails) {
          assert.equal(error.message, 'Manager browser helper shutdown failed');
          assert.equal(error.cleanupPending, true);
        } else assert.deepEqual(result, {cleanupPending: outcome !== 'clean'});
        assert.equal(h.close(), first);
        assert.equal(calls.length, 2);
      } finally {
        backup.resolve();
        download.resolve();
        ordinary.resolve();
        notebook.resolve();
      }
    });
  }
});

test('loopback download is session-bound and old cancellation cannot cross navigation', {timeout: 5000}, async t => {
  const entered = Promise.withResolvers(), retired = Promise.withResolvers();
  t.after(() => retired.resolve());
  let released;
  const h = await open(t, {qualified: true, backupOperations: {
    downloadSelection(operation, reference) { return new Promise(resolve => entered.resolve({operation, reference, resolve})); },
    releaseSelection(operation, reference) { released = [operation, reference]; return retired.promise; },
  }});
  const inspected = await h.settle((await h.result(scan)).operation);
  const selected = await h.settle((await h.result({version: 1, action: 'select', inspection: inspected.operation,
    choice: inspected.backups[0].revisions[0].reference})).operation);
  const request = {version: 1, action: 'download', operation: selected.operation, reference: selected.selection.reference};
  assert.equal((await h.send(request, undefined, {Cookie: 'wrong'})).status, 403);
  assert.equal((await h.send({...request, path: 'private'})).status, 400);
  assert.equal((await h.result(request)).status, 'downloading');
  const pending = await entered.promise;
  const cancelled = h.send(cancel(request.operation));
  try {
    await navigate(h);
    assert.deepEqual(released, [pending.operation, pending.reference]);
    const successor = await h.result(scan);
    pending.resolve({status: 'unavailable', inspection: null, cleanupPending: false});
    retired.resolve();
    assert.equal((await cancelled).status, 409);
    assert.equal((await h.settle(successor.operation)).status, 'observed');
  } finally { pending.resolve(); retired.resolve(); }
});

test('actual backup bridge retains the exact inspection and selection; stale cancel cannot revoke a newer operation', async t => {
  const h = await open(t, {qualified: true});
  const begun = await h.result(scan), observed = await h.settle(begun.operation);
  assert.equal(observed.status, 'observed');
  const choice = observed.backups[0].revisions[0];
  const selectedStart = await h.result({version: 1, action: 'select', inspection: begun.operation, choice: choice.reference});
  assert.equal(selectedStart.status, 'selecting');
  const selected = await h.settle(selectedStart.operation);
  assert.equal(selected.status, 'selected');
  assert.equal(selected.selection.sha256, sha(raw));
  for (const privateValue of ['PrivateRoot', 'PrivateMarker', 'appProperties', 'grant', 'access_token']) {
    assert.equal(JSON.stringify([observed, selected]).includes(privateValue), false);
  }
  await h.result(cancel(begun.operation));
  assert.equal((await h.result(status(selected.operation))).status, 'selected');
  h.authority.abort();
  assert.equal((await h.result(status(selected.operation))).status, 'invalidated');
});

test('actual browser navigation and helper disposal abort original reads without requiring a tablet', async t => {
  const h = await open(t, {qualified: true, delayed: true});
  const first = await h.result(scan);
  assert.equal(h.reads.length, 1);
  await navigate(h);
  assert.equal(h.reads[0].signal.aborted, true);
  assert.equal((await h.result(status(first.operation))).status, 'invalidated');
  const next = await h.result(scan);
  assert.notEqual(next.operation, first.operation);
  assert.equal(h.reads.length, 2);
  await h.result(cancel(first.operation));
  assert.equal(h.reads[1].signal.aborted, false);
  await h.close();
  assert.equal(h.reads[1].signal.aborted, true);
});

test('concurrent helper closes stop admission and await both backup and release disposal once', async t => {
  const download = Promise.withResolvers(), backupDrain = Promise.withResolvers();
  let disposed = 0, settled = false;
  const h = await open(t, {qualified: true, delayed: true, backupDrain: backupDrain.promise, downloads: {
    active: {promise: download.promise},
    dispose() { disposed++; },
  }});
  try {
    assert.equal((await h.result(scan)).status, 'scanning');
    assert.equal(h.reads.length, 1);
    const first = h.close(), second = h.close();
    assert.equal(second, first);
    const completion = first.then(() => { settled = true; });
    await assert.rejects(h.send(scan), TypeError);
    assert.equal(h.server.listening, false);
    assert.equal(h.captures.length, 1);
    assert.equal(h.reads[0].signal.aborted, true);
    assert.equal(h.driveDisposals, 1);
    assert.equal(disposed, 1);
    assert.equal(settled, false);
    download.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    backupDrain.resolve();
    await completion;
    assert.equal(settled, true);
    assert.equal(h.close(), first);
    assert.equal(h.driveDisposals, 1);
    assert.equal(disposed, 1);
  } finally {
    download.resolve();
    backupDrain.resolve();
  }
});

test('a partially received backup request cannot start work after document navigation', async t => {
  const h = await open(t, {qualified: true});
  const admitted = Promise.withResolvers();
  h.server.prependOnceListener('request', request => {
    assert.equal(request.url, '/manager-isolated-backup');
    admitted.resolve();
  });
  let pending;
  const completed = new Promise((resolve, reject) => {
    pending = httpRequest(h.origin + '/manager-isolated-backup', {method: 'POST', headers: h.headers}, response => {
      response.resume(); response.on('end', () => resolve(response.statusCode));
    });
    pending.on('error', reject);
    pending.write('{"version":1,');
  });
  t.after(() => pending.destroy());
  await admitted.promise;
  await navigate(h);
  pending.end('"action":"scan"}');
  assert.equal(await completed, 409);
  assert.equal(h.captures.length, 0);
  const next = await h.result(scan);
  assert.equal((await h.settle(next.operation)).status, 'observed');
  assert.equal(h.captures.length, 1);
});

test('loopback data preview binds the closed frame and existing target before staging',
  {timeout: 10000}, t => checkLoopbackDataPreview(t, 1));
test('loopback notebook preview refuses a legacy handoff and uses the notebook selector',
  {timeout: 10000}, t => checkLoopbackDataPreview(t, 6));
test('loopback replacement preview selects the separate restore for another tablet',
  {timeout: 10000}, t => checkLoopbackDataPreview(t, 6, {replacement: true}));
test('loopback drops a replacement preview if the destination changes during preparation',
  {timeout: 10000}, t => checkLoopbackDataPreview(t, 6, {replacement: true, changedMode: true}));

async function checkLoopbackDataPreview(t, format, {replacement = false, changedMode = false} = {}) {
  const parent = await realpath(os.tmpdir());
  const directory = await mkdtemp(path.join(parent, 'manager-backup-data-preview-'));
  const f = await backupPreferencesFixture(directory, {format, replacement, changedMode});
  let helper;
  t.after(async () => {
    try { await helper?.close(); }
    finally { await f.close(); await removeFixtureDirectory(parent, directory); }
  });
  await writeFile(path.join(directory, 'index.html'), '<main>fixture</main>');
  helper = await startHelper({root: directory, observer: f.observer, backupComposition: f.composition,
    backupRestoreDestination: f.restoreDestination});
  const page = await fetch(helper.origin + '/preview/');
  const headers = {Origin: helper.origin, Cookie: page.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json'};
  await page.text();
  const [operation, reference] = await fixtureSelection(f.composition.isolatedBackup);
  const notebook = format === 6;
  const base = {version: 1, action: 'preview-restore', operation, reference, invocation: randomUUID(), ...identity};
  const q = notebook ? {...base, format} : base;
  const send = body => fetch(helper.origin + '/manager-isolated-backup', {method: 'POST', headers, body: JSON.stringify(body)});
  assert.equal((await send({...q, invocation: '-' })).status, 400);
  assert.equal((await send({...q, path: '/home/root/refused'})).status, 400);
  const wrongFormat = notebook ? base : {...q, format: 6};
  assert.equal((await (await send(wrongFormat)).json()).status, 'invalidated');
  const wrong = {...q, connection_id: '0'.repeat(64)};
  const refusal = await send(wrong);
  assert.equal(refusal.status, 200);
  assert.equal(parseBackupRestoreResult(await refusal.json(), wrong).status, 'invalidated');
  assert.deepEqual(f.snapshot().staged, []);
  assert.deepEqual(f.snapshot().restoreSelectors, []);
  const response = await send(q);
  assert.equal(response.status, 200);
  const ready = parseBackupRestoreResult(await response.json(), q);
  const selector = replacement ? 'prepare-replacement' : notebook ? 'prepare-notebook' : 'prepare';
  assert.deepEqual(f.snapshot().restoreSelectors, [selector]);
  assert.equal(f.snapshot().modeReads, notebook ? 1 : 0);
  if (changedMode) {
    assert.equal(ready.status, 'unavailable');
    assert.equal(ready.preview, null);
    assert.equal(f.snapshot().staged.at(-1), 'release');
    return;
  }
  assert.equal(ready.status, 'ready');
  assert.equal(ready.preview.ordinary_restore.report.operation, selector);
  assert.equal(ready.preview.ordinary_restore.preview.source.complete_media, notebook);
  assert.doesNotMatch(JSON.stringify(ready), /private-backup-restore|source_path_sha256/);
  const cancelled = await send(cancel(operation));
  assert.equal(cancelled.status, 200);
  assert.equal((await cancelled.json()).cleanupPending, false);
  assert.deepEqual(f.snapshot().staged, ['receive', 'check', 'check', 'release']);
}
