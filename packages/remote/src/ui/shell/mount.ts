import { flushSync, mount, unmount } from 'svelte';
import { localeOf, type Locale } from '../i18n/text.ts';
import type { ShellControls } from './Shell.svelte.js';
import Shell from '#remote-composition';

export { flushSync };

/** One client root per authenticated account. No connection is opened before the slots exist. */
export function mountShell(target: HTMLElement) {
  target.replaceChildren();
  const component = mount<{ initialLocale: Locale }, ShellControls>(Shell, {
    target, props: { initialLocale: localeOf(target.ownerDocument) },
  });
  flushSync();
  return {
    ...component.regions(),
    header: component.header,
    navigate: component.navigate,
    returnToRail: component.returnToRail,
    setPane: component.setPane,
    focusSection: component.focusSection,
    setHeader: component.setHeader,
    openConversation: component.openConversation,
    closeConversation: component.closeConversation,
    localize: () => component.localize(localeOf(target.ownerDocument)),
    dispose: () => { void unmount(component); },
  };
}
export type ShellMount = ReturnType<typeof mountShell>;
