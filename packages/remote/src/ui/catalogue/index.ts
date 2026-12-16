import type { CatalogueRow } from '../../catalogue/read-model.ts';
import type { StopIfIncarnation } from '../session-controls/view.ts';
import { action } from '../session-controls/view.ts';
import { openTerminal } from '../terminal/view.ts';
import { createXterm } from '../terminal/xterm.ts';
import type { MountTerminal } from '../terminal/xterm.ts';
import { connectBrowser, receiveWindow } from './transport.ts';
import type { BrowserTransport, ConnectBrowser } from './transport.ts';
import { catalogueView } from './view.ts';

interface RemoteOptions {
  connect?: ConnectBrowser;
  terminal?: MountTerminal;
  stopIfIncarnation?: StopIfIncarnation;
}

// Load remote.css with the browser entry that mounts this view.
export function mountRemote(root: HTMLElement, options: RemoteOptions = {}) {
  const doc = root.ownerDocument;
  const shell = doc.createElement('div');
  shell.className = 'remote-ui';
  const list = doc.createElement('section');
  list.className = 'remote-catalogue';
  const title = doc.createElement('h1');
  title.textContent = 'Sessions';
  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  const nodes = doc.createElement('div');
  const detail = doc.createElement('div');
  detail.className = 'remote-detail';
  detail.hidden = true;
  const reconnect = action(list, 'Reconnect', switchTenant);
  reconnect.hidden = true;
  list.prepend(title, status);
  list.append(nodes);
  shell.append(list, detail);
  root.replaceChildren(shell);

  let connection: BrowserTransport | undefined;
  let active: ReturnType<typeof openTerminal> | undefined;
  let activeRow: { ch: number; sid: string; opener: HTMLElement | null } | undefined;
  let nextChannel = 2;
  let scope = 0;
  let ready = false;
  let disposed = false;
  const catalogue = catalogueView(nodes, open);

  const send: BrowserTransport['send'] = (record) => {
    if (ready && connection?.send(record)) return true;
    disconnect();
    return false;
  };

  function open(nodeId: string, row: CatalogueRow) {
    if (!ready || !row.operable) return;
    const ch = nextChannel++;
    if (active) closeTerminal();
    activeRow = { ch, sid: row.sid, opener: doc.activeElement as HTMLElement | null };
    detail.hidden = false;
    list.hidden = true;
    active = openTerminal(detail, {
      ch, nodeId, sid: row.sid, title: row.name || 'Unnamed session', send,
      terminal: options.terminal ?? createXterm, stopIfIncarnation: options.stopIfIncarnation,
      close: closeTerminal,
    });
    detail.querySelector('button')?.focus();
    active.start();
  }

  function closeTerminal() {
    const row = activeRow;
    activeRow = undefined;
    active?.dispose();
    active = undefined;
    detail.hidden = true;
    list.hidden = false;
    if (ready && row) send({ t: 'term.close', ch: row.ch, sid: row.sid });
    if (row?.opener?.isConnected) row.opener.focus();
    else title.focus();
  }

  function disconnect() {
    scope++;
    ready = false;
    const previous = connection;
    connection = undefined;
    previous?.close();
    catalogue.clear();
    active?.disconnected();
    status.textContent = 'Connection closed';
    reconnect.hidden = false;
  }

  function retireConnection() {
    const previous = connection;
    const row = ready ? activeRow : undefined;
    ready = false;
    connection = undefined;
    closeTerminal();
    catalogue.clear();
    if (row) previous?.send({ t: 'term.close', ch: row.ch, sid: row.sid });
    previous?.close();
  }

  function switchTenant() {
    if (disposed) return;
    // The caller switches its cookie-backed session before requesting a fresh socket.
    const current = ++scope;
    retireConnection();
    nextChannel = 2;
    reconnect.hidden = true;
    status.textContent = 'Connecting…';
    const credit = receiveWindow(1, send);
    // Browser-like transports deliver lifecycle callbacks after connect returns.
    try {
      connection = (options.connect ?? connectBrowser)({
        open() {
          if (current !== scope || ready) return;
          ready = true;
          status.textContent = 'Waiting for sessions…';
          credit.grant();
        },
        frame(frame, bytes) {
          if (current !== scope || !ready) return;
          if (frame.ch !== 1) {
            active?.receive(frame);
          } else if (frame.t === 'cat.snapshot.part' || frame.t === 'cat.snapshot.end' || frame.t === 'cat.delta') {
            if (!catalogue.receive(frame)) return disconnect();
            if (frame.t !== 'cat.snapshot.part') status.textContent = '';
            credit.consumed(bytes);
          } else {
            disconnect();
          }
        },
        close() { if (current === scope) disconnect(); },
      });
    } catch {
      disconnect();
    }
  }

  title.tabIndex = -1;
  switchTenant();
  return {
    switchTenant,
    dispose() {
      disposed = true;
      scope++;
      retireConnection();
      shell.remove();
    },
  };
}
