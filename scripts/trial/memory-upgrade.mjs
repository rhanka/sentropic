// Memory upgrade trial (DESIGN.md section 4.5, tests 1, 2, 3, 4, 6):
// does workstation memory written by an old pair (cluster-mesh 0.55.10 or
// 0.47.0, selected by TRIAL_OLD_MESH_VERSION, + engram 0.36.0) survive
// cluster-mesh 0.55.11 + engram 0.38.0, and can the old pair reopen the
// post-upgrade copy? Invented data only, in a
// temporary home under the working directory. Plain Node, no dependency
// besides the installed pairs and the sibling memory-check.mjs tool.
// The report carries counts and digests only: never a text, token or key.
//
// Enrolment: the installed package exports no enrol subpath (its exports
// map has no ./memory-host/* entry), so the fixture's openTty injection
// cannot be used through the package boundary. Instead this drives the
// real `cluster-mesh memory enrol` command through a pseudo-terminal
// allocated by script(1) (util-linux in the pinned image): it reads the
// displayed code from the screen, exactly like fixture.ts accepting().
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, statSync, statfsSync, writeFileSync, appendFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const emitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...rest) => {
  const message = typeof warning === 'string' ? warning : String(warning?.message ?? warning?.name ?? '');
  if (message.includes('SQLite')) return undefined;
  return emitWarning(warning, ...rest);
};
const { DatabaseSync } = await import('node:sqlite');

const TOOL = join(dirnameOf(fileURLToPath(import.meta.url)), 'memory-check.mjs');
const REPORT_DIR = process.env.TRIAL_REPORT_DIR ?? join(process.cwd(), 'memory-upgrade-report');
const REPORT_FILE = join(REPORT_DIR, 'report.txt');
const EXPECTED = {
  old: { mesh: process.env.TRIAL_OLD_MESH_VERSION ?? '0.55.10', engram: '0.36.0' },
  new: { mesh: '0.55.11', engram: '0.38.0' },
  mis: { mesh: '0.55.11', engram: '0.36.0' },
};
const PAIR_DIRS = {
  old: process.env.TRIAL_OLD_DIR ?? join(process.cwd(), '.trial-pairs/old'),
  new: process.env.TRIAL_NEW_DIR ?? join(process.cwd(), '.trial-pairs/new'),
  mis: process.env.TRIAL_MIS_DIR ?? join(process.cwd(), '.trial-pairs/mis'),
};
const BIG_TEXT = `${'é'.repeat(20_000)}${'x'.repeat(25_536)}`; // exactly 64 KiB utf8
const DISKS = [0xef53, 0x58465342, 0x9123683e, 0xf2f52010];
// Same two-reads-only preload as tests/memory-host/installed-service.ts,
// used only when this environment has no valid machine id / supported fs.
const AS_MACHINE = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const { readFileSync, statfsSync } = fs;
fs.statfsSync = (path) => ({ ...statfsSync(path), type: 0xef53 });
fs.readFileSync = (path, ...rest) => (path === '/etc/machine-id' ? '${'a1'.repeat(16)}' : readFileSync(path, ...rest));
syncBuiltinESMExports();`;

function dirnameOf(path) { const i = path.lastIndexOf('/'); return i <= 0 ? '/' : path.slice(0, i); }
const sha256Text = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');
const sha256File = (path) => sha256Text(readFileSync(path));
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });
const quote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;

function report(line) {
  process.stdout.write(`${line}\n`);
  appendFileSync(REPORT_FILE, `${line}\n`);
}

/** Relative path -> {size, sha256} for every file below root, sorted. */
function hashTree(root, { excludeHookSessions = false } = {}) {
  const out = new Map();
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir).sort()) {
      const childRel = rel === '' ? name : `${rel}/${name}`;
      if (excludeHookSessions && (childRel === 'hook-sessions' || childRel.startsWith('hook-sessions/'))) continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full, childRel);
      else out.set(childRel, { size: statSync(full).size, sha256: sha256File(full) });
    }
  };
  walk(root, '');
  return out;
}
const sameTree = (a, b) => a.size === b.size
  && [...a].every(([key, value]) => b.get(key)?.sha256 === value.sha256 && b.get(key)?.size === value.size);

// Per-test check accounting. A failed check never throws: every later
// check and every later test still runs.
const results = [];
let current = null;
function beginTest(id, title) {
  current = { id, title, checks: 0, failures: [] };
  results.push(current);
  report(`TEST ${id}: ${title}`);
}
function check(condition, label) {
  current.checks += 1;
  report(`  ${condition ? 'ok' : 'FAIL'} #${current.checks} ${label}`);
  if (!condition) current.failures.push(label);
  return condition;
}
async function runTest(id, title, fn) {
  beginTest(id, title);
  const begun = Date.now();
  try { await fn(); } catch (error) { check(false, `exception: ${error?.message ?? error}`); }
  const verdict = current.failures.length === 0 ? 'PASS' : 'FAIL';
  report(`TEST ${id} ${verdict} checks=${current.checks} failures=${current.failures.length} ms=${Date.now() - begun}`);
  return verdict === 'PASS';
}

/** One installed pair (its own node_modules) driven only through its real
 * cluster-mesh command: serve, status, hooks, enrol, recall. */
class Pair {
  constructor(name, dir, machineArgs) {
    this.name = name;
    this.cliJs = join(dir, 'node_modules/@sentropic/cluster-mesh/dist/workstation/local/cli.js');
    this.machineArgs = machineArgs;
    this.serveChild = null;
    this.serveLog = '';
    this.scriptOk = null;
  }

  env(home, extra = {}) {
    return {
      HOME: home.home, PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', TZ: 'UTC',
      LANG: process.env.LANG ?? 'C.UTF-8', XDG_STATE_HOME: home.stateHome,
      XDG_RUNTIME_DIR: home.runtimeHome, ...extra,
    };
  }

