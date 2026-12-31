import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import threads from 'node:worker_threads';
import { portfolioDesk } from './fixtures/portfolio/desk.ts';

const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const startOf = (pid: number) => Number(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]!.split(' ')[19]);
const dataModule = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;

export async function seatIn(t: TestContext, folder: string, terminal: string, conversation: string) {
  mkdirSync(folder, { recursive: true });
  folder = realpathSync(folder);
  const base = dirname(dirname(folder));
  const store = join(base, 'root');
  const run = join(base, 'h2a-nt');
  const gitCommonDir = join(folder, '.git');
  const workspaceId = `ws:${digest('garden fixture')}`;
  for (const directory of [run, gitCommonDir, join(store, 'presence'), join(store, 'governance'), join(base, '.claude/sessions')]) {
    mkdirSync(directory, { mode: 0o700, recursive: true });
  }

  // The Remote test images do not ship Git. Supply its binding while the installed worker
  // reads the real journal and proves the holder's presence, process and keeper terminal.
  const binding = { gitCommonDir, workspaceId, repoWorkspaceId: workspaceId, repoMainRoot: folder, isLinkedWorktree: false };
  const gitFixture = dataModule(`
    const binding = ${JSON.stringify(binding)};
    export const seatBindings = () => async path => path === binding.repoMainRoot || path.startsWith(binding.repoMainRoot + '/')
      ? { ...binding, targetReal: path } : undefined;
  `);
  const preload = dataModule(`
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === './seats-git.js')
        return { url: ${JSON.stringify(gitFixture)}, shortCircuit: true };
      return next(specifier, context);
    } });
  `);
  const Worker = threads.Worker;
  threads.Worker = class extends Worker {
    constructor(entry: string | URL, options?: threads.WorkerOptions) {
      super(entry, entry instanceof URL && entry.pathname.endsWith('/seats-worker.js')
        ? { ...options, execArgv: ['--import', preload] } : options);
    }
  };
  syncBuiltinESMExports();
  t.after(() => { threads.Worker = Worker; syncBuiltinESMExports(); });

  const socket = join(run, 'k.sock');
  const keeper = createServer().listen(socket);
  t.after(() => { keeper.close(); });
  await once(keeper, 'listening');
  const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const pidNamespace = /\[(\d+)\]/.exec(readlinkSync('/proc/self/ns/pid'))?.[1];
  const nsNet = /\[(\d+)\]/.exec(readlinkSync('/proc/self/ns/net'))?.[1];
  const { dev, ino } = statSync(socket);
  writeFileSync(socket + '.owner', JSON.stringify({ dev, ino, bootId, pidNamespace, pid: process.pid, startTime: startOf(process.pid) }), { mode: 0o600 });

  const tool = spawn(process.execPath, ['-e', `
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'process.stdin.resume()']);
    child.once('spawn', () => console.log(child.pid));
    process.stdin.resume();
    process.stdin.once('end', () => child.stdin.end());
  `], { cwd: folder, env: { H2A_NATIVE_PTY_SESSION: terminal } });
  t.after(async () => {
    if (tool.exitCode !== null || tool.signalCode !== null) return;
    const exited = once(tool, 'exit');
    tool.stdin.end();
    await exited;
  });
  const pid = await Promise.race([
    once(tool.stdout, 'data').then(([bytes]) => Number(bytes.toString().trim())),
    once(tool, 'exit').then(() => { throw new Error('Fixture tool ended before its session started'); }),
  ]);
  const cliPid = tool.pid!;
  const sessionId = 'fixture-holder';
  const instance = 'claude:fixture:111111111111';
  const at = new Date().toISOString();
  const providerEvidence = { host: 'claude', cwd: folder, sessionClass: 'human', origin: [], launchId: 'launch',
    attachmentId: 'attachment', attemptId: 'attempt', agentProcessIdentity: {
      pid, bootId, pidNamespace, nsNet, machineId: 'a1'.repeat(16), startTime: startOf(pid),
    } };
  writeFileSync(join(base, '.claude/sessions', `${cliPid}.json`), JSON.stringify({
    pid: cliPid, procStart: String(startOf(cliPid)), sessionId: conversation, cwd: folder, status: 'idle',
  }));
  writeFileSync(join(store, 'presence', `${sessionId}.json`), JSON.stringify({
    pid, bootId, startTime: startOf(pid), instance, sessionId, host: 'claude', state: 'live', startedAt: at, heartbeatAt: at,
    workspace: { id: workspaceId, path: folder, host: 'claude', label: 'fixture' }, interests: { scopes: [], negotiations: [] },
    subscribedTopics: [], providerTransport: 'stdio', providerEvidence,
    launchContext: { cwd: folder, command: 'fixture', nativePty: { session: terminal, cliPid } },
  }), { mode: 0o600 });

  const journal = join(store, 'governance', 'conductor-claims.jsonl');
  const scope = { version: 1, workspaceId, gitCommonDir, instance, sessionId };
  const claim = JSON.stringify({ ...scope, type: 'claim', decisionId: 'fixture-claim', revision: digest(''), at, providerEvidence }) + '\n';
  writeFileSync(journal, claim, { mode: 0o600 });
  return { pid: cliPid, release() {
    appendFileSync(journal, JSON.stringify({ ...scope, type: 'release', decisionId: 'fixture-release', revision: digest(claim),
      at: new Date().toISOString(), receiver: 'fixture', switchId: 'given-back' }) + '\n');
  } };
}

if (import.meta.main) test('the private record and workstation seat arrange the sessions on the page, and nothing private leaves', async t => {
  const desk = portfolioDesk(t);
  const garden = desk.folder('garden');
  const [portfolioId, repoId] = ['01JGAAAAAAAAAAAAAAAAAAAAAA', '01JGBBBBBBBBBBBBBBBBBBBBBB'];
  const seat = await seatIn(t, garden, 'h2a-one', 'conversation-one');
  const lead = desk.share('h2a-one', 'Water the plants', 'claude', seat.pid);
  const worker = desk.share('two', 'Sharpen the tools', 'codex', desk.process(`${garden}/lanes/tools`));
  const other = desk.share('three', 'Count the boats', 'codex', desk.process(desk.folder('harbour')));
  desk.save({ version: 1, revision: 1, namesAllowedAt: '2026-01-01T00:00:00.000Z',
    portfolios: [{ id: portfolioId, name: 'Orchard', order: 3 }],
    workspaces: [{ id: repoId, portfolioId, label: 'garden', order: 7, active: true, folder: garden,
      seats: [] }] });
  desk.start();
  const row = (sid: string) => desk.rows().find(item => item.sid === sid);
  await desk.until('the garden has its place', () => row(lead)?.role === 'conductor' && row(worker)?.repoId === repoId);
  const place = { portfolioId, portfolioName: 'Orchard', portfolioOrder: 3, repoId, repoOrder: 7, workspaceLabel: 'garden' };
  assert.partialDeepStrictEqual(row(lead), { ...place, name: 'Water the plants' });
  assert.partialDeepStrictEqual(row(worker), { ...place, name: 'Sharpen the tools' });
  assert.deepEqual([row(worker)!.role, row(other)!.portfolioId, row(other)!.repoId], [undefined, undefined, undefined]);
  for (const label of ['Orchard', 'conductor · Water the plants', 'Sharpen the tools', 'Count the boats']) {
    await desk.until(label, () => desk.shows(label));
  }
  assert.doesNotMatch(JSON.stringify([desk.sent, desk.shown]), /conversation-one|\.workstation-|lanes|harbour/);
});
