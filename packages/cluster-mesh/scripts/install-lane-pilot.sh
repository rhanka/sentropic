#!/bin/sh
# N2: install a pinned launcher for cluster-mesh-lane bound to Node >= 24.15.0 (never uses system Node 22).
set -eu

DEST_BIN="${1:-$HOME/.local/bin/cluster-mesh-lane}"
CLI_JS="${2:-$(cd "$(dirname "$0")/.." && pwd)/dist/workstation/lane-pilot/cli.js}"
NODE_BIN="${CLUSTER_MESH_NODE_BIN:-}"

if [ -z "$NODE_BIN" ]; then
  for cand in "$HOME/.nvm/versions/node/v24.18.0/bin/node" /usr/local/bin/node /usr/bin/node; do
    if [ -x "$cand" ]; then
      if "$cand" -e 'const [M,m]=process.versions.node.split(".").map(Number);process.exit((M===24&&m>=15)||(M===25&&m>=9)||M>=26?0:1)'; then
        NODE_BIN="$cand"
        break
      fi
    fi
  done
fi

if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "ERROR: no Node >=24.15.0 (<25) or >=25.9.0 binary found. Set CLUSTER_MESH_NODE_BIN." >&2
  exit 75
fi
if [ ! -f "$CLI_JS" ]; then
  echo "ERROR: cli entrypoint not found: $CLI_JS (build @sentropic/cluster-mesh first)." >&2
  exit 1
fi

mkdir -p "$(dirname "$DEST_BIN")"
printf '#!/bin/sh\nset -eu\nexec %s %s "$@"\n' "'$NODE_BIN'" "'$CLI_JS'" > "$DEST_BIN"
chmod 0755 "$DEST_BIN"
echo "Installed $DEST_BIN -> $NODE_BIN ($("$NODE_BIN" --version))"
