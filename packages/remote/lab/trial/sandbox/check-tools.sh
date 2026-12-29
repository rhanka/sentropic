#!/bin/sh
# check-tools.sh <folder of install-tools.sh>: whether each fake tool that runs has what its reader looks for in /proc.
# To be run once the three of them are started, before anything is shared.
root=$(cd "$1" && pwd -P) || exit 2
bad=0
tell() { if [ "$3" = "$4" ]; then echo "$1: $2, ok"; else echo "$1: $2: EXPECTED $4, GOT $3"; bad=1; fi; }
links() { for fd in "/proc/$1"/fd/*; do readlink "$fd" 2>/dev/null; done | grep -cE "$2"; }
locks() { grep -hcE "^lock:.*FLOCK +ADVISORY +WRITE +$1 " "/proc/$1"/fdinfo/* 2>/dev/null | awk '{ sum += $1 } END { print sum + 0 }'; }
for tool in codex muse vibe; do
  pid=$(cat "$root/$tool.pid" 2>/dev/null)
  if [ -z "$pid" ] || [ ! -d "/proc/$pid" ]; then echo "$tool: NOT STARTED"; bad=1; continue; fi
  exe=$(basename "$(readlink "/proc/$pid/exe")")
  # In the foreground of its terminal: its group is the one that the terminal reads.
  tell "$tool" 'in the foreground' "$(sed 's/.*) //' "/proc/$pid/stat" | awk '{ print ($3 == $6 ? "yes" : "no") }')" yes
  # As h2a starts it: the input is /dev/tty, the output is the terminal that controls the tool.
  tell "$tool" 'input from /dev/tty' "$(readlink "/proc/$pid/fd/0")" /dev/tty
  tell "$tool" 'output on its own terminal' "$(readlink "/proc/$pid/fd/1")" "$(sed 's/.*) //' "/proc/$pid/stat" | awk '{ print "/dev/pts/" ($5 % 256 + int($5 / 1048576) * 256) }')"
  case "$tool" in
  codex)
    tell "$tool" program "$exe" codex
    tell "$tool" 'one conversation open' "$(links "$pid" '/sessions/.*/rollout-.*\.jsonl$')" 1
    tell "$tool" 'one lock of its own' "$(locks "$pid")" 1 ;;
  muse)
    tell "$tool" program "$exe" muse-bin-1.5.5-R11585.1
    tell "$tool" 'one conversation open' "$(links "$pid" '/muse/sessions/.*/session\.jsonl$')" 1 ;;
  vibe)
    tell "$tool" program "$exe" vibe-rs
    server=$(cat "/proc/$pid"/task/*/children | tr ' ' '\n' | grep -m1 .)
    tell "$tool" 'the program of its server' "$(readlink "/proc/${server:-0}/exe")" "$root/vibe/bin/python"
    tell "$tool" 'one lock of the server' "$(locks "${server:-0}")" 1
    tell "$tool" 'two pipes of the server' "$(readlink "/proc/${server:-0}/fd/0" "/proc/${server:-0}/fd/1" | sort -u | grep -c '^pipe:')" 2
    tell "$tool" 'vibe on this PATH' "$(readlink -f "$(command -v vibe)")" "$root/vibe/bin/vibe" ;;
  esac
done
exit "$bad"
