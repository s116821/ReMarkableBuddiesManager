import { chromium, _electron as electron } from '@playwright/test';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { startHelper } from '../host/browser-helper.mjs';
import { validateResult } from '../host/observer.mjs';
const packaged = process.argv.includes('--packaged');
const observation = { connection_id: 'a'.repeat(64), boot_id: '11111111-1111-1111-1111-111111111111', model: 'reMarkable 1.0',
  firmware: '3.28.0.172', firmware_conflict: false, architecture: 'armv7l',
  installed_version: '0.79.0_pre9-r0', installed_firmware: '3.27.0.172', provenance: 'unknown',
  service: { LoadState: 'not-found', ActiveState: 'inactive', SubState: 'dead' } };
const fixture = validateResult({ contract_version: 1, status: 'observed', observation });
const root = await mkdtemp(path.join(os.tmpdir(), 'manager-wired-ui-'));
const api = 'https://api.github.com/repos/s116821/ReMarkableBuddies/releases/latest';
async function isolate(context, localOrigin) {
  await context.route('**/*', route => {
    const url = route.request().url();
    if (url === api || url === 'https://api.github.com/repos/s116821/ReMarkableBuddiesManager/releases/latest') return route.fulfill({ status: 404, headers: { 'Access-Control-Allow-Origin': '*' }, body: '{}' });
    if (url.startsWith('file:') || (localOrigin && new URL(url).origin === localOrigin)) return route.continue();
    return route.abort();
  });
}
async function verify(page, expected) {
  const connection = page.locator('section[aria-labelledby="connection-title"]');
  await connection.getByRole('heading', { name: 'Tablet not checked', exact: true }).waitFor();
  const usbHint = connection.getByText('Read the tablet’s model, firmware and Buddy service over USB.', { exact: true });
  assert.equal(await usbHint.isVisible(), true);
  assert.equal(await connection.getByRole('link', { name: /Connection setup guide/ }).count(), 0);
  assert.equal(await connection.getByRole('alert').count(), 0);
  await page.getByRole('button', { name: 'Read tablet state' }).click();
  if (expected === 'observed') {
    await page.getByTestId('tablet-model').filter({ hasText: 'reMarkable 1.0' }).waitFor();
    assert.equal(await usbHint.count(), 0);
    const installed = page.getByTestId('installed-version');
    assert.match(await installed.textContent(), /0\.79\.0_pre9-r0 — recorded by Vellum/);
    assert.match(await installed.textContent(), /Signature and executable ownership unverified/);
    assert.equal(await installed.getByRole('alert').textContent(), 'Firmware mismatch. The package requires 3.27.0.172. The tablet reports 3.28.0.172.');
    assert.equal(await page.getByRole('button', { name: 'Install unavailable' }).isDisabled(), true);
  } else {
    await page.getByRole('heading', { name: expected === 'unconfigured' ? 'Not configured' : 'Host transport unavailable' }).waitFor();
    if (expected === 'unconfigured') await connection.getByRole('link', { name: /Connection setup guide/ }).waitFor();
  }
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.mouse.move(0, 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await page.getByRole('button', { name: 'Read tablet state' }).evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(34, 77, 64)');
  }
  const disconnect=page.getByRole('button', { name: 'Disconnect', exact: true });
  if(expected==='observed'){
    await disconnect.click();
    await connection.getByRole('heading', { name: 'Disconnected', exact: true }).waitFor();
    assert.equal(await connection.getByRole('alert').count(), 0);
  }
  else assert.equal(await disconnect.isDisabled(),true,'No active connection is available to disconnect');
  assert.equal(await page.getByTestId('tablet-model').count(), 0);
  assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
}
const browser = await chromium.launch();
const helper = await startHelper({ root: path.resolve('dist/manager/browser'), observer: { observe: async () => fixture,
  cancel: () => ({ contract_version: 1, status: 'cancelled', observation: null }) } });
