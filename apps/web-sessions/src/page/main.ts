import type { SendRequest, SessionEvent } from '../../../../packages/llm-mesh/src/sessions/index.js';
import { browser, type MessageSender } from '../browser.js';
import { siteByHost, sitePattern } from '../sites/addresses.js';
import { teachingPath } from '../sites/presets.js';
import { matchesRecipePath, noticeReason, parseRecipe } from '../sites/recipe.js';
import { mdOf } from './markdown.js';
import { readPage, readTurns } from './reader.js';
import { stopInPage, visibleControls } from './stop.js';
import { showStopStrip, type StripLabels } from './strip.js';
import { teachPage, type TeachLabels } from './teach.js';
import { matchesChatGPTText, sendInPage } from './typing.js';
import { watchSession } from './watcher.js';

interface PageBinding {
  sessionId: string; address: string; recipe: string; firstQuestion?: string; firstQuestionKey?: string; taught?: boolean;
}
export type PageCommand = { type: 'web-sessions:page' } & (
  | { action: 'ping' }
  | { action: 'cancel'; operation?: 'send' | 'follow'; watchId?: string }
  | { action: 'teach'; address: string; requestId: string; expiresAt: number; labels: TeachLabels }
  | ({ binding: PageBinding } & (
    | { action: 'identify' | 'read'; before?: string }
    | { action: 'send'; request: SendRequest; labels?: StripLabels }
    | { action: 'follow'; cursor: string; watchId?: string; labels?: StripLabels }
    | { action: 'verify-completion'; watchId: string }
    | { action: 'stop' }
  ))
);

interface PageRuntime {
  id: string;
  sendMessage(message: object): Promise<{ allowed?: boolean }>;
  onMessage: { addListener(listener: (message: unknown, sender: MessageSender, reply: (result: unknown) => void) => true | undefined): void };
}

function allowedProvider(address: string) {
  if (!sitePattern(address)) return;
  return siteByHost[new URL(address).hostname as keyof typeof siteByHost];
}

const normalizeTrace = (text: string) => text.replace(/\s+/g, ' ').trim();

