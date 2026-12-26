import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {fixtureBackupComposition} from './detached-backup-read-port.mjs';
import {IsolatedBackupStaging} from '../../host/isolated-backup-staging.mjs';
import {IsolatedBackupVerifier} from '../../host/isolated-backup-verifier.mjs';
import {DriveAuth, DRIVE_SCOPE} from './detached-drive-auth.mjs';
import {artifact, hostFixture, identity} from './portable-configuration.mjs';
import {restoreFixture, restoreReport} from './ordinary-restore.mjs';
import {report as savedModeReport} from './saved-mode.mjs';
import {OrdinaryRestoreHost} from '../../host/ordinary-restore.mjs';

export {identity};
const json = value => Buffer.from(JSON.stringify(value));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const ref = bytes => ({bytes: bytes.length, sha256: hash(bytes)});
const record = value => ({value: structuredClone(value), digest: hash(json(value))});

export async function backupPreferencesFixture(directory, {beforeRelease, format = 1, replacement = false, changedMode = false} = {}) {
  const target = hostFixture();
  const completeMedia = format === 6;
  const archiveActor = '22222222-2222-4222-8222-222222222222';
  const inspectedMode = savedModeReport();
  const destinationToken = inspectedMode.data.current_snapshot.token;
  if (!replacement) destinationToken.actor = archiveActor;
  const data = json({format, manifests: [{}], objects: [], complete_media: completeMedia, config_snapshot: null,
    ...(completeMedia ? {origin_actor: archiveActor,
      origin_generation: '33333333-3333-4333-8333-333333333333', notebook_feature: 1,
      feedback_feature: false, selected_feature: false, target_feature: {}} : {})});
  const prefs = json(artifact);
  const markerBytes = json({isolated_backup_version: 1, data_backup: ref(data), portable_configuration: ref(prefs)});
  const backup = 'db766c9e-d346-41fd-aad4-17d754fd50c7';
  const device = '3696d8c3-8889-4b67-917d-ea52b54cefe1';
  const file = (id, size, properties) => ({id, size: String(size), spaces: ['appDataFolder'], trashed: false,
    mimeType: 'application/octet-stream', appProperties: {buddy_isolated: '1', root: 'Root', backup, ...properties}});
  const root = file('Root', 0, {kind: 'root', device, grant: 'a'.repeat(64)});
  const marker = file('Marker', markerBytes.length, {kind: 'marker', predecessor: root.id, sha256: hash(markerBytes)});
  const objects = [data, prefs].map((bytes, index) => file('Object' + index, bytes.length, {kind: 'object', sha256: hash(bytes)}));
  const registration = {schema: 1, type: 'google-desktop', clientId: '123456789012-fixture.apps.googleusercontent.com',
    clientSecret: null};
  let grant = {schema: 1, clientId: registration.clientId, account: {permissionId: 'fixture', label: 'fixture@example.invalid'},
    checkedAt: Date.now(), tokens: {token_type: 'Bearer', access_token: 'synthetic', refresh_token: 'synthetic-refresh',
      scope: DRIVE_SCOPE, expiry_date: Date.now() + 900000}};
  const store = {
    root: path.join(directory, 'drive'), python: path.join(directory, 'unreachable-python'),
    client: () => record(registration), grant: () => record(grant),
    save(value) { grant = structuredClone(value); return {committed: true, digest: record(grant).digest}; },
  };
  const stageRoot = path.join(directory, 'staging', 'stage');
  const files = new Map();
  let releases = 0;
  const overrides = [
    [IsolatedBackupStaging, 'available', async () => true],
    [IsolatedBackupStaging, 'freeBytes', async () => 1024 ** 3],
    [IsolatedBackupStaging, 'create', async () => ({
      root: stageRoot,
      async openExclusive(name) {
        assert.equal(files.has(name), false);
        const chunks = [];
        files.set(name, chunks);
        return {async write(bytes) { chunks.push(Buffer.from(bytes)); }, async sync() {}, async close() {}};
      },
      async assertOwned(names) { return names.length === files.size && names.every(name => files.has(name)); },
      async readVerified(member, _names, bounds, write) {
        const bytes = Buffer.concat(files.get(member.name));
        assert.deepEqual(ref(bytes), {bytes: member.bytes, sha256: member.sha256});
        bounds().signal.throwIfAborted();
        await write(bytes);
      },
      async release() {
        releases++;
        try { await beforeRelease?.(); }
        finally { files.clear(); }
      },
    })],
    [IsolatedBackupVerifier, 'available', async () => true],
    [IsolatedBackupVerifier, 'verify', async ({root, markerSha256}) => {
      assert.equal(root, stageRoot);
      assert.equal(markerSha256, hash(markerBytes));
      for (const [name, bytes] of [['isolated-backup.json', markerBytes], ['data/backup.json', data], ['portable-configuration.json', prefs]]) {
        assert.deepEqual(Buffer.concat(files.get(name)), bytes);
      }
      return Buffer.concat([json({report_version: 1, operation: 'inspect-isolated', status: 'ok', incomplete: !completeMedia,
        activation_performed: false, data: {isolated_package: {
          marker_sha256: hash(markerBytes), data_backup: ref(data), portable_configuration: ref(prefs),
          declared_settings: 3, data: {format, manifests: 1, objects: 0, selected_scopes: 0, selection_receipts: 0,
            complete_media: completeMedia, configuration_included: false},
        }}}), Buffer.from('\n')]);
    }],
  ];
  const originals = overrides.map(([owner, name, method]) => {
    const original = owner.prototype[name];
    owner.prototype[name] = method;
    return [owner, name, original];
  });
  const configuration = {hostRoot: directory, store, stagingParent: path.dirname(stageRoot),
    backupReadFactory: () => ({
      list: ({kind}) => json({files: [kind === 'root' ? root : marker], incompleteSearch: false}),
      readMetadata: ({kind}) => json(kind === 'root' ? root : marker),
      readMarker: () => Buffer.from(markerBytes),
      listObject: ({sha256}) => json({files: objects.filter(object => object.appProperties.sha256 === sha256), incompleteSearch: false}),
      readObjectMetadata: ({id}) => json(objects.find(object => object.id === id)),
      async *streamObject({id}) { yield Buffer.from(id === objects[0].id ? data : prefs); },
    }),
  };
  const frame = {object_count: 0, payload_bytes: markerBytes.length + data.length + prefs.length};
  const composition = fixtureBackupComposition(configuration, new DriveAuth(configuration), frame);
  composition.driveAuth.oauth = () => ({setCredentials() {}, refreshAccessToken() { assert.fail('Unexpected refresh'); }});
  composition.driveAuth.account = async () => ({account: grant.account, tokens: grant.tokens});
  const ordinary = restoreFixture({report(selector, body, state) {
    const suffix = replacement ? '-replacement' : completeMedia ? '-notebook' : '';
    const operation = selector.split('-')[0];
    assert.equal(selector, operation + suffix);
    const report = restoreReport(operation, body, state);
    report.operation = selector;
    report.report_version = replacement ? 3 : completeMedia ? 2 : 1;
    if (operation === 'prepare') {
      report.data.intent.archive_sha256 = hash(data);
      report.data.intent.restore_version = report.report_version;
      report.data.intent.complete_media = completeMedia;
      report.data.intent.staged_configuration_sha256 = null;
      if (completeMedia) {
        report.data.intent.actor = destinationToken.actor;
        report.data.intent.mode_sha256 = changedMode ? '0'.repeat(64) : destinationToken.sha256;
      }
      for (const summary of [report.data.preview.source, report.data.preview.target]) {
        summary.complete_media = completeMedia;
        summary.configuration_included = false;
      }
    } else if (report.data?.inspection) {
      report.data.inspection.complete_media = completeMedia;
      report.data.inspection.configuration_included = false;
    }
    return report;
  }});
  ordinary.state.status = 'desired-generation-observed';
  const observer = target.f.observer, run = observer.run.bind(observer);
  let modeReads = 0;
  observer.run = (action, packet) => {
    if (action === 'local-mode-choice') {
      assert.equal(packet.selector, 'inspect');
      assert.equal(packet.input_base64, null);
      modeReads++;
      return {contract_version: 1, status: 'observed', observation: structuredClone(observer.lastObservation),
        local_mode_raw: {status: 'reported', stdout_base64: Buffer.from(JSON.stringify(inspectedMode) + '\n').toString('base64')}};
    }
    if (action !== 'ordinary-restore') return run(action, packet);
    ordinary.observer.lastObservation = observer.lastObservation;
    return ordinary.observer.run(action, packet);
  };
  const restore = new OrdinaryRestoreHost({observer, io: target.f.io, beforeIO: () => target.f.portable.invalidate()});
  const notebookRestore = new OrdinaryRestoreHost({family: 'notebook', observer, io: target.f.io,
    beforeIO: () => target.f.portable.invalidate()});
  const staged = [];
  const restoreDestination = Object.freeze({target: identity, async stageDestination(source) {
    source.signal.throwIfAborted();
    assert.deepEqual({connection_id: source.connection_id, boot_id: source.boot_id}, identity);
    staged.push('receive');
    for (const [name, expected] of [['data/backup.json', data], ['portable-configuration.json', prefs], ['isolated-backup.json', markerBytes]]) {
      const chunks = [];
      await source.readFile(name, async chunk => { chunks.push(Buffer.from(chunk)); });
      assert.deepEqual(Buffer.concat(chunks), expected);
    }
    return Object.freeze({root: '/home/root/.private-backup-restore',
      async assertOwned(bounds) {
        assert.ok(bounds.current() && !bounds.signal.aborted);
        assert.equal(bounds.markerSha256, hash(markerBytes));
        staged.push('check');
        return true;
      },
      release(withLease) {
        return withLease(async bounds => {
          assert.ok(bounds.current() && !bounds.signal.aborted);
          staged.push('release');
          return true;
        });
      }});
  }});
  const close = async () => {
    try { await Promise.all([composition.dispose(), target.f.portable.dispose(), restore.dispose(), notebookRestore.dispose()]); }
    finally { for (const [owner, name, original] of originals) owner.prototype[name] = original; }
  };
  try { assert.equal((await composition.driveAuth.check()).status, 'connected'); }
  catch (error) { await close(); throw error; }
  const snapshot = () => ({...target.snapshot(), releases, modeReads, staged: [...staged],
    restoreSelectors: ordinary.calls.map(call => call.selector),
    restoreApply: ordinary.calls.findLast(call => call.selector.startsWith('apply'))?.input ?? null,
    restoreStatus: ordinary.calls.findLast(call => call.selector.startsWith('status'))?.input ?? null,
    prepareOperation: target.f.calls.find(call => call.action === 'portable-configuration' && call.selector === 'prepare')?.body?.operation ?? null});
  return {composition, observer, target, restore, notebookRestore, restoreDestination, close, snapshot};
}
