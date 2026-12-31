import type { MessageKey } from '../i18n/messages.ts';
import { localeOf, setText } from '../i18n/text.ts';
import { action } from '../session-controls/view.ts';
import type { Absence } from './absence.ts';

/** Non-secret site values a workstation needs to connect (PATH §2.3 step 2). */
export interface SiteConnection {
  readonly endpoint: string;
  readonly meshId: string;
  readonly tenantId: string;
  readonly enrolmentRef?: string;
}

const fields = [
  ['meshId', 'H2A_REMOTE_MESH_ID'],
  ['tenantId', 'H2A_REMOTE_TENANT_ID'],
  ['endpoint', 'H2A_REMOTE_ENDPOINT'],
  ['enrolmentRef', 'H2A_REMOTE_ENROLMENT_REF'],
] as const;

/** Single-quote a value for a POSIX shell, or refuse it when it cannot be quoted safely. */
export function shellQuoted(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)) return undefined;
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export const shareCommand = "h2a remote on 'SESSION_NAME' --confirm on";

export interface RepositoryPanel {
  readonly name: string;
  readonly message: MessageKey;
  readonly command?: string;
  readonly choices?: readonly { readonly id: string; readonly name: string }[];
}

/**
 * What starts Remote again on its workstation, step by step. Nothing without every value of the site: production does not
 * give the reference. `up` is refused while a program runs, and drops what it shares all the same: `down` always comes first.
 */
export function restartCommands(site: Partial<SiteConnection> = {}): readonly string[] | undefined {
  const values = fields.map(([key, name]) => ({ name, value: shellQuoted(site[key]) }));
  if (values.some(({ value }) => value === undefined)) return undefined;
  return [values.map(({ name, value }) => `export ${name}=${value}`).join('\n'), 'h2a remote down', 'h2a remote up --confirm up'];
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
  // The commands beside a session that stays on screen: they unfold under the state that speaks of its workstation.
  const guide = Object.assign(make('details', 'remote-guide'), { hidden: true });
  const summary = doc.createElement('summary');
  const feedback = make('p', 'st-empty-state__message');
  feedback.setAttribute('role', 'status');
  let site: Partial<SiteConnection> | undefined;
  let commands: string | undefined;
  let drawn = '';
  let state: { visible: boolean; missing?: Absence; available: boolean; resuming: boolean; repository?: RepositoryPanel } =
    { visible: false, available: false, resuming: false };
  const copy = action(doc.createElement('div'), 'empty.copy', async () => {
    if (commands === undefined) return;
    const copied = commands;
    const lang = localeOf(doc);
    const report = (key: MessageKey) => { if (commands === copied && lang === localeOf(doc)) setText(feedback, key); };
    try {
      await doc.defaultView!.navigator.clipboard.writeText(copied);
      report('empty.copied');
    } catch { report('empty.copyFailed'); }
  });

  function says(key: MessageKey) {
    const text = make('p', 'st-empty-state__message');
    setText(text, key);
    return text;
  }
  /**
   * The commands of each step. Its number is drawn beside them, and never copied with them. A person reads them on a phone and
   * types them on the workstation: what goes on under a command is set back, and an option stays on one line with its value.
   */
  function block(steps: readonly string[], numbered = true) {
    const snippet = Object.assign(make('pre', 'st-codeSnippet st-typography--align-start'), { dir: 'ltr' });
    snippet.append(...steps.map((step, at) => {
      const code = make('code', 'st-codeSnippet__code' + (numbered ? ' remote-step' : ''));
      code.append(...(at + 1 < steps.length ? step + '\n' : step).match(/.+\n?/g)!.map(command));
      return code;
    }));
    return snippet;
  }
  function command(line: string) {
    const text = make('span', 'remote-command');
    text.append(...line.split(/(--\w+ \w+)/).map((part, at) => at % 2 ? Object.assign(make('span', 'remote-option'), { textContent: part }) : part));
    return text;
  }

  function render() {
    const { visible, missing, available, resuming, repository } = state;
    const steps = missing === 'workstation.late' && !resuming && !repository ? restartCommands(site) : undefined;
    panel.hidden = !visible;
    panel.classList.toggle("remote-select", available && !missing && !resuming && !repository);
    guide.hidden = visible || !steps;
    if (guide.hidden) guide.open = false;
    if (repository) {
      if (title.textContent !== repository.name) title.textContent = repository.name;
      setText(message, repository.message);
    } else {
      setText(title, resuming ? 'terminal.resuming' : missing ? 'empty.none' : available ? 'empty.select' : 'empty.waiting');
      setText(message, resuming ? 'empty.resuming' : missing ?? (available ? 'empty.open' : 'empty.share'));
    }
    commands = repository ? repository.command : steps?.join('\n') ?? (visible && !resuming && !missing && !available ? shareCommand : undefined);
    // Drawn again only for something else: a person can be reading these commands, or selecting them.
    const next = JSON.stringify([localeOf(doc), commands, visible, repository?.choices]);
    if (next === drawn) return;
    drawn = next;
    feedback.textContent = '';
    setText(copy, 'empty.copy');
    setText(summary, 'empty.guide');
    const shown: HTMLElement[] = steps ? [says('empty.lines'), block(steps), copy, feedback, says('empty.redo'), says('empty.shareAgain'), block([shareCommand])]
      : commands === undefined ? [] : [block([commands], false), copy, feedback];
    if (visible && repository?.choices?.length) {
      const choices = make('div', 'st-filterBar');
      for (const { id, name } of repository.choices) action(choices, { text: name }, () => openSession?.(id));
      shown.push(choices);
    }
    guide.replaceChildren(summary, ...(visible ? [] : shown));
    panel.replaceChildren(content, ...(visible ? shown : []));
  }

  return {
    panel, guide,
    focus() { if (!panel.hidden) title.focus(); },
    setSiteConnection(values: Partial<SiteConnection>) {
      site = values;
      render();
    },
    /** `visible`: no session is open. `missing`: the workstation is gone. `resuming`: the site comes back by itself. */
    update(visible: boolean, missing: Absence | undefined, available: boolean, resuming: boolean, repository?: RepositoryPanel) {
      state = { visible, missing, available, resuming, repository };
      render();
    },
  };
}
