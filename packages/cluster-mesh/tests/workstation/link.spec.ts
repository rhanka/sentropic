import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createWorkstationLink,
  linkStatusFilePath,
  nativeCatalogueSid,
  planCatalogueUpdate,
  readLinkStatusFile,
  registerNativeInventoryReader,
  registerPresenceReader,
  writeLinkStatusFile,
  type WorkstationLinkConnection,
} from '../../src/workstation/link/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  registerPresenceReader(() => ({ sessions: [] }));
  registerNativeInventoryReader(null);
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cm-link-'));
  tempDirs.push(dir);
  return dir;
}

describe('workstation/link node adapter over createTrunkLinkOwner', () => {
  it('connects, persists 0600 status file, reconnects with incremented generation, and stops cleanly', async () => {
    const dir = tempDir();
    const closed: string[] = [];
    const statusEvents: number[] = [];

    const link = createWorkstationLink({
      attachment: { meshId: 'mesh-1', tenantId: 'tenant-1', enrolmentRef: 'enr-1' },
      nodeId: 'a'.repeat(32),
      statusRootDir: dir,
      now: () => 1_700_000_000_000,
      connector: {
        connect: async () => {
          const conn: WorkstationLinkConnection = {
            send: () => undefined,
            close: (_code, reason) => {
              closed.push(reason ?? 'closed');
            },
          };
          return conn;
        },
      },
      onStatusChange: (s) => statusEvents.push(s.generation),
    });

    const first = await link.connect();
    expect(first.generation).toBe(1);
    expect(link.owner.role()).toBe('node');
    expect(link.owner.phase()).toBe('HANDSHAKING');

    const statusPath = linkStatusFilePath(dir);
    expect(statSync(statusPath).mode & 0o777).toBe(0o600);
    expect(readLinkStatusFile(dir)?.generation).toBe(1);

    const second = await link.reconnect();
    expect(second.generation).toBe(2);
    expect(closed).toContain('reconnect');
    expect(readLinkStatusFile(dir)?.generation).toBe(2);

    link.stop('user-stop');
    expect(link.status().state).toBe('stopped');
    expect(link.owner.termination()?.code).toBe('user-stop');
    expect(statusEvents.length).toBeGreaterThanOrEqual(3);
  });

  it('refuses outbound operational frames before handshake completes (single owner gate)', () => {
    const link = createWorkstationLink({
      attachment: { meshId: 'mesh-1', tenantId: 'tenant-1', enrolmentRef: 'enr-1' },
      nodeId: 'b'.repeat(32),
    });
    const out = link.dispatchOutbound('catalogue', { type: 'cat.delta', entries: [] });
    expect(out.ok).toBe(false);
  });

  it('writes and expires link status files cleanly', () => {
    const dir = tempDir();
    writeLinkStatusFile(dir, {
      version: 1,
      state: 'active',
      phase: 'ACTIVE',
      generation: 3,
      nodeId: 'c'.repeat(32),
      meshId: 'mesh-1',
      tenantId: 'tenant-1',
      enrolmentRef: 'enr-1',
      updatedAt: 1_000,
    });
    expect(readLinkStatusFile(dir, { timeoutMs: 500 })).toBeUndefined();
    expect(readLinkStatusFile(dir)?.generation).toBe(3);
  });

  it('plans catalogue updates using moved catalogue-plan module', () => {
    const sid = nativeCatalogueSid('native-1');
    const plan = planCatalogueUpdate(
      null,
      { rows: [{ sessionId: sid, name: 'dev', state: 'running', hostKind: 'native', operable: true }], truncatedRows: 0 },
    );
    expect(plan.kind).toBe('snapshot');
  });
});
