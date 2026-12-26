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
Use `launchRemoteCapture(context, argv)` from
`@sentropic/cluster-mesh/workstation/capture-launcher`. Activation requires a
version-qualified child-only plan and independently observed main selection.
The host supplies kernel peer credentials, an OS lock and local authorization.
The launcher checks the live foreground process and compares the challenged
witness against the independent selection.

Install the callbacks from `createRemoteCapturePorts(context)` in the local
runtime for consent and serving. Both processes use the same private runtime
directory and target identity. The evidence callback uses per-bit test receipts
for the exact installed tuple. The launcher returns unavailable in the absence
of a qualified activation plan.
