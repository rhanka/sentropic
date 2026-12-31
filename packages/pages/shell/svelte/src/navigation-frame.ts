import { fields } from '../../../core/src/review/anchor.ts';

export type NavigationFrame = ReturnType<typeof connectNavigationFrame>;

/**
 * The reader's side of the private port the injected frame script proof travels on
 * (server/reader-links.ts). A fresh port and nonce are issued to the exact mounted
 * window and origin of one frame document; the frame document that spends a serial
 * of the nonce is the only sender the reader hears on it. Each serial is forwarded
 * once, in order. Nothing the reader window itself does — a click or a key in the
 * header, the panel or a dialog — can produce one.
 */
export function connectNavigationFrame(frame: HTMLIFrameElement, targetOrigin: string, releaseId: string,
  onProof: (counter: number) => void) {
  const target = frame.contentWindow;
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const nonce = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  const { port1, port2 } = new MessageChannel();
  let closed = false, last = 0, counter = 0;
  let probe: { serial: number; finish: (alive: boolean) => void } | undefined;
  port1.onmessage = (event) => {
    if (!event.isTrusted || closed || event.ports.length || frame.contentWindow !== target || !frame.isConnected) return;
    const data: unknown = event.data;
    if (fields(data, ['type', 'serial']) && data.type === 'alive' && probe && data.serial === probe.serial) {
      probe.finish(true);
      return;
    }
    if (!fields(data, ['type', 'proof']) || data.type !== 'pages.navigation.activate.v1' || typeof data.proof !== 'string') return;
    const prefix = `${nonce}.`;
    if (!data.proof.startsWith(prefix)) return;
    const serial = Number(data.proof.slice(prefix.length));
    if (!Number.isSafeInteger(serial) || serial <= last || String(serial) !== data.proof.slice(prefix.length)) return;
    last = serial;
    onProof(serial);
  };
  target?.postMessage('pages.navigation.v1', targetOrigin, [port2]);
  port1.postMessage({ type: 'pages.navigation.challenge.v1', nonce });
  return {
    nonce,
    targetOrigin,
    releaseId,
    // A same-document rewrite keeps this port; a replaced document cannot answer.
    retained(node: HTMLIFrameElement) {
      if (closed || !target || node !== frame || frame.contentWindow !== target) return Promise.resolve(false);
      probe?.finish(false);
      return new Promise<boolean>((resolve) => {
        const serial = ++counter;
        const timer = setTimeout(() => finish(false), 100);
        function finish(alive: boolean) {
          clearTimeout(timer);
          probe = undefined;
          resolve(alive);
        }
        probe = { serial, finish };
        port1.postMessage({ type: 'probe', serial });
      });
    },
    close() {
      probe?.finish(false);
      closed = true;
      port1.postMessage({ type: 'pages.navigation.close.v1' });
      port1.close();
    },
  };
}
