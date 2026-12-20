// FOCUS-CSP-PAGES I1b: off-path splice + payload verification spaces (§4.3).
// Pure: never called by the router or any serving path (activates nothing). Builders reused from I2.
import { readerAgentPayload, readerAgentSrcTag, type ReaderAgentDelivery } from './reader-agent-payload.ts';
import type { ReaderAgentBuffer } from './reader-agent-pin.ts';

export type SpliceEncoding = 'utf-8' | 'utf-16le' | 'utf-16be';
const pack = (unit: string, encoding: SpliceEncoding): Buffer => { const b = Buffer.from(unit, encoding === 'utf-8' ? 'utf8' : 'utf16le'); if (encoding === 'utf-16be') b.swap16(); return b; };
/** Splice the unit into stored bytes at a byte offset; mirrors injectReaderAgent (router.ts:217-219). */
export const spliceAt = (stored: Buffer, insertion: number, unit: string, encoding: SpliceEncoding): Buffer => Buffer.concat([stored.subarray(0, insertion), pack(unit, encoding), stored.subarray(insertion)]);
/** INLINE is reachable only on proven UTF-8 (§4.2 step 3); SRC keeps today's exact tag. */
export const payloadFor = (agent: ReaderAgentBuffer, delivery: ReaderAgentDelivery, encoding: SpliceEncoding): string => { if (delivery === 'inline' && encoding !== 'utf-8') throw new Error('Pages reader agent inline delivery requires proven UTF-8'); return delivery === 'src' ? readerAgentSrcTag : readerAgentPayload(agent, delivery); };
/** Served minus unit equals stored: byte space for UTF-8, decoded-character space for UTF-16 (§4.3). */
export const verifySplice = (stored: Buffer, served: Buffer, unit: string, insertion: number, encoding: SpliceEncoding): boolean => { const rebuilt = spliceAt(stored, insertion, unit, encoding); if (encoding === 'utf-8') return served.equals(rebuilt); const decode = (b: Buffer): string => new TextDecoder(encoding, { ignoreBOM: true }).decode(b); const s = decode(served), t = decode(stored); const c = insertion / 2; return served.length === rebuilt.length && s.length - t.length === unit.length && s.slice(c, c + unit.length) === unit && s.slice(0, c) + s.slice(c + unit.length) === t; };
