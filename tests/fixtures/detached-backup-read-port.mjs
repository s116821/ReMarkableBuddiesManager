import assert from 'node:assert/strict';
import {createIsolatedBackupComposition} from '../../host/isolated-backup-composition.mjs';
import {BackupTransferFailure} from '../../host/isolated-backup-transfer.mjs';
import {IsolatedBackupReader} from './detached-isolated-backup-reader.mjs';

// Keep historical provider fixtures behind the same member stream used by the tablet.
export function fixtureProviderTransfer(selection, binding, frame) {
  return async (bounds, consume) => {
    const {root, marker, markerBytes} = selection;
    let calls = 0, remaining = 64 * 1024 * 1024;
    const read = async (method, query) => {
      if (++calls > 16384) throw new BackupTransferFailure('incomplete');
      const bytes = await binding[method]({...query, ...bounds, maxBytes: remaining});
      remaining -= bytes.length;
      if (remaining < 0) throw new BackupTransferFailure('incomplete');
      return JSON.parse(bytes);
    };
    return consume(frame, async ref => {
      bounds.signal.throwIfAborted();
      if (ref === marker || ref.sha256 === marker.sha256) return [markerBytes];
      let pageToken = null, candidate;
      const pages = new Set();
      const validate = file => {
        if (file.size !== String(ref.bytes) || file.trashed !== false ||
            file.mimeType !== 'application/octet-stream') throw new BackupTransferFailure('invalid');
        assert.deepEqual(file.spaces, ['appDataFolder']);
        assert.deepEqual(file.appProperties, {buddy_isolated: '1', kind: 'object', root: root.id,
          backup: root.backup, sha256: ref.sha256});
      };
      do {
        const page = await read('listObject', {rootId: root.id, backup: root.backup, sha256: ref.sha256,
          pageToken, maxEntries: 100});
        if (page.incompleteSearch || page.files.length > 100) throw new BackupTransferFailure('incomplete');
        for (const file of page.files) {
          if (candidate) throw new BackupTransferFailure('invalid');
          validate(file);
          candidate = file.id;
        }
        pageToken = page.nextPageToken ?? null;
        if (pageToken !== null) {
          if (pages.has(pageToken)) throw new BackupTransferFailure('invalid');
          pages.add(pageToken);
        }
      } while (pageToken !== null);
      if (!candidate) throw new BackupTransferFailure('invalid');
      const metadata = await read('readObjectMetadata', {id: candidate});
      validate(metadata);
      if (metadata.id !== candidate) throw new BackupTransferFailure('invalid');
      return binding.streamObject({id: candidate, sha256: ref.sha256, ...bounds, maxBytes: ref.bytes});
    });
  };
}

export function fixtureBackupReadPort(auth, frame) {
  return signal => {
    const opened = auth.openBackupRead(signal);
    if (opened.status !== 'qualified') return {status: opened.status};
    const {binding, signal: authority} = opened;
    const current = () => !authority.aborted && binding.isCurrent();
    const reader = new IsolatedBackupReader({binding});
    const readSelection = reader.readSelection.bind(reader);
    reader.readSelection = reference => {
      const selection = readSelection(reference);
      if (!selection) return null;
      const result = {...selection, reference, signal: AbortSignal.any([selection.signal, authority])};
      if (frame && typeof binding.streamObject === 'function') {
        result.transfer = fixtureProviderTransfer(selection, binding, frame);
      }
      return result;
    };
    const cancel = () => reader.cancel();
    authority.addEventListener('abort', cancel, {once: true});
    const dispose = reader.dispose.bind(reader);
    reader.dispose = () => {
      authority.removeEventListener('abort', cancel);
      return dispose();
    };
    return {status: 'qualified', reader, current};
  };
}

export function fixtureBackupComposition(configuration, driveAuth, frame) {
  const composition = createIsolatedBackupComposition({...configuration, openTabletRead: fixtureBackupReadPort(driveAuth, frame)});
  let closing;
  return {...composition, driveAuth,
    get preferencesPreviewAvailable() { return composition.preferencesPreviewAvailable; },
    dispose() {
      return closing ??= Promise.allSettled([composition.dispose(), driveAuth.dispose()]).then(([backup, auth]) => {
        if (backup.status === 'rejected') throw backup.reason;
        if (auth.status === 'rejected') throw auth.reason;
        return backup.value;
      });
    }};
}
