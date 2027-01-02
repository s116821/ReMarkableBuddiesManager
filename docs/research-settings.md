# Saved research policy

In the browser or desktop app, connect the tablet and read its settings.
Under **Research**, select **Edit research preference**, choose an option,
then select **Save research preference** to apply a change.

| Option | What Buddy saves on the tablet |
| --- | --- |
| Use default | Removes the override. The current preview defaults to **Automatic**. Older versions may report **Required** instead. |
| Required | Requires research for eligible Reader answers unless the question rules it out. A failed lookup can prevent an answer. |
| Disabled | Turns off web research. The model can still receive the question online. |
| Leave unchanged | Preserves the existing setting. No save is needed. |

With **Automatic**, a supported model can answer directly or choose to search
the web. For example, it can answer an arithmetic question directly and look up
a recent release when needed. A request to skip web search takes precedence.

Manager shows the policy reported by the connected Buddy version. In the
current preview, an absent `research_policy` and an explicit `null` both resolve
to Automatic. Their origins remain distinct (`default` and `declared-null`).
Clearing an explicit `null` removes the field even though the policy stays the same.

A verified save proves exact saved disk bytes only; runtime activation remains unverified. This interface does not acquire research, change request-level NoInternet, restart a service or promise adoption on a later request. Broad saved-configuration v1 inspection remains unchanged, including its unsupported research-policy entry; this editor uses a separate capability. Older hosts/unsupported producers refuse without raw-file or runtime fallback.

If a save outcome is unknown, do not retry automatically. Stop is not rollback. Check the original desired file explicitly; that proves only whether its desired bytes are currently present, not historical authorship. Up to eight unresolved originals remain in the surviving host process across renderer reload. They are not durable recovery after a host restart and are never silently evicted to admit another save.

Public setup and wired authentication follow the existing Manager guides. The host uses only its fixed config path and exact allowlisted inspect/prepare/apply/status selectors, with no Buddy admin API. No tablet or account is needed for synthetic local verification. Normal development checks include npm run lint, npm test, npm run build:development, npm run build, Python -m unittest discover -s tests/research_settings -v and npm run test:research-settings-hosts under an offscreen display on Linux. Existing CI additionally runs --packaged on frozen retained browser/Electron artifacts on Windows and Linux and checks upload-byte identity. Synthetic checks do not qualify actual tablet/runtime/provider behavior.

The complete consumer lifecycle lives in the central Docs change edit-saved-research-policy-companion. Implementation review, normal retained CI and publication must finish before claiming delivery.
