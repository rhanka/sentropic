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
  These copies are never deleted, and hold what the file held: remove them yourself.
- A JSON file written on one line is written back with an indent. The copy keeps
  the exact bytes. `detach` leaves the indent, the last new line it had to add to
  a Vibe file, and only the last of two equal keys: the copy has the original.
- A copy keeps the mode of its file. If others can read the file, they can read the copy.
- Do not change the settings of a CLI while `--apply` runs. A change written just
  before the new file takes its place is lost.
- If `--apply` is killed, it can leave `<file>.<letters and digits>.tmp`. Remove it.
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
   service needs ext4, xfs, btrfs or f2fs, and a valid `/etc/machine-id`.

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

What is proven, by version of Node:

| Node | Proof |
| --- | --- |
| 26 | CI: all the tests, and `serve` and `doctor` from the installed package |
| 22 and 24.15 | CI: the tests of the local service, not those of the memory and not the installed package |
| 24.18.0 | this check, on the workstation |
| other versions, 24.21.0 for instance | not covered |

## What each CLI records

| CLI | File | Recall block | Owner's text | Answers to question boxes | Final answer |
| --- | --- | --- | --- | --- | --- |
| Claude Code | `~/.claude/settings.json` | start, resume, after a compaction | yes | yes | yes |
| codex | `~/.codex/hooks.json` | start, resume, after a compaction | yes | yes, not verified on a live session | yes |
| Muse | `~/.config/muse/settings.json` | start, resume, after a compaction | yes | yes, not verified on a live session | yes |
| Vibe | `~/.vibe/hooks.toml` | start and resume; it has no compaction event | yes | yes | yes |
| agy | `~/.gemini/config/hooks.json` | first turn of a conversation | yes | no, see below | yes, read near the end of its transcript |
| OpenCode | `~/.config/opencode/plugins/sentropic-memory.js` | every request, renewed after a compaction | yes | yes | yes |

Not verified for agy 1.6.1, because it needs a live session:

- **Answers to question boxes.** The documentation shipped with agy says that
  `PostToolUse` does not receive the result of the tool, so nothing is recorded.
- **Sub-agents.** The same documentation names no field that marks them. A
  sub-agent whose `lastUserInput` is empty is dropped. One that carries its task
  there would be recorded as the owner's words.

To settle both, in a throwaway folder with nothing private in it:

1. Copy `~/.gemini/config/hooks.json`, then add this entry to it:

   ```json
   "capture": {
     "SessionStart": [{ "command": "umask 077; (cat; echo) >> /tmp/agy-hooks.jsonl; echo '{}'" }],
     "PreInvocation": [{ "command": "umask 077; (cat; echo) >> /tmp/agy-hooks.jsonl; echo '{}'" }],
     "PostToolUse": [{ "matcher": "*", "hooks": [{ "command": "umask 077; (cat; echo) >> /tmp/agy-hooks.jsonl; echo '{}'" }] }],
     "Stop": [{ "command": "umask 077; (cat; echo) >> /tmp/agy-hooks.jsonl; echo '{}'" }]
   }
   ```

2. Start agy there and type: "Use ask_question to ask me red or blue." Answer red.
3. Type: "Start one sub-agent that only replies hello." Wait for its end, then quit.
4. Put the copy of `hooks.json` back.
5. In `/tmp/agy-hooks.jsonl`, look for `red` in the `PostToolUse` lines. Then
   compare the lines of the second `conversationId` with those of the first: its
   `lastUserInput`, and any field that only it has.
6. Look for the same answer in the file named by `transcriptPath`, then delete
   `/tmp/agy-hooks.jsonl`.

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
  One exception for codex, Muse, Vibe and agy: if the hook's own note about the
  session cannot be read, it looks at the current folder, which must be enrolled
  too. The text then goes to the memory of that folder, and a scheduled prompt
  declared before can be recorded as the owner's words.
- **Secrets are masked before the text leaves the hook**, when their format is
  known: AWS, GitHub, Slack and `sk-` keys, JWT, the value of
  `Authorization:` or after `Bearer`, the password in `user:pass@host`, and a value
  given with `=` or `:` to a name that ends with `password`, `passwd`, `_pass`,
  `pwd`, `passphrase`, `mot de passe`, `mdp`, `secret`, `token`, `api_key`,
  `secret_key`, `access_key` or `private_key`. A password typed as an ordinary word,
  or after a space as in `--password x`, is not recognised. In
  `https://user:1234/x@host`, a value of 1 to 5 digits followed by `/` reads as a
  port and is not masked.
- **Some ordinary words are masked too.** After `password:` and the like, the rest
  of the line goes, or the next line when nothing follows. After `token:` or
  `secret =`, one word goes. In `draft:me@home`, `me` goes.
- **A very long text is cut.** The hook reads the first 98,304 characters, back to a
  space, and sends at most 64 KiB. A longer text without any space is not recorded.
- **A turn that holds a private key is not sent.** The CLI says so, without its
  content. agy can say it only for a message of the owner.
- **Names can be masked too.** Write one name on each line of
  `~/.local/state/sentropic/mesh/memory/masked-names.txt`, mode `0600`. Case and
  accents do not matter, nor what joins the words among a space, `-`, `_`, `.`, `/`,
  `\` and `·`. Another sign, such as a long dash, hides the name. If others can read
  the file, or if it is larger than 8 KiB, nothing is recorded and the CLI shows
  `Memory off: memory-masked-names-unsafe`.
- **Machine-made turns are not the owner's words.** Notifications, wake-ups,
  scheduled prompts, messages of other sessions, sub-agents and delegated jobs
  are dropped. A text that starts like one of their frames is dropped as well,
  even when the owner typed it.

## When the memory is off

A hook is made to end within 2 s and never stops a CLI. A disk that does not
answer, a very large input or a very busy machine can hold it longer: the CLI then
ends it after its own limit, 5 s or less. If a session
starts without its recall block, it shows one line and works as usual, and the
model is told not to conclude that the memory is empty:

- `Memory is slow. The recall comes with your next message.`
- `Memory is opening. The recall comes with your next message.`: the service
  starts, or tries again after a failure.
- `Memory off: <reason>`: see the table.

Until a block has come, the hook asks for it again at each message of the owner.
What is said while the service does not answer is not recorded.

When memory stops while it is still opening its journal, the service waits up to
45 s so that the messages it has already accepted are written. If that is not
enough, `cluster-mesh status` and `cluster-mesh doctor` say that messages may have
been lost, with the date and time of that stop and their number if it is known,
until the next stop without a loss. After a power cut, or if memory crashes outside
a stop, no such notice is shown.

`cluster-mesh serve` needs a valid `/etc/machine-id`, and a state folder on ext4,
xfs, btrfs or f2fs. If it ends with `service-lock-not-recovered`, check that no
other `cluster-mesh serve` runs, then delete `service.lock` in
`~/.local/state/sentropic/mesh`.

| Reason | What to do |
| --- | --- |
| `local-socket-missing`, `local-socket-refused` | Start the service: `cluster-mesh status` |
| `memory-authority-absent` | Enrol this CLI: `cluster-mesh memory enrol` |
| `memory-masked-names-unsafe` | Give the list of names the mode `0600`, and at most 8 KiB |
| others | `cluster-mesh memory doctor` |
