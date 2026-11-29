# Changelog

Versions follow Semantic Versioning. Release tags are `v` followed by the exact
`package.json` version. Released tags and assets are not replaced; fixes receive
a new version.

## [0.1.1] - 2026-11-29

### Steam client compatibility

- Restore native Quick Access and Bluetooth Settings discovery on Steam's
  Vite/ES-module client with Decky Loader 4. The plugin uses Decky's shared
  scope finder if a native renderer is no longer exported. The existing lookup
  remains available on webpack clients.
- Recognize the Settings renderer's new string quoting and verify Quick Access
  memo holders before patching. No changes to pairing data or connection history.

### Defensive retention hardening

- Weak renderer-identity caching and mount-scoped private patch ownership prevent
  retaining obsolete Settings route callables across repeated navigation.
- Diagnostic persistence uses a bounded drain instead of an accumulating chain
  of queued batches when the backend is slow. A timed-out diagnostic RPC stays
  guarded until it really settles, so backend failure cannot flood new requests.
- Diagnostic export refuses a partial report while persistence is blocked and
  rechecks buffered logs when completion races an export continuation. A total
  deadline keeps the panel responsive if new log entries keep arriving.
- Regression coverage includes repeated fresh renderer chains, cleanup replay,
  stopped-wrapper remounts, bounded log buffering, and failure recovery.

These changes are separate from the measured Steam webhelper incident on
2026-10-12. Profiling and isolation identified Deck Shelves' home observer work
as the immediate CPU cause and a failed CapyDeploy poller as another leak.
Bluetooth Order remained enabled while CPU/RSS fell. This source hardening is
not a claim that the installed 0.1.0 build caused that incident or that future
Steam/plugin combinations cannot expose different problems.

## [0.1.0] - 2026-10-11

Initial public release of **Bluetooth Order**.

### Features

- Reorders Steam's existing paired Bluetooth rows in Quick Access and Settings.
- Native order, most recently connected, name A–Z, and name Z–A modes.
- Optional connected-first priority and independently enabled menu overrides.
- Passive, persisted successful-connection history; disconnects retain recency.
- Redacted diagnostics, history reset, and one-button restoration of native order.

### Reliability and distribution

- Scoped mounted-QAM attachment with owned-reference restoration; no root reset
  or automatic service restart.
- Settings adapter recognizes verified shared Decky renderer-patch chains.
- Stale panels disable their controls and explain how to reopen after updating.
- Bounded backend waits, render-loop regressions, isolated QAM session tracking,
  and a hash-checked XML fallback for Decky's frozen Python runtime.
- Immediate observer shutdown skips subscription/retry work when cancellation
  races a completed connection on Python 3.11.
- Complete ESM release ZIP, pinned dependencies, checksums, and CI/release checks.

### Verification and known limits

- User confirmed QAM and Settings working on the tested Deck with Decky 3.2.10.
- Automated frontend, backend, and packaging tests cover sorting, lifecycle,
  observer behavior, archive safety, and release metadata.
- Connection history starts with observed transitions; it cannot reconstruct
  earlier use. Fresh installs default both overrides off.
- Steam UI changes and other plugins' route patches can affect attachment.
  Every TabMaster registration order is not verified.
- Interaction can hold visible ordering. Exact QAM unload restoration can remount
  native rows on a later render. Full boot/resume acceptance remains incomplete.

For installation, privacy, and rollback instructions, see the repository README.