# The dry start: all of the trial that needs no h2a, once, in 15 minutes at most. Read by trial.sh, never run alone.
# One line for each step, OK or FAILED with its reason; then everything is removed, whatever happened.
dry_seconds=900
# What the removal keeps of them for itself.
dry_removal=90
# For the dry start alone: 8,500 MiB held for 60 s, and the stop under 6,000 (trial.sh).
dry_least_memory=8500
dry=$run/dry
line_tools='codex muse vibe claude'

dry() {
  [ -n "$RUN" ] || refuse 'RUN names the CI run whose image is the site: see trial-runs'
  read_room
  [ "$memory" -ge "$dry_least_memory" ] || refuse "only $memory MiB of memory are available, $dry_least_memory are wanted: nothing was started"
  for _ in $(seq 1 20); do
    sleep 3
    read_room
    [ "$memory" -ge "$dry_least_memory" ] || refuse "$memory MiB of memory: $dry_least_memory did not hold for 60 s, nothing was started"
  done
  # A trial that goes on is not ours to remove.
  { [ ! -e "$run" ] && [ "$(left docker ps -aq --filter "name=^$name-")" = 0 ]; } || refuse 'a trial is already there, or kiri does not answer: nothing was started, nothing was removed'
  mkdir -p "$out"
  new_list
  # Read by the watch as well (guard of trial.sh): it removes everything at this time even if this program was killed.
  TRIAL_DEADLINE=$(($(date +%s) + dry_seconds))
  export TRIAL_DEADLINE
  dry_log=$out/dry-$(date +%d-%H%M%S).log
  : > "$out/guard.log"
  rm -f "$out/lowest-memory.txt" "$out/peaks.txt"
  failed=0
  step_pid=
  trap dry_end EXIT
  trap 'exit 130' INT TERM HUP
  if dry_step 'the site starts' up; then
    dry_step 'the phone opens the page and signs in' walk look || true
    dry_step 'a key is asked for and approved, without h2a' dry_approve || true
    dry_step 'remote.env has its four names' names || true
    if dry_step 'the four fake tools start and answer' dry_tools_start; then
      dry_step 'check-tools.sh' dry_tools_check || true
      dry_step 'check-tools.sh after /new' dry_tools_new || true
    fi
    dry_step 'a picture of the page' walk picture || true
  fi
}

# dry_step <label> <step of trial.sh> [part of the walk]. In the background, so that Ctrl-C is heard at once.
dry_step() {
  seconds=$((TRIAL_DEADLINE - dry_removal - $(date +%s)))
  if [ "$seconds" -le 0 ]; then echo "$1: FAILED, the 15 minutes are over"; failed=$((failed + 1)); return 1; fi
  begins=$(date +%s)
  code=0
  PART=${3:-} timeout -k 30 "$seconds" sh "$TRIAL_LAB/trial.sh" "$2" > "$dry_log.step" 2>&1 &
  step_pid=$!
  wait "$step_pid" || code=$?
  step_pid=
  { echo "### $1"; cat "$dry_log.step"; } >> "$dry_log"
  dry_peaks
  if [ "$code" -eq 0 ]; then echo "$1: OK ($(($(date +%s) - begins)) s)"; return 0; fi
  echo "$1: FAILED, $(dry_why "$code")"
  failed=$((failed + 1))
  return 1
}
# The highest memory of each container since its start, as its own cgroup counts it, files in memory included. Read after each step.
dry_peaks() {
  for one in "$db" "$site" "$lab"; do
    peak=$(timeout 10 docker exec "$one" cat /sys/fs/cgroup/memory.peak 2>/dev/null || true)
    case "$peak" in '' | *[!0-9]*) echo "$one: peak not read" ;; *) echo "$one: peak $((peak / 1048576)) MiB" ;; esac
  done > "$out/peaks.new"
  if grep -q MiB "$out/peaks.new"; then mv "$out/peaks.new" "$out/peaks.txt"; else rm -f "$out/peaks.new"; fi
}
# One line: what the watch says, then what a walk says, then what a check says, then the last words before the end.
dry_why() {
  why=$(grep -m1 STOPPED "$out/guard.log" 2>/dev/null || true)
  if [ -z "$why" ]; then case "$1" in 124 | 137) why='it was not over when the 15 minutes were' ;; esac; fi
  if [ -z "$why" ]; then why=$(grep -m1 '"FAILED"' "$dry_log.step" | jq -r .FAILED 2>/dev/null || true); fi
  if [ -z "$why" ]; then why=$(grep -E 'ABSENT|TOO LITTLE|is taken|still there|holds no artifact|EXPECTED|NOT STARTED' "$dry_log.step" | paste -sd ';' || true); fi
  if [ -z "$why" ]; then why=$(awk 'index($0, "the start failed") { exit } NF { last = $0 } END { print last }' "$dry_log.step"); fi
  printf '%s' "${why:-exit $1}" | tr '\n' ' ' | cut -c1-300
}
dry_end() {
  code=$?
  trap - EXIT
  trap '' INT TERM HUP
  if [ -n "$step_pid" ]; then kill -TERM "$step_pid" 2>/dev/null || true; wait "$step_pid" || true; fi
  timeout -k 10 150 sh "$TRIAL_LAB/trial.sh" down >> "$dry_log" 2>&1 || true
  rm -f "$dry_log.step"
  if tail -n 1 "$out/removed.txt" 2>/dev/null | grep -q ': 0 containers, 0 networks, 0 volumes; run folder: gone' && ! grep -q 'STILL THERE' "$out/removed.txt"; then echo 'everything is removed: OK'
  else echo 'everything is removed: FAILED, see below, then trial-down'; failed=$((failed + 1)); fi
  if [ "$code" -ne 0 ]; then echo "stopped before its end (exit $code)"; fi
  echo "$failed failed; the whole log: $dry_log; the pictures: $out"
  echo '--- memory'
  cat "$out/peaks.txt" 2>/dev/null || echo 'peaks: not read'
  echo "lowest memory available on the workstation: $(cat "$out/lowest-memory.txt" 2>/dev/null || echo 'not read') MiB"
  echo '--- removed.txt'
  cat "$out/removed.txt" || true
  if [ "$code" -eq 0 ] && [ "$failed" -gt 0 ]; then code=1; fi
  exit "$code"
}

