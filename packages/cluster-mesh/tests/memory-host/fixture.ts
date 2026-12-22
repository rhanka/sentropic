// A temporary home for the memory host: never the home or the state of the
// person who runs the tests. The terminal is a fake that reads the screen.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enrolWorkspace, type EnrolRequest } from '../../src/memory-host/enrol.js';
import { createMemoryHost } from '../../src/memory-host/host.js';
import type { MemoryHost, MemoryHostOptions } from '../../src/memory-host/host-contract.js';
import { memoryStatePaths, readPrivateFile } from '../../src/memory-host/paths.js';
import { readEnrolment } from '../../src/memory-host/registry.js';
import type { HookMessageV1, HookReplyV1 } from '../../src/memory-host/wire.js';
import type { ConsentTtyPort } from '../../src/workstation/consent/tty-prompt.js';

/** Private files are synced one by one: in memory, a busy disk does not slow the tests. */
export const TEMPORARY = existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
export const NOW = new Date('2026-12-22T14:00:00.000Z');
export const DAY = 86_400_000;
export const CLIS = ['claude', 'codex', 'muse', 'vibe', 'agy'] as const;

export const fakeTty = (answer: (screen: string, code: string) => string | null | Promise<string | null>) => {
  const seen = { screen: '', closed: false };
  const tty: ConsentTtyPort = {
    flushTypeAhead: () => undefined,
    write: (text) => { seen.screen += text; },
    readLine: async () => answer(seen.screen, /exactly: (\S+)/.exec(seen.screen)?.[1] ?? ''),
    close: () => { seen.closed = true; },
  };
  return { tty, seen };
};
export const accepting = () => fakeTty((_screen, code) => code).tty;

export interface Home {
  readonly home: string;
  readonly stateDir: string;
  readonly root: string;
  /** The time the tests move; `clock` reads it. */
  readonly time: { now: Date };
  readonly clock: () => Date;
  enrol(request?: Partial<EnrolRequest>): Promise<string>;
  token(cli: string, workspaceId?: string): string;
  host(options?: Partial<MemoryHostOptions>): Promise<MemoryHost>;
  files(): readonly string[];
  remove(): Promise<void>;
}

export const makeWorktree = (path: string): string => {
  mkdirSync(join(path, '.git'), { recursive: true });
  return path;
};

export const createHome = (): Home => {
  const home = realpathSync(mkdtempSync(join(TEMPORARY, 'mem-host-')));
  const stateDir = join(home, 'state', 'memory');
  const root = makeWorktree(join(home, 'src', 'Demo Project'));
  const time = { now: new Date(NOW) };
  const clock = (): Date => time.now;
  const hosts: MemoryHost[] = [];
  const files = (): readonly string[] => {
    const walk = (folder: string): string[] => readdirSync(folder, { withFileTypes: true })
      .flatMap((entry) => (entry.isDirectory() ? walk(join(folder, entry.name)) : [join(folder, entry.name)]));
    try { statSync(stateDir); } catch { return []; }
    return walk(stateDir);
  };
  return {
    home, stateDir, root, time, clock, files,
    enrol: async (request = {}) => {
      const outcome = await enrolWorkspace({ workspace: root, clients: CLIS.map((cli) => ({ cli })), ...request },
        { stateDir, clock, openTty: accepting });
      if (!outcome.ok) throw new Error(outcome.reason);
      return outcome.workspaceId;
    },
    token: (cli, workspaceId = readEnrolment(stateDir).workspaces[0]!.workspaceId) => readPrivateFile(stateDir, memoryStatePaths(stateDir).tokenFile(workspaceId, cli))!,
    host: async (options = {}) => {
      const host = await createMemoryHost({ stateDir, clock, journalEntryId: (moment, id) => `${moment}/${id}`, ...options });
      hosts.push(host);
      return host;
    },
    remove: async () => {
      for (const host of hosts) await host.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
};

export const message = (startFolder: string, over: Partial<HookMessageV1> = {}): HookMessageV1 => {
  const moment = over.moment ?? 'owner-text';
  return { schemaVersion: 'sentropic.memory-hook/v1', cli: 'claude', moment, sessionId: 'native-session-1', startFolder, masked: 0,
    ...(['owner-text', 'owner-answer', 'final-answer'].includes(moment) ? { text: 'Merge the memory lot.' } : {}), ...over };
};
export const send = async (host: MemoryHost, token: string | undefined, body: unknown): Promise<HookReplyV1> =>
  await host.handle({ operation: 'hook', message: body, ...(token === undefined ? {} : { token }) }) as HookReplyV1;
