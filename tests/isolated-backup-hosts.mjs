import {showPanel,readTabletFor} from './fixtures/navigation.mjs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {lstat, mkdtemp, realpath, rm} from 'node:fs/promises';
import {request as httpRequest} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {chromium, _electron as electron, expect} from '@playwright/test';
import {startHelper} from '../host/browser-helper.mjs';
import {backupPreferencesFixture, identity} from './fixtures/isolated-backup-preferences.mjs';
import {firstConfigurationFixture, tablet as firstConfigurationTablet} from './fixtures/first-configuration.mjs';

// Source-derived synthetic provider frames. The real host, transport and UI
// consume them, but they are not live Drive or producer-emitted evidence.
const backup = 'db766c9e-d346-41fd-aad4-17d754fd50c7';
const device = '3696d8c3-8889-4b67-917d-ea52b54cefe1';
const marker = JSON.stringify({
  isolated_backup_version: 1, data_backup: {bytes: 11, sha256: '1'.repeat(64)},
  portable_configuration: {bytes: 12, sha256: '2'.repeat(64)},
});
const digest = createHash('sha256').update(marker).digest('hex');
const fixture = {backup, device, marker, digest};
const packaged = process.argv.includes('--packaged');

function makeDriveFixture({backup, device, marker, digest}) {
  const json = value => Buffer.from(JSON.stringify(value));
  const file = (id, size, properties) => ({
    id, size: String(size), spaces: ['appDataFolder'], mimeType: 'application/octet-stream', trashed: false,
    appProperties: {backup, buddy_isolated: '1', root: 'PrivateRoot', ...properties},
  });
  const root = file('PrivateRoot', 0, {kind: 'root', device, grant: 'c'.repeat(64)});
  const revision = file('PrivateRevision', Buffer.byteLength(marker), {kind: 'marker', predecessor: root.id, sha256: digest});
  const state = {
    contract_version: 1, status: 'connected', account: {label: 'fixture@example.invalid'},
    checkedAt: new Date(1760000000000).toISOString(), error: null, authorizationId: 'f'.repeat(64), backupReady: false,
  };
  let authority = new AbortController();
  const control = {qualified: false, hold: false, readCount: 0, abortedReads: 0};
  const changeAuthority = () => {
    authority.abort();
    authority = new AbortController();
  };
  return {
    control,
    status: () => state,
    check: () => { changeAuthority(); return state; },
    openBackupRead(signal) {
      if (!control.qualified) return {status: 'unqualified'};
      const captured = AbortSignal.any([signal, authority.signal]);
      return {status: 'qualified', signal: captured, binding: {
        isCurrent: () => !captured.aborted,
        list(query) {
          if (control.hold) {
            control.readCount++;
            return new Promise(resolve => {
              query.signal.addEventListener('abort', () => {
                control.abortedReads++;
                resolve(json({files: [], incompleteSearch: true}));
              }, {once: true});
            });
          }
          return json({files: query.kind === 'root' ? [root] : [revision], incompleteSearch: false});
        },
        readMetadata: query => json(query.kind === 'root' ? root : revision),
        readMarker: () => Buffer.from(marker),
      }};
    },
    dispose: changeAuthority,
  };
}

async function isolate(context, origin) {
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.protocol === 'file:' || url.origin === origin) return route.continue();
    if (url.hostname === 'api.github.com') return route.fulfill({status: 404, headers: {'Access-Control-Allow-Origin': '*'}, body: '{}'});
    return route.abort();
  });
}

