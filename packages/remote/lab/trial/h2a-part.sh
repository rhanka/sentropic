#!/bin/bash
# The workstation side (h2a) of the Remote trial, in a throwaway home, with made-up data only. One line per step, OK or FAILED; exit 1 if one failed.
# Wanted: S      the `run` folder of the trial site (default $TRIAL_DIR/run)
#         WALK   the command of the phone; the part is appended (default: make trial-walk … PART=)
#         CLUSTER_MESH_TGZ  the package of cluster-mesh 0.55.12, or H2A_PFX  a folder that already holds rc22, rc28 and rc30
# Optional: RESCUE=1 with SWITCH=1 (the agent is frozen before each stop), SWITCH=1 (instead of the long series: the switch of the evening in one go, and its way back, timed, with the central of h2a), RC30=<version on npm> (instead of the trial rc.30), FAKE_CLAUDE=1 (a fourth session), OUT (logs), BOX (the throwaway home; it must not exist), ONLY_DESK=1 (stops before the site).
# The four values are loaded, never printed. The confirmation codes are read on the terminal of the box and typed there.
set -u; umask 077
S=${S:-${TRIAL_DIR:?S or TRIAL_DIR is wanted}/run}
MAKE_SITE='make -f packages/remote/lab/trial/Makefile'
WALK=${WALK:-$MAKE_SITE trial-walk ENV=test-remote-trial PART=}; APPROVE=${APPROVE:-$MAKE_SITE trial-approve ENV=test-remote-trial}
BOX=${BOX:-${RUNNER_TEMP:?BOX or RUNNER_TEMP is wanted}/h2a-box}; OUT=${OUT:-$(dirname "$S")/out/h2a}
RC30_SOURCE=9585dfc183d4d2ed6b71bc34caf03848d8c953a4; RC30_CLI=768bb6b05d7f7a65545db14dfec477c96d638484e168fabfa23bc62981a95c20
TOOLS='codex muse vibe'; [ "${FAKE_CLAUDE:-0}" = 1 ] && TOOLS="$TOOLS claude"
failed=0; order=0; sampler=
[ ! -e "$BOX" ] || { echo "$BOX is already there"; exit 2; }
for one in tmux node jq sha256sum curl; do command -v "$one" > /dev/null || { echo "$one is missing"; exit 2; }; done
mkdir -p "$BOX/home/.tmp" "$BOX/run" "$BOX/bin" "$OUT"; PFX=${H2A_PFX:-$BOX/pfx}; mkdir -p "$PFX"

step() { # step <label> <function> [arguments]
  shown=$((shown + 1)); local label=$1 log="$OUT/step-$(printf %02d "$shown").log" from=$SECONDS; shift
  if "$@" > "$log" 2>&1; then echo "$label: OK ($((SECONDS - from)) s)"; return 0; fi
  echo "$label: FAILED, $(grep -E 'WHY:|FAILED|Error' "$log" | tail -n 1 | tr -cd '[:print:]' | cut -c1-300) (step log $(basename "$log"))"; failed=$((failed + 1)); return 1
}
shown=0
why() { echo "WHY: $*"; return 1; }
T() { env -u TMUX tmux -S "$BOX/tmux.sock" "$@"; }

