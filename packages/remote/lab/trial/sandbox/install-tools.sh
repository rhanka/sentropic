#!/bin/sh
# install-tools.sh <new folder in the home of the sandbox> <exchange folder>
# Lays out the fake Codex, Muse, Vibe and Claude (fake-tool.mjs) as the readers want each program: the name and the place of its
# executable, its version file, its locks, its pipes and its records. Then, in the sandbox alone: PATH=<folder>/bin:$PATH, for the agent
# of h2a as well (the reader of Vibe looks for `vibe` on the agent's own PATH), and start `codex`, `muse`, `vibe` and `claude`.
# One copy of node, about 120 MB; the other names are links to it. Nothing outside of the folder is written.
set -eu
umask 077
[ $# -eq 2 ] || { echo 'install-tools.sh <new folder> <exchange folder>' >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd -P)
[ ! -e "$1" ] || { echo "$1 is already there" >&2; exit 2; }
exchange=$(cd "$2" && pwd -P)
mkdir -p "$1"
root=$(cd "$1" && pwd -P)
node=$(node -p process.execPath)
node -e 'process.exit(typeof process.execve === "function" ? 0 : 1)' || echo 'this node has no process.execve: /new will not work for Codex and Muse' >&2
[ -x /usr/bin/flock ] && [ -x /bin/bash ] || { echo 'the sandbox has no /usr/bin/flock or no /bin/bash' >&2; exit 2; }

sites=$root/vibe/lib/python3.12/site-packages
mkdir -p "$root/bin" "$root/codex/bin" "$root/codex-home/thread-writer-locks" "$root/muse" "$root/claude/bin" "$root/claude-home" "$root/vibe/bin" "$root/vibe-store/active" "$sites/vibe/_bin" "$sites/mistral_vibe-3.2.7.dist-info"
cp "$here/fake-tool.mjs" "$root/fake-tool.mjs"
cp -L "$node" "$root/codex/bin/codex"
chmod 700 "$root/codex/bin/codex"
for name in claude/bin/claude muse/muse-bin-1.5.5-R11585.1 vibe/bin/python vibe/lib/python3.12/site-packages/vibe/_bin/vibe-rs; do ln "$root/codex/bin/codex" "$root/$name"; done
printf '{"layoutVersion":1,"entrypoint":"bin/codex","version":"0.177.1"}\n' > "$root/codex/codex-package.json"
printf 'Metadata-Version: 2.4\nName: mistral-vibe\nVersion: 3.2.7\n\n' > "$sites/mistral_vibe-3.2.7.dist-info/METADATA"
printf "import('%s/fake-tool.mjs');\n" "$root" > "$root/vibe/bin/vibe-app-server"

# What h2a adds on the command line is for the real program: it is not read here.
launcher() {
  cat > "$1" <<LAUNCHER
#!/bin/bash
umask 077
export FAKE_ROOT='$root' FAKE_EXCHANGE='$exchange' FAKE_TOOL=$2
FAKE_ID=\$(cat /proc/sys/kernel/random/uuid)
export FAKE_ID
unset NODE_OPTIONS
$3
LAUNCHER
  chmod 700 "$1"
}
launcher "$root/bin/codex" codex "exec /usr/bin/flock --no-fork '$root/codex-home/thread-writer-locks/'\$FAKE_ID.lock '$root/codex/bin/codex' '$root/fake-tool.mjs'"
launcher "$root/bin/muse" muse "exec '$root/muse/muse-bin-1.5.5-R11585.1' '--import=$root/fake-tool.mjs' resume \$FAKE_ID"
# The reader takes the folder of Claude from the environment of its process, once: never the .claude of a home, whatever h2a gives here.
launcher "$root/bin/claude" claude "export CLAUDE_CONFIG_DIR='$root/claude-home'
exec '$root/claude/bin/claude' '$root/fake-tool.mjs'"
# Each substitution is waited for: a child that is over and not collected would hide the server from its reader.
# shellcheck disable=SC2016 # For the launcher.
launcher "$root/vibe/bin/vibe" vibe "exec 3<> <(:)
wait \$!
exec 4<> <(:)
wait \$!
exec '$sites/vibe/_bin/vibe-rs' '$root/fake-tool.mjs'"
ln -s "$root/vibe/bin/vibe" "$root/bin/vibe"
cp "$here/check-tools.sh" "$here/desk.sh" "$root/bin/"
chmod 700 "$root/bin/check-tools.sh" "$root/bin/desk.sh"
echo "the four fake tools are in $root/bin"
