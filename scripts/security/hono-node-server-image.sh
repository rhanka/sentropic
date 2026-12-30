#!/usr/bin/env bash
set -euo pipefail
: "${HONO_RUNTIME_IMAGE:?recorded runtime image is required}"
: "${HONO_NPM_IMAGE:?npm inspection tool image is required}"
scratch=$(mktemp -d)
tool=$(docker create "$HONO_NPM_IMAGE")
trap 'docker rm "$tool" >/dev/null; rm -rf "$scratch"' EXIT
# npm is mounted only for inspection; the shipped image remains free of npm.
# Wolfi base/node-dev:26 installs npm in /usr/lib/node_modules/npm.
docker cp "$tool:/usr/lib/node_modules/npm" "$scratch/npm"
docker run --rm --network none \
  -v "$scratch/npm:/npm:ro" -v "$PWD/scripts/security:/checks:ro" \
  --workdir /workspace --entrypoint node "$HONO_RUNTIME_IMAGE" -e '
    const { spawnSync } = require("node:child_process");
    const { existsSync } = require("node:fs");
    const { homedir } = require("node:os");
    const { join } = require("node:path");
    const npmPaths = ["/usr/local/lib/node_modules/npm", "/usr/lib/node_modules/npm", join(homedir(), ".npm"), "/root/.npm"];
    for (const dir of process.env.PATH.split(":").filter(Boolean)) {
      npmPaths.push(join(dir, "npm"), join(dir, "npx"));
    }
    for (const path of npmPaths) if (existsSync(path)) throw Error("Unexpected runtime file: " + path);
    console.log("PASS: production runtime " + process.version + " has no npm CLI, global tree or cache");
    const run = (cwd, args) => {
      const child = spawnSync(process.execPath, args, { cwd, stdio: "inherit" });
      if (child.error) throw child.error;
      if (child.status !== 0) process.exit(child.status ?? 1);
    };
    for (const role of ["/workspace", "/workspace/api", "/workspace/apps/artifact-content"]) {
      run(role, ["/npm/bin/npm-cli.js", "ls", "@hono/node-server", "--all"]);
    }
    run("/workspace", ["/checks/hono-node-server-tree.mjs"]);
    run("/workspace", ["--test", "/checks/hono-node-server.test.mjs"]);
  '