install_h2a() { # install_h2a <folder> <version>
  npm install -g --prefix "$PFX/$1" --ignore-scripts --no-audit --no-fund --loglevel error "@sentropic/h2a@$2" && [ -x "$PFX/$1/bin/h2a" ]
}
# rc.30 is not published: rc.29, whose only difference in the running code is cli.ts of the public branch, and the new cluster-mesh.
assemble_rc30() {
  [ -f "${CLUSTER_MESH_TGZ:-}" ] || { why 'CLUSTER_MESH_TGZ is wanted'; return 1; }
  install_h2a rc30 0.98.13-rc.29 || return 1
  local h2a=$PFX/rc30/lib/node_modules/@sentropic/h2a new; new=$(mktemp -d "$BOX/mesh.XXXX")
  tar -xzf "$CLUSTER_MESH_TGZ" -C "$new" || return 1
  rm -rf "$h2a/node_modules/@sentropic/cluster-mesh"; mv "$new/package" "$h2a/node_modules/@sentropic/cluster-mesh"
  chmod 755 "$h2a/node_modules/@sentropic/cluster-mesh/dist/workstation/local/cli.js"
  curl -fsSL "https://raw.githubusercontent.com/rhanka/h2a/$RC30_SOURCE/packages/h2a/src/cli.ts" -o "$BOX/cli.ts" || return 1
  echo "$RC30_CLI  $BOX/cli.ts" | sha256sum -c - || return 1
  npm install --prefix "$BOX/ts" --ignore-scripts --no-audit --no-fund --loglevel error typescript@5.9.3 || return 1
  node -e '
    const [ts, from, to] = [require(process.argv[1]), process.argv[2], process.argv[3]], fs = require("node:fs");
    fs.writeFileSync(to, ts.transpileModule(fs.readFileSync(from, "utf8"), { fileName: "cli.ts", compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: true } }).outputText);
  ' "$BOX/ts/node_modules/typescript" "$BOX/cli.ts" "$h2a/dist/cli.js" || return 1
  [ "$(jq -r .version "$h2a/node_modules/@sentropic/cluster-mesh/package.json")" = 0.55.12 ] || why 'cluster-mesh is not 0.55.12'
}
# As at the workstation: the two folders of h2a change places, the path of the command stays the same.
exchange() {
  local m=lib/node_modules/@sentropic/h2a; mv -T "$PFX/rc28/$m" "$PFX/moving" && mv -T "$PFX/rc30/$m" "$PFX/rc28/$m" && mv -T "$PFX/moving" "$PFX/rc30/$m" && desk 20 'h2a --version' && [[ "$(in_box h2a --version 2>&1)" == *"$1"* ]] || why "the version is not $1"
}
central_state() { in_box h2a central status --json 2> /dev/null | jq -c '{running, pid, servedVersion, installedVersion, state: .handover.state, blockers}'; }
central_is() { # central_is <version>: one central serves it
  local seen; for _ in $(seq 30); do seen=$(central_state); [ "$(jq -r '"\(.running) \(.servedVersion)"' <<< "$seen" 2> /dev/null)" = "true $1" ] && { echo "$seen"; return 0; }; sleep 1; done; why "$seen"
}
central_start() { # supervised by a loop, as at the workstation since 28/12
  window central; sleep 1
  T send-keys -t w:central "while true; do h2a mcp-central-serve --supervised --root \"\$H2A_ROOT\"; sleep 3; done > $BOX/central.log 2>&1" Enter; central_is 0.98.13-rc.28
}
handover() { # handover <version>
  desk 90 "H2A_CENTRAL_MAX_OLD_SPACE_MB=4096 h2a central handover --json > $BOX/handover.json; code=\$?; jq -c . $BOX/handover.json | cut -c1-600; (exit \$code)" && grep -q CONVERGED "$BOX/handover.json" && central_is "$1" || why "not CONVERGED: $(tr -d '\n ' < "$BOX/handover.json" | cut -c1-250)"
}
highest() { # the highest memory of the agent and of the serving central: to compare with the limits of the workstation
  local one agent='' central; central=$(central_state | jq -r .pid)
  # The new central does not carry the mark of the box: its pid comes from h2a.
  for one in /proc/[0-9]*; do { tr '\0' '\n' < "$one/environ"; } 2> /dev/null | grep -qx "H2A_BOX_TRIAL=$BOX" && grep -qz __runner-worker "$one/cmdline" && agent="$agent ${one#/proc/}"; done
  for one in $agent $central; do echo "$1, $([ "$one" = "$central" ] && echo central || echo 'Remote agent'), pid $one: $(($(sed -n 's/^VmHWM:[^0-9]*\([0-9]*\) kB/\1/p' "/proc/$one/status") / 1024)) MiB"; done | tee -a "$OUT/highest-memory"
}
agent_pid() { local one; for one in /proc/[0-9]*; do { tr '\0' '\n' < "$one/environ"; } 2> /dev/null | grep -qx "H2A_BOX_TRIAL=$BOX" && tr '\0' ' ' < "$one/cmdline" | grep -q ' remote __runner-worker ' && { echo "${one#/proc/}"; return; }; done; return 1; }
stopped() { desk 60 'h2a remote down' > "$BOX/down.seen"; cat "$BOX/down.seen"; grep -q '"agentRunning": false' "$BOX/down.seen" && ! agent_pid || why 'the agent is not stopped'; }
frozen() { local pid; pid=$(agent_pid) && kill -STOP "$pid" && echo "agent $pid is frozen" || why 'no agent'; }
rescue() { # the emergency gesture of the owner, on a frozen agent: it cannot answer nor end by itself
  cat > "$BOX/rescue.sh" <<'RESCUE'
#!/bin/bash
# rescue.sh <pid>: stops one Remote agent that `h2a remote down` could not stop. Touches no key, no approval, no other program.
p=${1:?pid}; tr '\0' ' ' < "/proc/$p/cmdline" 2> /dev/null | grep -q ' remote __runner-worker ' || { echo "NOT DONE: $p is not a Remote agent (or it has already ended)"; exit 1; }
[ -O "/proc/$p" ] || { echo "NOT DONE: $p is not yours"; exit 1; }
kill -TERM "$p"; for _ in $(seq 15); do [ -d "/proc/$p" ] || break; sleep 1; done
if [ -d "/proc/$p" ]; then kill -KILL "$p"; sleep 2; fi
[ -d "/proc/$p" ] && { echo "NOT DONE: $p is still there"; exit 1; }
echo "agent $p has ended"
RESCUE
  chmod 755 "$BOX/rescue.sh"; desk 60 "$BOX/rescue.sh $(agent_pid)" && stopped
}
clock() { local now; now=$(date +%s); echo "TIME $1: $((now - since)) s"; }
use() { [ -x "$PFX/$1/bin/h2a" ] || { why "$1 is absent"; return 1; }; ln -sfn "$PFX/$1" "$BOX/cur"; echo "in use: $1"; }

