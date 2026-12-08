import {
  parseIsolatedBackupResult, parseIsolatedBackupBridgeResult, type BackupPreferencesRequest, type BackupPreferencesResult,
  type BackupRestoreRequest, type BackupRestoreResult,
  type IsolatedBackupBridgeRequest, type IsolatedBackupBridgeResult, type IsolatedBackupResult, type IsolatedBackupRequest,
  type IsolatedBackupDownloadResult, type IsolatedBackupInspection, type IsolatedBackupSelection,
  type IsolatedBackupStatus, type IsolatedBackupSummary,
} from '../host/isolated-backup-protocol.mjs';

export type IsolatedBackupAdapter = (request: IsolatedBackupBridgeRequest) => Promise<IsolatedBackupBridgeResult>;
import type {TabletDriveSetupState} from '../host/tablet-drive-setup-protocol.mjs';

type Target = Pick<BackupPreferencesRequest, 'connection_id' | 'boot_id'>;
type PreviewEditor<R> = {current: () => boolean; settle: (result: R) => void; discard: () => void; invocation?: string};

const previewLabels: Record<BackupPreferencesResult['status'], string> = {
  ready: 'Review the preference changes before confirming.',
  'no-change': 'This backup would make no saved preference changes.',
  busy: 'Another maintenance operation is active.',
  invalidated: 'Backup preview expired or was cancelled.',
  capacity: 'Check an unconfirmed import in Transfer preferences first.',
  unsupported: 'Installed Buddy does not support this preferences operation.',
  'not-dispatched': 'Could not prepare preferences from this backup.',
  unavailable: 'Backup preferences preview is unavailable.',
};

const labels: Record<IsolatedBackupStatus, string> = {
  scanning: 'Checking for cloud backups…',
  selecting: 'Checking the selected revision…',
  sources: 'Choose a previous tablet backup.',
  observed: 'Choose a backup revision.',
  empty: 'No backup revisions were found in the verified Drive location.',
  selected: 'Backup revision selected. Download and restore are separate steps.',
  unqualified: 'Cloud backup browsing is unavailable with this tablet’s current Drive setup.',
  'authorization-required': 'Buddy needs valid Google Drive authorization. Check the tablet’s Google Drive connection.',
  'recovery-authorization-required': 'Verify the tablet’s Google Drive connection before checking its previous backups.',
  'mode-required': 'Cloud backups can be browsed in Isolated backup or Local-only mode, or with no saved mode.',
  'tablet-busy': 'Buddy storage is in use. Try again after tablet maintenance is available.',
  unavailable: 'Could not check cloud backups. Check your Drive connection and try again.',
  invalid: 'Manager could not verify the backup information.',
  incomplete: 'The backup check was incomplete. Run a new scan to try again.',
  invalidated: 'The backup check is no longer current. Read tablet state again and run a new scan.',
  unsupported: 'This version of Buddy cannot provide the requested cloud backup information.',
  busy: 'Another backup check is still running.',
};
const downloadLabels: Record<IsolatedBackupDownloadResult['status'], string> = {
  downloading: 'Downloading and verifying the selected revision…',
  verified: 'Backup verified. All expected Buddy media is present.',
  unavailable: 'Backup download is unavailable on this Manager host.',
  invalid: 'The downloaded backup did not match the selected revision.',
  incomplete: 'Backup download was incomplete. Run a new scan to try again.',
  invalidated: 'Backup download was cancelled or expired.',
  'insufficient-space': 'There is not enough space to download this backup.',
  unsupported: 'This version of Buddy cannot download cloud backups.',
  unqualified: 'Cloud download is unavailable with this tablet’s current Drive setup.',
  'authorization-required': 'Buddy needs valid Google Drive authorization. Check the tablet’s Google Drive connection.',
  'recovery-authorization-required': 'Verify the tablet’s Google Drive connection before checking its previous backups.',
  'tablet-busy': 'Buddy storage is in use. Scan again after tablet maintenance is available.',
  'verification-failed': 'Manager could not verify the downloaded backup.',
  busy: 'Another backup download is still running.',
};

interface BackupView {
  busy: boolean;
  message: string;
  backups: IsolatedBackupSummary[];
  selected: IsolatedBackupSelection | null;
  selectedChoice: string | null;
  downloading: boolean;
  downloadAttempted: boolean;
  previewing: boolean;
  previewAvailable: boolean;
  inspection: IsolatedBackupInspection | null;
  cleanupPending: boolean;
  driveAction: 'verify' | 'connect' | 'setup' | null;
}

