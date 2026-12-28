import { HANDSHAKE_TIMEOUT_MS, type InboundHostPort } from '@sentropic/design-system-review-core';
import { createReviewFrameSource, type CommentLayerFrameSource } from '@sentropic/design-system-svelte';

/**
 * Stands for the frame of a page that does not run the comments agent (its own policy blocks it): no thread has a place
 * in the page, so the layer lists all of them as unattached instead of saying that there is none.
 */
export function createUnattachedSource(release: string): CommentLayerFrameSource {
  return {
    release,
    setWatch: (entries) => ({ accepted: [], dropped: entries.map(({ handle }) => ({ handle, reason: 'unattached-edition' })) }),
    subscribeGeometry: () => () => {},
    capture: async () => null,
    cancelCapture: () => {},
    reveal: () => {},
    flush: () => {},
    getPhase: () => 'closed',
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
  const bound: CommentLayerFrameSource = {
    ...source,
    async capture(version) {
      const pick = await source.capture(version);
      return frame.isConnected && frame.contentWindow === frameWindow &&
        frame.ownerDocument.activeElement === frame ? pick : null;
    },
  };
  const timeout = () => host.noteHandshakeFailed();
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