  run(home, args, { input = '', extraEnv = {}, cwd, timeoutMs = 30_000 } = {}) {
    return new Promise((resolve) => {
      const begun = Date.now();
      const child = spawn(process.execPath, [...this.machineArgs, this.cliJs, ...args],
        { cwd: cwd ?? home.home, env: this.env(home, extraEnv), stdio: ['pipe', 'pipe', 'pipe'] });
      const seen = { out: '', err: '' };
      child.stdout.on('data', (chunk) => { seen.out = (seen.out + chunk).slice(-2_000_000); });
      child.stderr.on('data', (chunk) => { seen.err = (seen.err + chunk).slice(-2_000_000); });
      const timer = setTimeout(() => { child.kill('SIGKILL'); }, timeoutMs);
      child.once('error', () => {});
      child.once('close', (code) => {
        clearTimeout(timer);
        resolve({ code, out: seen.out, err: seen.err, ms: Date.now() - begun, timedOut: code === null });
      });
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
  }

  startServe(home, logLabel) {
    this.serveLog = '';
    const child = spawn(process.execPath, [...this.machineArgs, this.cliJs, 'serve'],
      { cwd: home.home, env: this.env(home), stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk) => { this.serveLog = (this.serveLog + chunk).slice(-300_000); });
    child.stderr.on('data', (chunk) => { this.serveLog = (this.serveLog + chunk).slice(-300_000); });
    child.once('error', () => {});
    this.serveChild = child;
    this.serveDone = new Promise((resolve) => { child.once('close', (code) => resolve(code)); });
    this.logFile = join(REPORT_DIR, `serve-${this.name}-${logLabel}.log`);
    return child;
  }

  async stopServe(home, { moduleOff = false } = {}) {
    if (this.serveChild === null) return null;
    if (moduleOff) await this.run(home, ['disable', 'memory'], { timeoutMs: 90_000 }).catch(() => undefined);
    const child = this.serveChild;
    child.kill('SIGTERM');
    const code = await Promise.race([this.serveDone, sleep(30_000).then(() => 'timeout')]);
    if (code === 'timeout') { child.kill('SIGKILL'); await this.serveDone; }
    this.serveChild = null;
    try { writeFileSync(this.logFile, this.serveLog); } catch { /* report dir may not exist yet */ }
    return code === 'timeout' ? null : code;
  }

  async statusJson(home) {
    const ran = await this.run(home, ['status', '--json'], { timeoutMs: 10_000 });
    if (ran.code !== 0) return { ran, json: null };
    try { return { ran, json: JSON.parse(ran.out.trim()) }; } catch { return { ran, json: null }; }
  }

  async memoryStatus(home) {
    const ran = await this.run(home, ['memory', 'status'], { timeoutMs: 15_000 });
    const byId = new Map();
    for (const line of ran.out.split('\n')) {
      const match = /^([a-z0-9][a-z0-9-]*): recording (on|off), position (\d+|unknown), kept (\d+) days/.exec(line);
      if (match) byId.set(match[1], { recording: match[2] === 'on', position: match[3], kept: Number(match[4]) });
    }
    return { ran, byId };
  }

  /** The module's own error lines from the captured service output,
   * consecutive repeats collapsed. The product prints stable reason
   * codes only on this stream (module-process.ts `module start
   * failed:`); lines naming an invented text are dropped regardless.
   * Never a text, key or token. */
  serveLogLines() {
    const kept = [];
    for (const raw of this.serveLog.split('\n')) {
      const line = raw.trim();
      if (!line || line.includes('MARQUEUR')) continue;
      if (!/module start failed|memory store lost|sentropic-mesh|error|refused|failed|missing|not-installed/i.test(line)) continue;
      const cut = line.slice(0, 240);
      if (kept.length && kept[kept.length - 1].line === cut) kept[kept.length - 1].count += 1;
      else kept.push({ line: cut, count: 1 });
    }
    return kept.slice(-12);
  }

  reportServeLog(where) {
    for (const { line, count } of this.serveLogLines()) {
      report(`SERVELOG ${this.name} ${where}: ${line}${count > 1 ? ` (x${count})` : ''}`);
    }
  }

  async waitServing(home, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    let last = '';
    while (Date.now() < deadline) {
      const { json, ran } = await this.statusJson(home);
      const memory = json?.modules?.memory;
      if (memory && ['serving', 'running'].includes(memory.state)) return memory;
      last = memory ? `${memory.state} failures=${memory.failures} reason=${memory.reason ?? ''}` : `status code=${ran.code}`;
      await sleep(500);
    }
    this.reportServeLog('never served');
    throw new Error(`memory never served (${this.name}): last ${last}`);
  }

  async ensureServing(home, logLabel) {
    if (this.serveChild === null) this.startServe(home, logLabel);
    // The control socket may not answer yet on the first enable: retry
    // the enable until the module serves, bounded overall.
    const deadline = Date.now() + 120_000;
    let lastError = null;
    while (Date.now() < deadline) {
      await this.run(home, ['enable', 'memory'], { timeoutMs: 40_000 });
      try { return await this.waitServing(home, 20_000); }
      catch (error) { lastError = error; await sleep(1_000); }
    }
    throw lastError ?? new Error(`memory never served (${this.name})`);
  }

  async waitPosition(home, workspaceId, expected) {
    const deadline = Date.now() + 20_000;
    let seen = 'none';
    while (Date.now() < deadline) {
      const { byId } = await this.memoryStatus(home);
      seen = byId.get(workspaceId)?.position ?? 'none';
      if (seen === String(expected)) return seen;
      await sleep(400);
    }
    throw new Error(`position of ${workspaceId} is ${seen}, expected ${expected}`);
  }

  hook(home, cli, folder, sessionId, event) {
    const extraEnv = cli === 'claude' ? { CLAUDE_PROJECT_DIR: folder } : {};
    return this.run(home, ['memory', 'hook', '--cli', cli], {
      cwd: folder, extraEnv, timeoutMs: 15_000,
      input: JSON.stringify({ session_id: sessionId, cwd: folder, ...event }),
    });
  }

  async probeScript() {
    if (this.scriptOk === null) {
      this.scriptOk = await new Promise((resolve) => {
        const child = spawn('script', ['-qec', 'true', '/dev/null'], { stdio: 'ignore' });
        child.once('error', () => resolve(false));
        child.once('close', (code) => resolve(code === 0));
      });
    }
    return this.scriptOk;
  }

  /** Real enrol command on a script(1) pseudo-terminal; the displayed
   * code is read from the screen and typed back, like fixture accepting(). */
  async enrol(home, root, clis) {
    if (!(await this.probeScript())) throw new Error('script(1) with -qec is unavailable in this image (needed for the enrolment pseudo-terminal)');
    const command = [quote(process.execPath), ...this.machineArgs.map(quote), quote(this.cliJs),
      'memory', 'enrol', '--workspace', quote(root), '--cli', quote(clis.join(',')), '--share-text'].join(' ');
    return new Promise((resolve) => {
      const child = spawn('script', ['-qec', command, '/dev/null'],
        { cwd: root, env: this.env(home, { TERM: 'xterm' }), stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      let sent = false;
      const timer = setTimeout(() => { child.kill('SIGKILL'); }, 75_000);
      child.stdout.on('data', (chunk) => {
        out += chunk.toString();
        const match = /exactly: (\S+)/.exec(out);
        if (match && !sent) { sent = true; child.stdin.write(`${match[1]}\n`); }
        if (/Enrolled |Refused:/.test(out)) child.stdin.end();
      });
      child.stderr.on('data', () => {});
      child.once('error', () => {});
      child.once('close', (code) => {
        clearTimeout(timer);
        const codeMatch = /exactly: (\S+)/.exec(out);
        const redacted = (codeMatch ? out.split(codeMatch[1]).join('[code]') : out).replace(/exactly: \S+/, 'exactly: [code]');
        resolve({ code, out: redacted, sent });
      });
      child.stdin.on('error', () => {});
    });
  }
}

const ctx = { homes: {}, pairs: {}, ids: {}, roots: {}, openedSessions: new Set() };

function makeHome(root, name) {
  const home = join(root, name);
  const stateHome = join(home, 'state');
  const runtimeHome = join(home, 'run');
  const meshDir = join(stateHome, 'sentropic', 'mesh');
  mkdirSync(meshDir, { mode: 0o700, recursive: true });
  chmodSync(meshDir, 0o700);
  return { home, stateHome, runtimeHome, meshDir, memoryDir: join(meshDir, 'memory') };
}

/** Same derivation as memory-host/enrol.ts workspaceIdOf. */
function workspaceIdOf(root) {
  const name = basename(root).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'workspace';
  return `${name}-${sha256Text(root).slice(0, 16)}`;
}

function runTool(args, home) {
  return spawnSync(process.execPath, [TOOL, ...args], {
    encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1_048_576,
    env: { HOME: home.home, PATH: process.env.PATH ?? '/usr/bin:/bin', TZ: 'UTC',
      XDG_STATE_HOME: home.stateHome, XDG_RUNTIME_DIR: home.runtimeHome, TMPDIR: ctx.tmpTool },
  });
}

function parseInspect(out) {
  const folders = [];
  let summary = null;
  for (const line of String(out).split('\n')) {
    const match = /^folder (\d+) events=(\d+) sessions=(\d+) first=(\S+) last=(\S+) position=(\S+) decisions=(\d+) file-decisions=(\S+) texts-sha256=([0-9a-f]+) holes=(\d+) digest-mismatches=(\d+) missing-receipts=(\d+) missing-texts=(\d+) orphan-events=(\d+) malformed-rows=(\d+) structure=(\d+) missing-database=(\d+)/.exec(line);
    if (match) folders.push({ index: Number(match[1]), events: Number(match[2]), sessions: Number(match[3]),
      first: match[4], last: match[5], position: match[6], decisions: Number(match[7]),
      fileDecisions: match[8] === 'none' ? null : Number(match[8]), textsSha: match[9],
      problems: [10, 11, 12, 13, 14, 15, 16, 17].reduce((sum, i) => sum + Number(match[i]), 0) });
    const sum = /^folders=(\d+) events=(\d+) problems=(\d+)/.exec(line);
    if (sum) summary = { folders: Number(sum[1]), events: Number(sum[2]), problems: Number(sum[3]) };
  }
  return { folders, summary };
}

function parseCompare(out) {
  const folders = [];
  let summary = null;
  for (const line of String(out).split('\n')) {
    const match = /^folder (\d+) before=(\d+) after=(\d+) missing=(\d+) changed=(\d+) added=(\d+) reordered=(\d+)/.exec(line);
    if (match) folders.push({ index: Number(match[1]), before: Number(match[2]), after: Number(match[3]),
      missing: Number(match[4]), changed: Number(match[5]), added: Number(match[6]), reordered: Number(match[7]) });
    const sum = /^folders=(\d+) before=(\d+) after=(\d+) missing=(\d+) changed=(\d+) added=(\d+) reordered=(\d+)/.exec(line);
    if (sum) summary = { folders: Number(sum[1]), before: Number(sum[2]), after: Number(sum[3]),
      missing: Number(sum[4]), changed: Number(sum[5]), added: Number(sum[6]), reordered: Number(sum[7]) };
  }
  return { folders, summary };
}

/** Counts and digests of one enrolment.json: decisions, kept keys. Never contents. */
function enrolmentSnapshot(memoryDir) {
  const file = join(memoryDir, 'enrolment.json');
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  const byId = new Map();
  for (const workspace of parsed.workspaces) {
    const dir = join(memoryDir, 'workspaces', workspace.workspaceId);
    const digestOf = (path) => (existsSync(path) ? sha256File(path) : null);
    byId.set(workspace.workspaceId, {
      decisions: workspace.decisions.length,
      lastEnrolled: workspace.decisions.at(-1)?.enrolled ?? null,
      clients: workspace.clients.map((client) => client.cli),
      pseudonymSha: digestOf(join(dir, 'pseudonym.key')),
      tokenShas: new Map(workspace.clients.map((client) => [client.cli, digestOf(join(dir, 'tokens', client.cli))])),
    });
  }
  return { sha: sha256File(file), byId };
}

async function hookChecked(pair, home, cli, folder, sessionId, event, label) {
  const ran = await pair.hook(home, cli, folder, sessionId, event);
  check(ran.code === 0, `${label}: hook ${cli} exit 0 (got ${ran.code}, ${ran.ms} ms)`);
  return ran;
}

async function ownerText(pair, home, cli, folder, sessionId, text, workspaceId, position, label) {
  const key = `${home.memoryDir}|${cli}|${sessionId}`;
  if (cli !== 'claude' && !ctx.openedSessions.has(key)) {
    ctx.openedSessions.add(key);
    await hookChecked(pair, home, cli, folder, sessionId,
      { hook_event_name: 'SessionStart', source: 'startup' }, `${label} session start`);
  }
  await hookChecked(pair, home, cli, folder, sessionId,
    { hook_event_name: 'UserPromptSubmit', prompt: text }, label);
  await pair.waitPosition(home, workspaceId, position);
  check(true, `${label}: position ${position} reached`);
}

async function recallExpect(pair, home, cli, root, markers, label) {
  const ran = await pair.run(home, ['memory', 'recall', '--cli', cli, '--workspace', root], { cwd: root, timeoutMs: 20_000 });
  check(ran.code === 0, `${label}: recall via ${cli} exit 0 (got ${ran.code})`);
  check(ran.out.startsWith('Data recalled'), `${label}: recall block present`);
  for (const marker of markers) check(ran.out.includes(marker), `${label}: recall via ${cli} shows ${marker}`);
  return ran;
}

function installedVersion(dir, name) {
  try { return JSON.parse(readFileSync(join(dir, 'node_modules', ...name.split('/'), 'package.json'), 'utf8')).version; }
  catch { return null; }
}
function lockIntegrity(dir, name) {
  try {
    const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
    return lock.packages?.[`node_modules/${name}`]?.integrity ?? null;
  } catch { return null; }
}
function printVersions() {
  for (const [name, dir] of Object.entries(PAIR_DIRS)) {
    for (const pkg of ['@sentropic/cluster-mesh', '@sentropic/engram']) {
      report(`VERSION ${name} ${pkg}@${installedVersion(dir, pkg)} integrity=${lockIntegrity(dir, pkg) ?? 'none'}`);
    }
    check(existsSync(join(dir, 'node_modules/@sentropic/cluster-mesh/dist/workstation/local/cli.js')),
      `${name} pair: installed cluster-mesh command exists`);
    check(installedVersion(dir, '@sentropic/cluster-mesh') === EXPECTED[name].mesh,
      `${name} pair: cluster-mesh ${EXPECTED[name].mesh}`);
    check(installedVersion(dir, '@sentropic/engram') === EXPECTED[name].engram,
      `${name} pair: engram ${EXPECTED[name].engram}`);
  }
}

const TEXT = {
  a1: 'MARQUEUR-A1 café façade résumé inventé.',
  a1Reply: 'MARQUEUR-A1R réponse inventée, forêt et Noël.',
  c1: 'MARQUEUR-C1 codex alpha, déjà vu inventé.',
  m1: 'MARQUEUR-M1 muse alpha, œuvre inventée.',
  a2: 'MARQUEUR-A2 alpha après renouvellement inventé.',
  b1: 'MARQUEUR-B1 beta avant pause inventé.',
  b2: 'MARQUEUR-B2 beta codex, façade inventée.',
  bPaused: 'MARQUEUR-BPAUSE pendant la pause, inventé.',
  n1: 'MARQUEUR-N1 alpha après mise à jour inventé.',
  nb1: 'MARQUEUR-NB1 beta reprise après pause inventé.',
  t3: 'MARQUEUR-T3 alpha après deux redémarrages inventé.',
  r1: 'MARQUEUR-R1 alpha retour ancien inventé.',
  mis: 'MARQUEUR-MIS ne doit pas être enregistré inventé.',
};
const CLIS = ['claude', 'codex', 'muse'];

/** Test 1, old pair: enrol two folders, write, renew, pause, stop, copy. */
async function test1Old() {
  const pair = ctx.pairs.old;
  const home = ctx.homes.old;
  const { alpha, beta } = ctx.roots;
  const alphaId = ctx.ids.alpha;
  const betaId = ctx.ids.beta;
  for (const [label, root, id] of [['alpha', alpha, alphaId], ['beta', beta, betaId]]) {
    const ran = await pair.enrol(home, root, CLIS);
    check(ran.code === 0 && ran.sent, `${label}: enrolment through pseudo-terminal exit 0`);
    check(ran.out.includes(`Enrolled ${id}:`), `${label}: enrolment names workspace ${id}`);
  }
  const atEnrol = enrolmentSnapshot(home.memoryDir);
  for (const [label, id] of [['alpha', alphaId], ['beta', betaId]]) {
    const snap = atEnrol.byId.get(id);
    check(snap?.decisions === 1 && snap.lastEnrolled === true, `${label}: one recording decision at enrolment`);
    check(JSON.stringify(snap.clients) === JSON.stringify(CLIS), `${label}: three CLIs enrolled`);
    check(snap.pseudonymSha !== null, `${label}: pseudonym key written`);
    check(CLIS.every((cli) => snap.tokenShas.get(cli) !== null), `${label}: three tokens written`);
  }
  await pair.ensureServing(home, 't1-old');
  await ownerText(pair, home, 'claude', alpha, 'alpha-claude-1', TEXT.a1, alphaId, 1, 'alpha claude text');
  await hookChecked(pair, home, 'claude', alpha, 'alpha-claude-1',
    { hook_event_name: 'Stop', last_assistant_message: TEXT.a1Reply }, 'alpha claude final answer');
  await pair.waitPosition(home, alphaId, 2);
  check(true, 'alpha claude final answer: position 2 reached');
  await ownerText(pair, home, 'codex', alpha, 'alpha-codex-1', TEXT.c1, alphaId, 3, 'alpha codex text');
  await ownerText(pair, home, 'muse', alpha, 'alpha-muse-1', TEXT.m1, alphaId, 4, 'alpha muse text');
  await ownerText(pair, home, 'claude', alpha, 'alpha-claude-1', BIG_TEXT, alphaId, 5, 'alpha 64 KiB text');
  await ownerText(pair, home, 'claude', beta, 'beta-claude-1', TEXT.b1, betaId, 1, 'beta claude text');
  await ownerText(pair, home, 'codex', beta, 'beta-codex-1', TEXT.b2, betaId, 2, 'beta codex text');
  const renewed = await pair.enrol(home, alpha, CLIS);
  check(renewed.code === 0 && renewed.sent, 'alpha: renewed enrolment through pseudo-terminal exit 0');
  const atRenewal = enrolmentSnapshot(home.memoryDir);
  check(atRenewal.byId.get(alphaId).pseudonymSha === atEnrol.byId.get(alphaId).pseudonymSha,
    'alpha: pseudonym key kept across renewal');
  check(atRenewal.byId.get(alphaId).tokenShas.get('claude') !== atEnrol.byId.get(alphaId).tokenShas.get('claude'),
    'alpha: claude token renewed');
  check(atRenewal.byId.get(alphaId).decisions === 1, 'alpha: renewal while recording adds no decision');
  await ownerText(pair, home, 'claude', alpha, 'alpha-claude-1', TEXT.a2, alphaId, 6, 'alpha text after renewal');
  const paused = await pair.run(home, ['memory', 'disable', '--workspace', beta], { cwd: beta });
  check(paused.code === 0, `beta: recording paused (exit ${paused.code})`);
  const betaStatus = (await pair.memoryStatus(home)).byId.get(betaId);
  check(betaStatus?.recording === false && betaStatus.position === '2', 'beta: status shows recording off, position 2');
  await hookChecked(pair, home, 'claude', beta, 'beta-claude-1',
    { hook_event_name: 'UserPromptSubmit', prompt: TEXT.bPaused }, 'beta text while paused');
  await sleep(1_500);
  const afterPause = (await pair.memoryStatus(home)).byId.get(betaId);
  check(afterPause?.position === '2', 'beta: text sent while paused was not recorded');
  ctx.beforeCopy = enrolmentSnapshot(home.memoryDir);
  check(ctx.beforeCopy.byId.get(betaId).decisions === 2 && ctx.beforeCopy.byId.get(betaId).lastEnrolled === false,
    'beta: pause decision written');
  const stopCode = await pair.stopServe(home, { moduleOff: true });
  check(stopCode === 0, `old pair: clean stop exit 0 (got ${stopCode})`);
  ctx.copyA = join(ctx.root, 'A');
  const copyA = runTool(['copy', home.memoryDir, ctx.copyA], home);
  check(copyA.status === 0, `tool copy to A exit 0 (${String(copyA.stdout).split('\n')[0] ?? copyA.stderr})`);
  const copyB = runTool(['copy', home.memoryDir, ctx.homes.new.memoryDir], home);
  check(copyB.status === 0, `tool copy to B exit 0 (${String(copyB.stdout).split('\n')[0] ?? copyB.stderr})`);
  const inspectRun = runTool(['inspect', ctx.copyA], home);
  const inspected = parseInspect(inspectRun.stdout);
  report(`TOOL inspect A: ${String(inspectRun.stdout).replaceAll('\n', ' | ')}`);
  ctx.inspectA = inspected;
  check(inspected.summary?.folders === 2 && inspected.summary?.events === 8 && inspected.summary?.problems === 0,
    'inspect A: 2 folders, 8 events, 0 problems');
  for (const record of inspected.folders) {
    const workspaceId = ctx.sortedIds[record.index - 1];
    report(`TOOL inspect A folder ${workspaceId}: events=${record.events} sessions=${record.sessions} position=${record.position} decisions=${record.decisions}/${record.fileDecisions} texts-sha256=${record.textsSha}`);
  }
}

/** Test 1, new pair: open the copy, same positions/texts/dates/sessions. */
async function test1New() {
  const pair = ctx.pairs.new;
  const home = ctx.homes.new;
  const { alpha, beta } = ctx.roots;
  const alphaId = ctx.ids.alpha;
  const betaId = ctx.ids.beta;
  const expectA = {
    [alphaId]: { events: 6, sessions: 3, position: '6', decisions: 1 },
    [betaId]: { events: 2, sessions: 2, position: '2', decisions: 2 },
  };
  for (const record of ctx.inspectA.folders) {
    const workspaceId = ctx.sortedIds[record.index - 1];
    const expected = expectA[workspaceId];
    check(record.events === expected.events && record.sessions === expected.sessions
      && record.position === expected.position && record.decisions === expected.decisions
      && record.fileDecisions === expected.decisions && record.problems === 0
      && record.first !== 'none' && record.last !== 'none',
    `inspect A ${workspaceId}: events=${expected.events} sessions=${expected.sessions} position=${expected.position} decisions=${expected.decisions}`);
  }
  await pair.ensureServing(home, 't1-new');
  const status = (await pair.memoryStatus(home)).byId;
  check(status.get(alphaId)?.position === '6' && status.get(alphaId)?.recording === true,
    'new pair: alpha position 6, recording on');
  report(`new pair status alpha: ${JSON.stringify(status.get(alphaId) ?? null)}`);
  report(`new pair status beta: ${JSON.stringify(status.get(betaId) ?? null)}`);
  // A paused workspace is not opened at service start (memory-host/host.ts
  // opens a journal only for a recording workspace), so after a restart its
  // position reads `unknown` until it resumes; the pause kept is the
  // recording flag here plus the unchanged enrolment digest below, and the
  // position itself is verified on the copies by the tool.
  check(status.get(betaId)?.recording === false
    && ['2', 'unknown'].includes(status.get(betaId)?.position ?? ''),
    'new pair: beta recording off (paused state kept)');
  await recallExpect(pair, home, 'claude', alpha,
    ['MARQUEUR-A1', 'MARQUEUR-A1R', 'MARQUEUR-C1', 'MARQUEUR-M1', 'MARQUEUR-A2'], 'new pair alpha recall');
  await recallExpect(pair, home, 'codex', alpha, ['MARQUEUR-A1', 'MARQUEUR-A2'], 'new pair alpha recall by codex');
  const betaRecall = await pair.run(home, ['memory', 'recall', '--cli', 'claude', '--workspace', beta], { cwd: beta });
  check(betaRecall.code !== 0, `new pair: beta recall refused while paused (exit ${betaRecall.code})`);
  const stopCode = await pair.stopServe(home, { moduleOff: false });
  check(stopCode === 0, `new pair: clean stop exit 0 (got ${stopCode})`);
  // Inspect is run with the old home's environment: this folder is the
  // new home's live path, which the tool refuses by design.
  const inspectedB = parseInspect(runTool(['inspect', home.memoryDir], ctx.homes.old).stdout);
  check(inspectedB.summary?.events === 8 && inspectedB.summary?.problems === 0,
    'inspect B after new pair opened it: 8 events, 0 problems');
  for (const record of inspectedB.folders) {
    const workspaceId = ctx.sortedIds[record.index - 1];
    const before = ctx.inspectA.folders[record.index - 1];
    check(record.textsSha === before.textsSha && record.position === before.position
      && record.first === before.first && record.last === before.last
      && record.sessions === before.sessions && record.events === before.events,
    `inspect B ${workspaceId}: same texts, dates, sessions, position as A`);
  }
  const compared = runTool(['compare', ctx.copyA, home.memoryDir], home);
  const parsed = parseCompare(compared.stdout);
  report(`TOOL compare A B: ${String(compared.stdout).trim().split('\n').at(-1)}`);
  check(compared.status === 0 && parsed.summary?.missing === 0 && parsed.summary?.changed === 0
    && parsed.summary?.reordered === 0 && parsed.summary?.added === 0,
  'compare A B: nothing missing, changed, reordered or added by opening');
  const snapB = enrolmentSnapshot(home.memoryDir);
  check(snapB.sha === ctx.beforeCopy.sha, 'kept: enrolment.json identical after copy and new-pair opening');
  for (const workspaceId of [alphaId, betaId]) {
    const before = ctx.beforeCopy.byId.get(workspaceId);
    const after = snapB.byId.get(workspaceId);
    check(after.pseudonymSha === before.pseudonymSha, `kept: ${workspaceId} pseudonym key identical`);
    check(CLIS.every((cli) => after.tokenShas.get(cli) === before.tokenShas.get(cli)),
      `kept: ${workspaceId} token files identical`);
  }
  check(snapB.byId.get(betaId).lastEnrolled === false, 'kept: beta last decision is the pause');
  ctx.ready1 = true;
}

async function test1() {
  printVersions();
  for (const home of [ctx.homes.old, ctx.homes.new]) {
    const socket = join(home.runtimeHome, 'sentropic/mesh/memory.sock');
    check(Buffer.byteLength(socket) < 107, `socket path fits ${Buffer.byteLength(socket)} < 107 bytes`);
  }
  await test1Old();
  await test1New();
}

/** Test 2: new pair writes after the upgrade; a hook sent twice adds nothing. */
async function test2() {
  if (!ctx.ready1) throw new Error('prerequisite missing: test 1 did not produce an opened copy');
  const pair = ctx.pairs.new;
  const home = ctx.homes.new;
  const { alpha, beta } = ctx.roots;
  const alphaId = ctx.ids.alpha;
  const betaId = ctx.ids.beta;
  const reenrolled = await pair.enrol(home, beta, CLIS);
  check(reenrolled.code === 0 && reenrolled.sent, 'beta: re-enrolment under new pair exit 0');
  const snap = enrolmentSnapshot(home.memoryDir);
  check(snap.byId.get(betaId).decisions === 3 && snap.byId.get(betaId).lastEnrolled === true,
    'beta: re-enrolment appends the resume decision (3 file decisions)');
  await pair.ensureServing(home, 't2-new');
  await ownerText(pair, home, 'claude', alpha, 'alpha-claude-1', TEXT.n1, alphaId, 7, 'new alpha text');
  await ownerText(pair, home, 'muse', beta, 'beta-muse-2', TEXT.nb1, betaId, 3, 'new beta text after pause');
  await hookChecked(pair, home, 'claude', alpha, 'alpha-claude-1',
    { hook_event_name: 'UserPromptSubmit', prompt: TEXT.n1 }, 'alpha hook sent twice');
  await sleep(1_500);
  const status = (await pair.memoryStatus(home)).byId;
  check(status.get(alphaId)?.position === '7', 'duplicate hook: alpha position still 7');
  await recallExpect(pair, home, 'claude', alpha, ['MARQUEUR-N1', 'MARQUEUR-A1'], 'test 2 alpha recall');
  await recallExpect(pair, home, 'muse', beta, ['MARQUEUR-NB1', 'MARQUEUR-B1'], 'test 2 beta recall');
  const stopCode = await pair.stopServe(home, { moduleOff: true });
  check(stopCode === 0, `new pair: clean stop exit 0 (got ${stopCode})`);
  ctx.copyC = join(ctx.root, 'C');
  const copied = runTool(['copy', home.memoryDir, ctx.copyC], home);
  check(copied.status === 0, `tool copy to C exit 0 (${String(copied.stdout).split('\n')[0] ?? copied.stderr})`);
  const inspected = parseInspect(runTool(['inspect', ctx.copyC], home).stdout);
  ctx.inspectC = inspected;
  check(inspected.summary?.events === 10 && inspected.summary?.problems === 0,
    'inspect C: 10 events, 0 problems');
  const compared = runTool(['compare', ctx.copyA, ctx.copyC], home);
  const parsed = parseCompare(compared.stdout);
  report(`TOOL compare A C: ${String(compared.stdout).trim().split('\n').at(-1)}`);
  check(compared.status === 0 && parsed.summary?.before === 8 && parsed.summary?.after === 10
    && parsed.summary?.added === 2 && parsed.summary?.missing === 0 && parsed.summary?.changed === 0
    && parsed.summary?.reordered === 0,
  'compare A C: exactly the 2 new events added, nothing lost or changed');
  ctx.ready2 = true;
}

/** Test 3: two module restarts after test 2 write no decision twice. */
async function test3() {
  if (!ctx.ready2) throw new Error('prerequisite missing: test 2 did not produce copy C');
  const pair = ctx.pairs.new;
  const home = ctx.homes.new;
  const alphaId = ctx.ids.alpha;
  const betaId = ctx.ids.beta;
  await pair.ensureServing(home, 't3-new');
  let previousPid = (await pair.statusJson(home)).json?.modules?.memory?.pid;
  for (const round of [1, 2]) {
    const restarted = await pair.run(home, ['restart', 'memory'], { timeoutMs: 90_000 });
    check(restarted.code === 0, `restart ${round}: exit 0`);
    await pair.waitServing(home);
    const pid = (await pair.statusJson(home)).json?.modules?.memory?.pid;
    check(typeof pid === 'number' && pid !== previousPid, `restart ${round}: new memory process (pid ${previousPid} -> ${pid})`);
    previousPid = pid;
    const status = (await pair.memoryStatus(home)).byId;
    check(status.get(alphaId)?.position === '7' && status.get(betaId)?.position === '3',
      `restart ${round}: positions 7 and 3 kept`);
  }
  await ownerText(pair, home, 'claude', ctx.roots.alpha, 'alpha-claude-1', TEXT.t3, alphaId, 8, 'alpha text after restarts');
  await recallExpect(pair, home, 'claude', ctx.roots.alpha, ['MARQUEUR-T3', 'MARQUEUR-N1'], 'test 3 alpha recall');
  const stopCode = await pair.stopServe(home, { moduleOff: true });
  check(stopCode === 0, `new pair: clean stop exit 0 (got ${stopCode})`);
  ctx.copyC3 = join(ctx.root, 'C3');
  const copied = runTool(['copy', home.memoryDir, ctx.copyC3], home);
  check(copied.status === 0, `tool copy to C3 exit 0 (${String(copied.stdout).split('\n')[0] ?? copied.stderr})`);
  const inspected = parseInspect(runTool(['inspect', ctx.copyC3], home).stdout);
  check(inspected.summary?.events === 11 && inspected.summary?.problems === 0,
    'inspect C3: 11 events, 0 problems');
  for (const record of inspected.folders) {
    const workspaceId = ctx.sortedIds[record.index - 1];
    check(record.decisions === record.fileDecisions,
      `inspect C3 ${workspaceId}: audit decisions == file decisions (${record.decisions})`);
    const before = ctx.inspectC.folders[record.index - 1];
    check(record.decisions === before.decisions,
      `inspect C3 ${workspaceId}: decision count unchanged by restarts (${record.decisions})`);
  }
  const compared = runTool(['compare', ctx.copyC, ctx.copyC3], home);
  const parsed = parseCompare(compared.stdout);
  report(`TOOL compare C C3: ${String(compared.stdout).trim().split('\n').at(-1)}`);
  check(compared.status === 0 && parsed.summary?.added === 1 && parsed.summary?.missing === 0
    && parsed.summary?.changed === 0 && parsed.summary?.reordered === 0,
  'compare C C3: only the post-restart text added');
  ctx.ready3 = true;
}

/** Test 4: the old pair opens the post-upgrade copy and reads old+new. */
async function test4() {
  if (!ctx.ready2) throw new Error('prerequisite missing: test 2 did not produce copy C');
  const pair = ctx.pairs.old;
  const home = ctx.homes.back;
  const alphaId = ctx.ids.alpha;
  const betaId = ctx.ids.beta;
  const copied = runTool(['copy', ctx.copyC, home.memoryDir], ctx.homes.new);
  check(copied.status === 0, `tool copy of C for old pair exit 0 (${String(copied.stdout).split('\n')[0] ?? copied.stderr})`);
  await pair.ensureServing(home, 't4-old');
  const status = (await pair.memoryStatus(home)).byId;
  check(status.get(alphaId)?.position === '7' && status.get(betaId)?.position === '3',
    'old pair on post-upgrade copy: positions 7 and 3');
  await recallExpect(pair, home, 'claude', ctx.roots.alpha, ['MARQUEUR-A1', 'MARQUEUR-N1'], 'old pair alpha recall');
  await recallExpect(pair, home, 'codex', ctx.roots.beta, ['MARQUEUR-B1', 'MARQUEUR-NB1'], 'old pair beta recall');
  await ownerText(pair, home, 'claude', ctx.roots.alpha, 'alpha-claude-1', TEXT.r1, alphaId, 8, 'old pair writes on upgraded copy');
  const stopCode = await pair.stopServe(home, { moduleOff: false });
  check(stopCode === 0, `old pair: clean stop exit 0 (got ${stopCode})`);
  const compared = runTool(['compare', ctx.copyC, home.memoryDir], ctx.homes.new);
  const parsed = parseCompare(compared.stdout);
  report(`TOOL compare C back: ${String(compared.stdout).trim().split('\n').at(-1)}`);
  check(compared.status === 0 && parsed.summary?.added === 1 && parsed.summary?.missing === 0
    && parsed.summary?.changed === 0 && parsed.summary?.reordered === 0,
  'compare C back: old pair read everything and added exactly its one text');
  const inspected = parseInspect(runTool(['inspect', home.memoryDir], ctx.homes.old).stdout);
  check(inspected.summary?.events === 11 && inspected.summary?.problems === 0,
    'inspect back: 11 events, 0 problems under old pair');
}

/** Test 6: cluster-mesh 0.55.11 with engram 0.36.0 refuses; file untouched. */
async function test6() {
  if (!ctx.copyC) throw new Error('prerequisite missing: test 2 did not produce copy C');
  const pair = ctx.pairs.mis;
  const home = ctx.homes.mis;
  const copied = runTool(['copy', ctx.copyC, home.memoryDir], ctx.homes.new);
  check(copied.status === 0, `tool copy of C for mismatched pair exit 0 (${String(copied.stdout).split('\n')[0] ?? copied.stderr})`);
  const before = hashTree(home.memoryDir, { excludeHookSessions: true });
  const databasesOf = (tree) => new Map([...tree].filter(([rel]) => /(^|\/)session\.db(-wal|-shm)?$/.test(rel)));
  check(databasesOf(before).size >= 2, `mismatched pair: ${databasesOf(before).size} database files hashed before`);
  pair.startServe(home, 't6-mis');
  let sawServing = false;
  let maxFailures = 0;
  let lastState = 'none';
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const { json } = await pair.statusJson(home);
    const memory = json?.modules?.memory;
    if (memory) {
      lastState = memory.state;
      sawServing ||= ['serving', 'running'].includes(memory.state);
      maxFailures = Math.max(maxFailures, memory.failures ?? 0);
      if (!sawServing && (memory.failures ?? 0) >= 1) break;
    }
    await sleep(500);
  }
  pair.reportServeLog('test6');
  check(!sawServing, `mismatched pair: memory never served (last state ${lastState})`);
  check(maxFailures >= 1, `mismatched pair: module failures counted (${maxFailures})`);
  const hook = await pair.hook(home, 'claude', ctx.roots.alpha, 'mis-claude-1',
    { hook_event_name: 'UserPromptSubmit', prompt: TEXT.mis });
  check(hook.code === 0, `mismatched pair: hook still exits 0 (got ${hook.code}, ${hook.ms} ms)`);
  const status = await pair.memoryStatus(home);
  check(/restarting|failing|opening/.test(status.ran.out),
    'mismatched pair: memory status says opening/restarting, not empty');
  const stopCode = await pair.stopServe(home, { moduleOff: false });
  check(stopCode !== null, `mismatched pair: service stops on signal (exit ${stopCode})`);
  const after = hashTree(home.memoryDir, { excludeHookSessions: true });
  check(sameTree(databasesOf(before), databasesOf(after)),
    'mismatched pair: every session.db byte-identical');
  check(sameTree(before, after),
    'mismatched pair: whole memory folder (hook-sessions aside) byte-identical');
  check(/module start failed|incompatible_version|session-front|unavailable/.test(pair.serveLog),
    'mismatched pair: service log reports the refused module start');
}

/** Control: one altered stored text must be reported by the comparison. */
async function control() {
  if (!ctx.copyC) throw new Error('prerequisite missing: test 2 did not produce copy C');
  const altered = join(ctx.root, 'D');
  const copied = runTool(['copy', ctx.copyC, altered], ctx.homes.new);
  check(copied.status === 0, `control: tool copy to D exit 0 (${String(copied.stdout).split('\n')[0] ?? copied.stderr})`);
  const database = join(altered, 'workspaces', ctx.ids.alpha, 'session.db');
  const db = new DatabaseSync(database);
  const info = db.prepare(
    "UPDATE cm_scope_rows SET value = replace(value, 'MARQUEUR-A1 ', 'MARQUEUR-A9 ') WHERE value LIKE '%MARQUEUR-A1 %'",
  ).run();
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
  check(Number(info.changes) >= 1, `control: one invented stored text altered (${info.changes} row)`);
  const compared = runTool(['compare', ctx.copyC, altered], ctx.homes.new);
  const parsed = parseCompare(compared.stdout);
  report(`TOOL compare C D (control): ${String(compared.stdout).trim().split('\n').at(-1)}`);
  check(compared.status === 1 && (parsed.summary?.changed ?? 0) >= 1,
    `control: compare reports the altered text (exit ${compared.status}, changed=${parsed.summary?.changed})`);
  const inspected = runTool(['inspect', altered], ctx.homes.new);
  check(inspected.status === 1,
    `control: inspect also reports the altered copy (exit ${inspected.status})`);
}

async function main() {
  // Private-by-design state: every child (service, SQLite wal/shm, hooks)
  // inherits this umask, so files the service creates stay 0600/0700.
  process.umask(0o077);
  mkdirSync(REPORT_DIR, { recursive: true });
  writeFileSync(REPORT_FILE, '');
  report(`memory-upgrade trial node=${process.version} platform=${process.platform}/${process.arch} old-mesh=${EXPECTED.old.mesh}`);
  ctx.root = realpathSync(mkdtempSync(join(process.cwd(), '.mt-')));
  ctx.tmpTool = join(ctx.root, 'tmp');
  mkdirSync(ctx.tmpTool, { mode: 0o700 });
  chmodSync(ctx.tmpTool, 0o700);
  const fsType = statfsSync(ctx.root).type >>> 0;
  const hasMachineId = existsSync('/etc/machine-id')
    && /^[0-9a-f]{32}\s*$/.test(readFileSync('/etc/machine-id', 'utf8'));
  const needsPreload = !(DISKS.includes(fsType) && hasMachineId);
  let machineArgs = [];
  if (needsPreload) {
    const preload = join(ctx.root, 'as-machine.mjs');
    writeFileSync(preload, AS_MACHINE);
    machineArgs = ['--import', preload];
  }
  report(`ENV fs-type=0x${fsType.toString(16)} machine-id=${hasMachineId ? 'valid' : 'invalid'} machine-preload=${needsPreload ? 'on (fixture-style, answers only those two reads)' : 'off'}`);
  ctx.pairs = {
    old: new Pair('old', PAIR_DIRS.old, machineArgs),
    new: new Pair('new', PAIR_DIRS.new, machineArgs),
    mis: new Pair('mis', PAIR_DIRS.mis, machineArgs),
  };
  ctx.homes = {
    old: makeHome(ctx.root, 'o'), new: makeHome(ctx.root, 'n'),
    back: makeHome(ctx.root, 'b'), mis: makeHome(ctx.root, 'x'),
  };
  ctx.roots = { alpha: join(ctx.homes.old.home, 'src', 'alpha'), beta: join(ctx.homes.old.home, 'src', 'beta') };
  for (const root of Object.values(ctx.roots)) mkdirSync(join(root, '.git'), { recursive: true });
  ctx.ids = { alpha: workspaceIdOf(ctx.roots.alpha), beta: workspaceIdOf(ctx.roots.beta) };
  ctx.sortedIds = [ctx.ids.alpha, ctx.ids.beta].sort();
  try {
    await runTest('1', 'old pair writes two folders; new pair opens the copy', test1);
    await runTest('2', 'new pair writes; duplicated hook adds nothing', test2);
    await runTest('3', 'two restarts write no decision twice', test3);
    await runTest('4', 'old pair opens the post-upgrade copy', test4);
    await runTest('6', 'cluster-mesh 0.55.11 with engram 0.36.0 refuses, file untouched', test6);
    await runTest('C', 'control: one altered stored text is reported', control);
  } finally {
    for (const [pair, home] of [[ctx.pairs.old, ctx.homes.old], [ctx.pairs.new, ctx.homes.new], [ctx.pairs.mis, ctx.homes.mis]]) {
      if (pair.serveChild !== null) await pair.stopServe(home, {}).catch(() => undefined);
    }
    try { rmSync(ctx.root, { recursive: true, force: true }); }
    catch (error) { report(`CLEANUP failed: ${error?.message ?? error}`); }
  }
  const failed = results.filter((result) => result.failures.length > 0);
  report(`RESULT ${results.map((r) => `test${r.id}=${r.failures.length ? 'FAIL' : 'PASS'}(${r.checks} checks, ${r.failures.length} failures)`).join(' ')}`);
  report(failed.length ? `TRIAL FAIL (${failed.length} failing tests)` : 'TRIAL PASS');
  return failed.length ? 1 : 0;
}

process.exitCode = await main().catch((error) => {
  try { report(`FATAL ${error?.message ?? error}`); } catch { process.stdout.write(`FATAL ${error?.message ?? error}\n`); }
  return 1;
});