box_path() { printf %s "$BOX/tools/bin:$BOX/cur/bin:$BOX/bin:$(dirname "$(command -v node)"):/usr/bin:/bin"; }
in_box() { # the environment of the box: nothing of this shell
  env -i HOME="$BOX/home" XDG_CONFIG_HOME="$BOX/home/.config" XDG_STATE_HOME="$BOX/home/.local/state" XDG_RUNTIME_DIR="$BOX/run" TMPDIR="$BOX/home/.tmp" \
    TERM=xterm-256color LANG=C.UTF-8 SHELL=/bin/bash PATH="$(box_path)" \
    H2A_ROOT="$BOX/home/store/.h2a" H2A_REMOTE_CONTROL=1 H2A_NATIVE_SOCKET="$BOX/run/h2a/native-terminal.sock" H2A_BOX_TRIAL="$BOX" \
    NODE_EXTRA_CA_CERTS="$S/sandbox/ca.crt" NODE_NO_WARNINGS=1 "$@"
}
window() { # window <name>: a shell of the box in a real terminal. tmux gives a new window the PATH of its caller, hence env.
  local shell="env PATH=$(box_path) bash --noprofile --norc"
  if T has-session -t w 2> /dev/null; then T new-window -d -t w: -n "$1" "$shell"
  else in_box env -u TMUX tmux -S "$BOX/tmux.sock" -f /dev/null new-session -d -s w -n "$1" -x 220 -y 50 "$shell" && T set -g history-limit 20000; fi
}
# desk <seconds> <command>: runs it in the terminal of the box, types the confirmation code if one is asked, prints what was shown.
desk() {
  local end=$((SECONDS + $1)) typed='' seen code; order=$((order + 1)); printf '%s\n' "$2" > "$BOX/next.sh"
  T send-keys -t w:desk "clear; tmux -S $BOX/tmux.sock clear-history -t w:desk; . $BOX/next.sh; echo \"@@$order=\$?\"" Enter
  while [ "$SECONDS" -lt "$end" ]; do
    sleep 0.4; seen=$(T capture-pane -p -J -S - -t w:desk)
    code=$(sed -n 's/.*type the displayed code exactly: \([A-Z2-9]*\).*/\1/p' <<< "$seen" | tail -n 1)
    if [ -n "$code" ] && [ "$code" != "$typed" ]; then sleep 0.5; T send-keys -t w:desk -l "$code"; T send-keys -t w:desk Enter; typed=$code; fi
    if grep -qE "^@@$order=[0-9]+" <<< "$seen"; then
      sed -E "/^@@/d;s/(exactly: )[A-Z2-9]+/\1(typed)/;/^> [A-Z2-9]{6}$/d" <<< "$seen" | grep -v '^ *$'
      [ -z "$typed" ] || echo 'one code was typed'
      code=$(sed -n "s/^@@$order=\([0-9]*\).*/\1/p" <<< "$seen" | tail -n 1); [ "$code" = 0 ] || why "exit $code"; return
    fi
  done
  T capture-pane -p -J -t w:desk | grep -v '^ *$' | tail -n 15; T send-keys -t w:desk C-c; why "not over after $1 s: $2"
}
sid() { printf 'n-%s' "$(printf 'h2a-fake-%s' "$1" | sha256sum | cut -c1-32)"; }

