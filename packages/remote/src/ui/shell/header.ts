import { appChrome, button, identityMenu, languageToggle } from '../ds/controls.ts';
import { icon } from '../ds/icons.ts';
import { chosenLocale, localeOf, preferredLocale, rememberLocale, setLabel, setText } from '../i18n/text.ts';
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
 * right safety, language and identity. Remote declares no service: their place is after the brand.
 */
export function siteHeader(doc: Document, options: HeaderOptions) {
  const win = doc.defaultView;
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '') =>
    Object.assign(doc.createElement(tag), { className });
  const { root, actions } = appChrome(doc, FAMILY, PRODUCT, '/assets/SENT-logo-squared.svg');

  // Safety: an icon and its words at every width, one tap to the review, never disabled.
  const stop = button(doc, 'danger');
  stop.classList.add('st-appChrome__safety', 'remote-touch', 'remote-stop');
  const stopText = make('span');
  setText(stopText, 'stop.all');
  setLabel(stop, 'stop.allName');
  stop.append(icon(doc, 'siren'), stopText);
  stop.addEventListener('click', () => { languages.close(); account.close(); options.stop(); });

  const languages = languageToggle(doc);
  const { trigger: language, code, panel: choices } = languages;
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

  const account = identityMenu(doc, initials(options.email));
  const { panel } = account;
  const who = make('div', 'st-identityMenu__meta remote-identity-text');
  who.append(Object.assign(make('strong', 'st-identityMenu__name'), { textContent: options.email }));
  if (options.organisation) {
    who.append(Object.assign(make('span', 'st-identityMenu__email'), { textContent: options.organisation }));
  }
  const failure = Object.assign(make('p', 'st-field__error remote-identity-text'), { hidden: true });
  failure.setAttribute('role', 'alert');
  const leave = Object.assign(make('button', 'st-identityMenu__item remote-touch remote-line'), { type: 'button' });
  const leaveText = make('span');
  setText(leaveText, 'account.signOut');
  leave.append(icon(doc, 'signOut'), leaveText);
  let leaving = false;
  const wait = (value: boolean) => { leaving = value; leave.setAttribute('aria-busy', String(value)); };
  leave.addEventListener('click', () => {
    if (leaving) return;
    wait(true);
    failure.hidden = true;
    void options.signOut().then((failed) => {
      wait(false);
      failure.hidden = !failed;
      if (failed) setText(failure, 'account.signOutFailed');
    });
  });
  panel.append(who, failure, make('div', 'st-identityMenu__divider'), leave);
  actions.append(stop, languages.root, account.root);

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
    busy(value: boolean) { stop.setAttribute('aria-busy', String(value)); },
    /** Closes the menus, and with them the listeners they hold on the page. */
    dispose() { languages.close(); account.close(); },
  };
}
