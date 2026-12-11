import {disconnectFor, showPanel, readTabletFor} from './fixtures/navigation.mjs';
import assert from 'node:assert/strict';
import {lstat, mkdtemp, readdir, realpath, rm} from 'node:fs/promises';
import {request as httpRequest} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {chromium, _electron as electron, expect} from '@playwright/test';
import {identity} from './fixtures/isolated-backup-preferences.mjs';
import {source as localArchive} from './fixtures/notebook-restore.mjs';
import receipt from './fixtures/isolated-backup-actual/receipt.json' with {type: 'json'};
import {tablet as firstConfigurationTablet} from './fixtures/first-configuration.mjs';

// Source-derived synthetic provider frames. The real host, transport and UI
// consume them, but they are not live Drive or producer-emitted evidence.
const packaged = process.argv.includes('--packaged');

async function verifyTabletCatalogue(page, app) {
  const hasOracle = await app.evaluate(({app}, fixtures) => {
    const require = process.mainModule.require.bind(process.mainModule);
    const path = require('node:path');
    const host = path.join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'host');
    const {WiredObserver} = require(path.join(host, 'observer.mjs'));
    const fixture = require(fixtures.backup).backupReadFixture(2, 'complete');
    const preferences = require(fixtures.preferences).hostFixture();
    const {notebookFixture, replacementNotebookReport} = require(fixtures.restore);
    const restore = notebookFixture({report: replacementNotebookReport});
    globalThis.localReplacementFixture = restore;
    globalThis.tabletBackupFixture = fixture;
    globalThis.tabletBackupPreferences = preferences;
    WiredObserver.prototype.observe = fixture.observer.observe;
    WiredObserver.prototype.run = async function (action, request) {
      if (action === 'ordinary-restore') {
        restore.observer.lastObservation = this.lastObservation;
        return restore.observer.run(action, request);
      }
      if (action !== 'portable-configuration') return fixture.observer.run(action, request);
      const output = await preferences.f.observer.run(action, request);
      return {...output, observation: this.lastObservation};
    };
    WiredObserver.prototype.streamIsolatedBackup = fixture.observer.streamIsolatedBackup;
    const filename = process.platform === 'win32' ? 'reader-buddy.exe' : 'reader-buddy';
    return app.isPackaged && require('node:fs').existsSync(path.join(host, 'buddy-oracle', filename));
  }, {backup: path.resolve('tests/fixtures/tablet-backup-read.mjs'),
    preferences: path.resolve('tests/fixtures/portable-configuration.mjs'),
    restore: path.resolve('tests/fixtures/notebook-restore.mjs')});

  await readTabletFor(page, 'cloud');
  const button = name => page.getByRole('button', {name, exact: true});
  const scan = button('Scan for cloud backups');
  const status = page.getByTestId('cloud-backup-status');
  const scenarios = [
    ['old', 'This version of Buddy cannot provide the requested cloud backup information.'],
    ['unqualified', 'Cloud backup browsing is unavailable with this tablet’s current Drive setup.'],
    ['authorization-required', 'Buddy needs valid Google Drive authorization. Check the tablet’s Google Drive connection.'],
    ['available', 'Choose a backup revision.'],
  ];
  for (const [scenario, message] of scenarios) {
    await app.evaluate((_electron, value) => globalThis.tabletBackupFixture.setScenario(value), scenario);
    await scan.click();
    await expect(status).toHaveText(message);
    if (scenario !== 'available') await expect(page.getByTestId('cloud-backup-list')).toHaveCount(0);
  }
  const revisions = page.getByTestId('cloud-backup-list');
  await expect(revisions.getByText('Newest in this scan')).toBeVisible();
  await expect(button('Select revision')).toHaveCount(2);
  await button('Select revision').last().click();
  const markerHash = receipt.cases.complete.files['isolated-backup.json'].sha256;
  const selected = page.getByTestId('cloud-backup-selection');
  await expect(selected).toContainText(markerHash);
  const requests = await app.evaluate(() => globalThis.tabletBackupFixture.requests.map(row => row.action));
  assert.deepEqual(requests, ['list', 'list', 'list', 'list', 'select']);

  const stageRoot = path.join(await app.evaluate(({app}) => app.getPath('userData')), 'backup-staging');
  const members = () => readdir(stageRoot).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const download = button('Download and verify');
  await expect(download).toBeEnabled();
  if (hasOracle) {
    await app.evaluate(() => globalThis.tabletBackupFixture.setScenario('transfer-trailing'));
    await download.click();
    await expect(status).toHaveText('The downloaded backup did not match the selected revision.');
    await expect(page.getByTestId('cloud-backup-verification')).toHaveCount(0);
    await expect.poll(members).toEqual([]);
    await app.evaluate(() => globalThis.tabletBackupFixture.setScenario('available'));
    await scan.click();
    await expect(status).toHaveText('Choose a backup revision.');
    await button('Select revision').last().click();
    await expect(selected).toContainText(markerHash);
    await download.click();
    await expect(status).toHaveText('Backup verified. All expected Buddy media is present.');
    await expect(page.getByTestId('cloud-backup-verification')).toHaveText('1 archive manifests and 2 stored objects verified.');
    await expect.poll(members).toHaveLength(1);
    await expect(button('Preview backup data restore')).toHaveCount(0);
    await button('Review backup preferences').click();
    await expect(page.getByTestId('nav-settings-preferences')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByText('Source is the selected cloud backup.')).toBeVisible();
    await expect.poll(() => app.evaluate(() => globalThis.tabletBackupPreferences.snapshot().selectors)).toEqual(['inspect', 'prepare']);
    await expect.poll(members).toEqual([]);
    await expect.poll(() => app.evaluate(() => globalThis.tabletBackupFixture.downloads.length)).toBe(2);
    console.log('Verified one exact cloud package with the installed oracle and retired staging after explicit preferences preview');
  } else {
    await download.click();
    await expect(status).toHaveText('Backup download is unavailable on this Manager host.');
    assert.equal(await app.evaluate(() => globalThis.tabletBackupFixture.downloads.length), 0);
  }
  await showPanel(page, 'cloud');
  await expect(selected).toHaveCount(hasOracle ? 0 : 1);
  await app.evaluate(() => globalThis.tabletBackupFixture.setScenario('local'));
  await scan.click();
  await expect(status).toHaveText('This version of Buddy cannot provide the requested cloud backup information.');
  await expect(revisions).toHaveCount(0);

  await button('Restore an archive already on this tablet').click();
  await expect(page.getByTestId('nav-backup-archives')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('#archive-task')).toHaveValue('restore');
  await expect(page.locator('#archive-family')).toHaveValue('notebook');
  const field = page.getByLabel('Archive path on this tablet', {exact: true});
  await field.fill(localArchive);
  await button('Preview notebook restore').click();
  const restoreStatus = page.getByTestId('notebook-restore-status');
  await expect(restoreStatus).toContainText('connected replacement tablet');
  await expect(field).toHaveValue('');
  const summary = page.getByTestId('notebook-restore-preview');
  await expect(summary).toContainText('The tablet keeps its own identity and the imported history keeps its authors.');
  await expect(summary).not.toContainText('without replacing current records');
  const selectors = () => app.evaluate(() => globalThis.localReplacementFixture.calls.map(row => row.selector));
  assert.deepEqual(await selectors(), ['prepare-notebook', 'prepare-replacement']);

  await button('Confirm notebook restore').click();
  await expect(restoreStatus).toContainText('restore result is unconfirmed');
  await app.evaluate(() => { globalThis.localReplacementFixture.state.status = 'desired-generation-observed'; });
  await button('Check this notebook restore').click();
  await expect(restoreStatus).toContainText('expected data is on the tablet now');
  assert.deepEqual(await selectors(), ['prepare-notebook', 'prepare-replacement', 'apply-replacement', 'status-replacement']);
  assert.equal(await app.evaluate(() => {
    const calls = globalThis.localReplacementFixture.calls;
    return calls[2].input === calls[3].input;
  }), true);
  console.log('Existing notebook restore preview, Confirm and Status used the original version-3 intent');
  await disconnectFor(page, 'cloud');
  await expect(scan).toHaveCount(0);
  await expect(revisions).toHaveCount(0);
  if (hasOracle) await verifyReplacementRecovery(page, app, members);
  if (packaged) await verifyRecoveryAuthorization(page, app);
}

