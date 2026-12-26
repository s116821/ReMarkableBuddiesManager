import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {receiveSelectedBackup} from '../host/isolated-backup-transfer.mjs';
import {WiredObserver} from '../host/observer.mjs';
import {tablet} from './fixtures/first-configuration.mjs';
import {backupReadFixture, token} from './fixtures/tablet-backup-read.mjs';

const target = {connection_id: tablet.connection_id, boot_id: tablet.boot_id};
const bounds = () => ({signal: new AbortController().signal, current: () => true, remainingMs: () => 5000});

async function checkFixture(name) {
  const fixture = backupReadFixture(2, name);
  const revision = fixture.catalogue.at(-1);
  const request = {control_version: 1, operation: token.actor, action: 'select', expected_mode: token, revision: revision.reference, budget_ms: 5000};
  const reply = await fixture.observer.run('local-mode-choice', {...target, selector: 'read-isolated-backup',
    budget_ms: 6000, input_base64: Buffer.from(JSON.stringify(request)).toString('base64')});
  const {isolated_backup_read: selected} = JSON.parse(Buffer.from(reply.local_mode_raw.stdout_base64, 'base64'));
  const markerBytes = Buffer.from(selected.marker_b64, 'base64');
  const original = {...selected, reference: revision.reference, marker: {bytes: markerBytes.length, sha256: revision.marker_sha256}};
  const check = () => receiveSelectedBackup(fixture.observer, target, original, token, bounds(), async (header, readMember) => {
    async function read(ref) {
      const chunks = [];
      for await (const chunk of readMember(ref)) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      assert.equal(bytes.length, ref.bytes);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), ref.sha256);
      return bytes;
    }
    const manifest = JSON.parse(await read(selected.data_backup));
    assert.equal(manifest.objects.length, header.object_count);
    for (const object of [...manifest.objects].sort((a, b) => a.sha256.localeCompare(b.sha256))) await read(object);
    await read(selected.portable_configuration);
    assert.deepEqual(await read(original.marker), markerBytes);
    return manifest.complete_media;
  });
  return {fixture, check};
}

test('receives original complete and media-omitted package bytes in bounded split frames', async () => {
  for (const [name, complete] of [['complete', true], ['media-omitted', false]]) {
    const {check} = await checkFixture(name);
    assert.equal(await check(), complete);
  }
});

test('rejects nonterminal or changed streams and reports tablet authorization separately', async () => {
  const {fixture, check} = await checkFixture('complete');
  for (const [scenario, status] of [
    ['transfer-mismatched', 'invalid'],
    ['transfer-short', 'incomplete'],
    ['transfer-trailing', 'invalid'],
    ['transfer-exit-failure', 'incomplete'],
    ['transfer-auth', 'authorization-required'],
  ]) {
    fixture.setScenario(scenario);
    await assert.rejects(check(), {message: status}, scenario);
  }
});

test('the joined child delivers stream bytes but requires its original successful exit', async t => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'manager-backup-transfer-child-'));
  t.after(() => rm(folder, {recursive: true, force: true}));
  await writeFile(path.join(folder, 'package.json'), '{"type":"commonjs"}');
  await writeFile(path.join(folder, 'isolated_backup_transfer.py'), `
    process.stdout.write('READY\\n');
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { input += chunk; });
    process.stdin.on('end', () => {
      const control = JSON.parse(input);
      if (control.budget_ms < 1 || control.budget_ms > 5000) process.exit(3);
      process.stdout.write(Buffer.alloc(52000, 101));
      process.exitCode = control.fail ? 1 : 0;
    });
  `);
  const observer = new WiredObserver({config: path.join(folder, 'wired-config'), python: process.execPath,
    script: path.join(folder, 'wired_observer.py')});
  for (const fail of [false, true]) {
    let count = 0;
    const result = await observer.streamIsolatedBackup({fail}, bounds(), async input => {
      for await (const chunk of input) {
        assert.ok(chunk.every(value => value === 101));
        count += chunk.length;
      }
    });
    assert.equal(count, 52000);
    assert.equal(result.streamed === true, !fail);
    assert.equal(observer.active, null);
  }
});
