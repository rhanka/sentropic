/**
 * `proveCallerSession` matrix over claude, codex, muse, agy and vibe with a
 * fake process tree (review B1–B7, B10; corrected names table). The proof is
 * not wired to any caller in this step; these tests pin its contract alone.
 * `comm` truncation is modelled separately from `exe` (muse, review B3).
 */
import { describe, expect, it } from 'vitest';
import type { H2ASession } from '../../src/workstation/local/h2a/session.js';
import { proveCallerSession } from '../../src/workstation/local/h2a/runtime/caller-session.js';
import { FakeProcFs, makeRow } from './caller-proof-fixtures.js';

type ToolCase = {
  tool: string; anchorPid: number; childComm: string;
  build: (fake: FakeProcFs) => { row: H2ASession; callerPid: number; childCallerPid: number };
};
function base(fake: FakeProcFs): void {
  fake.add(1, 0, 'systemd').add(100, 1, 'bash');
}
/** Tree: top bash -> agent anchor (expected) -> bash -> caller; row.pid is the MCP node. */
function shellCaller(fake: FakeProcFs, anchorPid: number): { callerPid: number; childCallerPid: number } {
  fake.add(210, anchorPid, 'bash').add(211, 210, 'node');
  fake.add(105, anchorPid, 'bash').add(221, 220, 'bash').add(222, 221, 'node');
  return { callerPid: 211, childCallerPid: 222 };
}
const TOOLS: ToolCase[] = [
  {
    tool: 'claude', anchorPid: 200, childComm: 'claude',
    build: (fake) => {
      base(fake); fake.add(200, 100, 'claude');
      fake.add(190, 200, 'node', { cmdline: 'node h2a-bridge-shim.mjs' }).add(180, 190, 'node');
      return { row: makeRow({ host: 'claude' }), ...shellCaller(fake, 200) };
    },
  },
  {
    tool: 'codex', anchorPid: 200, childComm: 'codex',
    build: (fake) => {
      base(fake); fake.add(200, 100, 'codex').add(190, 200, 'codex').add(180, 190, 'node');
      return { row: makeRow({ host: 'codex', workspace: { id: 'ws:aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa', path: '/ws', host: 'codex', label: 'ws' } }), ...shellCaller(fake, 200) };
    },
  },
  {
    tool: 'muse', anchorPid: 190, childComm: 'muse-bin-1.5.5-',
    build: (fake) => {
      base(fake);
      fake.add(200, 100, 'muse-bin-1.5.5-', { exe: '/opt/muse-bin-1.5.5' });
      fake.add(190, 200, 'muse-bin-1.5.5-', { exe: '/opt/muse-bin-1.5.5' }).add(180, 190, 'node');
      const row = makeRow({ host: 'muse', workspace: { id: 'ws:aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa', path: '/ws', host: 'muse', label: 'ws' } });
      return { row, ...shellCaller(fake, 190) };
    },
  },
  {
    tool: 'agy', anchorPid: 200, childComm: 'agy',
    build: (fake) => {
      base(fake); fake.add(200, 100, 'agy').add(180, 200, 'node');
      return { row: makeRow({ host: 'agy', workspace: { id: 'ws:aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa', path: '/ws', host: 'agy', label: 'ws' } }), ...shellCaller(fake, 200) };
    },
  },
  {
    tool: 'vibe', anchorPid: 200, childComm: 'vibe-rs',
    build: (fake) => {
      base(fake); fake.add(200, 100, 'vibe-rs').add(190, 200, 'vibe-app-server').add(180, 190, 'node');
      return { row: makeRow({ host: 'vibe', workspace: { id: 'ws:aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa', path: '/ws', host: 'vibe', label: 'ws' } }), ...shellCaller(fake, 200) };
    },
  },
];

describe.each(TOOLS)('proveCallerSession matrix: $tool', ({ tool, anchorPid, childComm, build }) => {
  it('accepts a CLI caller under the anchor (Case B)', () => {
    const fake = new FakeProcFs(); const { row, callerPid } = build(fake);
    const proof = proveCallerSession([row], { channel: 'cli', pid: callerPid }, fake);
    expect(proof).toMatchObject({ ok: true, instance: 'main-inst', anchorPid });
  });

  it('accepts the MCP transport identity of its own row', () => {
    const fake = new FakeProcFs(); const { row } = build(fake);
    const proof = proveCallerSession([row], { channel: 'mcp', sessionId: row.sessionId }, fake);
    expect(proof).toMatchObject({ ok: true, instance: 'main-inst', anchorPid });
  });

  it('refuses a child agent of the same tool below a shell', () => {
    const fake = new FakeProcFs(); const { row } = build(fake);
    fake.add(220, 105, childComm, childComm.startsWith('muse') ? { exe: '/opt/muse-bin-1.5.5' } : {});
    const proof = proveCallerSession([row], { channel: 'cli', pid: 222 }, fake);
    expect(proof).toMatchObject({ ok: false, reason: 'caller-is-child-agent' });
  });

  it('refuses an unrelated tree (copied environment proves nothing)', () => {
    const fake = new FakeProcFs(); const { row } = build(fake);
    fake.add(300, 100, 'bash').add(301, 300, 'node');
    expect(proveCallerSession([row], { channel: 'cli', pid: 301 }, fake).ok).toBe(false);
  });

  it('refuses when the would-be anchor is a shell, not the agent', () => {
    const fake = new FakeProcFs(); base(fake);
    fake.add(150, 100, 'bash').add(180, 150, 'node');
    const row = makeRow({ host: tool });
    const proof = proveCallerSession([row], { channel: 'mcp', sessionId: row.sessionId }, fake);
    expect(proof).toMatchObject({ ok: false, reason: 'anchor-not-agent' });
  });

  it('refuses a recycled row pid (startTime mismatch)', () => {
    const fake = new FakeProcFs(); const { row } = build(fake);
    const recycled = { ...row, startTime: (row.startTime ?? 0) + 999 };
    const proof = proveCallerSession([recycled], { channel: 'mcp', sessionId: row.sessionId }, fake);
    expect(proof.ok).toBe(false);
  });
});