async function verify(page, control) {
  await showPanel(page,'drive');
  await expect(page.getByTestId('drive-status')).toContainText('Google Drive connected');
  await showPanel(page,'cloud');
  const status = page.getByTestId('cloud-backup-status');
  const list = page.getByTestId('cloud-backup-list');
  const selection = page.getByTestId('cloud-backup-selection');
  const scan = page.getByRole('button', {name: 'Scan for cloud backups', exact: true});
  await expect(page.getByTestId('tablet-model')).toHaveCount(0);
  await scan.click();
  await expect(status).toContainText('hasn’t verified access');
  await expect(list).toHaveCount(0);

  await control.set('qualified', true);
  await control.set('hold', true);
  await scan.click();
  await expect.poll(() => control.get('readCount')).toBe(1);
  await page.getByRole('button', {name: 'Cancel backup check', exact: true}).click();
  await expect.poll(() => control.get('abortedReads')).toBe(1);
  await expect(list).toHaveCount(0);

  await control.set('hold', false);
  await scan.click();
  await expect(status).toContainText('Choose a backup revision');
  await expect(list).toContainText('Newest in this scan');
  await page.getByRole('button', {name: 'Select revision', exact: true}).click();
  await expect(selection).toContainText(digest);
  const download = page.getByRole('button', {name: 'Download and verify', exact: true});
  await download.click();
  await expect(status).toContainText('Backup download is unavailable on this Manager host');
  await expect(selection).toContainText(digest);
  await expect(download).toHaveCount(0);
  await expect(page.getByTestId('cloud-backup-verification')).toHaveCount(0);
  await expect(page.getByRole('button', {name: 'Review backup preferences', exact: true})).toHaveCount(0);
  await expect(page.getByRole('button', {name: 'Preview backup data restore', exact: true})).toHaveCount(0);
  assert.doesNotMatch(await list.textContent(), /PrivateRoot|PrivateRevision|authorizationId|appProperties/);

  await showPanel(page,'drive');
  await page.getByRole('button', {name: 'Check connection', exact: true}).click();
  await showPanel(page,'cloud');
  await expect(selection).toHaveCount(0);
  await expect(list).toHaveCount(0);
  await expect(scan).toBeEnabled();

  await scan.click();
  await expect(list).toBeVisible();
  await page.evaluate(() => globalThis.dispatchEvent(new Event('pagehide')));
  await expect(list).toHaveCount(0);
  await expect(selection).toHaveCount(0);
}

async function beginHeldCloudScan(page, control, expectedReads) {
  await showPanel(page,'cloud');
  await control.set('hold', true);
  await page.getByRole('button', {name: 'Scan for cloud backups', exact: true}).click();
  await expect.poll(() => control.get('readCount')).toBe(expectedReads);
}

async function verifyElectronReload(page, control) {
  const request = value => page.evaluate(value => globalThis.managerHost.isolatedBackup(value), value);
  const status = operation => request({version: 1, action: 'status', operation});
  const reload = async () => {
    await page.reload();
    await showPanel(page,'drive');
    await expect(page.getByTestId('drive-status')).toContainText('Google Drive connected');
  };
  const priorReads = await control.get('readCount'), priorAborts = await control.get('abortedReads');
  await control.set('hold', true);
  const pending = await request({version: 1, action: 'scan'});
  await expect.poll(() => control.get('readCount')).toBe(priorReads + 1);
  await reload();
  await expect.poll(() => control.get('abortedReads')).toBe(priorAborts + 1);
  assert.equal((await status(pending.operation)).status, 'invalidated');

  await control.set('hold', false);
  const scan = await request({version: 1, action: 'scan'});
  await expect.poll(async () => (await status(scan.operation)).status).toBe('observed');
  const observed = await status(scan.operation);
  const selection = await request({version: 1, action: 'select', inspection: scan.operation,
    choice: observed.backups[0].revisions[0].reference});
  await expect.poll(async () => (await status(selection.operation)).status).toBe('selected');
  await reload();
  assert.equal((await status(selection.operation)).status, 'invalidated');
}

async function installSyntheticDrive(app) {
  await app.evaluate(({app}, {source, fixture}) => {
    const require = process.mainModule.require.bind(process.mainModule);
    const path = require('node:path');
    const root = path.join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'host');
    const {DriveAuth} = require(path.join(root, 'drive-auth.mjs'));
    // Fixture code runs only in the Playwright-controlled main process.
    const drive = Function('fixture', 'return (' + source + ')(fixture);')(fixture);
    for (const method of ['status', 'check', 'openBackupRead', 'dispose']) DriveAuth.prototype[method] = drive[method];
    globalThis.isolatedBackupUiFixture = drive.control;
  }, {source: makeDriveFixture.toString(), fixture});
  return {
    get: key => app.evaluate((_electron, key) => globalThis.isolatedBackupUiFixture[key], key),
    set: (key, value) => app.evaluate((_electron, {key, value}) => { globalThis.isolatedBackupUiFixture[key] = value; }, {key, value}),
  };
}

