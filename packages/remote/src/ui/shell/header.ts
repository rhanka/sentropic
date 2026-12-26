import { createPhoneMenu } from '../../../../site-header/src/phone-menu.ts';
import { disclosure } from '../ds/controls.ts';
import { icon } from '../ds/icons.ts';
import { chosenLocale, localeOf, preferredLocale, rememberLocale, setLabel, setText, t } from '../i18n/text.ts';
import type { Locale } from '../i18n/text.ts';

export interface HeaderOptions {
  readonly email: string;
  /** Shown under the address. The caller leaves out an identifier. */
  readonly organisation?: string;
  /** The stop is reviewed first: this never sends it. */
  stop(): void;
  /** The language of the page has just changed. */
  localize(): void;
  /** Whether the sign-out failed: the session then stays open. */
  signOut(): Promise<boolean>;
}

const FAMILY = 'Sentropic';
const PRODUCT = 'Remote';
const LANGUAGES = ['fr', 'en', undefined] as const;

/** The first letters of the two first words of an address. */
const initials = (email: string) => email.split('@')[0].split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  .slice(0, 2).map((word) => word[0]).join('').toUpperCase();

/**
 * The one bar of the site, in the order of the design system: brand, services, then all the way
 * right language and identity. Remote declares no service: their place is after the brand.
 */