export async function installSessionPage(document: Document, runtime: PageRuntime, providerOf = allowedProvider) {
  if (!(await runtime.sendMessage({ type: 'web-sessions:page-ready' })).allowed) return false;
  let sendAbort = new AbortController();
  let watchAbort = new AbortController();
  let teachAbort = new AbortController();
  let activeWatch: { sessionId: string; id?: string; watcher: ReturnType<typeof watchSession> } | undefined;
  let strip: { kind: 'send' | 'follow'; clear: () => void } | undefined;
  const questionKeys = new WeakMap<Element, { native: string; key: string }>();

  function clearStrip(kind?: 'send' | 'follow') {
    if (!kind || strip?.kind === kind) strip?.clear();
  }

  function showStrip(kind: 'send' | 'follow', labels: StripLabels, stop: () => void) {
    clearStrip();
    const remove = showStopStrip(document, labels, stop);
    const clear = () => { remove(); if (strip?.clear === clear) strip = undefined; };
    strip = { kind, clear };
    return clear;
  }

  function cancel(operation?: 'send' | 'follow') {
    if (operation !== 'follow') {
      sendAbort.abort();
      sendAbort = new AbortController();
    }
    if (operation !== 'send') {
      watchAbort.abort();
      activeWatch?.watcher.close();
      activeWatch = undefined;
    }
    if (!operation) teachAbort.abort();
    clearStrip(operation);
  }

  async function run(command: PageCommand) {
    if (command.action === 'ping') { activeWatch?.watcher.refresh(); return { ok: true }; }
    if (command.action === 'cancel') {
      if (command.watchId && command.watchId !== activeWatch?.id) return { ok: true };
      cancel(command.operation);
      return { ok: true };
    }
    if (command.action === 'teach') {
      const { address, requestId, expiresAt, labels } = command;
      const provider = providerOf(address);
      const bound = () => Date.now() < expiresAt && document.URL === address
        && !!provider && !!teachingPath(provider, new URL(address).pathname);
      if (!bound()) return { reason: 'wrong_session' };
      teachAbort.abort();
      teachAbort = new AbortController();
      void teachPage(document, labels, bound, teachAbort.signal).then((selectors) =>
        runtime.sendMessage({ type: 'web-sessions:teach-result', address, requestId, selectors }),
      ).catch(() => {});
      return { ok: true };
    }
    if (!('binding' in command)) return;
    const { sessionId, address, firstQuestion, firstQuestionKey, taught } = command.binding;
    const recipe = parseRecipe(command.binding.recipe, document);
    const markers = recipe.selectors;
    const chatgpt = recipe.provider === 'chatgpt-web';
    const addressless = !recipe.path.includes('<id>');
    const firstUser = () => {
      const first = visibleControls(document, `${markers.user},${markers.assistant}`)[0];
      if (!first?.matches(markers.user) || first.matches(markers.assistant)) return;
      const native = first.getAttribute('data-message-id') || first.id;
      let identity = questionKeys.get(first);
      if (!identity || identity.native !== native) {
        identity = { native, key: crypto.randomUUID() };
        questionKeys.set(first, identity);
      }
      return { firstQuestion: mdOf(first), firstQuestionKey: identity.key };
    };
    const bindingIssue = () => {
      if (document.URL !== address || providerOf(address) !== recipe.provider
        || (!(taught && addressless && recipe.provider === 'copilot-web')
          && !matchesRecipePath(recipe, new URL(address).pathname))) return 'wrong_session';
      if (!addressless || command.action === 'identify') return;
      const current = firstUser();
      if (!current || current.firstQuestion !== firstQuestion) return 'wrong_session';
      if (current.firstQuestionKey !== firstQuestionKey) return 'first_question_bound';
    };
    const bound = () => bindingIssue() === undefined;
    const checkNotice = () => noticeReason(recipe, markers.notice
      ? visibleControls(document, markers.notice).map((notice) => notice.textContent ?? '') : [],
    chatgpt || recipe.provider === 'gemini-web');
    const issue = bindingIssue();
    if (issue) return { reason: issue };
    if (command.action === 'stop') {
      cancel('send');
      return stopInPage(document, markers.stop, bound);
    }
    const notice = checkNotice();
    if (notice) return { reason: notice };
    if (command.action === 'identify') return addressless ? firstUser() ?? {} : {};
    if (command.action === 'verify-completion') return {
      unchanged: activeWatch?.sessionId === sessionId && activeWatch.id === command.watchId && activeWatch.watcher.unchanged(),
    };

    if (command.action === 'read') {
      const page = readPage(document, markers, command.before);
      return page.turns.length || command.before !== undefined ? page : { reason: 'site_changed' };
    }
    if (command.action === 'send') {
      const { request } = command;
      if (request.text.length > recipe.maxChars) return { inputId: request.inputId, disposition: 'refused', reason: 'too_long' };
      const compare = chatgpt ? matchesChatGPTText : undefined;
      const expected = normalizeTrace(request.text);
      const questions = () => readTurns(document, markers).filter((turn) => turn.role === 'user'
        && (normalizeTrace(turn.text) === expected || compare?.(turn.text, request.text)));
      const existing = questions().length;
      const signal = sendAbort.signal;
      const clear = command.labels && showStrip('send', command.labels, () => {
        cancel('send');
        void stopInPage(document, markers.stop, bound).catch(() => {});
      });
      const delivery = await sendInPage({ document, composer: markers.composer, send: markers.send, request, signal, compare,
        check: () => bindingIssue() ?? checkNotice() ?? (visibleControls(document, markers.stop).length ? 'busy' : undefined),
        pressing: async () => (await runtime.sendMessage({ type: 'web-sessions:pressing', sessionId, address,
          inputId: request.inputId })).allowed === true,
        seen: () => {
          if (!bound() || checkNotice()) return;
          const turns = questions();
          if (turns.length > existing) return { turnKey: turns.at(-1)?.key };
        },
      });
      if (clear && delivery.disposition === 'applied') setTimeout(clear, 2_000);
      else clear?.();
      return delivery;
    }
    if (command.action !== 'follow') return;
    const { watchId } = command;
    if (watchId && activeWatch?.id === watchId) return { ok: true };
    watchAbort.abort();
    activeWatch?.watcher.close();
    watchAbort = new AbortController();
    const watch = watchAbort;
    if (command.labels) showStrip('follow', command.labels, () => {
      watch.abort();
      void stopInPage(document, markers.stop, bound).catch(() => {});
    });
    let pending: { event: SessionEvent; observed?: string } | undefined;
    let sending = false;
    function transmit() {
      if (sending || !pending || (watch.signal.aborted && pending.event.type !== 'refused')) return;
      sending = true;
      const update = pending;
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise<undefined>(resolve => { timer = setTimeout(resolve, 1_000); });
      const reply = Promise.resolve().then(() => runtime.sendMessage({ type: 'web-sessions:session-event', sessionId, address,
        watchId, ...update }));
      void Promise.race([reply, timeout]).then(reply => {
        if (reply?.allowed && update === pending) pending = undefined;
        if (reply?.allowed === false) {
          pending = undefined;
          if (watch === watchAbort) cancel('follow');
        }
      }, () => {}).finally(() => {
        clearTimeout(timer);
        sending = false;
        if (pending) setTimeout(transmit, pending === update ? 500 : 0);
      });
    }
    const watcher = watchSession({ document, markers, cursor: command.cursor, quietMs: recipe.quietMs, bound, requireFinal: chatgpt,
      check: checkNotice, signal: watch.signal, emit: (event, answer) => {
        if (event.type === 'done') {
          event.data.metadata = { ...event.data.metadata, watchId: command.watchId };
          clearStrip('follow');
        }
        if (event.type === 'refused') clearStrip('follow');
        if ((event.type === 'content_delta' || event.type === 'content_replace') && answer) {
          event = { type: 'content_replace', data: { turnKey: answer.key, text: answer.text } };
        }
        pending = { event, observed: event.type === 'done' ? answer?.text : undefined };
        transmit();
      },
    });
    activeWatch = { sessionId, id: command.watchId, watcher };
    return { ok: true };
  }

  runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== runtime.id || sender.tab || typeof message !== 'object' || message === null
      || !('type' in message) || message.type !== 'web-sessions:page') return;
    void run(message as PageCommand).then(reply, () => reply({ reason: 'site_changed' }));
    return true;
  });
  browser?.storage?.onChanged.addListener((changes, area) => { if (area === 'local' && 'p0' in changes) cancel(); });
  return true;
}

const installation = Symbol.for('web-sessions.page-installed');
const world = globalThis as typeof globalThis & { [installation]?: boolean };
if (browser?.runtime && window.top === window && !world[installation]) {
  world[installation] = true;
  const reset = () => { delete world[installation]; };
  void installSessionPage(document, browser.runtime as unknown as PageRuntime).then((allowed) => {
    if (!allowed) reset();
  }, reset);
}
