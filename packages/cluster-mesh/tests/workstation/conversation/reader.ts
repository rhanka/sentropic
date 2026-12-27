import { afterEach, expect } from 'vitest';
import { isSxRecord, type SxEvent } from '../../../src/trunk/sx.js';
import { trunkRecordJcsBytes } from '../../../src/trunk/wire.js';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import {
  createConversationModule, type ConversationChannel, type ConversationModule,
} from '../../../src/workstation/conversation/index.js';
import { answer, turnEnd, user, type FakeClaude } from './fixtures.js';

const modules: ConversationModule[] = [];
afterEach(() => { for (const module of modules.splice(0)) module.dispose(); });

export const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
export async function until(ready: () => boolean): Promise<void> {
  for (let left = 200; left > 0 && !ready(); left -= 1) await wait(5);
  expect(ready()).toBe(true);
}

/** The site side, as strict as its receiver: consecutive, valid, within the granted credit. */
export class Reader {
  readonly events: SxEvent[] = [];
  readonly channel: ConversationChannel;
  allowed = true;
  open = true;
  producer: string | null = null;
  after = 0;
  #s = 0;
  #records = 0;
  #bytes = 0;
  #limit = { records: 0, bytes: 0 };

  constructor(readonly module: ConversationModule, claude: FakeClaude, readonly ch = 2, readonly grants = true) {
    this.channel = { ch, sid: 'native:demo', pid: claude.pid, identity: 'one-share',
      allowed: () => this.allowed, send: record => this.#receive(record),
      handoff: async (send, source) => { if (await this.channel.allowed(source)) send(() => this.allowed); } };
  }

  #receive(partial: Record<string, unknown>): number {
    if (!this.open) return 0;
    const record = { ...partial, v: 1, ch: this.ch, s: ++this.#s };
    const bytes = trunkRecordJcsBytes(record).byteLength;
    expect(isSxRecord(record)).toBe(true);
    expect(bytes).toBeLessThanOrEqual(8192);
    this.#records += 1;
    this.#bytes += bytes;
    expect(this.#records).toBeLessThanOrEqual(this.#limit.records);
    expect(this.#bytes).toBeLessThanOrEqual(this.#limit.bytes);
    this.events.push(record as unknown as SxEvent);
    if (this.grants) queueMicrotask(() => this.grant());
    return bytes;
  }

  grant(): void {
    if (!this.open) return;
    this.#limit = { records: this.#records + 8, bytes: this.#bytes + 131_072 };
    this.module.watch(this.channel, { v: 1, t: 'x-sx-watch', ch: this.ch, s: 0, sid: this.channel.sid,
      producer: this.producer, afterCliSeq: this.after, receivedThroughSeq: this.#records,
      receivedThroughBytes: this.#bytes, sendLimitSeq: this.#limit.records, sendLimitBytes: this.#limit.bytes });
  }

  get text(): string {
    return this.events.map(event => event.kind === 'content_delta' ? event.payload.data.delta : '').join('');
  }

  get kinds(): string[] {
    return this.events.map(event => event.kind === 'status' ? event.payload.data.status : event.kind);
  }
}

export function start(claude: FakeClaude): ConversationModule {
  const module = createConversationModule({ env: claude.env, intervalMs: 5, readBootMs: () => 100_000,
    findSession: pid => findClaudeSession(pid, claude) });
  modules.push(module);
  return module;
}

export const idle = [user('u1', 'first'), answer('a1', 'one'), turnEnd('e1'), user('u2', 'second'), answer('a2', 'two'), turnEnd('e2')];
