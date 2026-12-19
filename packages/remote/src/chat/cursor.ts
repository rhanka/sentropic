import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export interface Position {
  streamId: string;
  sequence: number;
}

export interface Frontier {
  ordinal: number;
  open: Map<string, { ordinal: number; sequence: number }>;
}

export function advance(frontier: Frontier, event: Position, closed: boolean): Frontier | undefined {
  const { streamId, sequence } = event;
  const open = new Map(frontier.open);
  const prior = open.get(streamId);
  if (!Number.isSafeInteger(sequence) || sequence !== (prior?.sequence ?? 0) + 1) return;
  const ordinal = frontier.ordinal + (prior ? 0 : 1);
  if (closed) open.delete(streamId);
  else open.set(streamId, { ordinal: prior?.ordinal ?? ordinal, sequence });
  if (open.size <= 8) return { ordinal, open };
}

// One key per broker generation. Stream names and producer stay in the local
// checkpoint index. Only positional information and a journal nonce travel.
export class CursorSeal {
  readonly #key = randomBytes(32);

  #tag(scope: string, payload: Buffer): Buffer {
    return createHmac('sha256', this.#key).update(JSON.stringify([scope])).update(payload).digest().subarray(0, 16);
  }

  seal(scope: string, journal: string, cliSeq: number, frontier: Frontier): string {
    const positions = [...frontier.open.values()].map(({ ordinal, sequence }) => [ordinal, sequence]);
    const through = (positions[0]?.[0] ?? frontier.ordinal + 1) - 1;
    const body = Buffer.from(JSON.stringify([1, journal, cliSeq, through, positions]));
    const cursor = Buffer.concat([body, this.#tag(scope, body)]).toString('base64url');
    if (cursor.length >= 512) throw new RangeError('Cursor exceeds budget');
    return cursor;
  }

  // Never trust a decoded position. A valid token also needs an exact index hit.
  authentic(scope: string, cursor: string): boolean {
    if (cursor.length >= 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return false;
    const raw = Buffer.from(cursor, 'base64url');
    if (raw.length <= 16 || raw.toString('base64url') !== cursor) return false;
    return timingSafeEqual(this.#tag(scope, raw.subarray(0, -16)), raw.subarray(-16));
  }
}
