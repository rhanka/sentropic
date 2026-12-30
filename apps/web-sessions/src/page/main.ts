import type { SendRequest } from '../../../../packages/llm-mesh/src/sessions/index.js';
import { browser, type MessageSender } from '../browser.js';
import { siteByHost, sitePattern } from '../sites/addresses.js';
import { matchesRecipePath, noticeReason, parseRecipe } from '../sites/recipe.js';
import { mdOf } from './markdown.js';
import { readPage, readTurns } from './reader.js';
import { stopInPage, visibleControls } from './stop.js';
import { showStopStrip, type StripLabels } from './strip.js';
import { teachPage, type TeachLabels } from './teach.js';
import { sendInPage } from './typing.js';
import { watchSession } from './watcher.js';

interface PageBinding { sessionId: string; address: string; recipe: string; firstQuestion?: string; taught?: boolean }
export type PageCommand = { type: 'web-sessions:page' } & (
  | { action: 'ping' | 'cancel' }
  | { action: 'teach'; address: string; requestId: string; expiresAt: number; labels: TeachLabels }
  | ({ binding: PageBinding } & (
    | { action: 'identify' | 'read'; before?: string }
    | { action: 'send'; request: SendRequest }
    | { action: 'follow'; cursor: string; watchId?: string; labels?: StripLabels }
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

export async function installSessionPage(document: Document, runtime: PageRuntime, providerOf = allowedProvider) {
  if (!(await runtime.sendMessage({ type: 'web-sessions:page-ready' })).allowed) return false;
  let sendAbort = new AbortController();
  let watchAbort = new AbortController();
  let teachAbort = new AbortController();
  let refresh: (() => void) | undefined;
  let clearStrip: (() => void) | undefined;

  async function run(command: PageCommand) {
    if (command.action === 'ping') { refresh?.(); return { ok: true }; }
    if (command.action === 'cancel') {
      sendAbort.abort();
      watchAbort.abort();
      teachAbort.abort();
      sendAbort = new AbortController();
      clearStrip?.();
      return { ok: true };
    }
    if (command.action === 'teach') {
      const { address, requestId, expiresAt, labels } = command;
      const bound = () => Date.now() < expiresAt && document.URL === address && providerOf(address) === 'copilot-web';
      if (!bound()) return { reason: 'wrong_session' };
      teachAbort.abort();
      teachAbort = new AbortController();
      void teachPage(document, labels, bound, teachAbort.signal).then((selectors) =>
        runtime.sendMessage({ type: 'web-sessions:teach-result', address, requestId, selectors }),
      ).catch(() => {});
      return { ok: true };
    }
    if (!('binding' in command)) return;
    const { sessionId, address, firstQuestion, taught } = command.binding;
    const recipe = parseRecipe(command.binding.recipe, document);
    const markers = recipe.selectors;
    const firstUser = () => {
      const first = visibleControls(document, `${markers.user},${markers.assistant}`)[0];
      return first?.matches(markers.user) && !first.matches(markers.assistant) ? mdOf(first) || undefined : undefined;
    };
    const bound = () => document.URL === address && providerOf(address) === recipe.provider
      && (taught || matchesRecipePath(recipe, new URL(address).pathname))
      && (firstQuestion === undefined ? (!taught && recipe.path.includes('<id>')) || command.action === 'identify'
        : firstUser() === firstQuestion);
    const checkNotice = () => noticeReason(recipe, markers.notice
      ? visibleControls(document, markers.notice).map((notice) => notice.textContent ?? '') : []);
    if (!bound()) return { reason: 'wrong_session' };
    if (command.action === 'stop') return stopInPage(document, markers.stop, bound);
    const notice = checkNotice();
    if (notice) return { reason: notice };
    if (command.action === 'identify') return { firstQuestion: firstUser() };

    if (command.action === 'read') {
      const page = readPage(document, markers, command.before);
      return page.turns.length || command.before !== undefined ? page : { reason: 'site_changed' };
    }
    if (command.action === 'send') {
      const { request } = command;
      if (request.text.length > recipe.maxChars) return { inputId: request.inputId, disposition: 'refused', reason: 'too_long' };
      const questions = () => readTurns(document, markers).filter((turn) => turn.role === 'user' && turn.text === request.text);
      const existing = questions().length;
      return sendInPage({ document, composer: markers.composer, send: markers.send, request, signal: sendAbort.signal,
        check: () => !bound() ? 'wrong_session' : checkNotice() ?? (visibleControls(document, markers.stop).length ? 'busy' : undefined),
        pressing: async () => (await runtime.sendMessage({ type: 'web-sessions:pressing', sessionId, address,
          inputId: request.inputId })).allowed === true,
        seen: () => {
          if (!bound() || checkNotice()) return;
          const turns = questions();
          if (turns.length > existing) return { turnKey: turns.at(-1)?.key };
        },
      });
    }
    if (command.action !== 'follow') return;
    watchAbort.abort();
    watchAbort = new AbortController();
    const watch = watchAbort;
    if (command.labels) clearStrip = showStopStrip(document, command.labels, () => {
      void stopInPage(document, markers.stop, bound).then((result) => {
        if (result === 'stopped') watch.abort();
      }).catch(() => {});
    });
    refresh = watchSession({ document, markers, cursor: command.cursor, quietMs: recipe.quietMs, bound,
      check: checkNotice, signal: watch.signal, emit: (event) => {
        if (event.type === 'done' || event.type === 'refused') clearStrip?.();
        void runtime.sendMessage({ type: 'web-sessions:session-event', sessionId, address,
          watchId: command.watchId, event }).then(({ allowed }) => { if (!allowed) watch.abort(); }, () => watch.abort());
      },
    }).refresh;
    return { ok: true };
  }

  runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== runtime.id || sender.tab || typeof message !== 'object' || message === null
      || !('type' in message) || message.type !== 'web-sessions:page') return;
    void run(message as PageCommand).then(reply, () => reply({ reason: 'site_changed' }));
    return true;
  });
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
