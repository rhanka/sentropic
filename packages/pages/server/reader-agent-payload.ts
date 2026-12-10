import type { ReaderAgentBuffer } from './reader-agent-pin.ts';

export const readerAgentPath = '/_reader/agent.js';
/** The exact SRC tag today's injector already splices, at the same insertion point. */
export const readerAgentSrcTag = `<script defer src="${readerAgentPath}"></script>`;
/** Agent bytes never close or re-open their own script element (DESIGN §4.1 inline safety). */
const unsafe = [/<\/script/i, /<script/i, /<!--/];
export const readerAgentUnsafe = (bytes: Buffer) => bytes.includes(0) || unsafe.some((pattern) => pattern.test(bytes.toString('latin1')));

export type ReaderAgentDelivery = 'src' | 'inline';

// INLINE is exactly `<script>` + buffer + `</script>`: no whitespace, attribute or escaping added.
export function readerAgentPayload(agent: ReaderAgentBuffer, delivery: ReaderAgentDelivery) {
  if (delivery === 'src') return readerAgentSrcTag;
  if (readerAgentUnsafe(agent.bytes)) throw new Error('Pages reader agent cannot be spliced inline');
  return `<script>${agent.bytes.toString('utf8')}</script>`;
}