try {
  const context = await browser.newContext();
  await isolate(context, helper.origin);
  const page = await context.newPage();
  await page.goto(helper.origin + '/preview/');
  await verify(page, 'observed');
  await page.screenshot({ path: 'test-results/wired-browser.png', fullPage: true });
} finally { await browser.close(); await helper.close(); }
{
  const python = process.platform === 'win32' ? process.env.MANAGER_WIRED_PYTHON : path.join(root, 'fixture-python');
  if (process.platform === 'win32' && !python) throw new Error('Windows fixture requires setup-python interpreter');
  if (process.platform === 'linux') {
    await writeFile(python, `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify(fixture))});\n`);
    await chmod(python, 0o700);
  }
  const executablePath = packaged ? path.resolve(`out/packages/ReMarkableBuddiesManager-${process.platform}-x64/${process.platform === 'win32' ? 'ReMarkableBuddiesManager.exe' : 'ReMarkableBuddiesManager'}`) : undefined;
  const app = await electron.launch({ executablePath, args: [...(packaged ? [] : ['.']), ...(process.platform === 'linux' ? ['--disable-gpu'] : [])], env: { ...process.env, MANAGER_TEST: '1', MANAGER_TEST_DEFER_LOAD: '1', MANAGER_TEST_PROFILE: root,
    MANAGER_WIRED_CONFIG: path.join(root, 'fixture-config'), MANAGER_WIRED_PYTHON: python } });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    assert.equal(page.url(), 'about:blank');
    await isolate(app.context());
    await app.evaluate(async ({ app, BrowserWindow }) => {
      await BrowserWindow.getAllWindows()[0].loadFile(`${app.getAppPath()}/dist/manager/browser/index.html`);
    });
    await verify(page, process.platform === 'linux' ? 'observed' : 'unconfigured');
    const host = await page.evaluate(() => ({ contract: window.managerHost.contract_version, keys: Object.keys(window.managerHost) }));
    assert.equal(host.contract, 1);
    assert.equal(await page.evaluate(() => window.managerHost.modelSettings({action:'retained',path:'/unapproved'}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.memorySettings({action:'retained',path:'/unapproved'}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.memorySettings({},{}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.credentialReference({},{}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.inspectSourceCache({},{}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.inspectConversations({},{}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.conversationManagement({},{}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.conversationManagement({intent:'private'}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.inspectSourceCache({path:'/unapproved'}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.inspectConversations({path:'/unapproved'}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.modelCredential({},{}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.modelCredential({action:'retained',path:'/unapproved'}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.modelSettings({},{}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.basicSettings({action:'retained',path:'/unapproved'}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.basicSettings({},{}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.researchSettings({action:'retained',path:'/unapproved'}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.researchSettings({},{}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.isolatedBackup({version:1,action:'scan'},{}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.isolatedBackup({version:1,action:'scan',path:'/private'}).then(()=>'accepted',()=>'refused')),'refused');
    const backupScan = await page.evaluate(() => window.managerHost.isolatedBackup({version:1,action:'scan'}));
    assert.equal(backupScan.status, 'scanning');
    const backupStatus = await page.evaluate(operation => window.managerHost.isolatedBackup({version:1,action:'status',operation}), backupScan.operation);
    assert.equal(backupStatus.status, 'unqualified');
    assert.deepEqual(host.keys.sort(), ['basicSettings', 'cancel', 'capacitiesAuth', 'contract_version', 'conversationManagement', 'credentialReference', 'downloads', 'driveAuth', 'firstConfiguration', 'handwritingRecords', 'inspectConversations', 'inspectMemory', 'inspectOwned', 'inspectOwnedV3', 'inspectRuntime', 'inspectSavedConfiguration', 'inspectSavedMode', 'inspectSourceCache', 'isolatedBackup', 'isolatedRoot', 'kind', 'localModeChoice', 'memoryForget', 'memoryQuery', 'memorySettings', 'modelCredential', 'modelSettings', 'notebookArchive', 'notebookRestore', 'observe', 'ordinaryExport', 'ordinaryRestore', 'personalization', 'portableConfiguration', 'productSettings', 'researchSettings', 'selectedArchive', 'sharedPreferences', 'sourceCacheCleanup', 'storageInitialization', 'tabletDriveSetup', 'transport']);
    assert.equal(await page.evaluate(() => window.managerHost.tabletDriveSetup({action:'retained',path:'/unapproved'}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.tabletDriveSetup({action:'retained'},{}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.sharedPreferences({action:'retained',path:'/unapproved'}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.sharedPreferences({action:'retained'},{}).then(()=>'accepted',()=>'refused')),'refused');
    assert.equal(await page.evaluate(() => window.managerHost.memoryQuery({ path: '/unapproved' }).then(() => 'accepted', () => 'refused')), 'refused');
    assert.equal(await page.evaluate(() => window.managerHost.memoryQuery({}, {}).then(() => 'accepted', () => 'refused')), 'refused');
    assert.equal(await page.evaluate(() => window.managerHost.inspectSavedMode({ path: '/unapproved' }).then(() => 'accepted', () => 'refused')), 'refused');
    assert.equal(await page.evaluate(() => window.managerHost.inspectSavedMode({}, {}).then(() => 'accepted', () => 'refused')), 'refused');
    assert.deepEqual(await page.evaluate(() => Object.keys(window.managerHost.capacitiesAuth).sort()),
      ['begin', 'cancel', 'disconnect', 'inspectConnection', 'reconcile', 'status']);
    assert.deepEqual(await page.evaluate(() => window.managerHost.capacitiesAuth.status()),
      { contract_version: 1, status: 'unconfigured' });
    const invalidCapacities = await page.evaluate(async () => {
      const auth = window.managerHost.capacitiesAuth;
      const outcome = promise => promise.then(() => 'accepted', () => 'refused');
      return Promise.all([
        outcome(auth.begin({ path: '/unapproved' })),
        outcome(auth.inspectConnection({ grant_id: 'unapproved' })),
        outcome(auth.disconnect()),
        outcome(auth.disconnect('a'.repeat(32) + '\n')),
        outcome(auth.disconnect('a'.repeat(32), {})),
      ]);
    });
    assert.deepEqual(invalidCapacities, Array(5).fill('refused'));
    assert.deepEqual(await page.evaluate(() => window.managerHost.capacitiesAuth.disconnect('a'.repeat(32))),
      { contract_version: 1, status: 'selection-changed', connectionRef: null });
    assert.deepEqual(await page.evaluate(() => Object.keys(window.managerHost.driveAuth).sort()), ['begin', 'cancel', 'check', 'disconnect', 'revoke', 'status']);
    assert.equal(await page.evaluate(() => window.managerHost.driveAuth.revoke({ path: '/unapproved' }).then(() => 'accepted', () => 'refused')), 'refused');
  } finally { await app.close(); }
}
await rm(root, { recursive: true });
console.log(`Shared helper/browser and ${packaged ? 'packaged ' : ''}Electron state path verified with explicit fixtures; native tablet adapter ${process.platform === 'linux' ? 'fixture observed' : 'actual Python/config refusal'}`);