async function verifyReplacementRecovery(page, app, members) {
  const catalogue = await app.evaluate(({app}, fixturePath) => {
    const require = process.mainModule.require.bind(process.mainModule);
    const path = require('node:path');
    const host = path.join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'host');
    const {WiredObserver} = require(path.join(host, 'observer.mjs'));
    const {backupReadFixture, replacementRestorePeer} = require(fixturePath);
    const fixture = backupReadFixture(2, 'replacement');
    const peer = replacementRestorePeer(fixture);
    globalThis.cloudReplacementFixture = fixture;
    globalThis.cloudReplacementPeer = peer;
    WiredObserver.prototype.observe = fixture.observer.observe;
    WiredObserver.prototype.run = function (action, request) {
      return action === 'ordinary-restore' ? peer.runRestore.call(this, request) : fixture.observer.run(action, request);
    };
    WiredObserver.prototype.streamIsolatedBackup = fixture.observer.streamIsolatedBackup;
    WiredObserver.prototype.runIsolatedStage = peer.runIsolatedStage;
    return {marker: fixture.selectedHash, backups: fixture.recoverySources.map(row => row.backup)};
  }, path.resolve('tests/fixtures/tablet-backup-read.mjs'));

  await readTabletFor(page, 'cloud');
  const button = name => page.getByRole('button', {name, exact: true});
  const status = page.getByTestId('cloud-backup-status');
  async function selectPreviousBackup() {
    await button('Scan for cloud backups').click();
    await expect(status).toHaveText('Choose a previous tablet backup.');
    await expect(button('Browse revisions')).toHaveCount(2);
    const source = page.getByTestId('cloud-backup-list').locator('li').filter({hasText: catalogue.backups[1]});
    await source.getByRole('button', {name: 'Browse revisions'}).click();
    await expect(status).toHaveText('Choose a backup revision.');
    await expect(page.getByTestId('cloud-backup-list')).not.toContainText(catalogue.backups[0]);
    await button('Select revision').last().click();
    await expect(page.getByTestId('cloud-backup-selection')).toContainText(catalogue.marker);
  }
  const snapshot = () => app.evaluate(() => globalThis.cloudReplacementPeer.snapshot());
  await app.evaluate(() => globalThis.cloudReplacementFixture.setScenario('transfer-mismatched'));
  await selectPreviousBackup();
  await button('Download and verify').click();
  await expect(status).toHaveText('The downloaded backup did not match the selected revision.');
  await expect(button('Preview backup data restore')).toHaveCount(0);
  assert.deepEqual(await snapshot(), {stages: [], restores: [], staged: false});
  await expect.poll(members).toEqual([]);

  await app.evaluate(() => globalThis.cloudReplacementFixture.setScenario('available'));
  await selectPreviousBackup();
  await button('Download and verify').click();
  await expect(status).toHaveText('Backup verified. All expected Buddy media is present.');
  await expect.poll(members).toHaveLength(1);
  assert.deepEqual(await snapshot(), {stages: [], restores: [], staged: false});
  await button('Preview backup data restore').click();
  await expect(page.getByTestId('nav-backup-archives')).toHaveAttribute('aria-current', 'page');
  const restoreStatus = page.getByTestId('notebook-restore-status');
  await expect(restoreStatus).toContainText('connected replacement tablet');
  const summary = page.getByTestId('notebook-restore-preview');
  await expect(summary).toContainText('The tablet keeps its own identity and the imported history keeps its authors.');
  await expect(summary).not.toContainText('without replacing current records');
  assert.deepEqual((await snapshot()).restores.map(row => row.selector), ['prepare-replacement']);
  await expect.poll(members).toEqual([]);

  await button('Confirm notebook restore').click();
  await expect(restoreStatus).toContainText('restore result is unconfirmed');
  await app.evaluate(() => { globalThis.cloudReplacementPeer.state.status = 'desired-generation-observed'; });
  await button('Check this notebook restore').click();
  await expect(restoreStatus).toContainText('expected data is on the tablet now');
  const {restores, stages, staged} = await snapshot();
  assert.deepEqual(restores.map(row => row.selector), ['prepare-replacement', 'apply-replacement', 'status-replacement']);
  assert.deepEqual(restores[1].input, restores[2].input);
  assert.equal(stages.filter(selector => selector === 'receive-isolated-stage').length, 1);
  assert.equal(stages.at(-1), 'release-isolated-stage');
  assert.equal(staged, false);
  await disconnectFor(page, 'cloud');
  await expect(button('Scan for cloud backups')).toHaveCount(0);
  console.log('Restored the exact selected historical package via explicit version-3 Preview, Confirm and Status');
}

