// SPDX-License-Identifier: Apache-2.0
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, lstatSync, readFileSync } from 'node:fs';
import { lstat, mkdir, open, realpath, unlink, writeFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { GatewayControlClient } from '@sentropic/llm-gateway/node/control-client';
import type { AccountPublic } from '@sentropic/llm-mesh/enrollment';
import { accountNotice, connectionText } from '../terminal/texts.js';
import { satisfiesRange } from '../../../modules/semver.js';
import { inside } from '../hands/folder.js';
import { parseLinuxProcStatStartTime } from '../../run-proof/os-evidence.js';

export interface GatewayOptions {
  readonly stateDir: string;
  readonly folder: string;
  readonly idleMs: number;
}
export interface Gateway {
  ensure(): Promise<{ endpoint: string; token: string; expires?: number }>;
  accounts(): Promise<readonly AccountPublic[]>;
  importKey(apiKey: string, signal?: AbortSignal, expiresAt?: string): Promise<void>;
  removeKey(): Promise<void>;
  stop(): Promise<void>;
}

interface Connection {
  endpoint: string;
  control: GatewayControlClient;
  accounts: readonly AccountPublic[];
}
const START_MS = 15_000;
const SESSION_MS = 5 * 60_000;
const REFRESH_MARGIN_MS = 30_000;
const MODEL_PEERS = [
  ['@sentropic/llm-mesh', '^0.38.26'],
  ['@sentropic/llm-gateway', '^0.26.7'],
] as const;

export class ModelProblem extends Error {}

export function processStart(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    if (/^[ZXx] /.test(stat.slice(stat.lastIndexOf(')') + 2))) return null;
    return parseLinuxProcStatStartTime(stat);
  } catch (error) {
    if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw error;
  }
}

export const bootId = () => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();

export function checkServiceDirectory(directory: string): void {
  const info = lstatSync(directory);
  if (!info.isDirectory() || (info.mode & 0o7777) !== 0o700 || info.uid !== process.getuid?.()) {
    throw new ModelProblem('The stp model service directory must be private');
  }
}

