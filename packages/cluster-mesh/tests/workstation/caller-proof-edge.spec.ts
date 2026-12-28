/**
 * Edge cases missing from the design matrix (B2–B4, B6, B10, TOCTOU):
 * direct child, reader+MCP pair, renamed binary, central multi-attachment,
 * recycled/boot mismatch, unknown tool, tree changed during the walk.
 */
import { describe, expect, it } from 'vitest';
import type { H2ASession } from '../../src/workstation/local/h2a/session.js';
import { systemProcSource } from '../../src/workstation/local/h2a/runtime/caller-proof.js';
import { proveCallerSession } from '../../src/workstation/local/h2a/runtime/caller-session.js';
import { FakeProcFs, FIXTURE_AT as at, FIXTURE_WS as WS, makeRow as row } from './caller-proof-fixtures.js';
function claudeTree(fake: FakeProcFs): void {
  fake.add(1, 0, 'systemd').add(100, 1, 'bash').add(200, 100, 'claude');
  fake.add(190, 200, 'node', { cmdline: 'node h2a-bridge-shim.mjs' }).add(180, 190, 'node');
  fake.add(210, 200, 'bash').add(211, 210, 'node');
}
const pty = (cliPid: number) => ({ launchContext: { cwd: '/ws', command: 'x', nativePty: { session: 'term', cliPid } } });
describe('Case A (cliPid recorded)', () => {
  it('accepts a direct-child MCP row and a direct-child caller, legacy startTime absent', () => {
    const fake = new FakeProcFs(); claudeTree(fake);
    fake.set(180, { ppid: 200 });
    const r = row({ startTime: undefined, ...pty(200) });
    expect(proveCallerSession([r], { channel: 'cli', pid: 211 }, fake))
      .toMatchObject({ ok: true, instance: 'main-inst', anchorPid: 200 });
  });
  it('accepts a direct codex child with no helper hop', () => {
    const fake = new FakeProcFs();
    fake.add(1, 0, 'systemd').add(100, 1, 'bash').add(200, 100, 'codex').add(180, 200, 'node');
    fake.add(210, 200, 'bash').add(211, 210, 'node');
    const r = row({ host: 'codex', startTime: undefined, ...pty(200) });
    expect(proveCallerSession([r], { channel: 'cli', pid: 211 }, fake)).toMatchObject({ ok: true, anchorPid: 200 });
  });
  it('refuses a Case A row whose present startTime mismatches its frame', () => {
    const fake = new FakeProcFs(); claudeTree(fake); fake.set(180, { ppid: 200 });
    const r = row({ startTime: 42, ...pty(200) });
    expect(proveCallerSession([r], { channel: 'mcp', sessionId: r.sessionId }, fake).ok).toBe(false);
  });
});
describe('reader + MCP pair (B6, B10)', () => {
  function pairTree(fake: FakeProcFs): { mcp: H2ASession; reader: H2ASession } {
    claudeTree(fake);
    fake.add(170, 100, 'node');
    const mcp = row({ sessionId: 'sess:mcp', instance: 'agent-inst', ...pty(200) });
    const reader = row({ sessionId: 'sess:reader', instance: 'reader-inst', pid: 170, startTime: 1700, ...pty(200) });
    return { mcp, reader };
  }
  it('CLI caller gets the MCP row instance and both rows', () => {
    const fake = new FakeProcFs(); const { mcp, reader } = pairTree(fake);
    const proof = proveCallerSession([mcp, reader], { channel: 'cli', pid: 211 }, fake);
    expect(proof).toMatchObject({ ok: true, instance: 'agent-inst', anchorPid: 200 });
    expect(proof.ok && proof.rows.map((r) => r.sessionId).sort()).toEqual(['sess:mcp', 'sess:reader']);
  });

  it('MCP caller naming the reader still resolves to the MCP instance', () => {
    const fake = new FakeProcFs(); const { mcp, reader } = pairTree(fake);
    expect(proveCallerSession([mcp, reader], { channel: 'mcp', sessionId: 'sess:reader' }, fake))
      .toMatchObject({ ok: true, instance: 'agent-inst' });
    expect(proveCallerSession([mcp, reader], { channel: 'mcp', sessionId: 'sess:mcp' }, fake))
      .toMatchObject({ ok: true, instance: 'agent-inst' });
  });

  it('refuses two instances at one anchor in different workspaces', () => {
    const fake = new FakeProcFs(); const { mcp } = pairTree(fake);
    const other = row({
      sessionId: 'sess:other', instance: 'other-inst', pid: 182, startTime: 1820,
      workspace: { ...WS, id: 'ws:bbbbbbbb-bbbb-5bbb-8bbb-bbbbbbbbbbbb', path: '/other' },
    });
    fake.add(191, 200, 'node', { cmdline: 'node h2a-bridge-shim.mjs' }).add(182, 191, 'node');
    expect(proveCallerSession([mcp, other], { channel: 'cli', pid: 211 }, fake).ok).toBe(false);
    expect(proveCallerSession([mcp, other], { channel: 'mcp', sessionId: 'sess:mcp' }, fake).ok).toBe(false);
  });
});

