# Google Drive on your tablet

Buddy owns its Google Drive connection on the tablet. Open **Backup & sync →
Google Drive** in either Manager edition. If the tablet is disconnected,
reconnect it by USB and select **Read tablet state**.
[Wired setup for Linux and Windows](wired-observation.md)

This release of Manager does not have a tablet Drive status or consent
operation. For a connected tablet, Manager shows that Drive status is
unavailable. You can still use [ordinary archive export and restore](ordinary-restore.md)
for eligible tablet data.

Earlier Manager releases offered a separate Google account sign-in. This
release retires that sign-in. It leaves previous grant files, tablet credentials
and cloud backups untouched. It does not use an earlier Manager grant to infer
the tablet's account or backup state.