export function createGateway(options: GatewayOptions): Gateway {
  const directory = join(options.stateDir, 'model-service');
  let lease: string | undefined;
  let attaching: Promise<Connection> | undefined;
  let child: ChildProcess | undefined;
  let stopping: Promise<void> | undefined;
  type Session = { endpoint: string; ownerScopeRef: string; sessionRef: string; token: string; expires: number };
  let acquiring: Promise<Session> | undefined;
  let issued: Session | undefined;
  const sessions = new Map<string, Session>();

  async function connect(timeoutMs: number): Promise<Connection | null> {
    try {
      checkServiceDirectory(directory);
      const endpointFile = join(directory, 'endpoint');
      const file = await open(endpointFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let endpoint: string, device: number, inode: number;
      try {
        const info = await file.stat();
        if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.()
          || info.size > 32 || (info.mode & 0o7777) !== 0o600) return null;
        device = info.dev; inode = info.ino;
        endpoint = await file.readFile('utf8');
      } finally { await file.close(); }
      if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(endpoint)) return null;
      const { createGatewayControlClient } = await import('@sentropic/llm-gateway/node/control-client');
      const controlSocket = join(directory, 'control.sock');
      const accounts = await createGatewayControlClient({ controlSocket, timeoutMs }).listAccounts();
      const current = await lstat(endpointFile);
      if (current.dev !== device || current.ino !== inode) return null;
      return { endpoint, control: createGatewayControlClient({ controlSocket }), accounts };
    } catch { return null; }
  }

  async function start(): Promise<Connection> {
    for (const [name, range] of MODEL_PEERS) {
      let path: string | undefined;
      try { path = findPackageJSON(name, import.meta.url); } catch { /* optional peer is absent */ }
      const version = path ? JSON.parse(readFileSync(path, 'utf8')).version as string : undefined;
      if (!version || !satisfiesRange(version, range)) {
        throw new ModelProblem(`stp needs ${name} ${range} beside cluster-mesh (found ${version ?? 'none'})`);
      }
    }
    const deadline = Date.now() + START_MS;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    checkServiceDirectory(directory);
    const [workspace, service] = await Promise.all([realpath(options.folder), realpath(directory)]);
    if (inside(workspace, service) !== null || inside(service, workspace) !== null) {
      throw new ModelProblem('The stp model service directory must be outside the workspace');
    }
    if (!lease) {
      const startTime = processStart(process.pid);
      if (!startTime) throw new ModelProblem('The stp client process identity is unavailable');
      const path = join(directory, `.client.${bootId()}.${process.pid}.${startTime}.${randomUUID()}`);
      await writeFile(path, '', { mode: 0o600, flag: 'wx' });
      lease = path;
    }
    let nextLaunch = 0;
    while (Date.now() < deadline) {
      const link = await connect(Math.min(500, deadline - Date.now()));
      if (link) return link;
      if (!child && Date.now() >= nextLaunch) {
        // The mesh initializes provider paths using homedir(), even for a direct Mistral session.
        const launched = spawn(process.execPath, [fileURLToPath(new URL('./service-child.js', import.meta.url)),
          directory, String(options.idleMs)], { cwd: directory, env: { HOME: directory }, detached: true, stdio: 'ignore' });
        child = launched;
        const done = () => { if (child === launched) child = undefined; };
        launched.once('exit', done);
        launched.once('error', done);
        launched.unref();
        nextLaunch = Date.now() + 500;
      }
      await delay(Math.max(0, Math.min(50, deadline - Date.now())));
    }
    throw new ModelProblem('The private stp model service could not start');
  }

  function connection() {
    if (stopping) throw new ModelProblem('The stp model client is closed');
    return attaching ??= start().finally(() => { attaching = undefined; });
  }

  async function revoke(session: Session, control: GatewayControlClient) {
    await control.revokeSession({ ownerScopeRef: session.ownerScopeRef, sessionRef: session.sessionRef }).catch(() => undefined);
  }

  async function acquire() {
    const { endpoint, control, accounts } = await connection();
    const { launchContract, OWNER } = await import('./policy.js');
    const routingContract = launchContract(accounts);
    if (!routingContract) throw new ModelProblem(accountNotice(accounts.find(({ status }) => status === 'reauth_required'), connectionText(), 'Connect with /login or stp login.'));
    if (issued?.endpoint === endpoint && issued.expires > Date.now() + REFRESH_MARGIN_MS) return issued;
    const { key, sessionRef, expiresAt } = await control.acquireSession({ ownerScopeRef: OWNER, workspaceRef: options.folder,
      clientSessionRef: `stp-${randomUUID()}`, ttlDays: SESSION_MS / 86_400_000, routingContract });
    if (!key) throw new ModelProblem('The stp model service refused the session');
    issued = { endpoint, token: key, sessionRef, ownerScopeRef: OWNER, expires: Date.parse(expiresAt) };
    for (const [ref, session] of sessions) if (session.expires <= Date.now()) sessions.delete(ref);
    sessions.set(sessionRef, issued);
    return issued;
  }

  return {
    async ensure() {
      const { endpoint, token, expires } = await (acquiring ??= acquire().finally(() => { acquiring = undefined; }));
      return { endpoint, token, expires };
    },
    accounts: async () => (await connection()).accounts,
    async importKey(apiKey, signal, expiresAt) {
      await (await connection()).control.importMistralKey(apiKey, expiresAt, signal).finally(() => { issued = undefined; });
    },
    async removeKey() {
      await (await connection()).control.removeMistralKey().finally(() => { issued = undefined; });
    },
    stop() {
      return stopping ??= (async () => {
        try {
          await Promise.allSettled([attaching, acquiring]);
          if (sessions.size > 0) {
            const link = await connect(500);
            if (link) await Promise.all([...sessions.values()].map((session) => revoke(session, link.control)));
          }
        } finally {
          if (lease) await unlink(lease).catch(() => undefined);
        }
      })();
    },
  };
}
