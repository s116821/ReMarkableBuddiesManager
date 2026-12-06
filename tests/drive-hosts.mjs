import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {chromium, _electron as electron, expect} from '@playwright/test';
import {startHelper} from '../host/browser-helper.mjs';
import {tablet} from './fixtures/first-configuration.mjs';
import {disconnectFor, readTabletFor, showPanel} from './fixtures/navigation.mjs';

const packaged = process.argv.includes('--packaged');
const root = await mkdtemp(path.join(os.tmpdir(), 'manager-retired-drive-ui-'));
const grant = path.join(root, 'grant.json');
const oldGrant = '{"fixture":"previous Manager grant"}\n';
await writeFile(grant, oldGrant, {mode: 0o600});

const reconnect = 'Reconnect your tablet to check its Drive connection.';
const unavailable = 'Drive connection status is unavailable for this tablet.';
const observed = {contract_version: 1, status: 'observed', observation: tablet};

async function isolate(context, origin) {
  await context.route('**/*', route => {
    const url = route.request().url();
    if (url.startsWith('file:') || origin && new URL(url).origin === origin) return route.continue();
    return route.fulfill({status: 404, headers: {'Access-Control-Allow-Origin': '*'}, body: '{}'});
  });
}

async function verify(page, desktop) {
  const status = page.getByTestId('drive-status');
  await showPanel(page, 'drive');
  await expect(status).toHaveText(reconnect);
  await expect(page.getByRole('button', {name: /sign in to google|remove google access|check connection/i})).toHaveCount(0);
  if (desktop) assert.equal(await page.evaluate(() => 'driveAuth' in window.managerHost), false);
  await readTabletFor(page, 'drive');
  await expect(status).toHaveText(unavailable);
  await showPanel(page, 'restore');
  await expect(page.locator('#archive-task')).toHaveValue('restore');
  await disconnectFor(page, 'drive');
  await expect(status).toHaveText(reconnect);
  assert.equal(await readFile(grant, 'utf8'), oldGrant);
}

try {
  process.env.MANAGER_DRIVE_AUTH_ROOT = root;
  const observer = {observe: async () => structuredClone(observed), cancel() {}};
  const helper = await startHelper({root: path.resolve('dist/manager/browser'), observer});
  try {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      await isolate(context, helper.origin);
      const page = await context.newPage();
      await page.goto(helper.origin + '/preview/');
      await verify(page, false);
    } finally { await browser.close(); }
  } finally { await helper.close(); }

  const binary = process.platform === 'win32' ? 'ReMarkableBuddiesManager.exe' : 'ReMarkableBuddiesManager';
  const executablePath = packaged ? path.resolve(`out/packages/ReMarkableBuddiesManager-${process.platform}-x64/${binary}`) : undefined;
  const app = await electron.launch({
    executablePath, args: [...(packaged ? [] : ['.']), ...(process.platform === 'linux' ? ['--disable-gpu'] : [])],
    env: {...process.env, MANAGER_TEST: '1', MANAGER_TEST_DEFER_LOAD: '1', MANAGER_TEST_PROFILE: root},
  });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    await isolate(app.context());
    await app.evaluate(async ({app, BrowserWindow}, observation) => {
      const require = process.mainModule.require.bind(process.mainModule);
      const path = require('node:path');
      const host = app.isPackaged ? path.join(process.resourcesPath, 'host') : path.join(app.getAppPath(), 'host');
      const {WiredObserver} = require(path.join(host, 'observer.mjs'));
      WiredObserver.prototype.observe = async () => structuredClone(observation);
      await BrowserWindow.getAllWindows()[0].loadFile(path.join(app.getAppPath(), 'dist/manager/browser/index.html'));
    }, observed);
    await verify(page, true);
  } finally { await app.close(); }
} finally { await rm(root, {recursive: true, force: true}); }
console.log('Both Manager hosts verified reconnect guidance, unsupported tablet status and preservation of a former host grant.');