async function verifyQuitWaitsForRestore(app) {
  // Playwright disposes its process lookup when the application closes.
  const child = app.process();
  await app.evaluate(({app}) => {
    const require = process.mainModule.require.bind(process.mainModule);
    const path = require('node:path');
    const host = path.join(process.resourcesPath, 'host');
    const {OrdinaryRestoreHost} = require(path.join(host, 'ordinary-restore.mjs'));
    const dispose = OrdinaryRestoreHost.prototype.dispose;
    const owners = new Set();
    let release;
    const retirement = new Promise(resolve => { release = resolve; });
    const state = {calls: 0, retired: 0, willQuit: false};
    OrdinaryRestoreHost.prototype.dispose = function () {
      state.calls++;
      owners.add(this);
      return dispose.call(this).then(result => {
        state.retired++;
        return retirement.then(() => result);
      });
    };
    app.once('will-quit', () => { state.willQuit = true; });
    globalThis.isolatedBackupQuitFixture = {
      snapshot: () => ({...state, owners: owners.size}),
      release,
    };
  });
  try {
    await app.evaluate(({app}) => {
      app.quit();
      app.quit();
    });
    await expect.poll(() => app.evaluate(() => globalThis.isolatedBackupQuitFixture.snapshot()))
      .toEqual({calls: 2, retired: 2, willQuit: false, owners: 2});
  } finally {
    await Promise.all([
      app.waitForEvent('close', {timeout: 10000}),
      expect.poll(() => child.exitCode, {timeout: 10000}).toBe(0),
      app.evaluate(() => { setImmediate(globalThis.isolatedBackupQuitFixture.release); }),
    ]);
  }
}

function helperStatus(url, headers) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, {method: 'POST', headers, timeout: 3000}, response => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
      response.once('error', reject);
    });
    request.once('error', reject);
    request.once('timeout', () => request.destroy(Error('Helper probe timed out')));
    request.end(JSON.stringify({version: 1, action: 'scan'}));
  });
}

async function packagedPreviewRefusal(page, app) {
  await app.evaluate(() => {
    const require = process.mainModule.require.bind(process.mainModule);
    const path = require('node:path');
    const {WiredObserver} = require(path.join(process.resourcesPath, 'host', 'observer.mjs'));
    globalThis.fixturePreviewCalls = 0;
    WiredObserver.prototype.run = async function (action) {
      if (['portable-configuration', 'ordinary-restore'].includes(action)) globalThis.fixturePreviewCalls++;
      throw Error('Unexpected wired command in packaged refusal fixture');
    };
    WiredObserver.prototype.runIsolatedStage = async function () {
      globalThis.fixturePreviewCalls++;
      throw Error('Unexpected staging in packaged refusal fixture');
    };
  });
  for (const action of ['preview-preferences', 'preview-restore']) {
    const ids = {operation: 'a'.repeat(64), reference: 'b'.repeat(64),
      ...(action === 'preview-restore' ? {invocation: '203744f0-53cc-4076-85a8-066d0e2d4d85'} : {})};
    const result = await page.evaluate(async request => {
      if (globalThis.managerHost) return globalThis.managerHost.isolatedBackup(request);
      const response = await fetch('/manager-isolated-backup', {method: 'POST',
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify(request)});
      if (!response.ok) throw Error('Packaged preview refusal returned no frame');
      return response.json();
    }, {version: 1, action, ...ids, ...identity});
    assert.deepEqual(result, {version: 1, ...ids,
      status: 'unavailable', retryable: false, preview: null, cleanupPending: false});
  }
  assert.equal(await app.evaluate(() => globalThis.fixturePreviewCalls), 0);
}

