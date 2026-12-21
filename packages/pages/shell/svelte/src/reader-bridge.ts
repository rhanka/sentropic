import type { PagesApiPort, ReaderActivation } from '../../../core/src/ports/pages.ts';

type ReaderMessage = { type: 'reader-nonce'; nonce: string }
  | { type: 'reader-active' }
  | { type: 'reader-failed'; code: 'activation_failed' };

function readMessage(value: unknown): ReaderMessage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const message = value as Record<string, unknown>;
  const keys = Object.keys(message).length;
  switch (message.type) {
    case 'reader-nonce':
      if (keys === 2 && typeof message.nonce === 'string' && /^[A-Za-z0-9_-]{43}$/.test(message.nonce)) {
        return { type: message.type, nonce: message.nonce };
      }
      return;
    case 'reader-active':
      if (keys === 1) return { type: message.type };
      return;
    case 'reader-failed':
      if (keys === 2 && message.code === 'activation_failed') return { type: message.type, code: message.code };
  }
}

export function controlReaderBridge(
  bridge: () => HTMLIFrameElement | undefined,
  state: Omit<ReaderActivation, 'nonce'>,
  api: Pick<PagesApiPort, 'activateReader'>,
  active: () => void,
  failed: () => void,
): (event: MessageEvent) => Promise<void> {
  let currentSource: Window | undefined;
  let phase: 'nonce' | 'activating' | 'ack' = 'nonce';
  let lastActivation = -Infinity;
  return async (event) => {
    const source = bridge()?.contentWindow;
    if (!source || event.source !== source || event.origin !== state.targetOrigin) return;
    const message = readMessage(event.data);
    if (!message) return;
    if (source !== currentSource) {
      currentSource = source;
      phase = 'nonce';
    }
    if (message.type !== 'reader-nonce') {
      if (phase !== 'ack') return;
      phase = 'nonce';
      if (message.type === 'reader-active') active();
      else failed();
      return;
    }
    const now = performance.now();
    if (phase !== 'nonce' || now - lastActivation < 30_000) return;
    phase = 'activating';
    lastActivation = now;
    try {
      const ticket = await api.activateReader({ ...state, nonce: message.nonce });
      if (bridge()?.contentWindow !== source) return;
      if (ticket.targetOrigin !== state.targetOrigin) throw new Error('Reader origin mismatch');
      phase = 'ack';
      source.postMessage({ type: 'reader-ticket', flowId: ticket.flowId, ticketId: ticket.ticketId }, state.targetOrigin);
    } catch {
      if (bridge()?.contentWindow !== source) return;
      phase = 'nonce';
      failed();
    }
  };
}
