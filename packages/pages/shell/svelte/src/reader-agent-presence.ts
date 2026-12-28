/** Bound the initial frame load, a reload or the selection companion's reply. The review
 * host owns the agent handshake, including its retry and port acknowledgement.
 * A failed download or a silent frame still permits whole-page comments.
 */
export const READER_AGENT_HANDSHAKE_TIMEOUT_MS = 4_000;

export interface ReaderAgentPresence {
  /** Wait for the frame to load or for selection once the agent has bound. */
  arm(): void;
  /** The host has ended the handshake without a connection. */
  failed(): void;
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
    failed() {
      clearTimeout(timer);
      timer = undefined;
      setMissing(true);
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
