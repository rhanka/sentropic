/**
 * Physical-keypress local control-reclaim detector (D4, V15):
 * any raw human byte received on the controlling TTY while a remote operator
 * holds control immediately signals local reclaim. Pure ANSI/control-sequence
 * aware filter so automated terminal-reply echoes (DA1/DA2/CPR/DECRPM) never
 * falsely reclaim control from the operator.
 */
import { isAllowlistedTerminalReply } from './terminal-reply-filter.js';

export type LocalReclaimEvent =
  | { readonly reclaim: false }
  | { readonly reclaim: true; readonly reason: 'physical-human-keypress'; readonly byteLength: number };

export function detectLocalControlReclaim(
  rawBytes: Uint8Array,
  remoteControllerActive: boolean,
): LocalReclaimEvent {
  if (!remoteControllerActive || rawBytes.byteLength === 0) {
    return { reclaim: false };
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(rawBytes);
  if (isAllowlistedTerminalReply(text)) {
    return { reclaim: false };
  }
  return { reclaim: true, reason: 'physical-human-keypress', byteLength: rawBytes.byteLength };
}
