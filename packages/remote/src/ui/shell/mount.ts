import { flushSync, mount, unmount } from 'svelte';
import { localeOf } from '../i18n/text.ts';
import Shell from './Shell.svelte';

export { flushSync };

/** One client root per authenticated account. No connection is opened before the slots exist. */
export function mountShell(target: HTMLElement) {
  target.replaceChildren();
  const component = mount(Shell, { target, props: { initialLocale: localeOf(target.ownerDocument) } });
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
