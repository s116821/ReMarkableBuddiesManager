# Google Drive on your tablet

Buddy owns its Google Drive connection on the tablet. In either Manager
edition, open **Backup & sync → Google Drive**. If the tablet is disconnected,
reconnect it by USB and select **Read tablet state**.
[Wired setup for Linux and Windows](wired-observation.md)

The backup preview keeps local operations such as storage-mode review,
ordinary archive export and restore, and supported checks of previously
started tablet operations. A supported tablet can also review removal of its
saved Drive credential. Removal leaves backups in Drive and does not revoke
provider access.

In **Backup & sync → Cloud backups**, use **Scan for cloud backups** with a
connected tablet. A supported Buddy installation can list revisions from its
verified Drive location and check the marker for the revision you select.
The tablet performs these reads. If a previous-tablet backup needs Drive
authorization, select **Verify tablet’s Drive connection**. Buddy checks its
connection and can renew an existing grant on the tablet when maintenance is
available. After verification, select **Scan for cloud backups** again. If
Buddy needs a new grant, use **Connect this tablet…** in Google Drive setup.

After selecting a revision, choose **Download and verify**. A packaged
Manager with its Buddy verifier checks the complete archive in private
temporary storage. It reports whether the backup omitted any media.
You can review included preferences before applying them.

To recover a previous tablet’s Buddy notebook data, connect the replacement by
USB and connect its Buddy installation to the same Google account with the
same supported Buddy app registration. With empty, initialized Buddy storage
in Local-only mode or with no saved mode, scan for backups and choose
**Browse revisions** on the previous backup. Select a revision and download
it. **Preview backup data restore** appears when Manager verifies a compatible
data-only notebook package with complete media. Review the preview, then
choose **Confirm notebook restore**. The replacement keeps its own identity,
storage mode and saved settings.

[Restore a local archive or check an unconfirmed result](ordinary-restore.md)

## Connect a supported tablet

After **Read tablet state**, use **Backup setup** to save Local-only if
the tablet has no saved storage mode. Then select **Connect this tablet…**
and complete Google consent in the browser. Buddy on the tablet opens the authorized grant
and reports the account it verified. Use **Check tablet’s Drive connection**
to see whether the tablet has saved credentials and when it last recorded a
backup status. This read works while supported Buddy installations are
running. It does not check Google, refresh the credentials, or start a backup.
Only a verified consent result identifies the account. Consent itself still
requires access under the tablet’s ordinary storage maintenance rules.

An installed Buddy build needs the tablet-owned Drive consent operation and
its distribution’s Google registration. If consent is unavailable on the
selected tablet, use its supported release or keep using ordinary local
archives. The previous Manager grant is unrelated to this setup.

The tablet decides whether an isolated backup can reconnect. If it kept the
original backup identity when the grant was removed, reconnecting with the
same Google account keeps that backup collection. Older profiles that lack
this tablet record show recovery required before opening Google sign-in.

If the consent response is lost after it reaches the tablet, use the explicit
connection check before starting another attempt. The check reports the
tablet’s current state and cannot confirm the history of the earlier attempt.
