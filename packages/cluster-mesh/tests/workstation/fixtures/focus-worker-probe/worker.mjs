// P12/D2 probe worker: reads the FocusBuildManager payload on stdin and
// succeeds only when the preload marker is already set, which proves the
// manager spawned this fresh process with `node --import <preload>`.
const chunks = [];
for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
JSON.parse(Buffer.concat(chunks).toString('utf8'));
const ok = globalThis.__FOCUS_WORKER_PRELOAD__ === 'registered';
const result = ok
  ? { ok: true, bytes: 1, warnings: [] }
  : { ok: false, error: 'preload missing in worker process', refusals: [{ code: 'preload_missing', message: 'preload missing in worker process' }] };
process.stdout.write(`__H2A_FOCUS_WORKER_RESULT__:${JSON.stringify(result)}\n`);