export function siteHeader(doc: Document, options: HeaderOptions) {
  const win = doc.defaultView;
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '') =>
    Object.assign(doc.createElement(tag), { className });
  const root = make('header', 'st-appChrome st-appHeader');
  const bar = make('div', 'st-appHeader__bar remote-bar');
  const logo = make('div', 'st-appHeader__logo');
  const brand = Object.assign(make('a', 'st-appChrome__brand'), { href: '/' });
  brand.setAttribute('aria-label', `${FAMILY} ${PRODUCT}`);
  const names = make('span', 'st-appChrome__brandCopy');
  names.append(
    Object.assign(make('strong', 'st-appChrome__brandName remote-brand-family'), { textContent: FAMILY }),
    Object.assign(make('span', 'st-appChrome__brandProduct'), { textContent: PRODUCT }),
  );
  brand.append(Object.assign(make('img', 'st-appChrome__brandMark'), { src: '/assets/SENT-logo-squared.svg', alt: '' }), names);
  logo.append(brand);
  const end = make('div', 'st-appHeader__actions remote-bar-end');

  const locale = make('div', 'st-appChrome__localeWrap st-appChrome__menuWrap');
  const language = Object.assign(make('button', 'st-appChrome__control st-appHeader__control remote-touch'), { type: 'button' });
  const code = make('span');
  const globe = icon(doc, 'globe');
  globe.classList.add('remote-globe');
  language.append(globe, code);
  const choices = Object.assign(make('div', 'st-appChrome__menu'), { id: 'language-choices' });
  const lines = LANGUAGES.map((choice) => {
    const line = Object.assign(make('button', 'st-appChrome__menuItem remote-touch'), { type: 'button' });
    const mark = make('span', 'st-appChrome__check');
    const text = make('span');
    // Each language in its own words: a person who reads only one of them finds it.
    if (choice) line.lang = choice;
    setText(text, `language.${choice ?? 'browser'}`);
    line.append(mark, text);
    line.addEventListener('click', () => { languages.close(); choose(choice); });
    choices.append(line);
    return { choice, line, mark };
  });
  locale.append(language, choices);
  const languages = disclosure(language, choices);

  const identity = make('div', 'st-appChrome__identity');
  const menu = make('div', 'st-identityMenu st-identityMenu--compact');
  const person = Object.assign(make('button', 'st-identityMenu__trigger remote-touch remote-identity'), { type: 'button' });
  setLabel(person, 'account.menu');
  const avatar = Object.assign(make('span', 'st-identityMenu__avatar'), { textContent: initials(options.email) });
  avatar.setAttribute('aria-hidden', 'true');
  person.append(avatar);
  const panel = Object.assign(make('div', 'st-identityMenu__menu remote-identity-panel'), { id: 'account-actions' });
  const who = make('div', 'st-identityMenu__meta remote-identity-text');
  who.append(Object.assign(make('strong', 'st-identityMenu__name'), { textContent: options.email }));
  if (options.organisation) {
    who.append(Object.assign(make('span', 'st-identityMenu__email'), { textContent: options.organisation }));
  }
  const failure = Object.assign(make('p', 'st-field__error remote-identity-text'), { hidden: true });
  failure.setAttribute('role', 'alert');
  const item = () => Object.assign(make('button', 'st-identityMenu__item remote-touch remote-line'), { type: 'button' });
  const stop = item();
  const stopText = make('span');
  setText(stopText, 'stop.all');
  setLabel(stop, 'stop.allName');
  stop.append(icon(doc, 'siren'), stopText);
  stop.addEventListener('click', () => { account.close(); options.stop(); });
  const leave = item();
  const leaveText = make('span');
  setText(leaveText, 'account.signOut');
  leave.append(icon(doc, 'signOut'), leaveText);
  const phone = createPhoneMenu(doc);
  let leaving = false;
  let stopping = false;
  const wait = (value: boolean) => {
    leaving = value;
    leave.setAttribute('aria-busy', String(value));
    phone.panel.querySelector('button:last-child.site-phone-menu__action')?.setAttribute('aria-busy', String(value));
  };
  leave.addEventListener('click', () => {
    if (leaving) return;
    wait(true);
    failure.hidden = true;
    phone.setError('');
    void options.signOut().then((failed) => {
      wait(false);
      failure.hidden = !failed;
      if (failed) {
        setText(failure, 'account.signOutFailed');
        phone.setError(t(doc, 'account.signOutFailed'));
      } else phone.close();
    });
  });
  panel.append(who, failure, make('div', 'st-identityMenu__divider'), stop, leave);
  menu.append(person, panel);
  const account = disclosure(person, panel);
  identity.append(menu);

  end.append(locale, identity, phone.trigger);
  bar.append(logo, end);
  root.append(bar, phone.panel);

  function choose(choice: Locale | undefined) {
    rememberLocale(win, choice);
    doc.documentElement.lang = choice ?? (win ? preferredLocale(win) : 'fr');
    render();
    options.localize();
  }
  function render() {
    const now = localeOf(doc).toUpperCase();
    code.textContent = now;
    setLabel(language, 'language.current', 'aria-label', { code: now });
    const chosen = chosenLocale(win);
    const french = localeOf(doc) === 'fr';
    phone.update({
      accountLabel: t(doc, 'account.menu'),
      initials: initials(options.email),
      closeLabel: french ? 'Fermer' : 'Close',
      languageLabel: french ? 'Langue' : 'Language',
      languages: ([undefined, 'fr', 'en'] as const).map((choice) => ({
        label: t(doc, `language.${choice ?? 'browser'}`),
        run: () => choose(choice),
        icon: choice ? undefined : 'globe',
        pressed: choice === chosen,
      })),
      actions: [
        { label: french ? 'Couper Remote' : 'Stop Remote', run: () => options.stop(), icon: 'stop', busy: stopping },
        { label: t(doc, 'account.signOut'), run: () => leave.click(), icon: 'logout', keepOpen: true, busy: leaving },
      ],
    });
    for (const { choice, line, mark } of lines) {
      line.classList.toggle('is-active', choice === chosen);
      line.setAttribute('aria-pressed', String(choice === chosen));
      mark.replaceChildren(...(choice === chosen ? [icon(doc, 'check')] : []));
    }
  }
  render();
  return {
    root,
    /** One request at a time: the button stays, and a new tap shows where the last one is. */
    busy(value: boolean) {
      stopping = value;
      stop.setAttribute('aria-busy', String(value));
      phone.panel.querySelector('.site-phone-menu__action--separated')?.setAttribute('aria-busy', String(stopping));
    },
    /** Closes the menus, and with them the listeners they hold on the page. */
    dispose() { languages.close(); account.close(); phone.close(); },
  };
}
