import { mountShell } from '#remote-shell';
import { openTerminal } from '../../../src/ui/terminal/view.ts';
import { conversationParser } from '../../../src/ui/terminal/xterm.ts';
import type { Action, Level, Model, Off, Ready } from '../../../src/ui/chat/claude-picker/contract.ts';
import { fakeClaude, empty, ready, sonnet, fable, high, medium } from './claude.ts';
import { conversationSite, capabilities } from './site.ts';

/** Local example. Only the controls and the conversation run here. No connection leaves the page. */
export function example(root: HTMLElement, scene: string, french: boolean) {
  const view = 'v'.repeat(32);
  const address = { ch: 2, sid: 'example', incarnation: 'example', generation: '3' };
  const source = fakeClaude(view);
  const site = conversationSite();
  const shell = mountShell(root);
  shell.list.hidden = true;
  shell.conversation.hidden = false;
  shell.mainPanel.prepend(document.querySelector('nav')!);
  const session = openTerminal(document.createElement('div'), {
    ...address, nodeId: 'desk', title: () => 'Claude', close() {}, nextChannel: () => 3, terminal: conversationParser,
    send(frame) {
      if (frame.t === 'term.ctl' && frame.action === 'acquire') {
        setTimeout(() => session.receive({ ...address, v: 1, s: 2, t: 'term.ctl.state', state: 'granted', epoch: 7 }), 120);
      }
      return true;
    },
  });
  const question = french ? 'Où en est la relecture du menu sur téléphone ?' : 'How is the phone menu review going?';
  const answer = french ? 'Le menu tient sur le petit écran. Échap ramène le focus sur le bouton d’ouverture.'
    : 'The menu fits the small screen. Escape returns focus to the button that opened it.';
  site.next.bootstrap = { events: [
    { eventType: 'status', streamId: 'view:1', sequence: 1, data: capabilities },
    { eventType: 'status', streamId: 'turn', sequence: 1, data: {
      state: 'user_message', message: { role: 'user', id: 'm', content: question },
    } },
    { eventType: 'content_delta', streamId: 'turn', sequence: 2, data: { delta: answer } },
    { eventType: 'done', streamId: 'turn', sequence: 3, data: { finishReason: 'stop' } },
  ] };

  const opus = { ...sonnet, name: scene === 'long' ? 'Claude Opus 5.6 (extended context window, 1M)' : 'Opus 5.6' };
  const haiku = { ...sonnet, name: 'Haiku 5.5' };
  const id = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))
    .replaceAll('/', '_').replaceAll('+', '-').slice(0, 22);
  function measure(model: Model, level: Level | null): Ready {
    const choices = [...ready().choices,
      { ...opus, levels: [{ token: 'low', label: 'Low' }, medium, high,
        { token: 'xhigh', label: 'Very high' }, { token: 'max', label: 'Max' }] },
      { ...haiku, levels: [] },
    ].map(row => ({ ...row, id: id() }));
    return { ...ready(id()), choices, current: { model: { ...model, id: choices.find(row => row.name === model.name)!.id }, level } };
  }
  const initial = scene === 'fable' ? fable : scene === 'opus' || scene === 'long' ? opus : scene === 'empty' ? haiku : sonnet;
  let state = measure(initial, initial === fable ? high : scene === 'unknown' || initial === haiku ? null : medium);
  const fetcher: typeof fetch = async (url, init) => {
    if (!String(url).endsWith('/changes')) return site.fetch(url, init);
    const orderId = new Headers(init?.headers).get('Idempotency-Key')!;
    const action = JSON.parse(String(init?.body)) as Action;
    setTimeout(() => {
      if (!('inspect' in action)) {
        if (scene === 'pending') return;
        if (scene === 'uncertain') return source.result({ orderId, disposition: 'uncertain', reason: 'control-lost' });
        if (scene === 'refused') return source.result({ orderId, disposition: 'refused', reason: 'busy' });
        if ('model' in action && !action.allowReread) return source.result({ orderId, disposition: 'refused', reason: 'reread-required' });
      }
      const current = state.current;
      const row = state.choices.find(item => item.id === ('model' in action ? action.model : current.model.id))!;
      const level = 'model' in action ? null : 'level' in action ? row.levels.find(item => item.token === action.level)!
        : current.level ?? row.levels.find(item => item.token === high.token) ?? null;
      state = measure({ id: row.id, name: row.name, provider: row.provider }, level);
      source.read(state);
      source.result({ orderId, disposition: 'inspect' in action ? 'inspected' : 'applied',
        revision: state.revision, current: state.current });
    }, 600);
    return Response.json({ orderId, disposition: 'pending' }, { status: 202 });
  };
  shell.openConversation({
    terminal: session, sid: address.sid, fetcher, draft: { text: '' }, agent: () => 'Claude',
    metadata: () => ({ title: french ? 'Relecture sur téléphone' : 'Phone review', model: initial === opus ? sonnet.name : opus.name }),
    waiting: () => false, panes() {},
    claude: scene === 'absent' ? undefined : source,
  });
  session.start();
  session.receive({ ...address, v: 1, s: 1, t: 'term.opened', status: 'live', latestSeq: 0, gap: false,
    modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 }, chatViewRef: view });

  const off: Off[] = ['route', 'tool', 'version', 'no-guard', 'layout', 'denied'];
  if (off.includes(scene as Off)) source.read({ ...empty, availability: 'unavailable', reason: scene as Off });
  else if (scene === 'busy') source.read({ ...empty, availability: 'busy', reason: 'busy' });
  else if (scene === 'silent') source.bootstrap(null);
  else if (scene === 'inspect') source.read({ ...empty, availability: 'inspect', reason: null }, false);
  else source.read(state, false);
  if (scene === 'stale') source.offline();

  // Drive the actual visible gestures for the examples of intermediate states.
  if (['models', 'effort', 'warning', 'pending', 'refused', 'applied', 'uncertain'].includes(scene)) {
    const model = scene === 'models' || scene === 'warning';
    const observer = new MutationObserver(() => {
      const buttons = root.querySelectorAll<HTMLButtonElement>('[aria-haspopup=listbox]:not([aria-disabled])');
      if (buttons.length !== 2) return;
      observer.disconnect();
      buttons[model ? 0 : 1].click();
      if (scene !== 'models' && scene !== 'effort') requestAnimationFrame(() =>
        root.querySelectorAll<HTMLElement>('[role=option]')[model ? 0 : 1]?.click());
    });
    observer.observe(root, { childList: true, subtree: true, attributes: true });
  }
}
