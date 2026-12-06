# Manager contribution entry

Read [central public guidance](https://github.com/s116821/RemarkableBuddiesDocs/blob/main/AGENTS.md)
and [Manager guide](https://github.com/s116821/RemarkableBuddiesDocs/blob/main/docs/manager-foundation.md).
All OpenSpec canonical specs, changes, archives, config and workflow skills live
in Docs. Link the central change and the Manager implementation PR when changing
specified behavior.

Follow the shared [development validation policy](https://github.com/s116821/RemarkableBuddiesDocs/blob/main/CONTRIBUTING.md#development-validation).
Build the changed app and exercise relevant end-to-end behavior with the authorized
development tablet when available. Use local emulation or simulation only while the
coordinated operator is using the tablet or when you lack authorized hardware.
Keep automated checks and release fixtures in existing CI. Source review and
formatting may proceed locally.

Keep scoped semantic PR titles, exactly `# Summary` plus concise bullets in PR
bodies, and evidence in comments.
Coordinate exact Docs/code heads and merge order with independent review and CI.
Sync the canonical specification and archive the completed OpenSpec change after verification.

Keep the renderer sandboxed; expose narrow host capabilities only. Never add a
Buddy admin API. Git tags remain the version authority. Reserve 1.0 for the
integrated release.
