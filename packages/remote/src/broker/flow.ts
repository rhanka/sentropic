import type { Credit } from './protocol.ts';

export const windowRecords = 8;
export const windowBytes = 128 * 1024;
export const recordBytes = 16 * 1024;
export const inputBytes = 16 * 1024;
export const inputRecords = 256;

export function ordinal(value: number, minimum = 0): boolean {
  return Number.isSafeInteger(value) && value >= minimum;
}

export function base64Bytes(data: string, max: number): number {
  if (data.length > 4 * Math.ceil(max / 3) ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) return -1;
  const bytes = Buffer.byteLength(data, 'base64');
  return bytes <= max ? bytes : -1;
}

// This ordinal counts records on this hop. Host sequence numbers have a different lifetime.
export class CreditLedger {
  seq = 0;
  bytes = 0;
  limitSeq = 0;
  limitBytes = 0;
  #ackSeq = 0;
  #ackBytes = 0;

  accept(credit: Credit): boolean {
    const { receivedThroughSeq: seq, receivedThroughBytes: bytes, sendLimitSeq, sendLimitBytes } = credit;
    if (!ordinal(seq, this.#ackSeq) || seq > this.seq ||
        !ordinal(bytes, this.#ackBytes) || bytes > this.bytes ||
        !ordinal(sendLimitSeq, Math.max(seq, this.limitSeq)) || sendLimitSeq - seq > windowRecords ||
        !ordinal(sendLimitBytes, Math.max(bytes, this.limitBytes)) || sendLimitBytes - bytes > windowBytes) return false;
    this.#ackSeq = seq;
    this.#ackBytes = bytes;
    this.limitSeq = sendLimitSeq;
    this.limitBytes = sendLimitBytes;
    return true;
  }

  canSend(bytes: number): boolean {
    return this.seq < this.limitSeq && this.bytes + bytes <= this.limitBytes;
  }

  sent(bytes: number): void {
    this.seq++;
    this.bytes += bytes;
  }

  grant(ch: number, records: number, bytes: number): Credit | undefined {
    const limitSeq = this.seq + records;
    const limitBytes = this.bytes + bytes;
    if (limitSeq <= this.limitSeq && limitBytes <= this.limitBytes) return undefined;
    this.limitSeq = Math.max(limitSeq, this.limitSeq);
    this.limitBytes = Math.max(limitBytes, this.limitBytes);
    return {
      t: 'credit', ch, receivedThroughSeq: this.seq, receivedThroughBytes: this.bytes,
      sendLimitSeq: this.limitSeq, sendLimitBytes: this.limitBytes,
    };
  }
}
