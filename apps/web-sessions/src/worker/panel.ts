import type { SessionMesh } from '../../../../packages/llm-mesh/src/sessions/contract.js';
import { browser, type MessageSender } from '../browser.js';
import type { TeachLabels } from '../page/teach.js';
import { followPort, panelMessage, type FollowRequest, type PanelAction } from '../panel/protocol.js';
import type { createSessionStore } from '../store/db.js';
import type { createDrive } from './drive.js';
import type { createFollowWorker } from './follow.js';
import { failureCode } from './follow-errors.js';
import type { webSessions } from './sessions.js';
import { installRecipe, type createTeaching } from './recipes.js';

export function authorizedPanel(sender: MessageSender | undefined, id: string) {
  return sender?.id === id && sender.url === `chrome-extension://${id}/panel.html`
    && (sender.frameId === undefined || sender.frameId === 0);
}

export function attachPanel(provider: SessionMesh, sessions: ReturnType<typeof webSessions>,
  store: ReturnType<typeof createSessionStore>, teaching: ReturnType<typeof createTeaching>,
  drive: ReturnType<typeof createDrive>, labels: () => TeachLabels, watches: ReturnType<typeof createFollowWorker>) {
  const sending = new Map<string, AbortController>();
  const following = new Map<AbortController, string>();
  function abortFollows(id?: string) {
    for (const [controller, sessionId] of following) if (!id || sessionId === id) controller.abort();
    drive.stopDeliveries(id);
  }
  async function send(request: Extract<PanelAction, { action: 'send' | 'send-comments' }>) {
    const { id, inputId, text } = request;
    if (sending.has(id)) throw Error('busy');
    const controller = new AbortController();
    sending.set(id, controller);
    try {
      if (await store.unconfirmed(id)) throw Error('unconfirmed');
      const origin = request.action === 'send' ? { by: 'owner' } as const
        : { by: 'comments', pageId: request.pageId } as const;
      const delivery = await provider.send(id, { inputId, text, origin }, controller.signal);
      if (delivery.disposition === 'applied') void drive.ownerSent().catch(() => {});
      return delivery;
    } finally { sending.delete(id); }
  }
  async function run(request: PanelAction) {
    switch (request.action) {
      case 'ping': return;
      case 'list': return provider.list();
      case 'teach': return teaching.start(await sessions.target(request.tabId), labels());
      case 'identify': return sessions.identify(await sessions.target(request.tabId));
      case 'add': return sessions.add(request.approval, request.fields);
      case 'binding-lost': return sessions.bindingLost(request.id);
      case 'preview-relink': return sessions.previewRelink(request.id, request.tabId);
      case 'rebind': return sessions.rebind(request.id, request.approval);
      case 'remove':
        abortFollows(request.id);
        return watches.stop(request.id, () => drive.removeSession(request.id, () => sessions.remove(request.id)));
      case 'recipe': return installRecipe(request.pattern, request.source);
      case 'cached': return (await store.get(request.id))?.page;
      case 'read': return provider.read(request.id);
      case 'resume': return provider.resume(request.id, new AbortController().signal);
      case 'send': return send(request);
      case 'send-comments':
        if (!/^[0-9a-f]{64}$/.test(request.pageId)) throw Error('wrong_session');
        return send(request);
      case 'rules-list': return { state: await drive.snapshot(), sessions: await provider.list() };
      case 'rule-add': return drive.add(request.draft);
      case 'rule-mode': return drive.mode(request.id, request.mode);
      case 'rule-remove': return drive.remove(request.id);
      case 'rule-approve': return drive.approve(request.id);
      case 'rules-resume': return drive.resume();
      case 'unconfirmed': return sending.has(request.id) ? undefined : store.unconfirmed(request.id);
      case 'resolve-send':
        if (sending.has(request.id)) throw Error('busy');
        return store.resolveUnconfirmed(request.id, request.inputId, request.sent);
      case 'stop':
        sending.get(request.id)?.abort();
        abortFollows(request.id);
        return watches.stop(request.id, () => provider.stop(request.id));
      case 'stop-all': {
        for (const controller of sending.values()) controller.abort();
        abortFollows();
        const paused = drive.pause().then(() => true, () => false);
        return watches.stop(undefined, async () => {
          const results = await Promise.all((await provider.list()).map(({ id }) => provider.stop(id)));
          return !await paused || results.includes('uncertain') ? 'uncertain' : results.includes('stopped') ? 'stopped' : 'nothing_running';
        });
      }
      default: throw Error('unsupported');
    }
  }

  browser.runtime.onMessage.addListener((message, sender, respond) => {
    if (!authorizedPanel(sender, browser.runtime.id) || typeof message !== 'object' || !message
      || !('type' in message) || message.type !== panelMessage || !('action' in message)) return;
    void run(message as PanelAction).then(value => respond({ ok: true, value }),
      error => respond({ ok: false, reason: failureCode(error) }));
    return true;
  });

  browser.runtime.onConnect.addListener(port => {
    if (port.name !== followPort || !authorizedPanel(port.sender, browser.runtime.id)) return;
    const controller = new AbortController();
    port.onDisconnect.addListener(() => controller.abort());
    let started = false;
    async function follow({ id, cursor }: FollowRequest) {
      for await (const event of provider.follow(id, cursor, controller.signal)) {
        if (controller.signal.aborted) return;
        port.postMessage(event);
      }
    }
    port.onMessage.addListener(message => {
      if (started || typeof message !== 'object' || !message || !('id' in message) || typeof message.id !== 'string'
        || !('cursor' in message) || typeof message.cursor !== 'string') return;
      started = true;
      if (watches.stopping(message.id)) {
        port.postMessage({ type: 'refused', data: { reason: 'stopped' } });
        port.disconnect();
        return;
      }
      following.set(controller, message.id);
      void follow({ id: message.id, cursor: message.cursor }).catch(() => {}).finally(() => {
        following.delete(controller);
        if (!controller.signal.aborted) port.disconnect();
        controller.abort();
      });
    });
  });
}
