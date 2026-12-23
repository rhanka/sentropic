# Optional live text for a shared Claude Code session

The transcript remains the source of completed blocks. The workstation can also take cumulative prefixes of the current assistant text from a local MessageDisplay hook. This only affects display latency. Installing or enabling a hook is a separate operator decision.

## Wiring for a host integrator

1. Reserve a short, private socket path under the user's runtime directory. Its existing parent must be owned by that user with mode 0700, with no symlink components. Set `SENTROPIC_MESSAGE_DISPLAY_SOCKET` to the absolute pathname in the workstation runner and in the hook environment. Use a distinct socket for each runner. The pathname must fit in 100 UTF-8 bytes.
2. For an eligible CLI version, register a MessageDisplay command hook that feeds the adapter below on stdin. Launch it asynchronously with no shell interpolation of message data. Do not write a copy of the input or log stdout or stderr. The command entry point in the built package is `dist/workstation/conversation/message-display.js` under Node.
3. Supply one JSON object per invocation. The adapter accepts the following normalized input, up to 65,536 UTF-8 bytes including the envelope. Match the main transcript's exact session ID, absolute path, cwd and assistant message ID. Send the full text so far every 100–600 ms. Keep one ID for the same growing text block. A later sample covers any missed intermediate one.

```json
{"hook_event_name":"MessageDisplay","session_id":"11111111-2222-4333-8444-555555555555","transcript_path":"/synthetic/projects/-work/11111111-2222-4333-8444-555555555555.jsonl","cwd":"/work","message_id":"msg_demo","role":"assistant","type":"text","text":"Build pass"}
```

This is the adapter contract. Verify the installed vendor version's event shape before connecting it. If it supplies fragments, the local producer must assemble them by message ID. If it cannot distinguish visible top-level assistant text from other content, leave the adapter disabled. Never map thinking, tool arguments, agent messages, context, images or attachments into text. Unknown fields cause rejection.

The runner listens on a 0600 Unix socket only when configured. It accepts at most eight simultaneous connections, each carrying one message. The hook checks the owner and mode, abandons a stalled socket after 100 ms and prints nothing. No live text leaves without an open, authorized watch and an active turn. Only the newly appended suffix becomes content_delta. A conflicting finished block signals a gap so the reader can obtain a fresh snapshot. Neither paths nor hook envelopes enter trunk records.

The synthetic probe is `make test-cluster-mesh SCOPE=tests/workstation/conversation/display.spec.ts ENV=test-cm-conversation`. No production hook or vendor settings are installed by these files.