async function verifyPreferences(page, control) {
  await showPanel(page,'drive');
  const button = name => page.getByRole('button', {name, exact: true});
  const confirm = button('Confirm preferences import');
  const review = button('Review backup preferences');
  await expect(page.getByTestId('drive-status')).toContainText('Google Drive connected');
  async function downloadRevision() {
    await button('Scan for cloud backups').click();
    await expect(review).toHaveCount(0);
    await button('Select revision').click();
    await expect(review).toHaveCount(0);
    await button('Download and verify').click();
    await expect(page.getByTestId('cloud-backup-verification')).toBeVisible();
  }
  await showPanel(page,'cloud');
  await downloadRevision();
  await expect(page.getByTestId('cloud-backup-status')).toContainText('Some media was omitted');
  await expect(page.getByText('Connect your tablet by USB to restore data or apply saved preferences.')).toBeVisible();
  await expect(review).toBeDisabled();
  await expect(button('Preview backup data restore')).toBeDisabled();
  const offline = await control.snapshot();
  assert.deepEqual(offline.selectors, []);
  assert.deepEqual(offline.staged, []);
  const selection = page.getByTestId('cloud-backup-selection');
  const marker = await selection.innerText();
  await button('Read tablet state').click();
  await expect(review).toBeEnabled();
  await expect(selection).toHaveText(marker);
  await review.click();

  async function selectDownloaded() {
    await readTabletFor(page,'cloud');
    await downloadRevision();
    await expect(review).toBeEnabled();
    await review.click();
  }

  await expect(page.getByTestId('portable-preview')).toBeVisible();
  await expect(page.getByText('Source is the selected cloud backup.', {exact: true})).toBeVisible();
  assert.deepEqual((await control.snapshot()).selectors, ['inspect', 'prepare']);
  assert.equal((await control.snapshot()).releases, 1);
  await confirm.click();
  await expect(page.getByTestId('portable-status')).toContainText('Saved file verified');
  const applied = await control.snapshot();
  assert.deepEqual(applied.selectors, ['inspect', 'prepare', 'apply']);
  assert.equal(JSON.parse(Buffer.from(applied.lastApply, 'base64')).intent.operation, applied.prepareOperation);

  await control.setNoChange(true);
  await selectDownloaded();
  await expect(page.getByTestId('portable-status')).toContainText('no saved changes');
  await expect(confirm).toHaveCount(0);
  await expect(review).toHaveCount(0);
  assert.deepEqual((await control.snapshot()).selectors, ['inspect', 'prepare', 'apply', 'inspect', 'prepare']);
  assert.equal((await control.snapshot()).releases, 2);
}

async function verifyRestore(page, snapshot, setup, format = 1, replacement = false) {
  const button = name => page.getByRole('button', {name, exact: true});
  const notebook = format === 6;
  const prefix = notebook ? 'notebook-restore' : 'ordinary-restore';
  const suffix = replacement ? '-replacement' : notebook ? '-notebook' : '';
  const selectors = ops => ops.map(op => op + suffix);
  await readTabletFor(page,setup ? 'setup' : 'cloud');
  if (setup) {
    await button('Review first configuration').click();
    await expect(button('Save default configuration')).toBeEnabled();
  }
  const selectDownloaded = async () => {
    await showPanel(page,'cloud');
    await button('Scan for cloud backups').click();
    await button('Select revision').click();
    await button('Download and verify').click();
  };
  await selectDownloaded();
  const preview = button('Preview backup data restore');
  if (setup) {
    await expect(preview).toBeDisabled();
    assert.deepEqual((await snapshot()).staged, []);
    await showPanel(page,'setup');
    await button('Save default configuration').click();
    await expect(page.getByTestId('first-configuration-status')).toContainText('created and verified');
    assert.deepEqual(setup.state.calls.map(call => call.request.selector), ['check-initial', 'create-initial']);
    // Leaving Cloud backups clears its private selection; explicitly select and verify a fresh download.
    await selectDownloaded();
  }
  await expect(preview).toBeEnabled();
  const releasesBeforePreview = (await snapshot()).releases;
  await preview.click();
  const confirm = button(notebook ? 'Confirm notebook restore' : 'Confirm restore');
  await expect(confirm).toBeEnabled();
  if (replacement) {
    await expect(page.getByTestId(prefix + '-status')).toContainText('connected replacement tablet');
    await expect(page.locator('section[aria-labelledby="notebook-restore-title"]')).toContainText('The replacement must have empty, initialized Buddy storage.');
  }
  await expect(page.getByTestId(prefix + '-preview')).toContainText(notebook ? 'Archive media: complete' : 'some media is not included');
  await expect(page.getByTestId(prefix + '-preview')).toContainText('Saved settings included: no');
  await expect(page.locator('#' + prefix + '-source')).toHaveValue('');
  const prepared = await snapshot();
  assert.deepEqual(prepared.restoreSelectors, selectors(['prepare']));
  assert.deepEqual(prepared.staged, ['receive', 'check', 'check']);
  assert.equal(prepared.releases, releasesBeforePreview + 1);
  assert.doesNotMatch(await page.locator('body').innerText(), /private-backup-restore/);
  await confirm.click();
  await expect(page.getByTestId(prefix + '-original')).toBeVisible();
  await button(notebook ? 'Check this notebook restore' : 'Check this restore').click();
  await expect(page.getByTestId(prefix + '-inspection')).toBeVisible();
  const checked = await snapshot();
  assert.equal(checked.modeReads, notebook ? 1 : 0);
  assert.deepEqual(checked.restoreSelectors, selectors(['prepare', 'apply', 'status']));
  assert.deepEqual(checked.staged, ['receive', 'check', 'check', 'check', 'release']);
  assert.equal(checked.restoreStatus, checked.restoreApply);
}

