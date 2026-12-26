export type PhoneMenuAction = {
  label: string;
  run: () => void;
  icon?: 'globe' | 'share' | 'stop' | 'login' | 'logout';
  pressed?: boolean;
  busy?: boolean;
  disabled?: boolean;
  separated?: boolean;
  keepOpen?: boolean;
};

const paths = {
  globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20M2 12h20',
  share: 'M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2m2 6a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2',
  stop: 'M12 2v10M18.4 6.6a9 9 0 1 1-12.77.04',
  login: 'M10 17l5-5-5-5m5 5H3m12-9h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4',
  logout: 'M16 17l5-5-5-5M21 12H9M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4',
  user: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2m12-14a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
};

export function createPhoneMenu(doc: Document) {
  const trigger = doc.createElement('button');
  trigger.type = 'button';
  trigger.className = 'site-phone-trigger';
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-expanded', 'false');

  const panel = doc.createElement('dialog');
  panel.className = 'site-phone-menu';
  panel.setAttribute('aria-label', 'Menu');
  const heading = doc.createElement('div');
  heading.className = 'site-phone-menu__heading';
  heading.textContent = 'Menu';
  const close = doc.createElement('button');
  close.type = 'button';
  close.textContent = '×';
  heading.append(close);
  const content = doc.createElement('div');
  content.className = 'site-phone-menu__content';
  const error = doc.createElement('p');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  panel.append(heading, content, error);

  function glyph(name: keyof typeof paths) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = doc.createElementNS(ns, 'path');
    path.setAttribute('d', paths[name]);
    svg.append(path);
    return svg;
  }

  function action({ label, run, icon, pressed, busy, disabled, separated, keepOpen }: PhoneMenuAction) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = separated ? 'site-phone-menu__action site-phone-menu__action--separated' : 'site-phone-menu__action';
    button.disabled = disabled ?? false;
    if (pressed !== undefined) button.setAttribute('aria-pressed', String(pressed));
    if (busy !== undefined) button.setAttribute('aria-busy', String(busy));
    if (icon) button.append(glyph(icon));
    button.append(label);
    button.addEventListener('click', () => {
      if (!keepOpen) panel.close();
      run();
    });
    return button;
  }

  trigger.addEventListener('click', () => {
    panel.showModal();
    trigger.setAttribute('aria-expanded', 'true');
  });
  panel.addEventListener('close', () => trigger.setAttribute('aria-expanded', 'false'));
  close.addEventListener('click', () => panel.close());
  panel.addEventListener('click', (event) => {
    if (event.target === panel && event.clientX < panel.getBoundingClientRect().left) panel.close();
  });
  const phone = doc.defaultView?.matchMedia('(max-width: 640px)');
  const dismissOnDesktop = () => { if (!phone?.matches && panel.open) panel.close(); };
  // Only subscribe while the dialog is open.
  trigger.addEventListener('click', () => phone?.addEventListener('change', dismissOnDesktop));
  panel.addEventListener('close', () => phone?.removeEventListener('change', dismissOnDesktop));

  return {
    trigger,
    panel,
    setError(message: string) { error.textContent = message; error.hidden = !message; },
    update(options: {
      accountLabel: string;
      initials: string;
      closeLabel: string;
      languageLabel: string;
      languages: PhoneMenuAction[];
      share?: PhoneMenuAction;
      actions: PhoneMenuAction[];
    }) {
      trigger.setAttribute('aria-label', options.accountLabel);
      trigger.replaceChildren(options.initials || glyph('user'));
      close.setAttribute('aria-label', options.closeLabel);
      const label = doc.createElement('div');
      label.className = options.share ? 'site-phone-menu__language site-phone-menu__action--separated' : 'site-phone-menu__language';
      label.textContent = options.languageLabel;
      content.replaceChildren(...(options.share ? [action(options.share)] : []), label,
        ...options.languages.map(action), ...options.actions.map(item => action({ ...item, separated: true })));
    },
    close() { if (panel.open) panel.close(); },
  };
}
