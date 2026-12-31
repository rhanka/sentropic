import { HANDSHAKE_TIMEOUT_MS, type InboundHostPort } from '@sentropic/design-system-review-core';
import { createReviewFrameSource, type CommentLayerFrameSource } from '@sentropic/design-system-svelte';

/**
 * Keep the threads in the list when the agent cannot connect and the
 * reader has no frame geometry to place them.
 */
export function createUnattachedSource(release: string, failed: boolean): CommentLayerFrameSource {
  return {
    release,
    // Without geometry, accepted handles stay pending until the real source binds.
    setWatch: (entries) => failed
      ? { accepted: [], dropped: entries.map(({ handle }) => ({ handle, reason: 'unattached-edition' })) }
      : { accepted: entries, dropped: [] },
    subscribeGeometry: () => () => {},
    capture: async () => null,
    cancelCapture: () => {},
    reveal: () => {},
    flush: () => {},
    getPhase: () => failed ? 'closed' : 'idle',
    dispose: () => {},
  };
}

export function connectReviewFrame(frame: HTMLIFrameElement, { releaseId, targetOrigin }: { releaseId: string; targetOrigin: string },
  setSource: (source: CommentLayerFrameSource | null) => void) {
  const frameWindow = frame.contentWindow;
  if (!frameWindow) return;
  const { host, source } = createReviewFrameSource({ frameWindow, targetOrigin, release: releaseId });
  // A legacy block pick requires the reader to have actually entered this
  // frame. A response to arm while focus is still in the shell is unsolicited.
  let legacyArmedNow = false;
  const bound: CommentLayerFrameSource & { legacyArmed: () => boolean } = {
    ...source,
    legacyArmed: () => legacyArmedNow,
    async capture(version) {
      legacyArmedNow = true;
      try {
        const pick = await source.capture(version);
        return frame.isConnected && frame.contentWindow === frameWindow &&
          frame.ownerDocument.activeElement === frame ? pick : null;
      } finally {
        legacyArmedNow = false;
      }
    },
  };
  const timeout = () => {
    host.noteHandshakeFailed();
    setSource(null);
  };
  let timer = setTimeout(() => {
    const hello = host.retryHandshake();
    if (hello) frameWindow.postMessage(hello, targetOrigin);
    timer = setTimeout(timeout, HANDSHAKE_TIMEOUT_MS);
  }, HANDSHAKE_TIMEOUT_MS);
  const receive = (event: MessageEvent) => {
    if (!event.isTrusted || !frame.isConnected || frame.contentWindow !== frameWindow) return;
    const result = host.handleWindowEvent({ source: event.source, origin: event.origin, data: event.data, portCount: event.ports.length });
    if (result.outcome !== 'send-bind') return;
    clearTimeout(timer);
    timer = setTimeout(timeout, HANDSHAKE_TIMEOUT_MS);
    const { port1, port2 } = new MessageChannel();
    const port: InboundHostPort = { postMessage: (data) => port1.postMessage(data), close: () => port1.close(), onmessage: null };
    host.attachPort(port, 1);
    port1.onmessage = (message) => {
      if (!message.isTrusted || message.ports.length || !frame.isConnected || frame.contentWindow !== frameWindow) return;
      const previous = host.getPhase();
      host.setViewport({ width: frame.clientWidth, height: frame.clientHeight });
      port.onmessage?.(message);
      const phase = host.getPhase();
      if (phase === previous) return;
      clearTimeout(timer);
      setSource(phase === 'bound' ? bound : null);
    };
    port1.onmessageerror = () => {
      clearTimeout(timer);
      if (host.getPhase() !== 'closed') setSource(null);
      host.close('message-error');
    };
    frameWindow.postMessage(result.message, targetOrigin, [port2]);
  };
  window.addEventListener('message', receive);
  frameWindow.postMessage(host.beginHandshake(), targetOrigin);
  return () => {
    host.close('session-ended');
    source.dispose();
    clearTimeout(timer);
    window.removeEventListener('message', receive);
  };
}
