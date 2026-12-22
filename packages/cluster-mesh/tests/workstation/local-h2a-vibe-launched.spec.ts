/**
 * rc.18 launched-session delegation (port of rhanka/h2a
 * `origin/main` `packages/h2a/test/vibe-launched-session.test.js`,
 * process-tree cases): `h2a run` publishes TWO presences for one
 * session — the wrapper's `--wake native` reader and the agent's
 * own MCP server. They must delegate as one, and nothing outside
 * that launch may borrow the seat. Only process parentage binds
 * them (`launchedSession` / `launchedTerminal`).
 *
 * Adaptations for this tree: vitest instead of node:test, deep
 * source imports instead of `../dist`, house package-tmp scratch,
 * the claim-journal seeding inlined (upstream `seedClaimHistory`),
 * and the in-tree caller process loads a tsc emit of the ported
 * `vibe-delegation` (the N1 emit pattern of
 * local-h2a-focus-worker-preload.spec.ts) instead of h2a's dist.
 * Upstream's final case (a real `h2a mcp-serve` delegating through
 * `h2a_run`) needs the h2a host and is not ported. The R2 re-open
 * cases (rhanka/h2a #1264) are ported below: the agent of a plain
 * terminal goes through its own server's tool naming the launched
 * MCP server's process, and still cannot borrow the seat.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { H2ASession } from '../../src/workstation/local/h2a/session.js';
import { captureLegacyClaimCutoff } from '../../src/workstation/local/h2a/runtime/governance/operator-seat-grant.js';
import { authorizeMcpVibeDelegation } from '../../src/workstation/local/h2a/runtime/governance/vibe-delegation.js';
import { observeProcess } from '../../src/workstation/local/h2a/runtime/handover/admission.js';
import * as presence from '../../src/workstation/local/h2a/runtime/local-files/presence.js';
import { createLocalStore } from '../../src/workstation/local/h2a/runtime/local-files/store.js';
import { handleSessionOpenAsync } from '../../src/workstation/local/h2a/runtime/mcp/handlers.js';
import {
  createMcpServer,
  type McpServer,
} from '../../src/workstation/local/h2a/runtime/mcp/server.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '..', '..');
const packageTmp = join(packageRoot, 'tmp');
mkdirSync(packageTmp, { recursive: true });
const TREE = join(here, 'fixtures', 'launched-tree.mjs');
const TERMINAL = 'h2a-cv-muse';
const REFUSED = /requires a live conductor or swarm/;
const READER = 'muse:cv-muse:aaaaaaaaaaaa';
const AGENT = 'muse:cv:bbbbbbbbbbbb';
const OTHER = 'muse:other:cccccccccccc';

// The CLI verdict must come from a process inside the fixture tree,
// and a spawned node cannot load the TS sources: emit the real
// vibe-delegation graph with the package tsconfig (N1 pattern).
const distRoot = mkdtempSync(join(packageTmp, 'vibe-launched-dist-'));
const distDelegation = join(distRoot, 'workstation/local/h2a/runtime/governance/vibe-delegation.js');
afterAll(() => rmSync(distRoot, { recursive: true, force: true }));

beforeAll(() => {
  const configPath = join(packageRoot, 'tsconfig.json');
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, packageRoot);
  const entry = join(packageRoot, 'src/workstation/local/h2a/runtime/governance/vibe-delegation.ts');
  const program = ts.createProgram([entry], {
    ...parsed.options,
    outDir: distRoot,
    rootDir: join(packageRoot, 'src'),
    declaration: false,
    declarationMap: false,
    sourceMap: false,
    noEmit: false,
    noEmitOnError: false,
    incremental: false,
    composite: false,
  });
  program.emit();
  expect(existsSync(distDelegation), 'tsc emit of the real vibe-delegation').toBe(true);
}, 120_000);

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

type TreeNode = { role: string; title?: string; caller?: boolean; children?: TreeNode[] };

async function launch(cli: TreeNode) {
  const dir = mkdtempSync(join(packageTmp, 'vibe-launched-'));
  const [root, main, lane] = ['bus', 'main', 'lane'].map((leaf) => join(dir, leaf));
  mkdirSync(main);
  mkdirSync(lane);
  createLocalStore({ root });
  const tree: TreeNode = { role: 'wrapper', children: [{ role: 'reader' }, { role: 'outsider' }, cli] };
  const env: Record<string, string | undefined> = {
    ...process.env,
    CM_VIBE_DELEGATION_MODULE: pathToFileURL(distDelegation).href,
  };
  delete env.TMUX_PANE;
  const child: ChildProcess = spawn(process.execPath, [TREE, JSON.stringify(tree)], {
    stdio: ['pipe', 'pipe', 'inherit'],
    detached: true,
    env,
  });
  cleanups.push(() => {
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch { /* already gone */ }
    rmSync(dir, { recursive: true, force: true });
  });
  const expected = (node: TreeNode): number =>
    1 + (node.children ?? []).reduce((sum, next) => sum + expected(next), 0);
  const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await lines.next()).value as string) as Record<string, unknown>;
  const pids: Record<string, number> = {};
  for (let left = expected(tree); left > 0; left--) {
    const { role, pid } = await next();
    pids[role as string] = pid as number;
  }

  const wsId = 'ws:aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa';
  const at = new Date().toISOString();
  const publish = (
    instance: string,
    role: string,
    { host = 'muse', nativePty, path = main }: { host?: string; nativePty?: unknown; path?: string } = {},
  ) =>
    presence.writePresence(root, {
      sessionId: `sess:${instance}`,
      instance,
      host,
      pid: pids[role],
      startedAt: at,
      heartbeatAt: at,
      state: 'live',
      workspace: { id: wsId, path, host, label: 'fixture' },
      ...(nativePty ? { launchContext: { cwd: path, command: 'fixture', nativePty } } : {}),
      interests: { scopes: ['scope:default'], negotiations: [] },
      subscribedTopics: [],
    } as H2ASession);
  return {
    root, main, lane, pids, publish,
    publishReader: (extra: { host?: string } = {}) =>
      publish(READER, 'reader', { nativePty: { session: TERMINAL, cliPid: pids.cli }, ...extra }),
    seat(instance: string) {
      const gov = join(root, 'governance');
      mkdirSync(gov, { recursive: true, mode: 0o700 });
      appendFileSync(
        join(gov, 'conductor-claims.jsonl'),
        JSON.stringify({ type: 'claim', workspaceId: wsId, instance, at }) + '\n',
      );
      captureLegacyClaimCutoff(root);
    },
    control: (instance: string) =>
      createLocalStore({ root }).registerInstance({
        id: instance, instance, roles: ['CONTROL'], scopes: ['scope:default'],
        capabilities: [], endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: at,
      } as never),
    async cliVerdict(): Promise<string> {
      child.stdin!.write(`${JSON.stringify({ root, lane, main })}\n`);
      return (await next()).verdict as string;
    },
    mcp: (instance: string, terminal: string = TERMINAL) => () =>
      authorizeMcpVibeDelegation(root, lane, main, {
        delegatorInstance: instance,
        delegatorTmuxSession: terminal,
      }),
    terminalOf(instance: string) {
      const live = presence.listPresence(root, { sweep: false });
      return presence.launchedTerminal(live, live.find((r) => r.instance === instance)!);
    },
  };
}

