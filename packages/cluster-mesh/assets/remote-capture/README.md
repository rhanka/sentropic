<!-- SPDX-License-Identifier: Apache-2.0 -->

# Local capture witnesses

The assets in this directory, including the JSON hook and extension files, are
licensed under Apache-2.0. See the Cluster Mesh package's LICENSE and NOTICE.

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

## h2a launcher contract

Import `launchRemoteCapture`, `createRemoteCapturePorts`, `captureShareBinding`
and `captureBindingProof` from `@sentropic/cluster-mesh/workstation/capture-launcher`.
Call `launchRemoteCapture(context, [tool, '--', ...nativeArgs])` for a known
native terminal. Use a stable launch root and the exact native target, including
SID, host generation, incarnation, native ID, CLI host, socket path, PID and
start time. Supply the same canonical, owner-only runtime directory to the
launcher and the consent and serving processes. `targetForRoot` resolves the
current native target for the supplied root from trusted local inventory.

- `activation` supplies the pinned executable and interpreter, the digest of
  the complete observer tree, and a version-qualified child-only overlay.
  Preserve unrelated hook groups. Supply an explicit clean `env` and restrict
  the overlay to the CLI's activation variables and arguments. The launcher
  inherits its own environment when `env` is absent.
- Supply kernel-backed Unix peer credentials and an OS lock that releases when
  its owner exits. `observe` independently verifies the live main selection.
  `producer` must attest the actual native invocation and reject tool
  subprocesses, even when they inherit the socket variables and execute the
  staged observer from the same directory. Return no activation for versions
  where h2a cannot establish that distinction. OpenCode also requires the
  authenticated TUI child to be the peer and a pinned private GET client with
  redirect following disabled before issuing the request.
- Install `readRemoteCaptureSelection` and `readRemoteCaptureEvidence` from
  `createRemoteCapturePorts(context)` on the local h2a runtime. Selection is a
  metadata probe and can run before consent. The root sent by consent and
  serving has identity `JSON.stringify([sid, generation, incarnation, shareRevision])`.
  The launcher registers before that revision exists. The port checks the
  terminal process and target tuple, then binds the selection to the requested
  share identity. The selection source key stays stable while the verified
  process, main conversation and transcript or route remain current.
- `authorize` receives the launch binding. Resolve the active local grant and
  exclusions for that target, and use `captureShareBinding(binding, target, revision)`
  to bind it to the current revision. Compare `captureBindingProof(sharedBinding, target)`
  with the grant's capture proof. Return the authorized revision or `null`.
  `authorizeReader` receives the share-bound binding and
  revision and must verify the serving peer. Content RPCs require both checks
  and the exact requested revision. The evidence port binds its result to the
  authorized revision and uses independent, current receipts for each capability
  bit claimed as installed-qualified. Synthetic fixtures qualify no installations.
- Gemini, Antigravity and Muse keep the witnessed selection across idle periods
  while the independent live checks agree. OpenCode also needs its current TUI
  heartbeat. Muse retains completed turns in memory for the grant. It shows a
  size marker for oversized text and a partial-history marker when a fully
  parsed main-session hook exceeds the wire frame limit. Oversized stdin is
  dropped because it cannot establish the hook's identity within the input bound.
- Before issuing a Muse observer challenge, the launcher checks the local
  grant for the existing selection. Observers wait for the validated challenge
  before reading hook stdin and never retry bytes on a new connection. Without
  a grant Muse forwards selection metadata only. Prompts, replies and loss markers must still match
  that selection and grant after producer attestation and at publication.
- Renewal keeps the verified selection and source key and resets the former
  revision's reads, pending prompt and spool. Detached witness work is bounded
  to eight frames and 256 KiB across running and queued work. Overload drops new
  frames. A witness expires after two seconds or when the launcher closes.
  `producer` and `observe` must settle promptly on cancellation. The running
  slot remains charged until the callback settles, and queued frames expire
  independently.
- `unavailable` means the native CLI was not started. A second launch for the
  same active target throws. Use `deactivateRemoteCapture` to retire capture
  without ending the native CLI. The host owns CLI process supervision when the
  launcher dies.

The trust boundary for selection metadata and deactivation is the workstation
UID. These RPCs do not check a serving credential. Per-operation isolation for
same-UID tool processes requires a host authorization policy beyond this
contract. The asset digest comes from qualified host metadata. It is the
hex SHA-256 of the JSON array of `[relativePath, hexSha256OfFile]` pairs for the
unmodified tree, visiting each directory's entries in lexicographic order and
recursing at each directory entry. A public digest helper is pending.
