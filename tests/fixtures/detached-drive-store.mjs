import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DriveReadGuard } from './drive-read-guard.mjs';
import { DriveStore as ReceiptStore } from '../../host/drive-store.mjs';

export class DriveStore extends ReceiptStore {
  constructor(options = {}) {
    super({script: fileURLToPath(new URL('./detached_drive_store.py', import.meta.url)), ...options});
  }
  client() { return this.operation({ operation: 'read-client' }); }
  grant() { return this.operation({ operation: 'read-grant' }); }
  openReadGuard({clientDigest, grantDigest, signal}) {
    const helper = path.join(path.dirname(this.script), 'drive-read-guard.py');
    return DriveReadGuard.open({python: this.python, helper, root: this.root, clientDigest, grantDigest, signal});
  }
  save(value, client_digest, grant_digest) { return this.operation({ operation: 'save', value, client_digest, grant_digest }); }
  disconnect(client_digest, grant_digest) { return this.operation({ operation: 'disconnect', client_digest, grant_digest }); }
}