const caller: TreeNode = { role: 'caller', caller: true };
const muse: TreeNode = { role: 'cli', children: [{ role: 'mcp' }, caller] };

describe.skipIf(process.platform !== 'linux')('launched-session vibe delegation (rc.18)', () => {
  for (const holder of [READER, AGENT]) {
    it(`the seat held by ${holder} serves both presences of the launch`, async () => {
      const f = await launch(muse);
      f.publishReader();
      f.publish(AGENT, 'mcp'); // Muse hides the launch environment from its MCP server.
      expect(await f.cliVerdict(), 'no seat, no delegation').toMatch(REFUSED);
      f.seat(holder);
      expect(await f.cliVerdict()).toBe('accepted');
      expect(f.terminalOf(AGENT)).toBe(TERMINAL);
      expect(f.mcp(AGENT)).not.toThrow();
      expect(f.mcp(READER)).not.toThrow();
      expect(f.mcp(AGENT, 'h2a-elsewhere')).toThrow(REFUSED);
    }, 30_000);

    it(`two owned identities of one launch are not ambiguous (seat: ${holder})`, async () => {
      const f = await launch(muse);
      f.publishReader();
      f.publish(AGENT, 'mcp', { nativePty: { session: TERMINAL, cliPid: f.pids.cli } });
      f.seat(holder);
      expect(await f.cliVerdict()).toBe('accepted');
      expect(f.mcp(AGENT)).not.toThrow();
    }, 30_000);
  }

  it("CONTROL held by the agent's MCP identity serves the launch", async () => {
    const f = await launch(muse);
    f.publishReader();
    f.publish(AGENT, 'mcp');
    f.control(AGENT);
    expect(await f.cliVerdict()).toBe('accepted');
  }, 30_000);

  it("Vibe's MCP server is bound through its app server only", async () => {
    const f = await launch({
      role: 'cli',
      children: [caller,
        { role: 'app', title: 'vibe-app-server', children: [{ role: 'mcp' }] },
        { role: 'shell', children: [{ role: 'nested' }] }],
    });
    f.publishReader({ host: 'vibe' });
    f.publish(AGENT, 'mcp', { host: 'vibe' });
    f.publish(OTHER, 'nested', { host: 'vibe' });
    expect(f.terminalOf(AGENT)).toBe(TERMINAL);
    expect(f.terminalOf(OTHER)).toBeUndefined();
    f.seat(AGENT);
    expect(await f.cliVerdict()).toBe('accepted');
  }, 30_000);

  // Every unrelated session below holds the seat, or borrows it, in the same workspace.
  const nested: TreeNode = {
    role: 'cli',
    children: [caller, { role: 'mcp' }, { role: 'innerCli', children: [{ role: 'nested' }] }],
  };
  for (const [label, tree, role, extra] of [
    ["an agent started from the CLI's shell", nested, 'nested', {}],
    ['an agent that inherited the launch environment', nested, 'nested', { inherits: true }],
    ['a process beside the CLI sharing only the terminal name', muse, 'outsider', { terminal: true }],
    ['another host attached under the CLI', muse, 'mcp', { host: 'claude' }],
  ] as [string, TreeNode, string, { host?: string; terminal?: boolean; inherits?: boolean }][]) {
    it(`${label} is not the launched session`, async () => {
      const f = await launch(tree);
      f.publishReader();
      if (role !== 'mcp') f.publish(AGENT, 'mcp');
      f.publish(OTHER, role, {
        host: extra.host,
        ...(extra.terminal ? { nativePty: { session: TERMINAL } } : {}),
        ...(extra.inherits ? { nativePty: { session: TERMINAL, cliPid: f.pids.cli } } : {}),
      });
      f.seat(OTHER);
      expect(await f.cliVerdict()).toMatch(REFUSED);
      expect(f.mcp(READER)).toThrow(REFUSED);
    }, 30_000);

    it(`${label} cannot borrow the launched session's seat`, async () => {
      const f = await launch(tree);
      f.publishReader();
      f.publish(OTHER, role, {
        host: extra.host,
        ...(extra.terminal ? { nativePty: { session: TERMINAL } } : {}),
        ...(extra.inherits ? { nativePty: { session: TERMINAL, cliPid: f.pids.cli } } : {}),
      });
      f.seat(READER);
      expect(f.mcp(OTHER)).toThrow(REFUSED);
    }, 30_000);
  }

  // Rows above are written directly; here the agent of a plain tmux terminal
  // goes through its own server's tool and names the launched MCP server's
  // process (R2, rhanka/h2a #1264).
  type ReopenArgs = {
    instance: string;
    host: string;
    sessionId: string;
    pid: number;
    startTime: number;
  };
  for (const [path, reopen] of [
    ['stdio', (server: McpServer, args: ReopenArgs) =>
      server.callTool('h2a_session_open', { ...args })],
    ['central', (server: McpServer, args: ReopenArgs) =>
      handleSessionOpenAsync(server.sessions, args, { instance: OTHER })],
  ] as [string, (server: McpServer, args: ReopenArgs) => unknown][]) {
    it(`a session re-opened with the launched MCP's pid cannot borrow the seat (${path})`, async () => {
      const f = await launch(muse);
      f.publishReader();
      f.publish(AGENT, 'mcp');
      f.seat(READER);
      const workspace = presence
        .listPresence(f.root, { sweep: false })
        .find((row) => row.instance === READER)!.workspace;
      const processOf = (role: string) => ({
        pid: f.pids[role] as number,
        startTime: observeProcess(f.pids[role] as number).startTime as number,
      });
      const [own, launched] = [processOf('outsider'), processOf('mcp')];
      const ready = {
        state: 'identity_ready',
        attemptId: 'fixture',
        instance: OTHER,
        sessionId: 'sess:fixture',
        signingAvailable: true,
      } as const;
      const server = createMcpServer({
        root: f.root,
        sessions: { autoHeartbeat: false, defaultPid: own.pid },
        identity: {
          status: () => ready,
          start: () => {},
          ensureReady: async () => ready,
          retry: () => false,
          cancel: () => {},
          signer: () => undefined,
        },
      });
      cleanups.push(() => server.sessions.closeAll());
      const { sessionId } = server.sessions.open({
        instance: OTHER,
        host: 'muse',
        workspace,
        ...own,
        launchContext: { cwd: f.main, command: 'fixture', tmux: { session: 'plain', pane: '%1' } },
      });
      expect(f.mcp(OTHER, 'plain'), 'no seat of its own').toThrow(REFUSED);

      const opened = (await reopen(server, {
        instance: OTHER,
        host: 'muse',
        sessionId,
        ...launched,
      })) as { error?: string };
      expect(opened.error).toBeUndefined();
      const row = presence.readPresence(f.root, sessionId);
      expect(row).toBeDefined();
      expect({ pid: row!.pid, startTime: row!.startTime }).toEqual(own);
      expect(f.mcp(OTHER, 'plain')).toThrow(REFUSED);

      // Control: that pid alone is what would have opened the seat.
      presence.writePresence(f.root, { ...row!, ...launched });
      expect(f.mcp(OTHER, 'plain')).not.toThrow();
    }, 30_000);
  }

  it('a presence in another workspace is not bound to the launch', async () => {
    const f = await launch(muse);
    f.publishReader();
    f.publish(AGENT, 'mcp', { path: f.lane });
    f.seat(AGENT);
    expect(f.mcp(READER)).toThrow(REFUSED);
    expect(f.terminalOf(AGENT)).toBeUndefined();
  }, 30_000);
});