interface Pending {
  request: Extract<IsolatedBackupRequest, {action: 'scan' | 'choose-source' | 'select' | 'download'}>;
  operation: string | null;
  deadline: number;
  startedAt: number;
  source?: {backup: string; device: string};
  expected?: {backup: string; device: string; sha256: string};
}

const idle = 'Scan for isolated Buddy backups.';
const lostReply = 'Manager lost the reply to this backup check. You can start a new scan.';
const maxWaitMs = 65000;
const selectionMs = 120000;

export class IsolatedBackupController {
  state: BackupView = {busy: false, message: idle, backups: [], selected: null, selectedChoice: null,
    downloading: false, downloadAttempted: false, previewing: false, previewAvailable: false, inspection: null, cleanupPending: false, driveAction: null};
  private inspection: string | null = null;
  private owner: string | null = null;
  private waiting: Pending | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private expiry: ReturnType<typeof setTimeout> | undefined;
  private watchdog: ReturnType<typeof setTimeout> | undefined;
  private selectionDeadline = 0;
  private viewGeneration = 0;
  private disposed = false;
  private discardPreview: (() => void) | null = null;
  private readonly adapter: IsolatedBackupAdapter;
  private readonly changed: (state: BackupView) => void;
  private readonly pollMs: number;

  constructor(adapter: IsolatedBackupAdapter, changed: (state: BackupView) => void, pollMs = 500) {
    this.adapter = adapter;
    this.changed = changed;
    this.pollMs = pollMs;
  }

  private publish(changes: Partial<BackupView>) {
    this.state = {...this.state, ...changes};
    this.changed(this.state);
  }

  private async cancelOperation(operation: string, visibleGeneration?: number) {
    // An exact old operation cannot cancel its successor.
    let cleanupPending = true;
    try {
      const request = {version: 1, action: 'cancel', operation} as const;
      const result = parseIsolatedBackupResult(await this.adapter(request), request);
      cleanupPending = !('cleanupPending' in result) || result.cleanupPending;
    } catch {
      // The host may still be retiring private staging after transport fails.
    }
    if (!this.disposed && visibleGeneration === this.viewGeneration && cleanupPending) {
      this.publish({cleanupPending: true});
    }
  }

  clear(message = idle, reportCleanup = false) {
    clearTimeout(this.timer);
    clearTimeout(this.expiry);
    clearTimeout(this.watchdog);
    const operation = this.waiting?.operation ?? this.owner;
    this.clearPreview();
    this.waiting = null;
    this.owner = null;
    this.inspection = null;
    this.selectionDeadline = 0;
    const generation = ++this.viewGeneration;
    this.publish({busy: false, message, backups: [], selected: null, selectedChoice: null,
      downloading: false, downloadAttempted: false, previewing: false, previewAvailable: false, inspection: null, cleanupPending: false, driveAction: null});
    if (operation) void this.cancelOperation(operation, reportCleanup ? generation : undefined);
  }

  cancel() {
    this.clear(this.state.downloadAttempted ? downloadLabels.invalidated : idle, this.state.downloadAttempted);
  }

  dispose() {
    this.disposed = true;
    this.clear();
  }

  scan() {
    if (this.disposed || this.state.busy) return;
    this.clear();
    return this.start({version: 1, action: 'scan'});
  }

  chooseSource(choice: string) {
    if (this.disposed || this.state.busy || !this.inspection) return;
    const source = this.state.backups.find(backup => backup.reference === choice);
    if (source) return this.start({version: 1, action: 'choose-source', inspection: this.inspection, choice}, undefined, source);
  }

  async verifyDrive(verify: (current: () => boolean) => Promise<TabletDriveSetupState | undefined>) {
    if (this.disposed || this.state.busy || this.state.driveAction !== 'verify') return;
    const generation = ++this.viewGeneration;
    const current = () => generation === this.viewGeneration;
    this.publish({busy: true, message: 'Verifying the tablet’s Google Drive connection…'});
    let state: TabletDriveSetupState | undefined;
    try { state = await verify(current); } catch { state = 'unavailable'; }
    if (!current()) return;
    switch (state) {
      case 'status-verified':
        this.publish({busy: false, driveAction: null, message: 'The tablet verified its Google Drive connection. Scan for cloud backups again.'});
        break;
      case 'not-connected':
      case 'authorization-required':
        this.publish({busy: false, driveAction: 'connect', message: 'Connect this tablet to Google Drive, then return here to scan for backups.'});
        break;
      case 'mode-required':
        this.publish({busy: false, driveAction: 'setup', message: 'Save Local-only in Backup setup, then connect this tablet to Google Drive.'});
        break;
      case 'status-observed':
      case 'busy':
        this.publish({busy: false, message: 'The tablet needs maintenance access to verify Google Drive. Try again when Buddy storage is available.'});
        break;
      default:
        this.publish({busy: false, message: 'The tablet could not verify its Google Drive connection. Check the wired connection and try again.'});
    }
  }

