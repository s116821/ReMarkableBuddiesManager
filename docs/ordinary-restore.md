# Restore an ordinary Buddy archive already on the tablet

Both browser/local-helper and Electron provide the same **Restore an archive already on this tablet** section. Read tablet state, enter the archive's full path on that wired tablet, then **Preview restore**. The preview explains how archived Buddy data will be added while keeping current records. It shows media completeness and whether saved settings are included separately without being applied. Credentials are not changed. Exact manifest/object counts and supported storage formats are available under **Technical details**.

The archive must already be on the tablet. This flow does not download a backup, set up an empty/replacement tablet, restore native reMarkable pages or check running Buddy. Some archive media may intentionally be absent; missing promised data or corrupt/incompatible archives refuse without inventing success.

The path clears from the draft and actual field on submission, is not saved and is absent from the preview. **Confirm restore** is a separate deliberate action. Buddy's guarded restore adds data without replacing current records. The tool does not restart Buddy, apply saved settings, change credentials or automatically retry a restore.

If the restore result is unconfirmed, use **Check this restore** instead of trying the same attempt again. A later check may find the expected data on the tablet; that does not change or confirm the earlier restore result. If a check cannot find the expected data, it does not prove earlier changes were undone. An attempt that stopped before updating current data is shown separately: temporary files may remain, and the tool does not automatically retry or remove them. Successful data checks do not verify running Buddy, native pages or activated settings.

**Show earlier restore attempts** reads only this computer's saved-in-memory attempt list. Earlier results remain visible while a genuinely new restore is prepared within capacity; a new attempt does not retry or refresh an older one. **Stop restore wait** stops waiting for the captured attempt, not its past effects. Before an attempt reference is known, a tablet-side archive check may still finish after the UI stops waiting.

Previews expire after two minutes. This process can keep private information for checking an earlier attempt for at most thirty minutes without renewal, with eight retained attempt slots and thirty-two executing actions per slot. Expired attempts still occupy their individual slots; available slots may be used for a new deliberate restore. Full capacity refuses without dropping older results. Restart/expiry cannot reconstruct a lost original from its displayed reference or a newly entered path.

That legacy section supports ordinary format1 archives and an existing ordinary local-only Store. Read the technical contract for exact not-dispatched/not-activated/unknown/restored/desired-generation-observed distinctions; the plain UI preserves these distinctions and offers their raw state identifiers only in optional details.

## Notebook archives

To restore a file by its tablet path, open **Restore a notebook archive on this tablet**. It accepts ordinary format 4 and compatible format 6 archives created by that tablet’s existing local Buddy store. Choose **Preview notebook restore**, review the result, then **Confirm notebook restore**. The source archive and resulting data must have complete media.

For a cloud backup, select a verified format 6 revision in **Cloud backups** and choose **Preview backup data restore**. On the original tablet the restore adds archived conversations to its current history. On a replacement tablet Buddy storage must already be initialized and empty, and the backup must contain data only. The preview identifies the replacement before you confirm. Imported turns keep their original authors and new turns belong to the replacement tablet. Applying portable preferences has its own confirmation.

The notebook flow has the same private-input clearing, deliberate confirmation, original-attempt checking and honest uncertainty behavior described above. It keeps its own bounded in-memory attempts. Each reference belongs to one restore family. Both share the same maintenance lock with every other operation. Disconnect and observation changes invalidate previews, and closing the host disposes of private originals. Download and verification belong to Cloud backups. Restore only changes Buddy-owned data on disk.

Notebook transport uses only `prepare-notebook`, `apply-notebook` and `status-notebook`, with request/report version2. It retains the exact original fourteen-field intent and existing version1 path-fingerprint domains. There is no fallback to legacy commands when the installed producer lacks notebook support. Successful Apply reports verified disk readback; a successful Status reports the current desired generation with that flag false and preserves the original Apply outcome.

## Manual producer equivalent

Ordinary repository tools and the public producer contract suffice; no private account, plugin or board is required. Use the existing identity-verified wired SSH setup and fixed command below with selector exactly `prepare`, `apply` or `status`:

```text
/usr/bin/env -i HOME=/home/root PATH=/opt/bin:/usr/bin:/bin REMARKABLE_BUDDIES_CONFIG=/home/root/.config/remarkable-buddies/config.json /opt/bin/reader-buddy --restore-operation SELECTOR --restore-input -
```

Send one bounded JSON packet through private stdin followed by EOF. Prepare is exactly `{restore_version:1,operation:NEW_NONNIL_UUID,source:EXACT_ABSOLUTE_TABLET_ARCHIVE_PATH}`. Read the full preview before authorizing mutation. Retain the returned original fourteen-field intent and exact source privately in bounded process memory; Apply and Status use exactly `{source:ORIGINAL_SOURCE,intent:ORIGINAL_INTENT}`. No path in shell arguments/environment/history, no raw packet logging/persistence, no second Apply, condition substitution, rollback or stage-cleanup shortcut. Status is explicit and read-only. Complete stdin/report cap is16,384bytes; the later original packet must fit before treating Prepare as usable. Preserve the existing finite transport deadlines.

The central `restore-ordinary-archive-companion` change owns the detailed consumer contract, literal vectors and current qualification record. The unchanged ordinary-owned-restore capability/archived producer contract owns safe roots, overlap, configuration/source fingerprint domains, ordinary Store custody, same-mutex additive publication and complete desired readback. Source/synthetic helper/UI results alone do not establish retained Windows/Linux, real tablet/native or runtime qualification; exact reviewed results must identify which gates passed.

For the notebook family, select the corresponding explicit notebook command above and send `restore_version:2` to Prepare. Apply and Status still use the unchanged original `{source,intent}` packet. Central `restore-notebook-archive-companion` documents this consumer; the archived `restore-ordinary-notebook-archive` producer contract documents its same-actor notebook custody and lineage rules.
