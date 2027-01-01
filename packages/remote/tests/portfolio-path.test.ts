import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { portfolioDesk } from './fixtures/portfolio/desk.ts';

const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const startOf = (pid: number) => Number(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]!.split(' ')[19]);
const git = (folder: string, ...args: string[]) =>
  execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8' }).trim();

export async function seatIn(t: TestContext, folder: string, terminal: string, conversation: string, claimNow = true) {
  mkdirSync(folder, { recursive: true });
  folder = realpathSync(folder);
  const base = dirname(dirname(folder));
  const store = join(base, 'root');
  const run = join(base, 'h2a-nt');
  git(folder, 'init', '-q');
  git(folder, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'Initial');
  const gitCommonDir = git(folder, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  const workspaceId = `ws:${digest(git(folder, 'rev-parse', 'HEAD') + '\n')}`;
  for (const directory of [run, gitCommonDir, join(store, 'presence'), join(store, 'governance'), join(base, '.claude/sessions')]) {
    mkdirSync(directory, { mode: 0o700, recursive: true });
  }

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
      pid, bootId, pidNamespace, nsNet, machineId: readFileSync('/etc/machine-id', 'utf8').trim(), startTime: startOf(pid),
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
  const claimSeat = () => writeFileSync(journal, claim, { mode: 0o600 });
  if (claimNow) claimSeat();
  return { pid: cliPid, claim: claimSeat, dispute() {
    appendFileSync(journal, '{broken claim}\n');
  }, release() {
    appendFileSync(journal, JSON.stringify({ ...scope, type: 'release', decisionId: 'fixture-release', revision: digest(claim),
      at: new Date().toISOString(), receiver: 'fixture', switchId: 'given-back' }) + '\n');
  } };
}

if (import.meta.main) test('the private record and workstation seat arrange the sessions on the page, and nothing private leaves', async t => {
  const desk = portfolioDesk(t);
  const garden = desk.folder('garden');
  const [portfolioId, repoId] = ['01JGAAAAAAAAAAAAAAAAAAAAAA', '01JGBBBBBBBBBBBBBBBBBBBBBB'];
  const seat = await seatIn(t, garden, 'h2a-one', 'conversation-one', false);
  const lead = desk.share('h2a-one', 'Water the plants', 'claude', seat.pid);
  const linked = desk.folder('tools-lane');
  git(garden, 'worktree', 'add', '--quiet', '--detach', linked);
  const worker = desk.share('two', 'Sharpen the tools', 'codex', desk.process(linked));
  const clone = desk.folder('harbour');
  git(garden, 'clone', '--quiet', garden, clone);
  const other = desk.share('three', 'Count the boats', 'codex', desk.process(clone));
  const plain = desk.share('four', 'Mend the nets', 'codex', desk.process(desk.folder('plain')));
  desk.save({ version: 1, revision: 1, namesAllowedAt: '2026-01-01T00:00:00.000Z',
    portfolios: [{ id: portfolioId, name: 'Orchard', order: 3 }],
    workspaces: [{ id: repoId, portfolioId, label: 'garden', order: 7, active: true, folder: garden,
      seats: [] }] });
  desk.start();
  const row = (sid: string) => desk.rows().find(item => item.sid === sid);
  await desk.until('both rows have their place before the first seat reading',
    () => row(lead)?.repoId === repoId && row(worker)?.repoId === repoId);
  assert.equal(row(lead)?.role, undefined);
  seat.claim();
  await desk.until('the garden has its place', () => row(lead)?.role === 'conductor' && row(worker)?.repoId === repoId);
  const place = { portfolioId, portfolioName: 'Orchard', portfolioOrder: 3, repoId, repoOrder: 7, workspaceLabel: 'garden' };
  assert.partialDeepStrictEqual(row(lead), { ...place, name: 'Water the plants' });
  assert.partialDeepStrictEqual(row(worker), { ...place, name: 'Sharpen the tools' });
  await desk.until('the clone has its own repository and the plain folder has none',
    () => !!row(other)?.repoId && !!row(plain));
  assert.notEqual(row(other)?.repoId, repoId);
  assert.deepEqual([row(worker)?.role, row(other)?.portfolioId, row(plain)?.repoId], [undefined, undefined, undefined]);
  for (const label of ['Orchard', 'garden · Water the plants', 'Sharpen the tools', 'Count the boats']) {
    await desk.until(label, () => desk.shows(label));
  }
  desk.finish('two');
  seat.dispute();
  await desk.until('a finished worktree and a running session with a disputed seat stay together',
    () => row(worker)?.operable === false && row(worker)?.repoId === repoId &&
      row(lead)?.role === undefined && row(lead)?.repoId === repoId);
  assert.doesNotMatch(JSON.stringify([desk.sent, desk.shown]), /conversation-one|\.workstation-|tools-lane|harbour/);
});

if (import.meta.main) test('a session that finishes before the second poll keeps its repository and parent', async t => {
  const workstation = import.meta.resolve('#cluster-mesh/workstation');
  const { SessionFactsReader } = await import(new URL('../../../../portfolio/session-facts.js', workstation).href);
  const { registerH2aRuntimeLoader, resetInjectionsForTesting } = await import(new URL('../../inject-ports.js', workstation).href);
  registerH2aRuntimeLoader(async () => ({ resolveRegistryPath: () => '/registry',
    readTempAuditRegistryAsync: async () => ({ state: 'ok', entries: [
      { tmuxSession: 'worker', delegationOrigin: 'cli:h2a-delegate', delegatorTmuxSession: 'lead' },
    ] }) }));
  t.after(resetInjectionsForTesting);
  let read = false;
  const nextPoll = Promise.withResolvers<void>();
  t.after(nextPoll.resolve);
  const refresh = SessionFactsReader.prototype.refresh;
  t.mock.method(SessionFactsReader.prototype, 'refresh', async function (this: unknown, ...args: unknown[]) {
    await refresh.apply(this, args);
    read = true;
  });
  const desk = portfolioDesk(t, async poll => { if (poll === 2) await nextPoll.promise; });
  const garden = desk.folder('garden');
  const seat = await seatIn(t, garden, 'lead', 'conversation-lead', false);
  const lead = desk.share('lead', 'Water the plants', 'claude', seat.pid);
  const linked = desk.folder('tools-lane');
  git(garden, 'worktree', 'add', '--quiet', '--detach', linked);
  const worker = desk.share('worker', 'Sharpen the tools', 'codex', desk.process(linked));
  const [portfolioId, repoId] = ['01JGAAAAAAAAAAAAAAAAAAAAAA', '01JGBBBBBBBBBBBBBBBBBBBBBB'];
  desk.save({ version: 1, revision: 1, namesAllowedAt: '2026-01-01T00:00:00.000Z',
    portfolios: [{ id: portfolioId, name: 'Orchard', order: 3 }],
    workspaces: [{ id: repoId, portfolioId, label: 'garden', order: 7, active: true, folder: garden, seats: [] }] });
  desk.start();
  const row = (sid: string) => desk.rows().find(item => item.sid === sid);
  await desk.until('the first poll publishes an unplaced worker', () => row(worker)?.operable === true);
  assert.equal(row(worker)?.repoId, undefined);
  await desk.until('the first facts reading completes', () => read);
  desk.finish('worker');
  nextPoll.resolve();
  await desk.until('the finished worker shares the running parent’s repository', () =>
    row(worker)?.operable === false && row(worker)?.repoId === repoId && row(worker)?.parentSid === lead &&
    row(lead)?.operable === true && row(lead)?.repoId === repoId);
});
