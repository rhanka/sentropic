import { createHmac, randomBytes } from 'node:crypto';
import type { ChatAdmission, ChatView } from '../broker/broker.ts';

export type Disposition = 'pending' | 'applied' | 'refused' | 'uncertain';
export interface Receipt {
  disposition: Disposition;
  inputId?: string;
  approvalId?: string;
  reason?: string;
}
export interface Reply {
  status: ChatAdmission | 200 | 400 | 401;
  receipt?: Receipt;
  reason?: string;
}
export interface Reservation {
  readonly digest: string;
  readonly view: string;
  readonly scope: string;
  readonly createdAt: number;
  winners?: string[];
  reply?: Reply;
}

export interface CommandStore {
  reserve(view: ChatView, route: string, key: string, body: readonly unknown[], now: number): Reservation | Reply;
  claim(row: Reservation, messageId: string, displayId: string, requestId: string): boolean;
  complete(row: Reservation, reply: Reply): Reply;
  receipts(view: ChatView, now: number): Receipt[];
}

export function refuse(status: Exclude<Reply['status'], 200 | 202>, reason: string): Reply {
  return { status, reason };
}

// Only hashes, opaque correlation IDs and outcomes survive the synchronous request.
// Fail closed at capacity rather than evicting an in-flight command or its fence.
export class VolatileCommands implements CommandStore {
  readonly #secret = randomBytes(32);
  readonly #rows = new Map<string, Reservation>();
  readonly #winners = new Set<string>();
  readonly #limit: number;

  constructor(limit = 2048) { this.#limit = limit; }

  #hash(fields: readonly unknown[]) {
    return createHmac('sha256', this.#secret).update(JSON.stringify(fields)).digest('base64url');
  }

  #expire(now: number) {
    for (const [key, row] of this.#rows) {
      if (row.reply && row.reply.status !== 202 && now - row.createdAt >= 120_000) {
        this.#rows.delete(key);
        for (const key of row.winners ?? []) this.#winners.delete(key);
      }
    }
  }

  reserve(view: ChatView, route: string, key: string, body: readonly unknown[], now: number): Reservation | Reply {
    this.#expire(now);
    const scope = this.#hash([view.tenantId, view.userId, view.meshId, view.nodeId, view.sid,
      view.generation, view.incarnation]);
    const index = this.#hash([scope, route, key]);
    const digest = this.#hash(body);
    const previous = this.#rows.get(index);
    if (previous) {
      if (previous.digest !== digest || previous.view !== view.chatViewRef) return refuse(409, 'conflict');
      return previous.reply ?? refuse(409, 'in-progress');
    }
    if (this.#rows.size >= this.#limit) return refuse(503, 'capacity');
    const row = { scope, digest, view: view.chatViewRef, createdAt: now };
    this.#rows.set(index, row);
    return row;
  }

  // Stable display identity survives a native request alias refresh or controller transfer.
  claim(row: Reservation, messageId: string, displayId: string, requestId: string): boolean {
    const keys = [this.#hash([row.scope, messageId, displayId]), this.#hash([row.scope, requestId])];
    if (row.winners || keys.some(key => this.#winners.has(key))) return false;
    for (const key of keys) this.#winners.add(key);
    row.winners = keys;
    return true;
  }

  complete(row: Reservation, reply: Reply): Reply {
    if (row.winners && !reply.receipt) {
      // Only a refusal proven to precede dispatch releases the request.
      for (const key of row.winners) this.#winners.delete(key);
      delete row.winners;
    }
    row.reply = reply;
    return reply;
  }

  receipts(view: ChatView, now: number): Receipt[] {
    this.#expire(now);
    const receipts: Receipt[] = [];
    for (const row of this.#rows.values()) {
      if (row.view === view.chatViewRef && row.reply?.receipt) receipts.push(row.reply.receipt);
    }
    return receipts.slice(-64);
  }
}
