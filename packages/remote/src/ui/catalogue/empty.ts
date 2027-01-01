import type { MessageKey } from '../i18n/messages.ts';
import { setText } from '../i18n/text.ts';
import { action } from '../session-controls/view.ts';
import type { Absence } from './absence.ts';

export interface RepositoryPanel {
  readonly name: string;
  readonly message: MessageKey;
  readonly choices?: readonly { readonly id: string; readonly name: string }[];
}

export function sessionEmptyState(doc: Document, openSession?: (id: string) => void) {
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string) => Object.assign(doc.createElement(tag), { className });
  const panel = Object.assign(make('section', 'st-empty-state'), { hidden: true });
  const content = make('div', 'st-empty-state__content');
  const title = make('h2', 'st-empty-state__title');
  title.tabIndex = -1;
  const message = make('p', 'st-empty-state__message');
  message.setAttribute('aria-live', 'polite');
  content.append(title, message);
  panel.append(content);
  let drawn = '';
  // The panel of the phone has the page: it speaks alone, and the title only names it for a screen reader.
  let hosts = false;
  let state: { visible: boolean; missing?: Absence; available: boolean; resuming: boolean; repository?: RepositoryPanel } =
    { visible: false, available: false, resuming: false };
  function render() {
    const { visible, missing, available, resuming, repository } = state;
    panel.hidden = !visible;
    panel.classList.toggle("remote-select", available && !missing && !resuming && !repository);
    content.classList.toggle('st-visually-hidden', hosts);
    if (repository) {
      if (title.textContent !== repository.name) title.textContent = repository.name;
      setText(message, repository.message);
    } else {
      setText(title, hosts ? 'phone.title' : resuming ? 'terminal.resuming' : missing ? 'empty.none' : available ? 'empty.select' : 'empty.waiting');
      // Of a workstation that shares nothing, the panel of the phone speaks.
      const key = resuming ? 'empty.resuming' : missing ?? (available ? 'empty.open' : undefined);
      if (key) setText(message, key); else message.textContent = '';
    }
    // Drawn again only for something else: a button keeps its focus.
    const next = JSON.stringify([visible, repository?.choices]);
    if (next === drawn) return;
    drawn = next;
    const shown: HTMLElement[] = [];
    if (visible && repository?.choices?.length) {
      const choices = make('div', 'st-filterBar remote-repository-choices');
      for (const { id, name } of repository.choices) action(choices, { text: name }, () => openSession?.(id));
      shown.push(choices);
    }
    panel.replaceChildren(content, ...shown);
  }

  return {
    panel,
    focus() { if (!panel.hidden) title.focus(); },
    host(on: boolean) {
      if (hosts === on) return;
      hosts = on;
      render();
    },
    /** `visible`: no session is open. `missing`: the workstation is gone. `resuming`: the site comes back by itself. */
    update(visible: boolean, missing: Absence | undefined, available: boolean, resuming: boolean, repository?: RepositoryPanel) {
      state = { visible, missing, available, resuming, repository };
      render();
    },
  };
}