async function verifyRecoveryAuthorization(page, app) {
  await app.evaluate((_electron, fixturePath) => {
    const require = process.mainModule.require.bind(process.mainModule);
    const path = require('node:path');
    const {WiredObserver} = require(path.join(process.resourcesPath, 'host', 'observer.mjs'));
    const fixture = require(fixturePath).recoveryAuthorizationFixture();
    globalThis.recoveryDriveFixture = fixture;
    WiredObserver.prototype.observe = fixture.observer.observe;
    WiredObserver.prototype.run = fixture.observer.run;
  }, path.resolve('tests/fixtures/tablet-backup-read.mjs'));

  const button = name => page.getByRole('button', {name, exact: true});
  const status = page.getByTestId('cloud-backup-status');
  const verify = button('Verify tablet’s Drive connection');
  const scan = button('Scan for cloud backups');
  const snapshot = () => app.evaluate(() => {
    const fixture = globalThis.recoveryDriveFixture;
    return {scans: fixture.scans(), checks: fixture.checks.map(check => Object.hasOwn(check, 'expected_mode'))};
  });
  await readTabletFor(page, 'drive');
  await button('Check tablet’s Drive connection').click();
  await expect(page.getByTestId('tablet-drive-status')).toContainText('Provider connection was not checked');
  assert.deepEqual(await snapshot(), {scans: 0, checks: [false]});
  await showPanel(page, 'cloud');
  await expect(verify).toHaveCount(0);
  await scan.click();
  await expect(verify).toBeEnabled();
  await verify.click();
  await expect(status).toHaveText('The tablet verified its Google Drive connection. Scan for cloud backups again.');
  await expect(verify).toHaveCount(0);
  assert.deepEqual(await snapshot(), {scans: 1, checks: [false, true]});
  await scan.click();
  await expect(status).toHaveText('Choose a previous tablet backup.');
  await expect(verify).toHaveCount(0);

  await app.evaluate(() => globalThis.recoveryDriveFixture.setGrant('absent'));
  await scan.click();
  await verify.click();
  await expect(status).toHaveText('Connect this tablet to Google Drive, then return here to scan for backups.');
  await button('Go to Google Drive setup').click();
  await expect(button('Connect this tablet…')).toBeVisible();
  assert.deepEqual(await snapshot(), {scans: 3, checks: [false, true, true]});

  await app.evaluate(() => {
    globalThis.recoveryDriveFixture.setGrant('expired');
    globalThis.recoveryDriveFixture.holdCheck();
  });
  await showPanel(page, 'cloud');
  await scan.click();
  await verify.click();
  await expect.poll(snapshot).toEqual({scans: 4, checks: [false, true, true, true]});
  try {
    await expect(status).toHaveText('Verifying the tablet’s Google Drive connection…');
    await disconnectFor(page, 'cloud');
    await expect(verify).toHaveCount(0);
    await expect(scan).toHaveCount(0);
  } finally {
    await app.evaluate(() => globalThis.recoveryDriveFixture.finishCheck());
  }
  await readTabletFor(page, 'cloud');
  await expect(verify).toHaveCount(0);
  await expect(status).toHaveText('Scan for isolated Buddy backups.');
  assert.deepEqual(await snapshot(), {scans: 4, checks: [false, true, true, true]});
  await disconnectFor(page, 'cloud');
  console.log('Verified explicit tablet-owned Drive renewal, absent-grant guidance and disconnect without an automatic scan');
}

