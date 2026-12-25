import type { MessageKey } from '../i18n/messages.ts';
import { setLabel, setText } from '../i18n/text.ts';
import type { Values } from '../i18n/text.ts';
import { icon } from './icons.ts';
import type { IconName } from './icons.ts';

/** An icon button of the design system: one text is its name and its tooltip. */
export function iconButton(parent: HTMLElement, glyph: IconName, name: MessageKey, run: () => void) {
  const doc = parent.ownerDocument;
  const root = Object.assign(doc.createElement('span'), { className: 'st-tooltip st-tooltip--bottom remote-tip' });
  const button = Object.assign(doc.createElement('button'), { type: 'button', className: 'st-iconButton remote-touch' });
  const tip = Object.assign(doc.createElement('span'), { className: 'st-tooltip__content' });
  // The button already says it.
  tip.setAttribute('aria-hidden', 'true');
  button.addEventListener('click', run);
  root.append(button, tip);
  parent.append(root);
  const show = (next: IconName, text: MessageKey, values?: Values) => {
    if (button.dataset.icon !== next) {
      button.dataset.icon = next;
      button.replaceChildren(icon(doc, next));
    }
    setLabel(button, text, 'aria-label', values);
    setText(tip, text, values);
  };
  show(glyph, name);
  return { root, button, show };
}
export type IconButton = ReturnType<typeof iconButton>;

/** The button of a panel. Escape or a touch elsewhere closes the panel and gives the focus back. */
export function disclosure(trigger: HTMLButtonElement, panel: HTMLElement) {
  const doc = trigger.ownerDocument;
  const scope = trigger.parentElement!;
  const outside = (event: Event) => { if (!scope.contains(event.target as Node)) close(); };
  function set(open: boolean) {
    panel.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
    if (open) doc.addEventListener('pointerdown', outside, true);
    else doc.removeEventListener('pointerdown', outside, true);
  }
  function close() {
    if (panel.hidden) return;
    const held = panel.contains(doc.activeElement);
    set(false);
    if (held) trigger.focus();
  }
  trigger.setAttribute('aria-controls', panel.id);
  trigger.addEventListener('click', () => (panel.hidden ? set(true) : close()));
  scope.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || panel.hidden) return;
    // The drawer behind has its own Escape.
    event.stopPropagation();
    close();
  });
  set(false);
  return { close };
}

/** One line of a menu: an icon, then its text. */
export function menuItem(list: HTMLElement, glyph: IconName, text: MessageKey, run: () => void, danger = false) {
  const doc = list.ownerDocument;
  const line = Object.assign(doc.createElement('li'), { className: 'st-overflowMenu__listItem' });
  const button = Object.assign(doc.createElement('button'), {
    type: 'button', className: 'st-overflowMenu__item remote-touch' + (danger ? ' st-overflowMenu__item--danger' : ''),
  });
  const mark = Object.assign(doc.createElement('span'), { className: 'st-overflowMenu__itemIcon' });
  const label = Object.assign(doc.createElement('span'), { className: 'st-overflowMenu__itemLabel' });
  mark.append(icon(doc, glyph));
  setText(label, text);
  button.append(mark, label);
  button.addEventListener('click', run);
  line.append(button);
  list.append(line);
  return line;
}

/** Shared light DOM controls, with the page's stylesheet and no framework runtime. */
export function button(doc: Document, variant: 'primary' | 'secondary' | 'ghost' | 'danger') {
  return Object.assign(doc.createElement('button'), { type: 'button', className: 'st-button st-button--sm st-button--' + variant });
}

export function contentSwitcher<Value extends string>(doc: Document,
  items: readonly { value: Value; label: MessageKey; controls: string }[], change: (value: Value) => void) {
  const root = Object.assign(doc.createElement('div'), { className: 'st-contentSwitcher st-contentSwitcher--lg' });
  root.setAttribute('role', 'group');
  const buttons = items.map(({ value, label, controls }, index) => {
    const option = Object.assign(doc.createElement('button'), { type: 'button', className: 'st-contentSwitcher__option' });
    setText(option, label);
    option.setAttribute('aria-controls', controls);
    option.addEventListener('click', () => change(value));
    option.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const next = (index + (event.key === 'ArrowLeft' ? -1 : 1) + items.length) % items.length;
      buttons[next].focus();
      change(items[next].value);
    });
    root.append(option);
    return option;
  });
  return {
    root,
    select(value: Value) {
      buttons.forEach((option, index) => {
        const selected = items[index].value === value;
        option.setAttribute('aria-pressed', String(selected));
        option.classList.toggle('st-contentSwitcher__option--selected', selected);
      });
    },
  };
}
