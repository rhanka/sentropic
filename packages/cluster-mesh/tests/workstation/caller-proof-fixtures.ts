/** Shared fake process tree and session row for the caller-proof specs. */
import type { H2ASession } from '../../src/workstation/local/h2a/session.js';
import type { ProcFrame, ProcSource } from '../../src/workstation/local/h2a/runtime/caller-proof.js';

export class FakeProcFs implements ProcSource {
  reads = 0;
  onRead: ((pid: number, countForPid: number) => void) | undefined;
  private readonly byPid = new Map<number, ProcFrame>();
  private readonly perPid = new Map<number, number>();
  constructor(private readonly boot = 'boot-1') {}
  bootId(): string | undefined { return this.boot; }
  add(pid: number, ppid: number, comm: string, extra: Partial<ProcFrame> = {}): this {
    this.byPid.set(pid, { pid, ppid, startTime: pid * 10, state: 'S', comm, ...extra });
    return this;
  }
  set(pid: number, patch: Partial<ProcFrame>): void {
    const frame = this.byPid.get(pid);
    if (frame) this.byPid.set(pid, { ...frame, ...patch });
  }
  frame(pid: number): ProcFrame | undefined {
    this.reads += 1;
    const count = (this.perPid.get(pid) ?? 0) + 1;
    this.perPid.set(pid, count);
    this.onRead?.(pid, count);
    const frame = this.byPid.get(pid);
    return frame ? { ...frame } : undefined;
  }
}

export const FIXTURE_AT = '2026-01-01T00:00:00.000Z';
export const FIXTURE_WS = { id: 'ws:aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa', path: '/ws', host: 'claude', label: 'ws' };

export function makeRow(overrides: Partial<H2ASession> = {}): H2ASession {
  return {
    sessionId: 'sess:main', instance: 'main-inst', host: 'claude', pid: 180, startTime: 1800,
    bootId: 'boot-1', startedAt: FIXTURE_AT, heartbeatAt: FIXTURE_AT, state: 'live',
    workspace: FIXTURE_WS,
    interests: { scopes: ['scope:default'], negotiations: [] }, subscribedTopics: [],
    ...overrides,
  } as H2ASession;
}
