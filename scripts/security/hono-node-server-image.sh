#!/usr/bin/env bash
set -euo pipefail
: "${HONO_RUNTIME_IMAGE:?recorded runtime image is required}"
: "${HONO_NPM_IMAGE:?npm inspection tool image is required}"
scratch=$(mktemp -d)
tool=$(docker create "$HONO_NPM_IMAGE")
trap 'docker rm "$tool" >/dev/null; rm -rf "$scratch"' EXIT
# npm is mounted only for inspection; the shipped image remains free of npm.
# The tree is not in the same place on every base (Wolfi keeps /usr/lib/node_modules,
# Alpine /usr/local/lib/node_modules), so resolve it inside the tool image itself.
npm_dir=$(docker run --rm --network none --entrypoint node "$HONO_NPM_IMAGE" -e '
  const { existsSync } = require("node:fs");
  const hit = ["/usr/lib/node_modules/npm", "/usr/local/lib/node_modules/npm"].find((candidate) => existsSync(candidate));
  if (!hit) { console.error("npm tree not found in the npm inspection image"); process.exit(1); }
  console.log(hit);
')
docker cp "$tool:$npm_dir" "$scratch/npm"
# The shipped base has no shell: the same checks run on the image node binary.
docker run --rm --network none \
  -v "$scratch/npm:/npm:ro" -v "$PWD/scripts/security:/checks:ro" \
  --entrypoint node "$HONO_RUNTIME_IMAGE" -e '
    const { spawnSync } = require("node:child_process");
    const checks = [
      ["/workspace", ["/npm/bin/npm-cli.js", "ls", "@hono/node-server", "--all"]],
      ["/workspace/api", ["/npm/bin/npm-cli.js", "ls", "@hono/node-server", "--all"]],
      ["/workspace/apps/artifact-content", ["/npm/bin/npm-cli.js", "ls", "@hono/node-server", "--all"]],
      ["/workspace", ["/checks/hono-node-server-tree.mjs"]],
      ["/workspace", ["--test", "/checks/hono-node-server.test.mjs"]],
    ];
    for (const [cwd, args] of checks) {
      const child = spawnSync(process.execPath, args, { cwd, stdio: "inherit" });
      if (child.error) { console.error(`${cwd}: ${child.error.message}`); process.exit(1); }
      if (child.status !== 0) process.exit(child.status === null ? 1 : child.status);
    }
  '
