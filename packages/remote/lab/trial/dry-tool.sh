#!/bin/sh
# dry-tool.sh <folder> <tool>: one fake tool in a terminal of its own, for trial-dry. « reply OK » is typed once, as a person does.
# It ends with its folder: whoever removes the folder stops the tool.
set -eu
umask 077
folder=$1
tool=$2
cd "$folder/home"
keys=$folder/keys-$tool
mkfifo "$keys"
# As h2a starts every tool: a bash without job control, the tool behind it with /dev/tty as its input, and a wait.
script -qfc "exec /bin/bash -c '\"\$@\" < /dev/tty & child=\$!; wait \"\$child\"' h2a-shape '$folder/tools/bin/$tool'" /dev/null < "$keys" > "$folder/screen-$tool" 2>&1 &
terminal=$!
trap 'kill "$terminal" 2>/dev/null || true' EXIT
trap 'exit 143' INT TERM
echo "$terminal" > "$folder/terminal-$tool.pid"
exec 3> "$keys"
runs() { [ -d "$folder" ] && kill -0 "$terminal" 2>/dev/null; }
until grep -q '"what":"ready"' "$folder/exchange/events-$tool.jsonl" 2>/dev/null; do
  runs || exit 1
  sleep 0.1
done
printf 'reply OK' >&3
sleep 0.5
printf '\r' >&3
while runs; do sleep 0.5; done