async function verifySourcePreferences(profile, env, format = 1) {
  const fixture = await backupPreferencesFixture(profile, {format});
  const setup = format === 1 ? firstConfigurationFixture(fixture.observer) : undefined;
  try {
    const helper = await startHelper({root: path.resolve('dist/manager/browser'),
      backupComposition: fixture.composition, observer: fixture.observer, backupRestoreDestination: fixture.restoreDestination});
    try {
      const browser = await chromium.launch();
      try {
        const context = await browser.newContext();
        await isolate(context, helper.origin);
        const page = await context.newPage();
        await page.goto(helper.origin + '/preview/');
        if (format === 1) await verifyPreferences(page, {snapshot: fixture.snapshot,
          setNoChange: value => { fixture.target.f.portableState.noop = value; }});
        await verifyRestore(page, fixture.snapshot, setup, format);
      } finally { await browser.close(); }
    } finally { await helper.close(); }
  } finally { await fixture.close(); }

  const app = await electron.launch({
    args: [path.resolve('tests/fixtures/isolated-backup-preferences-electron.cjs'),
      ...(process.platform === 'linux' ? ['--disable-gpu'] : [])], env: {...env, MANAGER_TEST_BACKUP_FORMAT: String(format)},
  });
  try {
    const page = await app.firstWindow();
    await isolate(app.context());
    assert.equal(await page.evaluate(async target => {
      try {
        await globalThis.managerHost.isolatedBackup({version: 1, action: 'preview-preferences',
          operation: 'a'.repeat(64), reference: 'b'.repeat(64), ...target});
        return false;
      } catch { return true; }
    }, identity), true);
    await app.evaluate(() => globalThis.backupPreferencesFixture.load());
    if (format === 1) await verifyPreferences(page, {snapshot: () => app.evaluate(() => globalThis.backupPreferencesFixture.snapshot()),
      setNoChange: value => app.evaluate((_electron, value) => globalThis.backupPreferencesFixture.setNoChange(value), value)});
    await verifyRestore(page, () => app.evaluate(() => globalThis.backupPreferencesFixture.snapshot()), undefined, format, format === 6);
  } finally { await app.close(); }
}

