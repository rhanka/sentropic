import type { SessionEvent, SessionPage, SessionRecord } from '../../../../packages/llm-mesh/src/sessions/contract.js';
import { browser, type RuntimePort } from '../browser.js';
import { sitePattern } from '../sites/addresses.js';
import { pageInAnswer } from '../viewer/viewer.js';
import type { RelinkPreview } from '../worker/sessions.js';
import { activeTabId, button, call, element, reasonText } from './client.js';
import { confirmAction } from './confirm.js';
import { forwardButton } from './forward.js';
import { followPort } from './protocol.js';
import { sendPanel } from './send.js';
import { text } from './text.js';

export function sessionPanel(root: HTMLElement, bar: HTMLElement, openPage: (html: string) => void) {
  const words = text.p1;
  const status = element('p');
  status.setAttribute('role', 'status');
  const detail = element('div');
  let selected: SessionRecord | undefined;
  let connection: RuntimePort | undefined;
  let stopping = false;
  let stopVersion = 0;
  let checkBinding: (() => void) | undefined;
  browser.tabs.onUpdated?.addListener((_id, change, tab) => {
    if (change.status === 'complete' && selected && sitePattern(tab.url) === sitePattern(selected.address)) checkBinding?.();
  });
  function disconnect() {
    const port = connection;
    connection = undefined;
    port?.disconnect();
  }
  async function stopSession(all: boolean) {
    const id = selected?.id;
    if (stopping || (!all && !id)) return;
    stopVersion++;
    stopping = stop.disabled = stopAll.disabled = true;
    disconnect();
    status.textContent = '';
    try {
      const result = await call<string>(all ? { action: 'stop-all' } : { action: 'stop', id: id! });
      if (all || selected?.id === id) {
        status.textContent = result === 'stopped' ? words.stopped : result === 'nothing_running' ? words.idle : words.stopUncertain;
      }
    } catch (error) { status.textContent = reasonText(error); }
    finally { stopping = stopAll.disabled = false; stop.disabled = !selected; }
  }
  const stop = button(words.stop, () => { void stopSession(false); });
  const stopAll = button(words.stopAll, () => { void stopSession(true); });
  stop.disabled = true;
  bar.className = 'stop-bar';
  bar.append(stop, stopAll, status);
  root.append(detail);

  return (record?: SessionRecord) => {
    disconnect();
    checkBinding = undefined;
    selected = record;
    stop.disabled = !record || stopping;
    status.textContent = '';
    detail.replaceChildren();
    if (!record) return;
    const id = record.id;
    const view = element('div');
    const history = element('div');
    const stream = element('pre');
    stream.hidden = true;
    let page: SessionPage | undefined;
    let loading = false;
    const current = () => detail.contains(view);
    const report = (error: unknown) => {
      if (!current()) return;
      status.textContent = reasonText(error);
      if ((error instanceof Error ? error.message : error) === 'first_question_bound') rebind.hidden = false;
    };
    const rebind = button(words.rebind, () => {
      rebind.disabled = true;
      void activeTabId().then(tabId => call<RelinkPreview>({ action: 'preview-relink', id, tabId })).then(approval => {
        if (!current()) return;
        if ('reason' in approval) { confirmAction(reasonText(approval.reason)); return; }
        const summary = element('div');
        const answers = element('div');
        answers.className = 'relink-answers';
        const saved = element('div');
        saved.append(element('strong', words.savedAnswer), element('pre', approval.savedAnswer));
        const open = element('div');
        open.append(element('strong', words.tabAnswer), element('pre', approval.tabAnswer));
        answers.append(saved, open);
        summary.append(element('p', words.relinkQuestion(approval.name)), answers);
        confirmAction(summary, () => {
          if (!current()) return;
          rebind.disabled = true;
          void call({ action: 'rebind', id, approval }).then(() => {
            rebind.hidden = true;
            if (current()) status.textContent = '';
          }).catch(report).finally(() => { rebind.disabled = false; });
        });
      }).catch(report).finally(() => { rebind.disabled = false; });
    });
    rebind.hidden = true;
    function render(next: SessionPage) {
      if (!current()) return;
      page = next;
      const turns = next.turns.map(turn => {
        const item = element('article');
        item.append(element('strong', turn.role === 'user' ? words.question : words.answer), element('pre', turn.text));
        if (turn.role === 'assistant' && turn.text) item.append(forwardButton(record!, turn.text, message => {
          if (current()) status.textContent = message;
        }));
        const html = turn.role === 'assistant' ? pageInAnswer(turn.text) : undefined;
        if (html) item.append(button(words.viewPage, () => openPage(html)));
        return item;
      });
      history.replaceChildren(...(next.partial ? [element('p', words.partial)] : []), ...turns);
    }
    function follow(cursor: string) {
      if (!current() || stopping) return;
      if (!cursor) { report('first_question'); return; }
      disconnect();
      const port = browser.runtime.connect({ name: followPort });
      connection = port;
      stream.textContent = '';
      stream.hidden = true;
      status.textContent = words.following;
      let completion: Extract<SessionEvent, { type: 'done' }> | undefined;
      const version = stopVersion;
      port.onMessage.addListener(message => {
        if (connection !== port) return;
        const event = message as SessionEvent;
        if (event.type === 'content_delta' || event.type === 'content_replace') {
          stream.textContent = event.type === 'content_delta' ? (stream.textContent ?? '') + event.data.delta : event.data.text;
          stream.hidden = false;
        }
        if (event.type === 'refused') { disconnect(); report('detail' in event.data ? event.data.detail : event.data.reason); }
        if (event.type === 'done') completion = event;
      });
      port.onDisconnect.addListener(() => {
        if (connection !== port) return;
        connection = undefined;
        if (!completion) { status.textContent = words.doubtful; return; }
        const metadata = completion.data.metadata;
        void call<SessionPage | undefined>({ action: 'cached', id }).then(saved => {
          if (!current() || connection || version !== stopVersion) return;
          const matched = saved?.cursor === cursor && saved.turns.some(turn => turn.key === metadata?.turnKey
            && turn.state === metadata.state && turn.text === stream.textContent);
          if (matched && saved) { render(saved); stream.hidden = true; }
          status.textContent = matched && metadata?.state === 'complete' ? words.finished : words.doubtful;
        }).catch(error => { if (current() && !connection && version === stopVersion) report(error); });
      });
      port.postMessage({ id, cursor });
    }
    async function read(action: 'read' | 'resume', watch = false) {
      if (loading || stopping) return;
      const version = stopVersion;
      loading = true;
      disconnect();
      stream.hidden = true;
      status.textContent = '';
      try {
        const next = await call<SessionPage>({ action, id });
        if (!current() || version !== stopVersion) return;
        render(next);
        if (watch) follow(next.cursor);
      } catch (error) { if (version === stopVersion) report(error); }
      finally { loading = false; }
    }
    view.append(button(words.read, () => { void read('read'); }), button(words.resume, () => { void read('resume', true); }),
      button(words.follow, () => { if (!loading) void read('read', true); }),
      rebind, sendPanel(id, follow, record.provider === 'chatgpt-web' ? 200_000 : 30_000,
        () => report('first_question_bound'), () => stopVersion), history, stream);
    detail.append(view);
    void call<SessionPage | undefined>({ action: 'cached', id }).then(saved => { if (saved && !page) render(saved); }, report);
    checkBinding = () => {
      void call<boolean>({ action: 'binding-lost', id }).then(lost => {
        if (lost && !rebind.disabled) report('first_question_bound');
      }, () => {});
    };
    checkBinding();
  };
}