  select(choice: string) {
    if (this.disposed || this.state.busy || !this.inspection) return;
    for (const backup of this.state.backups) {
      const revision = backup.revisions.find(row => row.reference === choice);
      if (!revision) continue;
      this.clearPreview();
      return this.start({version: 1, action: 'select', inspection: this.inspection, choice},
        {backup: backup.backup, device: backup.device, sha256: revision.sha256});
    }
  }

  download() {
    const {selected, busy, downloadAttempted} = this.state;
    if (this.disposed || busy || downloadAttempted || !this.owner || !selected ||
        performance.now() >= this.selectionDeadline) return;
    return this.start({version: 1, action: 'download', operation: this.owner, reference: selected.reference});
  }

  private clearPreview() {
    const discard = this.discardPreview;
    this.discardPreview = null;
    discard?.();
  }

  previewPreferences(target: Target, pause: () => Promise<boolean>, current: () => boolean,
    begin: (deadline: number) => PreviewEditor<BackupPreferencesResult> | null) {
    return this.preview(false, target, pause, current, begin);
  }

  previewRestore(target: Target, pause: () => Promise<boolean>, current: () => boolean,
    begin: (deadline: number) => (PreviewEditor<BackupRestoreResult> & {invocation: string}) | null) {
    return this.preview(true, target, pause, current, begin);
  }

  private async preview<R extends BackupPreferencesResult | BackupRestoreResult>(
    data: boolean, target: Target, pause: () => Promise<boolean>, current: () => boolean,
    begin: (deadline: number) => PreviewEditor<R> | null) {
    const {selected, inspection, busy, previewAvailable} = this.state;
    const operation = this.owner;
    if (this.disposed || busy || !previewAvailable || !operation || !selected || !inspection ||
        data && inspection.format === 6 && !inspection.completeMedia ||
        performance.now() >= this.selectionDeadline) return;
    const generation = ++this.viewGeneration;
    const preview = begin(this.selectionDeadline);
    if (!preview) return;
    this.discardPreview = preview.discard;
    this.publish({busy: true, previewing: true, previewAvailable: false, message: 'Preparing backup preview…'});
    const source = {version: 1, operation, reference: selected.reference,
      connection_id: target.connection_id, boot_id: target.boot_id} as const;
    const request: BackupPreferencesRequest | BackupRestoreRequest = data
      ? {...source, action: 'preview-restore', invocation: preview.invocation!,
        ...(inspection.format === 6 ? {format: inspection.format} : {})}
      : {...source, action: 'preview-preferences'};
    const live = () => generation === this.viewGeneration && current() && preview.current() &&
      performance.now() < this.selectionDeadline;
    const invalidate = () => { if (generation === this.viewGeneration) this.clear(previewLabels.invalidated, true); };
    try {
      if (!await pause() || !live()) return invalidate();
      const result = parseIsolatedBackupBridgeResult(await this.adapter(request), request) as R;
      if (!live()) return invalidate();
      if (result.status !== 'ready') this.discardPreview = null;
      preview.settle(result);
      this.publish({busy: false, previewing: false, previewAvailable: result.retryable,
        cleanupPending: result.cleanupPending, message: data && result.status === 'ready'
          ? 'Review the restore preview before confirming.' : data && ['unavailable', 'capacity'].includes(result.status)
            ? 'Backup data preview is unavailable.' : previewLabels[result.status]});
    } catch {
      if (generation === this.viewGeneration) this.clear(lostReply, true);
    }
  }

  private async start(request: Pending['request'], expected?: Pending['expected'], source?: Pending['source']) {
    ++this.viewGeneration;
    const startedAt = performance.now();
    const download = request.action === 'download';
    if (!download) clearTimeout(this.expiry);
    const attempt: Pending = {request, expected, source, operation: download ? request.operation : null,
      startedAt, deadline: download ? this.selectionDeadline : startedAt + maxWaitMs};
    this.waiting = attempt;
    this.watchdog = setTimeout(() => {
      if (this.waiting === attempt) this.clear(download ? downloadLabels.incomplete : labels.incomplete, download);
    }, Math.max(0, attempt.deadline - startedAt));
    if (download) {
      this.publish({busy: true, downloading: true, downloadAttempted: true, message: downloadLabels.downloading});
    } else {
      this.publish({busy: true, message: labels[request.action === 'select' ? 'selecting' : 'scanning'],
        selected: null, selectedChoice: null, downloadAttempted: false, previewAvailable: false, inspection: null, cleanupPending: false, driveAction: null});
    }
    try {
      const response = parseIsolatedBackupResult(await this.adapter(request), request);
      if (this.waiting !== attempt) {
        if (!download && response.operation) void this.cancelOperation(response.operation);
        return;
      }
      attempt.operation = response.operation;
      this.accept(attempt, response);
    } catch {
      if (this.waiting === attempt) this.clear(lostReply, download);
    }
  }