# The approval alone. The program that asks is the one of the h2a installed here, of which some files are copied, nothing else. It runs
# in remote-trial-lab, which sees no folder of this workstation but those of the trial, with a home in the memory of that container.
dry_approve() {
  started
  mesh=$TRIAL_H2A/node_modules/@sentropic/cluster-mesh
  [ -f "$mesh/dist/workstation/enrolment-client/ceremony.js" ] || refuse "the h2a installed here has not the program that asks for an approval ($mesh)"
  copy=$run/site/h2a/node_modules/@sentropic/cluster-mesh
  mkdir -p "$copy"
  cp "$mesh/package.json" "$copy/"
  cp -RL "$mesh/dist" "$copy/dist"
  cp -R "$run/sandbox" "$run/site/sandbox"
  in_lab sh -c 'umask 077; mkdir -p /work/h2a-home; exec env HOME=/work/h2a-home XDG_CONFIG_HOME= NODE_EXTRA_CA_CERTS=/run-dir/gate/ca.crt node /site/sandbox/ask-approval.mjs /site/h2a /exchange' > "$shared/logs/ask.log" 2>&1 &
  asks=$!
  for _ in $(seq 1 60); do
    if [ -f "$run/exchange/approval.json" ]; then break; fi
    if ! kill -0 "$asks" 2>/dev/null; then say "the request failed: $(grep -m1 Error "$shared/logs/ask.log" || tail -n 1 "$shared/logs/ask.log")"; return 1; fi
    sleep 0.5
  done
  [ -f "$run/exchange/approval.json" ] || { say 'the request did not come in 30 s'; return 1; }
  approve
  wait "$asks"
}

# The fake tools run on this workstation, as in the sandbox: in a container of kiri, a program may not look at another one as
# check-tools.sh and the readers do. They get no variable of this shell and a home of their own; all is in run/dry.
for_tools() { env -i PATH="$dry/tools/bin:/usr/bin:/bin" HOME="$dry/home" SHELL=/bin/sh TERM=xterm-256color LANG=C.UTF-8 "$@"; }
dry_tools_start() {
  started
  mkdir -p "$dry/home" "$dry/exchange"
  for_tools sh "$run/sandbox/install-tools.sh" "$dry/tools" "$dry/exchange"
  for tool in $line_tools; do for_tools nohup sh "$TRIAL_LAB/dry-tool.sh" "$dry" "$tool" > "$dry/$tool.log" 2>&1 < /dev/null & done
  dry_events answered 1 $line_tools
}
# dry_events <what> <how many> <tool...>: until each of them noted it so many times.
dry_events() {
  what=$1
  many=$2
  shift 2
  for tool in "$@"; do
    noted=0
    for _ in $(seq 1 40); do
      noted=$(grep -c "\"what\":\"$what\"" "$dry/exchange/events-$tool.jsonl" 2>/dev/null || true)
      if [ "${noted:-0}" -ge "$many" ]; then break; fi
      sleep 0.5
    done
    if [ "${noted:-0}" -lt "$many" ]; then say "$tool: no « $what » in 20 s; its screen: $(tail -c 300 "$dry/screen-$tool" 2>/dev/null | tr -cd '[:print:]')"; return 1; fi
  done
}
dry_tools_check() {
  for _ in $(seq 1 10); do
    if told=$(for_tools sh "$dry/tools/bin/check-tools.sh" "$dry/tools" 2>&1); then echo "$told"; return 0; fi
    sleep 0.5
  done
  echo "$told"
  return 1
}
dry_tools_new() {
  for tool in $line_tools; do : > "$dry/exchange/new-$tool"; done
  # Codex and Muse start again under the same number, Vibe changes its server, Claude its record and then its transcript.
  dry_events ready 2 codex muse
  dry_events new 1 vibe claude
  dry_tools_check
}
# Only programs whose own files or command line lie in run/dry: never one that somebody else started. It never fails.
dry_tools_stop() {
  if [ ! -d "$dry" ]; then return 0; fi
  for tool in $line_tools; do
    pid=$(cat "$dry/terminal-$tool.pid" 2>/dev/null || true)
    if [ -n "$pid" ] && tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -qF "$dry/tools/bin/$tool"; then kill "$pid" 2>/dev/null || true; fi
  done
  for tool in $line_tools; do
    pid=$(cat "$dry/tools/$tool.pid" 2>/dev/null || true)
    [ -n "$pid" ] || continue
    for try in $(seq 1 30); do
      case "$(readlink "/proc/$pid/exe" 2>/dev/null || true)" in "$dry"/*) ;; *) break ;; esac
      if [ "$try" -eq 30 ]; then kill -KILL "$pid" 2>/dev/null || true; fi
      sleep 0.1
    done
  done
  return 0
}
