/* global window, document, innerWidth */
import {chromium, expect} from '@playwright/test';
import assert from 'node:assert/strict';
import {startHelper} from '../../host/browser-helper.mjs';
import {authorization, capacitiesBeginFixture} from './capacities-begin.mjs';
import {disconnectFor, readTabletFor, showPanel} from './navigation.mjs';

// Actual built renderer/helper/popup boundary. Chromium refuses provider DNS
// locally with proxies disabled. Only the tablet CLI responses are fixtures.
export async function verifyCapacitiesBrowser(root) {
  const {promise: browserProtected, resolve: releaseConsent} = Promise.withResolvers();
  const unregistered = capacitiesBeginFixture({outcome: 'unconfigured'});
  const fixture = capacitiesBeginFixture({beforeBegin: () => browserProtected});
  const observer = {...unregistered.observer};
  const helper = await startHelper({root, observer});
  let browser;
  try {
    browser = await chromium.launch({args: [
      '--no-proxy-server', '--no-system-proxy-config-service',
      '--host-resolver-rules=MAP api.capacities.io ^NOTFOUND',
    ]});
    const context = await browser.newContext();
    const unexpected = [], errors = [], navigation = [], responses = [];
    // Read actual received headers; Chromium adds Fetch Metadata after the
    // Playwright request interception point.
    helper.server.prependListener('request', (request, response) => {
      if (request.url?.startsWith('/manager-capacities-open?')) navigation.push(request.headers);
      if (request.method !== 'POST' || request.url !== '/manager-capacities') return;
      // Capture the actual helper reply before Chromium can discard it
      // during navigation, as in the Drive recovery fixture.
      const end = response.end;
      response.end = function (body, ...args) {
        responses.push({status: response.statusCode, body: body ?? ''});
        return end.call(this, body, ...args);
      };
    });
    context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin === helper.origin) {
        return route.continue();
      }
      if (url.origin === 'https://api.github.com') return route.fulfill({status: 404, headers: {'Access-Control-Allow-Origin': '*'}, body: '{}'});
      unexpected.push(request.url());
      return route.abort();
    });
    const page = await context.newPage();
    await page.goto(helper.origin + '/preview/');
    await showPanel(page, 'product');
    await expect(page.getByTestId('capacities-auth-status')).toContainText('Reconnect your tablet');
    await expect(page.getByTestId('capacities-connect')).toBeDisabled();
    await readTabletFor(page, 'product');
    await expect(page.getByTestId('capacities-auth-status')).toContainText('ready to connect');
    await expect(page.getByTestId('capacities-connect')).toBeEnabled();
    await page.getByTestId('capacities-connect').click();
    await expect(page.getByTestId('capacities-auth-status')).toHaveText('Capacities sign-in is unavailable on this tablet.');
    await expect(page.getByTestId('capacities-connect')).toBeEnabled();
    assert.deepEqual(unregistered.calls.map(call => call.selector), ['capture', 'begin']);
    assert.equal(navigation.length, 0);

    await disconnectFor(page, 'product');
    Object.assign(observer, fixture.observer);
    await readTabletFor(page, 'product');
    await expect(page.getByTestId('capacities-auth-status')).toContainText('ready to connect');
    const [popup] = await Promise.all([
      context.waitForEvent('page', {timeout: 5000}),
      page.getByTestId('capacities-connect').click(),
    ]);
    assert.equal(await popup.evaluate(() => window.opener), null);
    // A redirect chain bypasses later Playwright routes. The launch-time
    // resolver rule contains it; arm observation before releasing Begin.
    const redirectReady = popup.waitForResponse(response =>
      response.url().startsWith(helper.origin + '/manager-capacities-open?'), {timeout: 5000});
    const blockedReady = popup.waitForEvent('requestfailed', {
      predicate: request => request.url().startsWith(authorization.authorization_endpoint + '?'), timeout: 5000,
    });
    releaseConsent();
    const [redirect, blocked] = await Promise.all([redirectReady, blockedReady]);
    assert.equal(redirect.status(), 303);
    const consent = new URL(redirect.headers().location);
    assert.equal(consent.origin + consent.pathname, authorization.authorization_endpoint);
    assert.equal(consent.searchParams.get('client_id'), authorization.client_id);
    assert.equal(consent.searchParams.get('redirect_uri'), authorization.redirect_uri);
    assert.equal(blocked.failure()?.errorText, 'net::ERR_NAME_NOT_RESOLVED');
    await expect(page.getByTestId('capacities-auth-status')).toContainText('Finish sign-in');
    assert.equal(navigation.length, 1);
    assert.equal(navigation[0]['sec-fetch-site'], 'same-origin');
    assert.equal(navigation[0]['sec-fetch-mode'], 'navigate');
    assert.equal(navigation[0]['sec-fetch-dest'], 'document');
    const callback = new URL(authorization.redirect_uri);
    callback.search = new URLSearchParams({code: 'synthetic-browser-code',
      state: consent.searchParams.get('state'), iss: authorization.issuer});
    assert.equal((await fetch(callback)).status, 200);
    await expect(page.getByTestId('capacities-auth-status')).toHaveText('Capacities access is set up on the tablet.');
    assert.deepEqual(fixture.calls.map(call => call.selector), ['capture', 'begin', 'capture', 'exchange']);
    await popup.close();
    for (const width of [390, 1280]) {
      await page.setViewportSize({width, height: 950});
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }
    const replies = responses.flatMap(({body, status}) => {
      assert.equal(typeof body, 'string');
      assert.equal(body.includes(consent.searchParams.get('code_challenge')), false);
      assert.equal(body.includes(authorization.client_id), false);
      assert.equal(body.includes('api.capacities.io'), false);
      assert.equal(body.includes('synthetic-browser-code'), false);
      if (status !== 200) return [];
      const frame = JSON.parse(body);
      return [frame.state?.status ?? frame.status];
    });
    for (const expected of ['unconfigured', 'awaiting-consent', 'connected']) {
      assert.ok(replies.includes(expected), `Expected Capacities reply: ${expected}`);
    }
    assert.deepEqual(unexpected, []);
    assert.deepEqual(errors, []);
    console.log('Verified actual Capacities popup, registered callback and single tablet exchange with no provider contact');
  } finally {
    releaseConsent();
    try { await browser?.close(); } finally { await helper.close(); }
  }
}