async function isolate(context, origin) {
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.protocol === 'file:' || url.origin === origin) return route.continue();
    if (url.hostname === 'api.github.com') return route.fulfill({status: 404, headers: {'Access-Control-Allow-Origin': '*'}, body: '{}'});
    return route.abort();
  });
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
      status: action === 'preview-preferences' ? 'invalidated' : 'unavailable', retryable: false, preview: null, cleanupPending: false});
  }
  assert.equal(await app.evaluate(() => globalThis.fixturePreviewCalls), 0);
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
      }, pending.operation)).toBe('invalidated');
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

      await verifyTabletCatalogue(page, app);
      assert.equal(await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().length), 0);
    } finally { await browser.close(); }
    await verifyQuitWaitsForRestore(app);
  } finally { await app.close(); }
  await assert.rejects(helperStatus(origin + '/manager-isolated-backup', {}), {code: 'ECONNREFUSED'});
  console.log('Packaged browser helper served the ASAR UI over loopback and stopped on quit');
}

const profileParent = await realpath(os.tmpdir());
const profile = await mkdtemp(path.join(profileParent, 'manager-isolated-backup-ui-'));
const originalProfile = await lstat(profile, {bigint: true});
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('MANAGER_')));
Object.assign(env, {MANAGER_TEST: '1', MANAGER_TEST_DEFER_LOAD: '1', MANAGER_TEST_PROFILE: profile,
  MANAGER_DRIVE_AUTH_ROOT: path.join(profile, 'unused'),
  MANAGER_DRIVE_PYTHON: process.env.MANAGER_DRIVE_PYTHON ?? process.env.MANAGER_WIRED_PYTHON ?? '/usr/bin/python3'});
