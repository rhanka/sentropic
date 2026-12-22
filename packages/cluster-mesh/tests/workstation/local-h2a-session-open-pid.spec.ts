/**
 * R2 (rhanka/h2a #1264, port of the `bridge-agent-pid.test.js` delta):
 * a tool caller never declares the process of a new session. Launch
 * parentage, hence delegation, anchors on the row's process, so
 * `handleSessionOpen` / `handleSessionOpenAsync` strip any declared
 * `pid` / `startTime` before the registry keeps or stamps the
 * observed one, and the served `h2a_session_open` schema takes no
 * process argument. The pre-R2 bridge-pid cases stay upstream.
 *
 * Adaptations for this tree: vitest instead of node:test, deep source
 * imports instead of `../dist`, house package-tmp scratch. Pids below
 * are fictive fixtures, never live processes.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { H2ASession } from '../../src/workstation/local/h2a/session.js';
import type { H2AWorkspaceRef } from '../../src/workstation/local/h2a/identity.js';
import { computeDurableWorkspaceId } from '../../src/workstation/local/h2a/runtime/identity/workspace-id.js';
import {
  handleSessionOpen,
  handleSessionOpenAsync,
} from '../../src/workstation/local/h2a/runtime/mcp/handlers.js';
import { SessionRegistry } from '../../src/workstation/local/h2a/runtime/mcp/sessions.js';
import { H2A_CLI_MCP_TOOL_DESCRIPTORS } from '../../src/workstation/local/h2a/runtime/mcp/tools.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageTmp = join(here, '..', '..', 'tmp');
mkdirSync(packageTmp, { recursive: true });

/** Fictive agent pid: far above any real pid, so it can never match central. */
const AGENT_PID = 42424242;
const AGENT_START_TIME = 123456789;
const INSTANCE = 'codex:swarm:eeeeeeeeeeee';

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function fixture(): { bus: string; workspaceRef: H2AWorkspaceRef } {
  const root = realpathSync(mkdtempSync(join(packageTmp, 'session-open-pid-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const bus = join(root, 'bus', '.h2a');
  // Deterministic fixture id (as upstream): the pure derivation over fixed
  // inputs keeps the production `ws:<hex>` shape with no live `git` call.
  const workspaceId = computeDurableWorkspaceId('ci-705-bridge-pid-fixture', '');
  expect(workspaceId).toMatch(/^ws:[a-f0-9]{64}$/);
  return {
    bus,
    workspaceRef: { id: workspaceId, path: root, host: 'codex', label: 'swarm' },
  };
}

describe('session-open declared process (R2)', () => {
  for (const open of [handleSessionOpen, handleSessionOpenAsync] as const) {
    it(`${open.name}: a tool caller never declares the process of a new session`, async () => {
      const { bus, workspaceRef } = fixture();
      const args = {
        instance: INSTANCE,
        workspace: workspaceRef,
        pid: 7777777,
        startTime: AGENT_START_TIME,
      };
      const known = new SessionRegistry(bus, { autoHeartbeat: false, defaultPid: AGENT_PID });
      cleanups.push(() => known.closeAll());
      const opened = (await open(known, args)) as { session?: H2ASession; error?: string };
      expect(opened.error).toBeUndefined();
      expect(opened.session?.pid).toBe(AGENT_PID);
      expect(opened.session?.startTime).toBeUndefined();
      // A central that resolved no agent pid refuses; a declared one is no way around.
      const unknown = new SessionRegistry(bus, {
        autoHeartbeat: false,
        requireExplicitPid: true,
      });
      const refused = (await open(unknown, args)) as { error?: string };
      expect(refused.error).toMatch(/'pid' is required behind a central/);
    });
  }

  it('the served h2a_session_open schema takes no process argument', () => {
    const tool = H2A_CLI_MCP_TOOL_DESCRIPTORS.find((t) => t.name === 'h2a_session_open');
    expect(tool).toBeDefined();
    const properties = (tool!.inputSchema.properties ?? {}) as Record<string, unknown>;
    expect('pid' in properties).toBe(false);
    expect('startTime' in properties).toBe(false);
  });
});
