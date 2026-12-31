import { fields } from '../../../core/src/review/anchor.ts';

export type NavigationFrame = ReturnType<typeof adoptNavigationFrame>;

/**
 * The reader's side of the private channel the injected frame script opens at parse time
 * (server/reader-links.ts) and transfers to the reader. The script keeps the other end in a
 * closure no page script can reach, so a message here is the script's own word: "a" for one
 * trusted activation inside the frame, {u} for one trusted click on an outside link. Nothing
 * the reader window itself does — a click or a key in the header, the panel or a dialog — can
 * produce either. A "probe" is answered by any message handler reply, so a same-document
 * rewrite keeps this channel while a replaced document cannot answer.
 */
export function adoptNavigationFrame(frame: HTMLIFrameElement, targetOrigin: string, releaseId: string,
  port: MessagePort, onProof: () => void, onLink: (url: unknown) => void, onLateAlive?: () => void) {
  const target = frame.contentWindow;
  let closed = false;
  let probing: Promise<boolean> | undefined;
  let finishProbe: ((alive: boolean) => void) | undefined;
  let probeTimedOut = false;
  port.onmessage = (event) => {
    if (!event.isTrusted || closed || event.ports.length || frame.contentWindow !== target || !frame.isConnected) return;
    const data: unknown = event.data;
    if (data === 'p') {
      if (finishProbe) finishProbe(true);
      else if (probeTimedOut) { probeTimedOut = false; onLateAlive?.(); }
      return;
    }
    if (data === 'a') {
      onProof();
      return;
    }
    if (fields(data, ['u'])) onLink(data);
  };
  port.start();
  return {
    targetOrigin,
    releaseId,
    // A same-document rewrite keeps this channel; a replaced document cannot answer.
    // Overlapping probes share the one in-flight answer.
    retained(node: HTMLIFrameElement) {
      if (closed || !target || node !== frame || frame.contentWindow !== target) return Promise.resolve(false);
      if (probing) return probing;
      probing = new Promise<boolean>((resolve) => {
        probeTimedOut = false;
        const timer = setTimeout(() => { probeTimedOut = true; finish(false); }, 100);
        function finish(alive: boolean) {
          clearTimeout(timer);
          probing = undefined;
          finishProbe = undefined;
          resolve(alive);
        }
        finishProbe = finish;
        port.postMessage('probe');
      });
      return probing;
    },
    close() {
      finishProbe?.(false);
      closed = true;
      try { port.postMessage('c'); } catch { /* the script end is already gone */ }
      port.close();
    },
  };
}
