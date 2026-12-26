# Local capture witnesses

These files augment a launch owned by the workstation. Keep the complete asset tree
together. Use a per-launch Unix socket in an owner-only directory and set
`SENTROPIC_CAPTURE_SOCKET` only in that launch. The packaged observers send at most
one bounded witness per invocation and leave native approvals alone.

- Gemini CLI 0.71.1 loads the Gemini extension from `gemini/`. Keep the shared
  `common/` handler path available in the launched layout.
- Antigravity CLI 1.6.4 adds the `sentropic-remote-capture` group in `agy/hooks.json`.
  Use the quoted packaged handler command in place of the placeholder. Also
  attest the TUI selection, especially when the CLI is using a shared server.
- Muse 1.5.5-R11585.1 appends the two observer groups from
  `muse/settings-fragment.json` with the packaged command substituted. Connect the
  accepted main-session prompt and Stop events to a bounded spool.
- OpenCode 1.17.15 loads `opencode/tui.mjs` as a TUI plugin. Give the verifier a
  pinned, read-only GET transport to the matching local server selected by that
  launch. Keep the server private and check the live route before and after reads.

Preserve unrelated hook groups and remove only these entries on deactivation.
The h2a runtime loader supplies `readRemoteCaptureSelection(root, signal)`
to Cluster Mesh. This callback is trusted workstation code. It authenticates the
producer, verifies the foreground CLI and active main selection, pins the boot,
executable, cwd, transport or confined transcript and refuses ambiguous ownership.
Issue no selection when the authenticated producer expires, switches or ends.
The same launch must be reachable from the consent command and the serving worker.
Bind each receiver to the launched process. A payload's PID, path or session ID
is only a witness to compare against the independently verified selection.

The runtime also provides `readRemoteCaptureEvidence(target)` for installed
capabilities. Supply the observed binding and each bit's own current receipt.
This is separate from the selection callback and also applies to Codex and Vibe.