async function verifyPackagedBrowser(executablePath, env) {
  const app = await electron.launch({
    executablePath, args: ['--browser-helper', ...(process.platform === 'linux' ? ['--disable-gpu'] : [])], env,
  });
  let origin;
  try {
    await expect.poll(() => app.evaluate(() => globalThis.managerBrowserHelperOrigin ?? '')).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    origin = await app.evaluate(() => globalThis.managerBrowserHelperOrigin);
    assert.equal(await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().length), 0);
    await app.evaluate((_electron, tablet) => {
      const require = process.mainModule.require.bind(process.mainModule);
      const path = require('node:path');
      const {WiredObserver} = require(path.join(process.resourcesPath, 'host', 'observer.mjs'));
      globalThis.fixtureFirstConfigurationCalls = 0;
      WiredObserver.prototype.observe = async function () {
        this.lastObservation = structuredClone(tablet);
        return {contract_version: 1, status: 'observed', observation: this.lastObservation};
      };
      WiredObserver.prototype.runFirstConfiguration = async function () {
        globalThis.fixtureFirstConfigurationCalls++;
        throw Error('Unexpected first configuration selector in packaged browser fixture');
      };
    }, firstConfigurationTablet);
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({viewport: {width: 390, height: 980}});
      await isolate(context, origin);
      const page = await context.newPage();
      const response = await page.goto(origin + '/preview/');
      assert.equal(response.status(), 200);
      // Angular rendered from the packaged ASAR, with no protected host configuration.
      await showPanel(page,'drive');
      await expect(page.getByTestId('drive-status')).toContainText('Google Drive');
      await expect(page.getByTestId('tablet-model')).toHaveCount(0);
      assert.equal(await page.evaluate(() => typeof globalThis.managerHost), 'undefined');
      const cookie = (await context.cookies(origin)).find(item => item.name === 'manager_session');
      assert.ok(cookie?.httpOnly && cookie.sameSite === 'Strict');
      const endpoint = origin + '/manager-isolated-backup';
      const headers = {Origin: origin, Cookie: 'manager_session=' + cookie.value, 'Content-Type': 'application/json'};
      assert.equal(await helperStatus(endpoint, {...headers, Host: 'invalid.example'}), 403);
      assert.equal(await helperStatus(endpoint, {...headers, Origin: 'http://127.0.0.1:1'}), 403);
      assert.equal(await helperStatus(endpoint, {...headers, Cookie: 'manager_session=invalid'}), 403);
      const pending = await page.evaluate(async () => {
        const response = await fetch('/manager-isolated-backup', {method: 'POST',
          headers: {'Content-Type': 'application/json'}, body: JSON.stringify({version: 1, action: 'scan'})});
        return response.json();
      });
      assert.equal(pending.status, 'scanning');
      await expect.poll(() => page.evaluate(async operation => {
        const response = await fetch('/manager-isolated-backup', {method: 'POST',
          headers: {'Content-Type': 'application/json'}, body: JSON.stringify({version: 1, action: 'status', operation})});
        return (await response.json()).status;
      }, pending.operation)).toBe('unavailable');
      const control = await installSyntheticDrive(app);
      await page.reload();
      await verify(page, control);
      await packagedPreviewRefusal(page, app);

      const button = name => page.getByRole('button', {name, exact: true});
      await readTabletFor(page,'tablet');
      await expect(page.getByTestId('tablet-model')).toHaveText(firstConfigurationTablet.model);
      await showPanel(page,'setup');
      const review = button('Review first configuration');
      await expect(review).toBeEnabled();
      const [reviewResponse] = await Promise.all([
        page.waitForResponse(response => {
          const request = response.request();
          return response.url() === origin + '/manager-first-configuration' &&
            request.method() === 'POST' && request.postDataJSON()?.action === 'review';
        }),
        review.click(),
      ]);
      assert.equal(reviewResponse.status(), 200);
      const {connection_id, boot_id} = firstConfigurationTablet;
      const request = reviewResponse.request().postDataJSON();
      assert.deepEqual(request, {action: 'review', connection_id, boot_id, invocation: request.invocation});
      assert.deepEqual(await reviewResponse.json(), {
        version: 1, state: 'unavailable', invocation: request.invocation, reference: null, current: null, retained: [],
      });
      await expect(page.getByTestId('first-configuration-status')).toHaveText(
        'First configuration requires a qualified Buddy installation and quiescent wired tablet.');
      await expect(button('Save default configuration')).toHaveCount(0);
      await showPanel(page,'tablet');
      await button('Disconnect').click();
      await expect(page.getByTestId('tablet-model')).toHaveCount(0);
      assert.equal(await app.evaluate(() => globalThis.fixtureFirstConfigurationCalls), 0);

      assert.equal(await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().length), 0);
      await beginHeldCloudScan(page, control, 2);
    } finally { await browser.close(); }
    await verifyQuitWaitsForRestore(app);
  } finally { await app.close(); }
  await assert.rejects(helperStatus(origin + '/manager-isolated-backup', {}), {code: 'ECONNREFUSED'});
  console.log('Packaged browser helper served the ASAR UI over loopback and stopped on quit');
}

