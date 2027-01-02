import {disconnectFor, readTabletFor, showPanel} from './fixtures/navigation.mjs';
import { chromium, _electron as electron, expect } from '@playwright/test';
import { mkdtemp, rm, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { startHelper } from '../host/browser-helper.mjs';
import {connectedDriveFixture} from './fixtures/tablet-drive-connected.mjs';
import {authorization as capacitiesAuthorization} from './fixtures/capacities-begin.mjs';
import {createIsolatedBackupComposition} from '../host/isolated-backup-composition.mjs';
const root = await mkdtemp(path.join(os.tmpdir(), 'manager-drive-ui-'));
const driveRoot = path.join(root, 'drive-auth');
const grant = path.join(driveRoot, 'grant.json');
const oldGrant = '{"fixture":"previous Manager grant"}\n';
await mkdir(driveRoot);
await writeFile(grant, oldGrant, {mode: 0o600});
process.env.MANAGER_DRIVE_AUTH_ROOT = driveRoot;
await mkdir('test-results', { recursive: true });
async function isolate(context, origin) {
  await context.route('**/*', route => {
    const url = route.request().url();
    if (url === 'https://api.github.com/repos/s116821/ReMarkableBuddies/releases/latest' || url === 'https://api.github.com/repos/s116821/ReMarkableBuddiesManager/releases/latest') return route.fulfill({ status: 404, headers: { 'Access-Control-Allow-Origin': '*' }, body: '{}' });
    if (url.startsWith('file:') || (origin && new URL(url).origin === origin)) return route.continue();
    return route.abort();
  });
}
async function verifyUnsupportedDrive(page) {
  await readTabletFor(page, 'drive');
  await expect(page.getByRole('button', {name: 'Connect this tablet…', exact: true})).toBeDisabled();
  await expect(page.getByRole('button', {name: 'Check tablet’s Drive connection', exact: true})).toBeDisabled();
  await expect(page.getByRole('button', {name: /sign in to google|remove google access/i})).toHaveCount(0);
  await showPanel(page, 'restore');
  await expect(page.locator('#archive-task')).toHaveValue('restore');
  await disconnectFor(page, 'drive');
}

async function verifyConnectedDrive(page, peer, desktop = false) {
  await showPanel(page, 'drive');
  await expect(page.getByTestId('drive-status')).toHaveText('Reconnect your tablet to check its Google Drive connection.');
  const connect = page.getByRole('button', {name: 'Connect this tablet…', exact: true});
  const check = page.getByRole('button', {name: 'Check tablet’s Drive connection', exact: true});
  const status = page.getByTestId('tablet-drive-status');
  await expect(connect).toHaveCount(0);
  await expect(check).toHaveCount(0);
  await readTabletFor(page, 'backup-setup');
  await page.getByRole('button', {name: 'Review backup setup'}).click();
  const setup = page.getByTestId('backup-enable-status');
  await expect(setup).toContainText('This review did not contact Google');
  await page.getByRole('button', {name: 'Enable isolated backup'}).click();
  await expect(setup).toContainText('Backup mode was saved');
  const prepare = page.getByRole('button', {name: 'Prepare cloud storage'});
  await expect(prepare).toHaveCount(0);
  await page.getByRole('button', {name: 'Review saved backup'}).click();
  await expect(page.getByTestId('isolated-root-preview')).toContainText('Separate cloud backup');
  await expect(prepare).toBeEnabled();
  assert.deepEqual(await peer.actions(), []);
  console.log(`${desktop ? 'Electron' : 'Browser'}: saved credentials, explicit backup choice and separate storage review without Google`);
  // A later session models the tablet reporting an existing backup.
  await disconnectFor(page, 'drive');
  await readTabletFor(page, 'drive');
  await check.click();
  await expect(status).toHaveText('The tablet has saved Google Drive credentials. Provider connection was not checked.');
  await expect(page.getByText('Synthetic tablet account', {exact: true})).toHaveCount(0);
  await expect(page.getByText('Backup status recorded at', {exact: true})).toBeVisible();
  await expect(page.getByText('Last verified backup recorded by the tablet', {exact: true})).toBeVisible();
  const consent = page.getByRole('link', {name: 'Continue tablet sign-in with Google'});
  await peer.removeGrant(false);
  await connect.click();
  await expect(status).toHaveText('The saved backup identity is unavailable. Reconnecting requires its original backup setup.');
  await expect(consent).toHaveCount(0);
  assert.deepEqual(await peer.actions(), ['check-connection', 'begin-consent']);

  await disconnectFor(page, 'drive');
  await peer.removeGrant(true);
  await readTabletFor(page, 'drive');
  await connect.click();
  await expect(status).toContainText('Finish signing in with Google');
  if (desktop) await expect(consent).toHaveCount(0);
  else await expect(consent).toHaveAttribute('href', /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
  assert.equal(await peer.callback(true), 400);
  assert.equal(await peer.callback(), 200);
  await expect(status).toHaveText('The tablet verified its Google Drive account.');
  await expect(page.getByText('Synthetic tablet account', {exact: true})).toBeVisible();
  assert.deepEqual(await peer.actions(), ['check-connection', 'begin-consent', 'begin-consent', 'finish-consent']);
  await peer.verifyReconnected();
  await disconnectFor(page, 'drive');
  await expect(page.getByTestId('drive-status')).toContainText('Reconnect your tablet');
  await expect(page.getByText('Synthetic tablet account', {exact: true})).toHaveCount(0);
  console.log(`${desktop ? 'Electron' : 'Browser'}: tablet recovery required without consent, verified reconnect keeps the collection, and desktop bindings stay unchanged`);
}

async function verifyCapacitiesElectron(app, page) {
  await app.evaluate(({app, shell}, fixturePath) => {
    const require = process.mainModule.require.bind(process.mainModule);
    const path = require('node:path');
    const host = path.join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'host');
    const {WiredObserver} = require(path.join(host, 'observer.mjs'));
    const {capacitiesBeginFixture} = require(fixturePath);
    globalThis.electronCapacitiesFixture = capacitiesBeginFixture({outcome: 'unconfigured'});
    globalThis.electronCapacitiesRegistered = capacitiesBeginFixture();
    const recordLaunch = async url => { globalThis.electronCapacitiesLaunch = url; };
    shell.openExternal = recordLaunch;
    if (shell.openExternal !== recordLaunch) throw Error('Synthetic shell capture unavailable');
    WiredObserver.prototype.observe = async function () {
      const result = await globalThis.electronCapacitiesFixture.observer.observe();
      this.lastObservation = result.observation;
      return result;
    };
    WiredObserver.prototype.runCapacities = (...args) => globalThis.electronCapacitiesFixture.observer.runCapacities(...args);
  }, path.resolve('tests/fixtures/capacities-begin.mjs'));
  const status = page.getByTestId('capacities-auth-status');
  const connect = page.getByTestId('capacities-connect');
  await readTabletFor(page, 'product');
  await connect.click();
  await expect(status).toHaveText('Capacities sign-in is unavailable on this tablet.');
  await expect(connect).toBeEnabled();
  assert.equal(await app.evaluate(() => globalThis.electronCapacitiesLaunch), undefined);

  await disconnectFor(page, 'product');
  await app.evaluate(() => { globalThis.electronCapacitiesFixture = globalThis.electronCapacitiesRegistered; });
  await readTabletFor(page, 'product');
  await expect(status).toContainText('ready to connect');
  await connect.click();
  await expect(status).toContainText('Finish sign-in');
  const launched = new URL(await app.evaluate(() => globalThis.electronCapacitiesLaunch));
  assert.equal(launched.origin + launched.pathname, capacitiesAuthorization.authorization_endpoint);
  assert.equal(launched.searchParams.get('client_id'), capacitiesAuthorization.client_id);
  assert.equal(launched.searchParams.get('redirect_uri'), capacitiesAuthorization.redirect_uri);
  const callback = new URL(capacitiesAuthorization.redirect_uri);
  callback.search = new URLSearchParams({code: 'synthetic-electron-code',
    state: launched.searchParams.get('state'), iss: capacitiesAuthorization.issuer});
  assert.equal((await fetch(callback)).status, 200);
  await expect(status).toHaveText('Capacities access is set up on the tablet.');
  assert.deepEqual(await app.evaluate(() => globalThis.electronCapacitiesFixture.calls.map(call => call.selector)),
    ['capture', 'begin', 'capture', 'exchange']);
  console.log('Electron used the tablet Begin receipt and registered callback for a single tablet exchange');
}

const connectedPeer = connectedDriveFixture({localWithGrant: true, fullLegacyBindings: true});
const supported = connectedPeer.observer.lastObservation;
connectedPeer.observer.lastObservation = {...supported, firmware_conflict: true};
const connectedHelper = await startHelper({root: path.resolve('dist/manager/browser'), observer: connectedPeer.observer,
  isolatedRootStore: {isolatedRootOperations: () => ({value: null, digest: null})},
  backupComposition: createIsolatedBackupComposition({hostRoot: path.resolve('host'), store: connectedPeer.store})});
try {
  const realBrowser = await chromium.launch();
  try {
    const context = await realBrowser.newContext();
    await isolate(context, connectedHelper.origin);
    const page = await context.newPage();
    await page.goto(connectedHelper.origin + '/preview/');
    await verifyUnsupportedDrive(page);
    connectedPeer.observer.lastObservation = supported;
    await verifyConnectedDrive(page, {...connectedPeer, actions: () => connectedPeer.actions});
    assert.equal(await readFile(grant, 'utf8'), oldGrant);
  } finally { await realBrowser.close(); }
} finally { await connectedHelper.close(); }
const packaged = process.argv.includes('--packaged');
const executablePath = packaged ? path.resolve(`out/packages/ReMarkableBuddiesManager-${process.platform}-x64/${process.platform === 'win32' ? 'ReMarkableBuddiesManager.exe' : 'ReMarkableBuddiesManager'}`) : undefined;
const shellEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('MANAGER_')));
const app = await electron.launch({ executablePath, args: [...(packaged ? [] : ['.']), ...(process.platform === 'linux' ? ['--disable-gpu'] : [])], env: { ...shellEnv,
  MANAGER_TEST: '1', MANAGER_TEST_DEFER_LOAD: '1', MANAGER_TEST_PROFILE: root, MANAGER_DRIVE_AUTH_ROOT: driveRoot, MANAGER_DRIVE_PYTHON: process.env.MANAGER_DRIVE_PYTHON ?? (process.platform === 'linux' ? '/usr/bin/python3' : process.env.MANAGER_WIRED_PYTHON) } });
