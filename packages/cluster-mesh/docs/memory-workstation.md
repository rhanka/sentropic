# Workstation memory

The memory records what the owner of a workstation says to a CLI and the final
answers of that CLI. It gives them back when a session starts, whichever CLI
wrote them. The text stays in one local service, reached through a Unix socket.

## Commands

```sh
cluster-mesh memory attach                       # show what would change
cluster-mesh memory attach --apply               # add the hooks of every CLI
cluster-mesh memory attach --cli codex --apply   # one CLI, or several with commas
cluster-mesh memory detach --apply               # remove these hooks only
```

- Without `--apply`, nothing is written.
- `--apply` first copies each file next to itself, as `<file>.before-memory-attach-<date>`.
- Hooks of other tools stay where they are. A second `attach` changes nothing.
- A file that cannot be understood is refused and left as it is.
- After `attach`, open `/hooks` once in codex and trust the new entries. An update
  of the package does not change them, so codex does not ask again.
- A session already open keeps its old hooks. Start a new one.

## Check the installation before the first enrolment

Do this once, in a terminal opened for it and closed after it, with the Node that
will run the service. It uses a temporary folder: nothing is recorded, no CLI is
changed, and messaging stays off.

1. Install the published package, without starting its systemd unit.
2. Start the service on a temporary folder. The folder is in the home because the
   service refuses a disk where a dead lock cannot be recovered, such as `tmpfs`.

   ```sh
   NODE=<the Node of the service>; MESH=<the installed cluster-mesh command>
   CHECK=$(mktemp -d "$HOME/.mesh-check-XXXXXX")
   export XDG_STATE_HOME="$CHECK/state" XDG_RUNTIME_DIR="$CHECK/run"
   "$NODE" --version
   "$NODE" "$MESH" serve & PID=$!
   sleep 5; "$NODE" "$MESH" doctor; echo "doctor: $?"
   ```

3. Expect the version of that Node, then exactly this. On `wait  memory`, run the
   `doctor` line again a few seconds later.

   ```text
   ok    state folder
   ok    runtime folder
   ok    service
   ok    memory
   off   messaging
   ok    memory socket
   doctor: 0
   ```

4. Stop it, expect `serve: 0`, and delete the folder.

   ```sh
   kill "$PID"; wait "$PID"; echo "serve: $?"
   rm -rf "$CHECK"
   ```

5. Enrol only if every line is as expected. Otherwise stop here: nothing has been
   recorded, and nothing has to be undone but the installation.

## What each CLI records

| CLI | File | Recall block | Owner's text | Answers to question boxes | Final answer |
| --- | --- | --- | --- | --- | --- |
| Claude Code | `~/.claude/settings.json` | start, resume, after a compaction | yes | yes | yes |
| codex | `~/.codex/hooks.json` | start, resume, after a compaction | yes | yes, not verified on a live session | yes |
| Muse | `~/.config/muse/settings.json` | start, resume, after a compaction | yes | yes, not verified on a live session | yes |
| Vibe | `~/.vibe/hooks.toml` | start and resume; it has no compaction event | yes | yes | yes |
| agy | `~/.gemini/config/hooks.json` | first turn of a conversation | yes | no: its events do not carry them | yes, read from the end of its transcript |
| OpenCode | `~/.config/opencode/plugins/sentropic-memory.js` | every request, renewed after a compaction | yes | yes | yes |

Another CLI can join without a change here. It runs
`cluster-mesh memory hook --cli <name>` with one JSON object on standard input:

```json
{ "moment": "owner-text", "sessionId": "...", "startFolder": "/abs/path", "text": "..." }
```

`moment` is `start`, `compacted`, `owner-text`, `owner-answer`, `final-answer` or
`end`. The reply is a JSON object: `block` for the model, `notice` for the owner,
or nothing. A CLI that has no event before the first message adds `"opens": true`
to it, and gets the block in the reply. The CLI must also be enrolled.

## Privacy

- **Only an enrolled folder is recorded.** The hook looks at the folder where the
  session started. In any other folder it opens no connection, reads no
  transcript, writes nothing and prints nothing. A repository nested in the
  enrolled folder, such as a worktree or a clone, is not enrolled.
- **Secrets are masked before the text leaves the hook**, when their format is
  known: AWS, GitHub, Slack and `sk-` keys, JWT, and values written as
  `NAME_PASSWORD=...`, `..._TOKEN=...` or `api_key=...`. A turn that holds a
  private key is not sent. A password typed as an ordinary word is
  not recognised.
- **Names can be masked too.** Write one name on each line of
  `~/.local/state/sentropic/mesh/memory/masked-names.txt`, mode `0600`. Case,
  accents and separators do not matter. If others can read the file, nothing is
  recorded and the CLI shows `Memory off: memory-masked-names-unsafe`.
- **Machine-made turns are not the owner's words.** Notifications, wake-ups,
  scheduled prompts, messages of other sessions, sub-agents and delegated jobs
  are dropped. A text that starts like one of their frames is dropped as well,
  even when the owner typed it.

## When the memory is off

A hook ends within 2 s and never stops a CLI. If a session
starts without its recall block, it shows one line and works as usual, and the
model is told not to conclude that the memory is empty:

- `Memory is slow. The recall comes with your next message.`
- `Memory is opening. The recall comes with your next message.`: the service
  starts, or tries again after a failure.
- `Memory off: <reason>`: see the table.

Until a block has come, the hook asks for it again at each message of the owner.
What is said while the service does not answer is not recorded.

| Reason | What to do |
| --- | --- |
| `local-socket-missing`, `local-socket-refused` | Start the service: `cluster-mesh status` |
| `memory-authority-absent` | Enrol this CLI: `cluster-mesh memory enrol` |
| `memory-masked-names-unsafe` | Give the list of names the mode `0600` |
| others | `cluster-mesh memory doctor` |
