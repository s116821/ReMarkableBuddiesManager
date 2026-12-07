import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {startHelper} from '../host/browser-helper.mjs';

test('the authenticated helper has no detached Drive route', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'manager-retired-drive-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  await writeFile(path.join(root, 'index.html'), '<main>Manager fixture</main>');
  const helper = await startHelper({root});
  t.after(() => helper.close());
  const preview = await fetch(helper.origin + '/preview/');
  assert.equal(preview.status, 200);
  const cookie = preview.headers.get('set-cookie').split(';')[0];
  await preview.body.cancel();
  for (const action of ['status', 'begin', 'cancel', 'check', 'disconnect', 'revoke']) {
    const input = action === 'revoke' ? {action, authorizationId: 'a'.repeat(64)} : {action};
    const result = await fetch(helper.origin + '/manager-drive', {
      method: 'POST',
      headers: {Origin: helper.origin, Cookie: cookie, 'Content-Type': 'application/json'},
      body: JSON.stringify(input),
    });
    assert.equal(result.status, 404, action);
    await result.body.cancel();
  }
});

test('default browser helper admits no standalone provider work', async t => {
  const helper = await startHelper({root: path.resolve('dist/manager/browser')});
  t.after(() => helper.close());
  const response = await fetch(helper.origin + '/preview/');
  const cookie = response.headers.get('set-cookie').split(';')[0];
  await response.body.cancel();
  const request = async action => {
    const response = await fetch(helper.origin + '/manager-drive', {method: 'POST',
      headers: {Origin: helper.origin, 'Content-Type': 'application/json', Cookie: cookie},
      body: JSON.stringify({action}),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await request('status')).error, 'tablet-provider-required');
  const refused = await request('begin');
  assert.equal(refused.state.error, 'tablet-provider-required');
  assert.equal(refused.authorizationUrl, null);
  assert.equal((await request('check')).error, 'tablet-provider-required');
});
