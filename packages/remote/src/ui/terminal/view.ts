import type { BrowserFrame, ControlState, Opened } from '../../broker/protocol.ts';
import { inputBytes, inputRecords, recordBytes } from '../../broker/flow.ts';
import { receiveWindow } from '../catalogue/transport.ts';
import type { BrowserTransport } from '../catalogue/transport.ts';
import { action, confirmation, controlMessages } from '../session-controls/view.ts';
import type { StopIfIncarnation } from '../session-controls/view.ts';
import type { MountTerminal } from './xterm.ts';

interface Options {
  ch: number;
  nodeId: string;
  sid: string;
  title: string;
  send: BrowserTransport['send'];
  terminal: MountTerminal;
  stopIfIncarnation?: StopIfIncarnation;
  close(): void;
}

const encoder = new TextEncoder();
const maxInput = 4096;

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

export function openTerminal(parent: HTMLElement, options: Options) {
  const { ch, nodeId, sid, send, stopIfIncarnation } = options;
  const doc = parent.ownerDocument;
  const view = doc.createElement('section');
  view.className = 'remote-terminal';
  const heading = doc.createElement('h2');
  heading.textContent = options.title;
  const header = doc.createElement('header');
  header.append(heading);
  action(header, 'Close terminal', options.close);
  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  status.textContent = 'Opening terminal…';
  const delivery = doc.createElement('p');
  delivery.setAttribute('role', 'status');
  const outputStatus = doc.createElement('p');
  outputStatus.setAttribute('role', 'status');
  const host = doc.createElement('div');
  host.className = 'remote-screen';
  host.setAttribute('role', 'region');
  host.setAttribute('aria-label', 'Terminal output');
  const controls = doc.createElement('div');
  controls.className = 'remote-actions';
  const keys = doc.createElement('div');
  keys.className = 'remote-actions';
  keys.setAttribute('role', 'group');
  keys.setAttribute('aria-label', 'Terminal keys');
  view.append(header, status, delivery, outputStatus, host, controls, keys);
  parent.append(view);

  let opened: Opened | undefined;
  let mapped = false;
  let epoch: number | undefined;
  let syncing = false;
  let waiting = false;
  let ended = false;
  let disposed = false;
  let uncertain = false;
  let paste: Uint8Array | undefined;
  let stopRequest: AbortController | undefined;
  let inSeq = 0;
  let ackThrough = 0;
  const pending = new Map<number, number>();
  let pendingBytes = 0;
  const credit = receiveWindow(ch, send);

  function address() {
    return opened && { ch, sid, generation: opened.generation, incarnation: opened.incarnation };
  }

  function canType() {
    return mapped && epoch !== undefined && !waiting && !syncing && !uncertain && !ended && !disposed;
  }

  function refresh() {
    take.disabled = !mapped || epoch !== undefined || waiting || syncing || ended;
    release.disabled = epoch === undefined || waiting || ended;
    stop.disabled = !stopIfIncarnation || !canType() || !!stopRequest;
    const enabled = canType();
    surface.setInputEnabled(enabled);
    for (const key of keyButtons) key.disabled = !enabled;
    if (!enabled) clearConfirmations();
  }

  function clearConfirmations() {
    paste = undefined;
    pastePrompt.hide();
    stopPrompt.hide();
  }

  function sendInput(bytes: Uint8Array, origin: 'user' | 'terminal-reply') {
    const target = address();
    if (!target || !canType() || epoch === undefined || !bytes.length || bytes.length > maxInput) return;
    // Never keep the bytes of submitted input for a retry. These counters only bound in-flight input.
    if (pending.size >= inputRecords || pendingBytes + bytes.length > inputBytes) {
      if (origin === 'user') delivery.textContent = 'Input buffer full. Wait for the terminal to catch up.';
      return;
    }
    if (origin === 'terminal-reply' && pending.size) return;
    const next = inSeq + 1;
    if (send({ ...target, t: 'term.in', epoch, inSeq: next, ackThrough, origin, dataB64: encode(bytes) }) && !disposed) {
      inSeq = next;
      pending.set(next, bytes.length);
      pendingBytes += bytes.length;
    }
  }

  function key(data: string) { sendInput(encoder.encode(data), 'user'); }
  function stagePaste(data: string) {
    if (!canType() || !data) return;
    paste = undefined;
    stopPrompt.hide();
    pastePrompt.hide();
    const bytes = encoder.encode(data);
    if (bytes.length > maxInput || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(data)) {
      delivery.textContent = 'Paste blocked. Use up to 4 KiB of text without terminal control characters.';
      return;
    }
    paste = bytes;
    pastePrompt.show('Send ' + bytes.length + ' bytes from the clipboard to this terminal? Line breaks may run commands.');
  }

  const take = action(controls, 'Take control', () => {
    const target = address();
    if (!target || take.disabled) return;
    waiting = true;
    status.textContent = 'Requesting control…';
    refresh();
    send({ ...target, t: 'term.ctl', action: 'acquire' });
  });
  const release = action(controls, 'Release control', releaseControl);
  function releaseControl() {
    const target = address();
    if (!target || epoch === undefined || waiting) return;
    waiting = true;
    status.textContent = 'Releasing control…';
    refresh();
    send({ ...target, t: 'term.ctl', action: 'release', epoch });
  }

  const stop = action(controls, 'Stop session', () => {
    if (stop.disabled) return;
    paste = undefined;
    pastePrompt.hide();
    stopPrompt.show('Stop this running session? Any work still running in it will end.');
  });
  const keyButtons = [
    ['Esc', '\x1b'], ['Tab', '\t'], ['Ctrl+C', '\x03'], ['↑', '\x1b[A'],
    ['↓', '\x1b[B'], ['←', '\x1b[D'], ['→', '\x1b[C'], ['Enter', '\r'],
  ].map(([label, data]) => action(keys, label, () => { key(data); surface.focus(); }));

  const pastePrompt = confirmation(view, 'Send paste', 'Cancel paste', () => {
    const bytes = paste;
    paste = undefined;
    if (bytes) sendInput(bytes, 'user');
    surface.focus();
  }, () => { paste = undefined; surface.focus(); });
  const stopPrompt = confirmation(view, 'Confirm stop', 'Keep running', () => { void confirmStop(); });

  async function confirmStop() {
    const target = address();
    if (!target || !stopIfIncarnation || stop.disabled) return;
    const request = new AbortController();
    stopRequest = request;
    refresh();
    try {
      const result = await stopIfIncarnation({ ...target, nodeId }, request.signal);
      if (request.signal.aborted) return;
      delivery.textContent = {
        stopped: 'Session stopped',
        stale: 'Session changed before it could be stopped',
        refused: 'Stop request refused',
      }[result];
    } catch {
      if (!request.signal.aborted) delivery.textContent = 'Stop request failed';
    } finally {
      if (stopRequest === request) stopRequest = undefined;
      if (!disposed) refresh();
    }
  }

  const surface = options.terminal(host, { key, paste: stagePaste });
  refresh();

  function clearPending() {
    if (pending.size) markUncertain();
    pending.clear();
    pendingBytes = 0;
  }

  function markUncertain() {
    uncertain = true;
    delivery.textContent = 'Input may have been delivered.';
  }

  function control(frame: ControlState) {
    if (!opened || frame.sid !== sid || frame.incarnation !== opened.incarnation || frame.generation !== opened.generation) return;
    if (frame.state === 'granted') {
      if (!waiting || epoch !== undefined) return;
      clearPending();
      uncertain = false;
      delivery.textContent = '';
      inSeq = ackThrough = 0;
      epoch = frame.epoch;
    } else if (frame.epoch !== undefined) {
      if (epoch !== frame.epoch) return;
      clearPending();
      epoch = undefined;
      syncing = false;
      stopRequest?.abort();
    } else if (!waiting || epoch !== undefined) {
      return;
    }
    waiting = false;
    status.textContent = controlMessages[frame.state];
    refresh();
    if (frame.state === 'granted') surface.focus();
  }

  function finish(message: string) {
    ended = true;
    clearPending();
    status.textContent = message;
    stopRequest?.abort();
    refresh();
  }

  return {
    start() {
      send({ t: 'term.open', ch, nodeId, sid, mode: 'observe', afterSeq: null, receivedSegBytes: 0,
        cols: surface.cols, rows: surface.rows });
    },
    receive(frame: BrowserFrame) {
      if (frame.ch !== ch || disposed || ended) return;
      switch (frame.t) {
        case 'term.opened': {
          if (frame.sid !== sid || (opened && (frame.incarnation !== opened.incarnation ||
            frame.generation !== opened.generation))) return;
          const firstOpen = !opened;
          if (!firstOpen && mapped) {
            syncing = epoch !== undefined;
            if (syncing) status.textContent = 'Checking input delivery…';
            if (epoch === undefined) waiting = false;
          }
          opened = frame;
          mapped = true;
          if (frame.gap) outputStatus.textContent = 'Some earlier output is unavailable.';
          if (epoch === undefined && !waiting) status.textContent = 'Viewing only';
          refresh();
          if (firstOpen) credit.grant();
          return;
        }
        case 'term.out': {
          if (!opened || !mapped || frame.sid !== sid || frame.incarnation !== opened.incarnation ||
              typeof frame.dataB64 !== 'string' || frame.dataB64.length > 4 * Math.ceil(recordBytes / 3)) return;
          let data: string;
          try { data = atob(frame.dataB64); } catch { return; }
          const bytes = Uint8Array.from(data, (char) => char.charCodeAt(0));
          const lease = epoch;
          const reply = canType() && frame.firstSeq > opened.latestSeq ? (value: string) => {
            if (lease === epoch) sendInput(encoder.encode(value), 'terminal-reply');
          } : undefined;
          surface.write(bytes, reply, () => {
            if (!disposed && !ended) credit.consumed(bytes.length);
          });
          return;
        }
        case 'term.ctl.state':
          control(frame);
          return;
        case 'term.in.ack': {
          const size = pending.get(frame.inSeq);
          if (size === undefined) return;
          pending.delete(frame.inSeq);
          pendingBytes -= size;
          if (frame.inSeq === ackThrough + 1) ackThrough = frame.inSeq;
          if (frame.result === 'uncertain') markUncertain();
          if (frame.result === 'refused') {
            if (!uncertain) delivery.textContent = 'Input refused. Take control again to continue.';
            releaseControl();
          }
          refresh();
          return;
        }
        case 'term.in.synced':
          if (frame.sid !== sid || frame.epoch !== epoch || !syncing) return;
          clearPending();
          if (frame.evicted) markUncertain();
          inSeq = ackThrough = frame.syncedThroughInSeq;
          syncing = false;
          status.textContent = controlMessages.granted;
          refresh();
          return;
        case 'term.gap':
          mapped = false;
          outputStatus.textContent = 'Some terminal output was lost.';
          surface.reset();
          refresh();
          return;
        case 'term.exit':
          if (frame.sid === sid) finish('Session ended');
          return;
        case 'err':
          finish('Terminal unavailable');
      }
    },
    disconnected() { finish('Connection closed'); },
    dispose() {
      disposed = true;
      clearConfirmations();
      stopRequest?.abort();
      surface.dispose();
      view.remove();
    },
  };
}
