import path from 'node:path';
import {DriveAuth} from './drive-auth.mjs';
import {DriveStore} from './drive-store.mjs';
import {IsolatedBackupDownload} from './isolated-backup-download.mjs';
import {createIsolatedBackupDrive} from './isolated-backup-drive.mjs';
import {IsolatedBackupHost} from './isolated-backup-host.mjs';
import {IsolatedBackupStaging} from './isolated-backup-staging.mjs';
import {IsolatedBackupVerifier} from './isolated-backup-verifier.mjs';

// The trusted host predicate owns evidence of publisher namespace visibility.
// It receives the identity of this exact capture without the credentials.
export function createQualifiedBackupReadFactory(acceptNamespace, createDrive = createIsolatedBackupDrive) {
  return capture => {
    if (typeof acceptNamespace !== 'function') return null;
    let accepted;
    try {
      accepted = acceptNamespace(Object.freeze({
        clientId: capture.registration.clientId,
        permissionId: capture.grant.account.permissionId,
        clientDigest: capture.clientDigest,
        grantDigest: capture.grantDigest,
      }));
      // Refusal is synchronous even if a misconfigured predicate returns a promise.
      if (accepted instanceof Promise) void accepted.catch(() => {});
    } catch {
      return null;
    }
    return accepted === true ? createDrive(capture) : null;
  };
}

// Trusted host composition. Product entry points leave the read and stage
// inputs absent until the applicable installed and namespace qualification.
export function createIsolatedBackupComposition({hostRoot, store = new DriveStore(),
  backupReadFactory = null, stagingParent = null, excludedRoots = [], tabletOwnsProvider = false}) {
  const driveAuth = new DriveAuth({store, backupReadFactory, tabletOwnsProvider});
  const coordinator = !tabletOwnsProvider && backupReadFactory && stagingParent ? new IsolatedBackupDownload({
    staging: new IsolatedBackupStaging({python: store.python, parent: stagingParent,
      excludedRoots: [store.root, ...excludedRoots]}),
    verifier: new IsolatedBackupVerifier({resourceRoot: path.join(hostRoot, 'buddy-oracle'), python: store.python}),
  }) : null;
  let closing;

  async function downloadSelection(operation, reference) {
    const capture = isolatedBackup.captureDownload(operation, reference);
    if (!capture) return {status: 'invalidated', inspection: null, cleanupPending: false};
    if (!coordinator) return {status: 'unavailable', inspection: null, cleanupPending: false};
    return coordinator.download(capture);
  }
  const isolatedBackup = new IsolatedBackupHost({driveAuth, downloadSelection,
    releaseSelection: (operation, reference) => coordinator?.release(operation, reference)});

  const sourceHandoff = (operation, reference, current) => async (consume, signal) => {
    if (closing || signal.aborted || current && !current() ||
        !isolatedBackup.takeVerifiedHandoff(operation, reference)) {
      return {status: 'invalidated', cleanupPending: false};
    }
    let release;
    const abort = () => {
      release ??= coordinator.release(operation, reference).catch(() => ({cleanupPending: true}));
    };
    signal.addEventListener('abort', abort, {once: true});
    let result, retired;
    try {
      result = await coordinator.handoff(operation, reference, consume);
    } catch {
      result = {status: 'unavailable', cleanupPending: false};
      abort();
    } finally {
      signal.removeEventListener('abort', abort);
      // Release joins handoff. Await only from outside its consumer.
      retired = await release;
    }
    return retired?.cleanupPending ? {...result, cleanupPending: true} : result;
  };

  return Object.freeze({
    tabletOwnsProvider,
    driveAuth,
    isolatedBackup,
    downloadSelection,
    async prepareRestore(operation, reference, {restore, target, stageDestination, invocation, signal, current, releaseAttempt}) {
      if (closing || !coordinator || typeof stageDestination !== 'function') {
        return {status: 'unavailable', preview: null, cleanupPending: false};
      }
      if (!isolatedBackup.canHandoff(operation, reference)) {
        return {status: 'invalidated', preview: null, cleanupPending: false};
      }
      return restore.prepareHandoff(target, sourceHandoff(operation, reference, current),
        stageDestination, {invocation, signal, current, releaseAttempt});
    },
    get preferencesPreviewAvailable() { return !closing && !!coordinator; },
    async preparePreferences(operation, reference, {portable, target, signal, current, releaseAttempt} = {}) {
      if (closing || !coordinator || typeof portable?.prepareHandoff !== 'function') {
        return {status: 'unavailable', preview: null, cleanupPending: false};
      }
      if (!isolatedBackup.canHandoff(operation, reference)) {
        return {status: 'invalidated', preview: null, cleanupPending: false};
      }
      return portable.prepareHandoff(target, sourceHandoff(operation, reference, current), {signal, current, releaseAttempt});
    },
    dispose() {
      if (!closing) {
        const completion = Promise.withResolvers();
        closing = completion.promise;
        Promise.allSettled([isolatedBackup.dispose(), driveAuth.dispose(), coordinator?.dispose()])
          .then(results => {
            const failed = results.find(result => result.status === 'rejected');
            if (failed) completion.reject(failed.reason);
            else completion.resolve(results[2].value);
          });
      }
      return closing;
    },
  });
}
