import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withLock } from '../../shared/locks.js';
import { TEXTS } from '../terminal/texts.js';
import { findInstalledH2a, ModelProblem, ownEnvironment, type Env } from './h2a.js';
import { answers, freePort, isAlive, readRunning, type Running } from './running.js';

export interface GatewayOptions {
  /** Private folder of stp: `~/.local/state/sentropic/stp`. */
  readonly stateDir: string;
  /** Folder of the work, given to the gateway as the workspace of the session. */
  readonly folder: string;
  readonly env: Env;
  /** Program and arguments of the gateway. By default, the one of the installed h2a. */
  readonly command?: () => readonly [string, ...string[]];
  /** The private gateway stops after this time without a call, and starts again at the next one. 0: never. */
  readonly idleMs: number;
}
export interface Gateway {
  ensure(): Promise<{ endpoint: string; token: string }>;
  /** Once after each `ensure`, when its call has ended. */
  used(): void;
  /** Log of the gateway in use, or null before `ensure`. */
  logFile(): string | null;
  /** The accounts are read when a gateway starts. False when the shared one is in use: stp does not restart it. */
  reload(): Promise<boolean>;
  stop(): Promise<void>;
}

const START_MS = 15_000, STOP_MS = 3_000, LOG_LIMIT = 1024 * 1024, LOG_KEPT = 256 * 1024;
const sleep = (ms: number): Promise<void> => new Promise((done) => { setTimeout(done, ms); });
/**
 * One gateway for every stp of the owner. The shared gateway of h2a is used when it runs: two programs must never renew
 * the same login. Otherwise stp starts its own, with its port, its folder and its tokens; the last stp stops it. Any
 * program of the workstation can ask it for a token, so it does not stay open while nobody calls a model.
 */
