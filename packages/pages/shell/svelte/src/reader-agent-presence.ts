/** Bounded wait for the reader agent's first handshake in the published page frame.
 *
 * A published page can carry its own strict meta CSP (Focus standalone
 * exports allow `script-src 'unsafe-inline'` without `'self'`), which blocks
 * the injected `/_reader/agent.js`. The frame then loads but the agent never
 * answers the shell handshake, so the shell watches for that silence and
 * reports the page as comment-unavailable instead of failing silently.
 */
export const READER_AGENT_HANDSHAKE_TIMEOUT_MS = 4_000;

export interface ReaderAgentPresence {
  /** Start (or restart) the wait after the frame loaded. */
  arm(): void;
  /** Record the agent handshake; clears a shown message, even a late one. */
  noteHandshake(): void;
  /** Stop the wait and clear a shown message (navigation, disabled comments). */
  reset(): void;
}

export function createReaderAgentPresence(
  onChange: (missing: boolean) => void,
  timeoutMs: number = READER_AGENT_HANDSHAKE_TIMEOUT_MS,
): ReaderAgentPresence {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let missing = false;
  const setMissing = (value: boolean) => {
    if (missing === value) return;
    missing = value;
    onChange(value);
  };
  return {
    arm() {
      clearTimeout(timer);
      setMissing(false);
      timer = setTimeout(() => setMissing(true), timeoutMs);
    },
    noteHandshake() {
      clearTimeout(timer);
      timer = undefined;
      setMissing(false);
    },
    reset() {
      clearTimeout(timer);
      timer = undefined;
      setMissing(false);
    },
  };
}