async function verifySourceBrowser() {
  const drive = makeDriveFixture(fixture);
  let tabletObservations = 0;
  const observer = {
    generation: 0,
    cancel() {},
    observe() {
      tabletObservations++;
      throw Error('Unexpected tablet observation in cloud backup fixture');
    },
  };
  const helper = await startHelper({root: path.resolve('dist/manager/browser'), driveAuth: drive, observer});
  try {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({viewport: {width: 390, height: 980}});
      await isolate(context, helper.origin);
      const page = await context.newPage();
      await page.goto(helper.origin + '/preview/');
      const control = {get: key => drive.control[key], set: (key, value) => { drive.control[key] = value; }};
      await verify(page, control);
      // Exercise the packaged helper's final transition from Tablet back to Cloud
      // backups without relying on that destination having stayed mounted.
      await showPanel(page,'tablet');
      await beginHeldCloudScan(page, control, drive.control.readCount + 1);
    } finally { await browser.close(); }
  } finally { await helper.close(); }
  assert.equal(tabletObservations, 0);
  console.log('Browser disconnected backup scan, cancel, selection and lifecycle passed with synthetic provider frames');
}

if (!packaged) await verifySourceBrowser();

const profileParent = await realpath(os.tmpdir());
const profile = await mkdtemp(path.join(profileParent, 'manager-isolated-backup-ui-'));
const originalProfile = await lstat(profile, {bigint: true});
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('MANAGER_')));
Object.assign(env, {MANAGER_TEST: '1', MANAGER_TEST_DEFER_LOAD: '1', MANAGER_TEST_PROFILE: profile,
  MANAGER_DRIVE_AUTH_ROOT: path.join(profile, 'unused')});
const executablePath = packaged ? path.resolve('out/packages', 'ReMarkableBuddiesManager-' + process.platform + '-x64',
  process.platform === 'win32' ? 'ReMarkableBuddiesManager.exe' : 'ReMarkableBuddiesManager') : undefined;
try {
  if (packaged) await verifyPackagedBrowser(executablePath, env);
  else {
    await verifySourcePreferences(profile, env);
    await verifySourcePreferences(profile, env, 6);
  }
  const app = await electron.launch({
    executablePath,
    args: [...(packaged ? [] : ['.']), ...(process.platform === 'linux' ? ['--disable-gpu'] : [])],
    env,
  });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await isolate(app.context());
    const control = await installSyntheticDrive(app);
    await app.evaluate(async ({app, BrowserWindow}) => {
      const main = BrowserWindow.getAllWindows()[0];
      await main.loadFile(app.getAppPath() + '/dist/manager/browser/index.html');
      main.show();
    });
    await verify(page, control);
    await verifyElectronReload(page, control);
    if (packaged) {
      await packagedPreviewRefusal(page, app);
      await verifyQuitWaitsForRestore(app);
    }
  } finally { await app.close(); }
} finally {
  const canonicalProfile = await realpath(profile);
  const currentProfile = await lstat(profile, {bigint: true});
  assert.ok(path.isAbsolute(canonicalProfile) && canonicalProfile === profile &&
    path.dirname(canonicalProfile) === profileParent && currentProfile.isDirectory() &&
    !currentProfile.isSymbolicLink() && currentProfile.dev === originalProfile.dev &&
    currentProfile.ino === originalProfile.ino, 'Temporary Electron profile changed before teardown');
  await rm(canonicalProfile, {recursive: true});
}
console.log('Electron disconnected backup scan, cancel, selection and lifecycle passed with synthetic provider frames');