try {
  const page = await app.firstWindow(); await page.waitForLoadState('domcontentloaded'); await isolate(app.context());
  await app.evaluate(async ({ app, BrowserWindow }) => { await BrowserWindow.getAllWindows()[0].loadFile(`${app.getAppPath()}/dist/manager/browser/index.html`); });
  await showPanel(page, 'drive');
  await expect(page.getByTestId('drive-status')).toHaveText('Reconnect your tablet to check its Google Drive connection.');
  await expect(page.getByRole('button', {name: 'Sign in to Google Drive', exact: true})).toHaveCount(0);
  assert.equal(await page.evaluate(() => Object.hasOwn(window.managerHost, 'driveAuth')), false);
  await app.evaluate(({app}, fixturePath) => {
    const require = process.mainModule.require.bind(process.mainModule);
    const path = require('node:path');
    const host = path.join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'host');
    const {DriveStore} = require(path.join(host, 'drive-store.mjs'));
    const {WiredObserver} = require(path.join(host, 'observer.mjs'));
    const peer = require(fixturePath).connectedDriveFixture({localWithGrant: true, fullLegacyBindings: true});
    peer.observer.lastObservation = {...peer.observer.lastObservation, firmware_conflict: true};
    globalThis.connectedTabletDriveFixture = peer;
    DriveStore.prototype.isolatedRootOperations = () => ({value: null, digest: null});
    for (const name of ['tabletDriveOperations', 'saveTabletDriveOperations']) {
      DriveStore.prototype[name] = (...args) => peer.store[name](...args);
    }
    WiredObserver.prototype.observe = async function () {
      const result = await peer.observer.observe();
      this.lastObservation = result.observation;
      return result;
    };
    WiredObserver.prototype.run = (...args) => peer.observer.run(...args);
    WiredObserver.prototype.cancel = () => peer.observer.cancel();
  }, path.resolve('tests/fixtures/tablet-drive-connected.mjs'));
  await page.reload();
  await verifyUnsupportedDrive(page);
  await app.evaluate(() => { globalThis.connectedTabletDriveFixture.observer.lastObservation.firmware_conflict = false; });
  await verifyConnectedDrive(page, {
    callback: wrong => app.evaluate((_electron, wrong) => globalThis.connectedTabletDriveFixture.callback(wrong), wrong),
    actions: () => app.evaluate(() => globalThis.connectedTabletDriveFixture.actions),
    removeGrant: retained => app.evaluate((_electron, retained) => globalThis.connectedTabletDriveFixture.removeGrant(retained), retained),
    verifyReconnected: () => app.evaluate(() => globalThis.connectedTabletDriveFixture.verifyReconnected()),
  }, true);
  await verifyCapacitiesElectron(app, page);
  assert.equal(await readFile(grant, 'utf8'), oldGrant);
} finally { await app.close(); await rm(root, {recursive: true, force: true}); }
