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

export function missingSiteValues(site: Partial<SiteConnection> | undefined): string[] {
  return fields
    .filter(([key]) => shellQuoted(site?.[key]) === undefined)
    .map(([, name]) => name);
}

export const shareCommand = "h2a remote on 'SESSION_NAME' --confirm on";

/**
 * What starts Remote again on its workstation, step by step. Nothing without every value of the site: production does not
 * give the reference. `up` is refused while a program runs, and drops what it shares all the same: `down` always comes first.
 */
export function restartCommands(site: Partial<SiteConnection> = {}): readonly string[] | undefined {
  const values = fields.map(([key, name]) => ({ name, value: shellQuoted(site[key]) }));
  if (values.some(({ value }) => value === undefined)) return undefined;
  return [values.map(({ name, value }) => `export ${name}=${value}`).join('\n'), 'h2a remote down', 'h2a remote up --confirm up'];
}

export function connectCommands(site: SiteConnection): string | undefined {
  const quoted = fields.map(([key]) => shellQuoted(site[key]));
  if (quoted.some(value => value === undefined)) return undefined;
  const [meshId, tenantId, endpoint, enrolmentRef] = quoted as string[];
  return [
    'h2a remote identity',
    `export H2A_REMOTE_MESH_ID=${meshId}`,
    `export H2A_REMOTE_TENANT_ID=${tenantId}`,
    `export H2A_REMOTE_ENDPOINT=${endpoint}`,
    `export H2A_REMOTE_ENROLMENT_REF=${enrolmentRef}`,
    'h2a remote up --confirm up',
    'h2a remote status',
    shareCommand,
  ].join('\n');
}

export function sessionEmptyState(doc: Document) {
  const panel = Object.assign(doc.createElement('section'), { className: 'st-empty-state', hidden: true });
  const content = Object.assign(doc.createElement('div'), { className: 'st-empty-state__content' });
  const title = Object.assign(doc.createElement('h2'), { className: 'st-empty-state__title' });
  const message = Object.assign(doc.createElement('p'), { className: 'st-empty-state__message' });
  message.setAttribute('aria-live', 'polite');
  content.append(title, message);
  panel.append(content);
  const snippet = Object.assign(doc.createElement('pre'), { className: 'st-codeSnippet st-typography--align-start', dir: 'ltr' });
  const code = Object.assign(doc.createElement('code'), { className: 'st-codeSnippet__code' });
  snippet.append(code);
  const feedback = Object.assign(doc.createElement('p'), { className: 'st-empty-state__message' });
  feedback.setAttribute('role', 'status');
  let site: Partial<SiteConnection> | undefined;
  let commands: string | undefined;
  let drawnCommands: string | undefined;
  let drawnLang: string | undefined;
  let state: { visible: boolean; missing?: Absence; available: boolean; resuming: boolean } = { visible: false, available: false, resuming: false };
  const copy = action(panel, 'empty.copy', async () => {
    if (commands === undefined) return;
    const copied = commands;
    const lang = localeOf(doc);
    const report = (key: MessageKey) => { if (commands === copied && lang === localeOf(doc)) setText(feedback, key); };
    try {
      await doc.defaultView!.navigator.clipboard.writeText(copied);
      report('empty.copied');
    } catch { report('empty.copyFailed'); }
  });

  const render = () => {
    const lang = localeOf(doc);
    panel.hidden = !state.visible;
    if (state.resuming) {
      setText(title, 'terminal.resuming');
      commands = undefined;
      setText(message, 'empty.resuming');
    } else if (state.missing) {
      setText(title, 'empty.none');
      setText(message, state.missing);
      commands = state.missing === 'workstation.late' ? restartCommands(site)?.join('\n') : undefined;
    } else if (state.available) {
      setText(title, 'empty.select');
      setText(message, 'empty.open');
      commands = undefined;
    } else {
      setText(title, 'empty.waiting');
      setText(message, 'empty.share');
      commands = shareCommand;
    }
    if (commands !== drawnCommands || lang !== drawnLang) feedback.textContent = '';
    drawnCommands = commands;
    drawnLang = lang;
    setText(copy, 'empty.copy');
    if (commands === undefined || !state.visible) {
      snippet.remove();
      copy.remove();
      feedback.remove();
      feedback.textContent = '';
    } else {
      code.textContent = commands;
      panel.append(snippet, copy, feedback);
    }
  };

  return {
    panel,
    setSiteConnection(values: Partial<SiteConnection>) {
      site = values;
      render();
    },
    /** `missing`: no workstation is there. `resuming`: the site comes back by itself. */
    update(visible: boolean, missing: Absence | undefined, available: boolean, resuming: boolean) {
      state = { visible, missing, available, resuming };
      render();
    },
  };
}