tools_start() {
  in_box sh "$S/sandbox/install-tools.sh" "$BOX/tools" "$S/exchange" || return 1
  if chronyc tracking > /dev/null 2>&1; then echo 'clock: the chrony of this machine'; else cp "$S/sandbox/chronyc" "$BOX/bin/chronyc"; chmod 700 "$BOX/bin/chronyc"; echo 'clock: STAND-IN, not proven'; fi
  window desk || return 1
  for tool in $TOOLS; do
    window "$tool"; T send-keys -t "w:$tool" "mkdir -p ~/w-$tool; cd ~/w-$tool; h2a run $tool --name fake-$tool" Enter; sleep 3
  done
}
tools_check() {
  local seen
  for _ in $(seq 20); do sleep 2; if seen=$(in_box sh "$S/sandbox/check-tools.sh" "$BOX/tools" 2>&1); then echo "$seen"; return 0; fi; done
  echo "$seen"; for tool in $TOOLS; do echo "--- $tool"; T capture-pane -p -J -t "w:$tool" | grep -v '^ *$' | tail -n 8; done; why "$(grep -E 'EXPECTED|NOT STARTED' <<< "$seen" | head -n 1)"
}
readable() { # the list of rc.30, which shares nothing
  local seen; seen=$(desk 60 "$PFX/${READER:-rc30}/bin/h2a remote on --all") || { echo "$seen"; return 1; }; echo "$seen"
  for tool in $TOOLS; do grep -qE "^$tool: 1 conversations? readable, 0 not readable" <<< "$seen" || { why "$tool is not readable: $(grep -A1 "^$tool" <<< "$seen" | tr '\n' ' ')"; return 1; }; done
}
status() { desk 30 'h2a remote status > ~/status.json' > /dev/null; jq -r '.line' "$BOX/home/status.json"; }
shares() { status > /dev/null; jq -r '.status.shares[].sid' "$BOX/home/status.json" | sort; }
shared() { # shared <tool...>: exactly these
  local want got; want=$(for tool in "$@"; do sid "$tool"; echo; done | grep . | sort); got=$(shares)
  if [ "$want" = "$got" ]; then echo "shared: $*"; else why "shares: wanted $* , got $(wc -w <<< "$got") of them"; fi
}
ready() { # the link, the clock and the reads
  local line reads
  for _ in $(seq 30); do line=$(status); case "$line" in *link=ready*clock=qualified*) reads=$(jq -r '[.. | objects | .reads? // empty] | first // "none"' "$BOX/home/status.json"); echo "$line | reads $reads"; return 0 ;; esac; sleep 2; done
  why "$line"
}
identity() { # the key and the end of the approval, as a digest: never the values
  local folder=$BOX/home/.config/sentropic/h2a
  grep -ohE '"(nodeId|fingerprint|defaultKeyId|hardExpiresAt)": *"[^"]*"' $(ls "$folder"/enrolment-record*.json 2> /dev/null || ls "$folder"/remote/renewals/*.json) "$folder"/remote/keyring/node.json | sort > "$BOX/identity.now"
  [ -s "$BOX/identity.now" ] || { why 'no key and no approval were found'; return 1; }; sha256sum < "$BOX/identity.now" | cut -c1-16
}
same_identity() { local now; now=$(identity) || { echo "$now"; return 1; }; [ "$now" = "$(cat "$BOX/identity.before")" ] && echo same || why 'the key or its end changed'; }

approval() {
  sh -c "$APPROVE" > "$OUT/approve.log" 2>&1 & local site=$! asked=0
  desk 280 "node $S/sandbox/ask-approval.mjs $PFX/rc22/lib/node_modules/@sentropic/h2a $S/exchange" || asked=1
  wait "$site" || { tail -n 5 "$OUT/approve.log"; why 'the phone did not approve'; return 1; }; [ "$asked" = 0 ]
}
names() { local seen; seen=$(desk 20 "set -a; . $S/values/remote.env; set +a; env | grep -cE '^H2A_REMOTE_(MESH_ID|TENANT_ID|ENDPOINT|ENROLMENT_REF)=.'"); grep -qx 4 <<< "$seen" && echo '4 names' || why 'the four names are not loaded'; }

walk() { # walk <part>: one part of the phone, alone
  (eval "$WALK\"$1\"") > "$OUT/walk-${1// /-}.log" 2>&1; local code=$?
  grep -E 'FAILED|A RETURN|ANSWERED|A TEXT REACHED|BY ITSELF' "$OUT/walk-${1// /-}.log" | cut -c1-400; [ "$code" = 0 ] || why "the walk « $1 » ended with $code: $(grep -m1 FAILED "$OUT/walk-${1// /-}.log" | cut -c1-250)"
}
walk_with() { # walk_with <part> <step> <seconds> <command> [<step> <seconds> <command>…]: answers each « >>> » of the walk
  local part=$1 log="$OUT/walk-${1// /-}.log" asked=0 bad=0 site; shift
  (eval "$WALK\"$part\"") > "$log" 2>&1 & site=$!
  while [ $# -ge 3 ]; do
    asked=$((asked + 1))
    until [ "$(grep -c '^>>>' "$log")" -ge "$asked" ]; do kill -0 "$site" 2> /dev/null || { wait "$site"; why "the walk ended before its request $1: $(grep -m1 FAILED "$log" | cut -c1-250)"; return 1; }; sleep 0.3; done
    desk "$2" "sh $S/sandbox/desk.sh $S/exchange $1 $3" || bad=1
    shift 3
  done
  wait "$site" || { grep -E 'FAILED' "$log" | cut -c1-400; why "the walk « $part » failed: $(grep -m1 FAILED "$log" | cut -c1-250)"; return 1; }; [ "$bad" = 0 ]
}
swap() { use "$1" && desk 20 'h2a --version'; }
share_all() { desk 90 'h2a remote on --all --confirm on --live-chat' && shared $TOOLS; }
share_one() { desk 90 "h2a remote on $(sid codex) --confirm on" && shared codex; }
nothing_shared() { [ -z "$(shares)" ] && echo 'nothing is shared' || why 'something is shared'; }
list_only() { readable && nothing_shared; } # the former share ended with the former agent
off_all_done() { walk_with stop-desk off-all 90 'h2a remote off --all' && nothing_shared; }
others() { tr ' ' '\n' <<< "$TOOLS" | grep -vx codex; }
off_codex() { walk_with off-page off-codex 90 "h2a remote off $(sid codex)" && shared $(others); }
portfolio() {
  local mesh=$PFX/rc30/lib/node_modules/@sentropic/h2a/node_modules/.bin/cluster-mesh seen
  desk 20 "$mesh portfolio create Essai && $mesh portfolio add ~/w-codex Essai" && desk 60 "$mesh portfolio names on" && seen=$(desk 20 "$mesh portfolio list") && echo "$seen" && grep -q 'shown since' <<< "$seen" || why 'the name is not shown'
}
lost() { # a new agent starts with nothing shared, also after a crash: the owner shares again
  printf '#!/bin/bash\nset -e\nh2a remote up --confirm up\nh2a remote on --all --confirm on --live-chat\n' > "$BOX/again.sh"; chmod 700 "$BOX/again.sh"
  walk_with 'lost codex' kill-codex 200 "node $S/sandbox/kill-agent.mjs $S/exchange codex" up-codex 90 "$BOX/again.sh" && shared $TOOLS
}
way_back() {
  cat > "$BOX/back.sh" <<BACK
#!/bin/bash
set -e
h2a remote down
ln -sfn "$PFX/rc28" "$BOX/cur"
h2a --version
h2a remote up --confirm up
h2a remote on $(sid muse) --confirm on --live-chat
BACK
  chmod 700 "$BOX/back.sh"; walk_with back back 400 "$BOX/back.sh"
}

# The highest memory of every program of the box, shared pages counted once.
sample() {
  local most=0 now
  while sleep 3; do
    now=$(for one in /proc/[0-9]*; do if { tr '\0' '\n' < "$one/environ"; } 2> /dev/null | grep -qx "H2A_BOX_TRIAL=$BOX"; then sed -n 's/^Pss: *\([0-9]*\) kB/\1/p' "$one/smaps_rollup" 2> /dev/null; fi; done | awk '{ sum += $1 } END { print int(sum / 1024) }')
    if [ "${now:-0}" -gt "$most" ]; then most=$now; echo "$most" > "$OUT/peak-memory-mib"; fi
  done
}
finish() {
  local code=$?; trap - EXIT; trap '' INT TERM
  [ -z "$sampler" ] || kill "$sampler" 2> /dev/null
  [ "${SWITCH:-0}" = 1 ] && serving=$(central_state 2> /dev/null | jq -r '.pid // empty') && T kill-window -t w:central 2> /dev/null
  T has-session -t w 2> /dev/null && { desk 40 'h2a remote down' > /dev/null 2>&1; T kill-server; }; sleep 1
  # Only programs that carry the mark of this box.
  for one in /proc/[0-9]*; do if { tr '\0' '\n' < "$one/environ"; } 2> /dev/null | grep -qx "H2A_BOX_TRIAL=$BOX"; then kill "${one#/proc/}" 2> /dev/null; fi; done
  [ -z "${serving:-}" ] || kill "$serving" 2> /dev/null # started by this box, its pid comes from the store of the box
  echo "highest memory of the h2a side: $(cat "$OUT/peak-memory-mib" 2> /dev/null || echo 'not read') MiB"
  echo "$failed failed; logs: $OUT"; rm -rf "$BOX/home/.config" "$BOX/identity.now"
  [ "$code" = 0 ] && [ "$failed" -gt 0 ] && code=1; exit "$code"
}
trap finish EXIT; trap 'exit 130' INT TERM

if [ -z "${H2A_PFX:-}" ]; then
  step 'h2a rc.22, from npm' install_h2a rc22 0.98.13-rc.22 || exit 1
  step 'h2a rc.28, from npm' install_h2a rc28 0.98.13-rc.28 || exit 1
  if [ -n "${RC30:-}" ]; then step "h2a $RC30, from npm" install_h2a rc30 "$RC30" || exit 1; else step 'the trial rc.30' assemble_rc30 || exit 1; fi
fi
if ! getent hosts remote-essai.test > /dev/null && [ "${GITHUB_ACTIONS:-}" = true ]; then grep remote-essai.test "$S/sandbox/hosts" | sudo tee -a /etc/hosts > /dev/null; fi
if [ "${ONLY_DESK:-0}${SWITCH:-0}" = 11 ]; then step 'B. rc.28 in use' use rc28 || exit 1; else step 'B. rc.22 in use' use rc22 || exit 1; fi
sample & sampler=$!
step 'B. the fake tools start under h2a' tools_start || exit 1
step 'B. check-tools.sh' tools_check || exit 1
step 'B2. rc.30 reads each of them and shares nothing' readable || exit 1
NEW=$(jq -r .version "$PFX/rc30/lib/node_modules/@sentropic/h2a/package.json")
switch() { # the evening of 29/12: the installed h2a is rc.28, the running agent is still rc.22
  step 'S0. rc.28 installed, the agent of rc.22 goes on' swap rc28 || exit 1
  step 'S0. the central of rc.28 in its loop' central_start || exit 1
  [ "${ONLY_DESK:-0}" = 1 ] || step 'S0. rc.28 reads the agent of rc.22' status
  since=$(date +%s)
  if [ "${ONLY_DESK:-0}" = 1 ]; then :; elif [ "${RESCUE:-0}" = 1 ]; then step 'S4. the agent of rc.22 is frozen' frozen && step 'S4. emergency stop, then down' rescue || exit 1
  else step 'S4. rc.28 stops the agent of rc.22' stopped || exit 1; fi
  step 'S5. the two folders change places' exchange "$NEW" || exit 1
  step 'S5. handover to rc.30' handover "$NEW" || exit 1
  clock 'from the stop to the new central'
  if [ "${ONLY_DESK:-0}" != 1 ]; then
    step 'S6. same key, same end' same_identity
    READER=rc28 step 'S7. the list, nothing is shared' list_only
    step 'S8. rc.30 serves' desk 60 'h2a remote up --confirm up' || exit 1
    step 'S9. link and clock' ready
    [ "${NO_RECORD:-0}" = 1 ] && step 'S9b. still no enrolment-record file' gone_record
    step 'S11. everything is shared, one code' share_all
    clock 'from the stop to everything shared'
    step 'S12. the phone sees the list and the conversations' walk after
  fi
  step 'S12. memory' highest rc.30
  since=$(date +%s)
  if [ "${ONLY_DESK:-0}" != 1 ]; then
    [ "${RESCUE:-0}" = 1 ] && step 'W1. the agent is frozen' frozen
    step 'W1. down stops the agent' stopped
  fi
  step 'W2. the two folders change places again' exchange 0.98.13-rc.28 || exit 1
  step 'W2. handover to rc.28' handover 0.98.13-rc.28
  if [ "${ONLY_DESK:-0}" != 1 ]; then
    step 'W3. rc.28 serves' desk 60 'h2a remote up --confirm up'
    step 'W3. link and clock' ready
    step 'W4. rc.28 shares one session, one code' share_one
    step 'W4. same key, same end' same_identity
  fi
  clock 'the whole way back'
  step 'W5. memory' highest rc.28; cat "$OUT/highest-memory"
}
if [ "${ONLY_DESK:-0}" = 1 ] && [ "${SWITCH:-0}" = 1 ]; then switch; exit 0; fi
if [ "${ONLY_DESK:-0}" = 1 ]; then # without the site, h2a refuses to share: the typing is tried on a prompt of the same shape
  step 'rc.30 in use' swap rc30
  step 'a code is read and typed' desk 20 'printf "\n  To APPROVE, type the displayed code exactly: AB2CD3\n> "; read -r given < /dev/tty; [ "$given" = AB2CD3 ]'
  step 'nothing is shared' nothing_shared
  exit 0
fi
step 'C, D. the key of the box is approved' approval || exit 1
step '1. the four names' names || exit 1
no_record() { # the workstation of the owner has no enrolment-record file: only the key, the four names and the renewal
  rm -f "$BOX"/home/.config/sentropic/h2a/enrolment-record*.json; gone_record && echo 'removed before the first start'
}
renewal_there() { for _ in $(seq 20); do ls "$BOX"/home/.config/sentropic/h2a/remote/renewals/*.json > /dev/null 2>&1 && { echo 'written by rc.22'; return 0; }; sleep 1; done; why 'no renewal file after 20 s'; }
gone_record() { ! ls "$BOX"/home/.config/sentropic/h2a/enrolment-record*.json > /dev/null 2>&1 || why 'an enrolment-record file is there'; }
if [ "${NO_RECORD:-0}" = 1 ]; then step '1b. no enrolment-record file, as on the workstation' no_record || exit 1; else identity > "$BOX/identity.before"; fi
step '2. rc.22 serves' desk 60 'h2a remote up --confirm up' || exit 1
step '2. link and clock' ready
[ "${NO_RECORD:-0}" = 1 ] && { step '2b. the renewal file is there' renewal_there || exit 1; identity > "$BOX/identity.before"; }
step '2. rc.22 shares one session, one code' share_one
step '3. the phone opens the former share' walk before
if [ "${SWITCH:-0}" = 1 ]; then switch; exit 0; fi
step '4. the agent stops' walk_with down down 60 'h2a remote down'
step '5. rc.30 in place of rc.22' swap rc30 || exit 1
step '5. same key, same end' same_identity
step '6. the list, nothing is shared' list_only
step '7. rc.30 serves' desk 60 'h2a remote up --confirm up' || exit 1
step '7. link and clock' ready
step '8. everything is shared, one code' share_all
step '8b. a portfolio is created, its name is shown, one code' portfolio
step '9. the phone sees the list and the conversations' walk after
step '9b. a press while the history comes in' walk early
step '9. a text arrives once and is answered once' walk tools
step '10. a question between the text and its Return' walk question
step '11. the network is cut' walk cut
step '11b. the agent is killed during a send' lost
step '11b. link and clock' ready
step '12. /new closes each chat' walk new
step '13. the new conversations are shared again, one code' share_all
step '14. one session is withdrawn while it is read' off_codex
step '15. the phone stops everything, then opens it again' walk stop-site
step '16. link and clock' ready || { step '16. down, then up' desk 90 'h2a remote down; h2a remote up --confirm up'; step '16. link and clock, second try' ready; }
step '17. everything is withdrawn at the workstation' off_all_done
step '18. way back to rc.28, one session, one code' way_back
step '18. same key, same end' same_identity