  private async poll(attempt: Pending, operation: string) {
    if (this.waiting !== attempt) return;
    try {
      const request = {version: 1, action: 'status', operation} as const;
      const response = parseIsolatedBackupResult(await this.adapter(request), request);
      if (this.waiting === attempt) this.accept(attempt, response);
    } catch {
      if (this.waiting === attempt) this.clear(lostReply, attempt.request.action === 'download');
    }
  }

  private accept(attempt: Pending, response: IsolatedBackupResult) {
    const {operation} = response;
    const chooseSource = attempt.request.action === 'choose-source';
    const scan = attempt.request.action === 'scan' || chooseSource;
    const download = attempt.request.action === 'download';
    if (performance.now() >= attempt.deadline) {
      this.clear(download ? downloadLabels.incomplete : labels.incomplete, download);
      return;
    }
    if (download) {
      if (!('inspection' in response)) {
        if (response.status === 'invalidated') this.clear(downloadLabels.invalidated, true);
        else this.clear(downloadLabels.invalid, true);
        return;
      }
      this.acceptDownload(attempt, response);
      return;
    }
    if ('inspection' in response) {
      this.clear(labels.invalid);
      return;
    }
    const {status} = response;
    if ((scan ? ['selecting', 'selected'].includes(status) : ['scanning', 'sources', 'observed', 'empty'].includes(status)) ||
        chooseSource && (status === 'sources' || status === 'observed' && (response.backups.length !== 1 ||
          response.backups[0].backup !== attempt.source?.backup || response.backups[0].device !== attempt.source.device))) {
      this.clear(labels.invalid);
      return;
    }
    if (status === 'scanning' || status === 'selecting') {
      if (!operation) throw Error('Backup operation refused');
      this.owner = operation;
      this.timer = setTimeout(() => { void this.poll(attempt, operation); }, this.pollMs);
      return;
    }

    const selected = response.selection, expected = attempt.expected;
    if (status === 'selected' && (!selected || !expected || selected.backup !== expected.backup ||
        selected.device !== expected.device || selected.sha256 !== expected.sha256)) {
      this.clear(labels.invalid);
      return;
    }
    this.waiting = null;
    clearTimeout(this.watchdog);
    if (operation) this.owner = operation;

    if (status === 'sources' || status === 'observed' || status === 'empty') {
      this.inspection = operation;
      this.publish({busy: false, message: labels[status], backups: response.backups});
    } else if (status === 'selected' && attempt.request.action === 'select') {
      this.publish({busy: false, message: labels.selected, selected, selectedChoice: attempt.request.choice});
      // The host can create the handle before our status response arrives.
      // Start our expiry at submission so the UI never extends host custody.
      this.selectionDeadline = attempt.startedAt + selectionMs;
      this.expiry = setTimeout(() => this.clear('The backup selection expired. Run a new scan.', this.state.downloadAttempted),
        Math.max(0, this.selectionDeadline - performance.now()));
    } else if (status === 'busy' && attempt.request.action !== 'scan') {
      this.publish({busy: false, message: labels.busy});
    } else {
      this.inspection = null;
      this.publish({busy: false, message: labels[status], backups: [],
        driveAction: status === 'recovery-authorization-required' ? 'verify' : null});
    }
  }

  private acceptDownload(attempt: Pending, response: IsolatedBackupDownloadResult) {
    const {status, inspection, cleanupPending} = response;
    if (status === 'downloading') {
      this.timer = setTimeout(() => { void this.poll(attempt, response.operation); }, this.pollMs);
      return;
    }
    if (inspection && inspection.markerSha256 !== this.state.selected?.sha256) {
      this.clear(downloadLabels.invalid, true);
      return;
    }
    this.waiting = null;
    clearTimeout(this.watchdog);
    if (status === 'invalidated') {
      clearTimeout(this.expiry);
      this.selectionDeadline = 0;
      this.owner = null;
    }
    this.publish({busy: false, downloading: false, cleanupPending, inspection, previewAvailable: status === 'verified',
      driveAction: status === 'recovery-authorization-required' ? 'verify' : null,
      ...(status === 'invalidated' ? {selected: null, selectedChoice: null} : {}),
      message: inspection?.completeMedia === false ? 'Backup verified. Some media was omitted.' : downloadLabels[status]});
  }
}
