// One node of a real process tree (ported from rhanka/h2a
// `packages/h2a/test/helpers/launched-tree.mjs`). argv[2] is
// `{ role, title?, children?, caller? }`. Every node prints
// `{"role","pid"}`; a `caller` node answers one JSON request per
// stdin line with the delegation verdict of the process it really
// is. The caller loads the vibe-delegation module named by
// CM_VIBE_DELEGATION_MODULE (the spec's tsc emit of the ported
// sources), where upstream loads its own `dist`.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const { role, title, children = [], caller } = JSON.parse(process.argv[2]);
if (title) process.title = title;
for (const child of children) {
  spawn(process.execPath, [process.argv[1], JSON.stringify(child)], { stdio: "inherit" });
}
process.stdout.write(`${JSON.stringify({ role, pid: process.pid })}\n`);
setTimeout(() => process.exit(0), 60_000);
if (caller) {
  const { authorizeCliVibeDelegation } = await import(process.env.CM_VIBE_DELEGATION_MODULE);
  createInterface({ input: process.stdin }).on("line", line => {
    const { root, lane, main } = JSON.parse(line);
    process.env.H2A_ROOT = root;
    let verdict = "accepted";
    try { authorizeCliVibeDelegation(lane, main); } catch (error) { verdict = error.message; }
    process.stdout.write(`${JSON.stringify({ role, verdict })}\n`);
  });
}