const executablePath = packaged ? path.resolve('out/packages', 'ReMarkableBuddiesManager-' + process.platform + '-x64',
  process.platform === 'win32' ? 'ReMarkableBuddiesManager.exe' : 'ReMarkableBuddiesManager') : undefined;
try {
  if (packaged) await verifyPackagedBrowser(executablePath, env);
  const app = await electron.launch({
    executablePath,
    args: [...(packaged ? [] : ['.']), ...(process.platform === 'linux' ? ['--disable-gpu'] : [])],
    env,
  });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await isolate(app.context());
    await app.evaluate(async ({app, BrowserWindow}) => {
      const main = BrowserWindow.getAllWindows()[0];
      await main.loadFile(app.getAppPath() + '/dist/manager/browser/index.html');
      main.show();
    });
    assert.equal(await page.evaluate(() => Object.hasOwn(globalThis.managerHost, 'driveAuth')), false);
    await showPanel(page, 'cloud');
    await expect(page.getByText('Reconnect your tablet to check for cloud backups.')).toBeVisible();
    await expect(page.getByRole('button', {name: 'Scan for cloud backups'})).toHaveCount(0);
    const request = value => page.evaluate(value => globalThis.managerHost.isolatedBackup(value), value);
    const scan = await request({version: 1, action: 'scan'});
    assert.equal(scan.status, 'scanning');
    await expect.poll(async () => (await request({version: 1, action: 'status', operation: scan.operation})).status)
      .toBe('invalidated');
    if (packaged) await packagedPreviewRefusal(page, app);
    await verifyTabletCatalogue(page, app);
    if (packaged) await verifyQuitWaitsForRestore(app);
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
console.log('Electron exercised the wired backup view and cleared on disconnect');
