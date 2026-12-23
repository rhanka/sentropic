import { localeOf, setLabel, setText, t } from '../i18n/text.ts';
import { action } from '../session-controls/view.ts';
import type { controls } from './controls.ts';
import type { Block, Message, Projection, Tool } from './model.ts';

export function thread(parent: HTMLElement, permission: ReturnType<typeof controls>['permission']) {
  const doc = parent.ownerDocument;
  const log = Object.assign(doc.createElement('st-chat-thread'), { slot: 'thread', autoScroll: true, label: '', tabIndex: 0 });
  log.setAttribute('role', 'log');
  setLabel(log, 'pane.conversation');
  parent.append(log);
  const jump = action(parent, 'chat.new', () => {
    log.scrollTop = log.scrollHeight;
    jump.hidden = true;
    log.autoScroll = true;
    log.focus();
  });
  jump.hidden = true;
  log.addEventListener('scroll', () => {
    log.autoScroll = log.scrollHeight - log.scrollTop - log.clientHeight < 32;
    if (log.autoScroll) jump.hidden = true;
  });

  let nextId = 0;
  const nodes = new Map<string, { node: HTMLElement; message: Message }>();
  const cards = new WeakMap<Block, HTMLElement>();
  function tool(node: HTMLElement, block: Tool) {
    if (!node.childElementCount) {
      const toggle = action(node, null, () => {
        const expanded = toggle.getAttribute('aria-expanded') !== 'true';
        toggle.setAttribute('aria-expanded', String(expanded));
        body.hidden = !expanded;
        Object.assign(node, { expanded });
        node.dispatchEvent(new doc.defaultView!.CustomEvent('st-tool-toggle', {
          bubbles: true, composed: true, detail: { toolCallId: block.toolCallId, expanded },
        }));
      }, 'ghost');
      toggle.setAttribute('aria-expanded', 'false');
      const body = Object.assign(doc.createElement('div'), { hidden: true });
      body.append(doc.createElement('pre'), doc.createElement('st-chat-terminal-output'));
      node.append(body, doc.createElement('small'));
    }
    const [toggle, body, note] = node.children;
    toggle.textContent = (block.toolName || t(doc, 'chat.tool')) + ' · ' + t(doc, `chat.tool.${block.status}`);
    body.firstElementChild!.textContent = block.args;
    const output = body.lastElementChild! as HTMLElement;
    output.hidden = block.result === undefined;
    Object.assign(output, { output: block.result, copyable: false, truncated: !!block.truncated, locale: localeOf(doc), textContent: block.result ?? '' });
    note.textContent = block.truncated ? t(doc, 'chat.truncated') : '';
    Object.assign(node, block);
  }

  function render(model: Projection, changed: boolean) {
    log.label = t(doc, 'pane.conversation');
    for (const [id, { node, message }] of nodes) if (model.messages.get(id) !== message) {
      node.remove();
      nodes.delete(id);
    }
    for (const [id, message] of model.messages) {
      let node = nodes.get(id)?.node;
      if (!node) {
        node = doc.createElement('st-chat-message');
        node.id = 'remote-message-' + ++nextId;
        // The unregistered adapter keeps the chat role separate from the ARIA role.
        node.setAttribute('role', 'article');
        if (!doc.defaultView!.customElements.get('st-chat-message')) {
          Object.defineProperty(node, 'role', { configurable: true, writable: true, value: message.role });
        }
        node.append(doc.createElement('strong'), doc.createElement('small'));
        log.append(node);
        nodes.set(id, { node, message });
      }
      const status = message.role === 'user' || message.status === 'stop' ? 'completed' :
        message.status ? 'failed' : 'processing';
      const blocks = [];
      node.dataset.author = message.role;
      setText(node.firstElementChild!, message.role === 'user' ? 'chat.you' : 'chat.assistant');
      node.lastElementChild!.textContent = message.status && message.status !== 'stop' ? message.status : '';
      for (const block of message.blocks) {
        let card = cards.get(block);
        if (!card) {
          const name = block.type === 'text' ? 'p' : block.type === 'permission' ? 'st-chat-permission-request' : 'st-chat-tool-call';
          card = doc.createElement(name);
          cards.set(block, card);
          node.insertBefore(card, node.lastElementChild);
        }
        if (block.type === 'permission') {
          blocks.push({ type: block.type, ...permission(card, block) });
          continue;
        }
        blocks.push(block);
        if (block.type === 'tool-call') tool(card, block);
        else {
          const text = block.text + (block.truncated ? '\n' + t(doc, 'chat.truncated') : '');
          if (card.textContent !== text) card.textContent = text;
        }
      }
      Object.assign(node, { role: message.role, variant: 'code', blocks, status });
    }
    if (log.autoScroll) log.scrollTop = log.scrollHeight;
    else if (changed) jump.hidden = false;
  }
  return { render, clear() { nodes.clear(); log.replaceChildren(); jump.hidden = true; log.autoScroll = true; } };
}
