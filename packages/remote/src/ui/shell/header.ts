import { mountShell } from '#remote-shell';
import { chosenLocale, localeOf, preferredLocale, rememberLocale, t } from '../i18n/text.ts';
import type { Locale } from '../i18n/text.ts';

export interface HeaderOptions {
  readonly email: string;
  /** Shown under the address. The caller leaves out an identifier. */
  readonly organisation?: string;
  /** The stop is reviewed first: this never sends it. */
  stop(restoreFocus: (reopenMenu: boolean) => void): void;
  /** The language of the page has just changed. */
  localize(): void;
  /** Whether the sign-out failed: the session then stays open. */
  signOut(): Promise<boolean>;
}

export function siteHeader(root: HTMLElement, options: HeaderOptions) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const shell = mountShell(root);
  let failed = false;
  let pending = false;
  let disposed = false;
  function choose(choice?: Locale) {
    rememberLocale(win, choice);
    doc.documentElement.lang = choice ?? (win ? preferredLocale(win) : 'fr');
    shell.localize();
    render();
    options.localize();
  }
  function render() {
    if (disposed) return;
    shell.setHeader({
      product: 'Remote', logoSrc: '/assets/SENT-logo-squared.svg',
      accountName: options.email || 'U', accountEmail: options.organisation,
      accountError: failed ? t(doc, 'account.signOutFailed') : undefined,
      locale: localeOf(doc), languagePreference: chosenLocale(win),
      onLocaleChange: choose, onSignIn: () => win?.location.replace('/auth/login'),
      onStop: () => options.stop(reopen => shell.header()?.restoreAccount(reopen)),
      stopPending: pending,
      async onSignOut() {
        failed = false;
        render();
        failed = await options.signOut();
        render();
      },
    });
  }
  render();
  const closeMenus = () => shell.header()?.closeMenus();
  return {
    shell, closeMenus,
    closeTopMenu: () => shell.header()?.closeTopMenu() ?? false,
    busy(value: boolean) {
      if (pending === value) return;
      pending = value;
      render();
    },
    signOutFailed(value: boolean) {
      if (failed === value) return;
      failed = value;
      render();
    },
    dispose() { disposed = true; closeMenus(); },
  };
}
