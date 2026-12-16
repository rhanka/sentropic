export interface StoppableTerminal {
  ch: number;
  sid: string;
  nodeId: string;
  generation: number;
  incarnation: string;
}

export type StopIfIncarnation = (target: StoppableTerminal, signal: AbortSignal) => Promise<'stopped' | 'stale' | 'refused'>;

export const controlMessages = {
  granted: 'You have control',
  released: 'Viewing only',
  'taken-back': 'Control taken back on the workstation',
  'lost-link': 'Control lost with the workstation connection',
  'idle-released': 'Control released after inactivity',
  'refused-held': 'Another connection holds control',
  'refused-recent-human': 'Someone recently used this terminal locally',
  'refused-step-up-required': 'Verification required to take control',
};

export function action(parent: HTMLElement, label: string, run: () => void): HTMLButtonElement {
  const button = parent.ownerDocument.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.addEventListener('click', run);
  parent.append(button);
  return button;
}

export function confirmation(parent: HTMLElement, confirm: string, cancel: string, run: () => void, onCancel?: () => void) {
  const panel = parent.ownerDocument.createElement('div');
  panel.className = 'remote-confirm';
  panel.hidden = true;
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', confirm);
  const prompt = parent.ownerDocument.createElement('p');
  panel.append(prompt);
  action(panel, confirm, () => {
    if (panel.hidden) return;
    hide();
    run();
  });
  const dismiss = action(panel, cancel, () => { hide(); onCancel?.(); });
  parent.append(panel);
  function hide() {
    panel.hidden = true;
    prompt.textContent = '';
  }
  return {
    show(message: string) {
      prompt.textContent = message;
      panel.hidden = false;
      dismiss.focus();
    },
    hide,
  };
}
