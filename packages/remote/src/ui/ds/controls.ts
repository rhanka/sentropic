import type { MessageKey } from '../i18n/messages.ts';
import { setLabel, setText } from '../i18n/text.ts';
import type { Values } from '../i18n/text.ts';
import { make } from './drawn.ts';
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
  items: readonly { value: Value; labelKey: MessageKey; controls: string }[], change: (value: Value) => void) {
  const root = Object.assign(doc.createElement('div'), { className: 'st-contentSwitcher st-contentSwitcher--lg' });
  root.setAttribute('role', 'group');
  const buttons = items.map(({ value, labelKey, controls }, index) => {
    const option = Object.assign(doc.createElement('button'), { type: 'button', className: 'st-contentSwitcher__option' });
    setText(option, labelKey);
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

/** AppChrome's brand and header actions, in reading order. */
export function appChrome(doc: Document, family: string, product: string, image: string) {
  const root = make(doc, 'header', 'st-appChrome st-appHeader');
  const bar = make(doc, 'div', 'st-appHeader__bar remote-bar');
  const logo = make(doc, 'div', 'st-appHeader__logo');
  const brand = Object.assign(make(doc, 'a', 'st-appChrome__brand'), { href: '/' });
  brand.setAttribute('aria-label', family + ' ' + product);
  const names = make(doc, 'span', 'st-appChrome__brandCopy');
  names.append(make(doc, 'strong', 'st-appChrome__brandName remote-brand-family', family),
    make(doc, 'span', 'st-appChrome__brandProduct', product));
  brand.append(Object.assign(make(doc, 'img', 'st-appChrome__brandMark'), { src: image, alt: '' }), names);
  logo.append(brand);
  const actions = make(doc, 'div', 'st-appHeader__actions remote-bar-end');
  bar.append(logo, actions);
  root.append(bar);
  return { root, actions };
}

function headerMenu(doc: Document, id: string, wrap: string, control: string, content: string) {
  const root = make(doc, 'div', wrap);
  const trigger = Object.assign(make(doc, 'button', control + ' remote-touch'), { type: 'button' });
  const panel = Object.assign(make(doc, 'div', content), { id });
  root.append(trigger, panel);
  return { root, trigger, panel, ...disclosure(trigger, panel) };
}

export function languageToggle(doc: Document) {
  const menu = headerMenu(doc, 'language-choices', 'st-appChrome__localeWrap st-appChrome__menuWrap',
    'st-appChrome__control st-appHeader__control', 'st-appChrome__menu');
  const code = make(doc, 'span');
  const globe = icon(doc, 'globe');
  globe.classList.add('remote-globe');
  menu.trigger.append(globe, code);
  return { ...menu, code };
}

export function identityMenu(doc: Document, initials: string) {
  const menu = headerMenu(doc, 'account-actions', 'st-identityMenu st-identityMenu--compact',
    'st-identityMenu__trigger remote-identity', 'st-identityMenu__menu remote-identity-panel');
  const root = make(doc, 'div', 'st-appChrome__identity');
  const avatar = make(doc, 'span', 'st-identityMenu__avatar', initials);
  avatar.setAttribute('aria-hidden', 'true');
  setLabel(menu.trigger, 'account.menu');
  menu.trigger.append(avatar);
  root.append(menu.root);
  return { ...menu, root };
}