describe('renamed binary, central service, recycled and unknown rows', () => {
  it('refuses a renamed anchor binary (bare "vibe" is not vibe-rs)', () => {
    const fake = new FakeProcFs();
    fake.add(1, 0, 'systemd').add(100, 1, 'bash');
    fake.add(200, 100, 'vibe', { exe: '/usr/local/bin/vibe' }).add(190, 200, 'vibe-app-server').add(180, 190, 'node');
    const r = row({ host: 'vibe' });
    expect(proveCallerSession([r], { channel: 'mcp', sessionId: r.sessionId }, fake))
      .toMatchObject({ ok: false, reason: 'anchor-not-agent' });
  });

  it('cuts a renamed child agent through its own row anchor pair', () => {
    const fake = new FakeProcFs(); claudeTree(fake);
    fake.add(105, 200, 'bash').add(220, 105, 'copied-thing').add(230, 220, 'node');
    fake.add(240, 220, 'bash').add(241, 240, 'node');
    const child = row({ sessionId: 'sess:child', instance: 'child-inst', pid: 230, startTime: 2300, ...pty(220) });
    const proof = proveCallerSession([row(), child], { channel: 'cli', pid: 241 }, fake);
    expect(proof).toMatchObject({ ok: false, reason: 'caller-is-child-agent' });
  });

  it('refuses rows anchored at a central service shared by several attachments', () => {
    const fake = new FakeProcFs();
    fake.add(1, 0, 'systemd').add(100, 1, 'bash').add(300, 100, 'node');
    fake.add(180, 300, 'node').add(181, 300, 'node');
    const a = row({ sessionId: 'sess:a', host: 'vibe' });
    const b = row({ sessionId: 'sess:b', instance: 'b-inst', host: 'muse', pid: 181, startTime: 1810 });
    expect(proveCallerSession([a, b], { channel: 'mcp', sessionId: 'sess:a' }, fake).ok).toBe(false);
    expect(proveCallerSession([a, b], { channel: 'mcp', sessionId: 'sess:b' }, fake).ok).toBe(false);
  });

  it('refuses boot mismatch, a missing row frame, a mirrored row and a zombie anchor', () => {
    const fake = new FakeProcFs(); claudeTree(fake);
    expect(proveCallerSession([row({ bootId: 'boot-9' })], { channel: 'mcp', sessionId: 'sess:main' }, fake).ok).toBe(false);
    expect(proveCallerSession([row({ pid: 199, startTime: 1990 })], { channel: 'mcp', sessionId: 'sess:main' }, fake).ok).toBe(false);
    expect(proveCallerSession([row({ mirroredAt: at })], { channel: 'mcp', sessionId: 'sess:main' }, fake).ok).toBe(false);
    fake.set(200, { state: 'Z' });
    expect(proveCallerSession([row()], { channel: 'mcp', sessionId: 'sess:main' }, fake).ok).toBe(false);
  });

  it.each(['stp', 'gemini', undefined])('fails closed for unknown or unmeasured host %s', (host) => {
    const fake = new FakeProcFs(); claudeTree(fake);
    const r = row({ host });
    expect(proveCallerSession([r], { channel: 'mcp', sessionId: r.sessionId }, fake))
      .toMatchObject({ ok: false, reason: 'unknown-tool' });
  });
});

describe('tree changed during the walk (TOCTOU re-read)', () => {
  function vibeTree(fake: FakeProcFs): void {
    fake.add(1, 0, 'systemd').add(100, 1, 'bash').add(200, 100, 'vibe-rs');
    fake.add(190, 200, 'vibe-app-server').add(180, 190, 'node');
    fake.add(210, 200, 'bash').add(211, 210, 'node');
  }
  const vibeRow = () => row({ host: 'vibe' });

  it('refuses when the caller side changes between the two passes', () => {
    const fake = new FakeProcFs(); vibeTree(fake);
    fake.onRead = (pid, count) => { if (pid === 211 && count === 2) fake.set(210, { ppid: 100 }); };
    expect(proveCallerSession([vibeRow()], { channel: 'cli', pid: 211 }, fake))
      .toMatchObject({ ok: false, reason: 'tree-changed' });
  });

  it('refuses when the row side changes between the two passes', () => {
    const fake = new FakeProcFs(); vibeTree(fake);
    fake.onRead = (pid, count) => { if (pid === 180 && count === 2) fake.set(190, { ppid: 100 }); };
    expect(proveCallerSession([vibeRow()], { channel: 'cli', pid: 211 }, fake))
      .toMatchObject({ ok: false, reason: 'tree-changed' });
  });
});

describe('systemProcSource', () => {
  it('reads the calling process frame on Linux', () => {
    if (process.platform !== 'linux') return;
    const frame = systemProcSource.frame(process.pid);
    expect(frame?.pid).toBe(process.pid);
    expect(frame && frame.startTime > 0).toBe(true);
  });
});