export function createGateway(options: GatewayOptions): Gateway {
  const { env } = options;
  const home = env.HOME || homedir();
  const shared = join(home, '.sentropic', 'llm-mesh-token.json');
  const folder = join(options.stateDir, 'gateway');
  const metadata = join(folder, 'gateway.json'), users = join(folder, 'users'), log = join(folder, 'gateway.log');
  const stat = existsSync('/proc/self/stat') ? readFileSync('/proc/self/stat', 'utf8') : '';
  const user = join(users, `${process.pid}-${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? ''}`);
  let current: { running: Running; token: string; shared: boolean } | null = null;

  const command = options.command ?? (() => [process.execPath, findInstalledH2a(env).gatewayHost] as const);

  async function start(): Promise<Running> {
    const known = readRunning(metadata);
    if (known && await answers(known.endpoint)) return known;
    const program = command();
    if (existsSync(log) && statSync(log).size > LOG_LIMIT) writeFileSync(log, readFileSync(log).subarray(-LOG_KEPT), { mode: 0o600 });
    const port = await freePort(), privateHome = join(folder, 'home');
    mkdirSync(privateHome, { recursive: true, mode: 0o700 });
    const keeper = fileURLToPath(new URL(`./keeper${extname(fileURLToPath(import.meta.url))}`, import.meta.url));
    const child = spawn(process.execPath, [keeper, folder, ...program], {
      cwd: folder, detached: true, stdio: 'ignore',
      env: { ...ownEnvironment(env), PORT: String(port),
        // Its state and its tokens stay in this folder. The accounts are those of h2a: the gateway alone opens them.
        HOME: privateHome,
        SENTROPIC_LLM_MESH_KEYRING_DIR: env.SENTROPIC_LLM_MESH_KEYRING_DIR ?? join(home, '.sentropic', 'llm-mesh-keyring'),
        H2A_LLM_MESH_OWNER_SCOPE: env.H2A_LLM_MESH_OWNER_SCOPE?.trim() || `cli:${hostname()}` },
    });
    let ended = false;
    child.once('error', () => { ended = true; }).once('exit', () => { ended = true; }).unref();
    const running = { pid: child.pid ?? 0, endpoint: `http://127.0.0.1:${port}` };
    for (const limit = Date.now() + START_MS; !ended && Date.now() < limit; await sleep(100)) {
      if (!await answers(running.endpoint)) continue;
      writeFileSync(`${metadata}.new`, JSON.stringify({ pid: running.pid, baseUrl: running.endpoint }), { mode: 0o600 });
      renameSync(`${metadata}.new`, metadata);
      return running;
    }
    if (!ended) process.kill(running.pid, 'SIGTERM');
    throw new ModelProblem(TEXTS.gatewayDidNotStart(log));
  }

  async function open(running: Running): Promise<string> {
    const id = randomUUID();
    const response = await fetch(`${running.endpoint}/v1/session`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5_000),
      body: JSON.stringify({ sessionId: id, clientSessionId: `stp-${id}`, workspaceId: options.folder }),
    }).catch(() => null);
    const token = response?.ok ? ((await response.json()) as { gatewayToken?: unknown }).gatewayToken : null;
    if (typeof token !== 'string' || !token) throw new ModelProblem(TEXTS.gatewayRefusesSession);
    return token;
  }

  const locked = <T>(work: () => Promise<T>): Promise<T> => withLock(join(folder, 'start.lock'), work, { timeoutMs: START_MS + 5_000, pollMs: 50 });
  const prepare = (): void => {
    mkdirSync(users, { recursive: true, mode: 0o700 });
    for (const path of [folder, users]) chmodSync(path, 0o700);
    writeFileSync(user, '', { mode: 0o600 });
  };

  /** Stops the private gateway and waits for its end. */
  async function end(): Promise<void> {
    const running = readRunning(metadata);
    if (!running) return;
    process.kill(running.pid, 'SIGTERM');
    for (const limit = Date.now() + STOP_MS; isAlive(running.pid) && Date.now() < limit;) await sleep(50);
  }

  let calls = 0, timer: NodeJS.Timeout | undefined;
  /** Leaves the gateway as at the end of stp. Another stp that works keeps it. */
  const rest = (): Promise<void> => locked(async () => {
    if (calls > 0 || !current || current.shared) return;
    current = null;
    rmSync(user, { force: true });
    if (readdirSync(users).length === 0) await end();
  });

  let pending: Promise<{ endpoint: string; token: string }> | null = null;
  async function connect(): Promise<{ endpoint: string; token: string }> {
    const theirs = readRunning(shared);
    const running = theirs && await answers(theirs.endpoint) ? theirs : null;
    if (running && !current?.shared) rmSync(user, { force: true });
    if (!running) prepare();
    const target = running ?? (current && !current.shared && await answers(current.running.endpoint) ? current.running : await locked(start));
    if (!current || current.running.pid !== target.pid || current.running.endpoint !== target.endpoint) {
      current = { running: target, token: await open(target), shared: running !== null };
    }
    return { endpoint: target.endpoint, token: current.token };
  }

  return {
    ensure() {
      calls += 1;
      clearTimeout(timer);
      return pending ??= connect().finally(() => { pending = null; });
    },
    used() {
      calls = Math.max(0, calls - 1);
      clearTimeout(timer);
      if (calls === 0 && options.idleMs) timer = setTimeout(() => { rest().catch(() => { /* it ends with stp */ }); }, options.idleMs).unref();
    },
    logFile: () => (current === null ? (existsSync(log) ? log : null) : current.shared ? join(home, '.sentropic', 'llm-mesh.log') : log),
    async reload() {
      if (current?.shared || readRunning(shared)) return false;
      if (existsSync(folder)) await locked(end);
      current = null;
      return true;
    },
    async stop() {
      clearTimeout(timer);
      current = null;
      rmSync(user, { force: true });
      // The keeper would end it alone a little later. This waits, so that the owner finds nothing running.
      if (existsSync(users) && readdirSync(users).length === 0) await end();
    },
  };
}
