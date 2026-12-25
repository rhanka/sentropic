import type { MessageKey } from '../i18n/messages.ts';
import { localeOf, setText } from '../i18n/text.ts';
import { action } from '../session-controls/view.ts';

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

const statusCommand = 'h2a remote status';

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

/** `read` asks the site again for its connection values. */
export function sessionEmptyState(doc: Document, read: () => void) {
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
  let failure = false;
  let commands: string | undefined;
  let drawnCommands: string | undefined;
  let drawnLang: string | undefined;
  let state: { visible: boolean; linked: boolean; available: boolean; why?: 'resuming' | 'halted' } =
    { visible: false, linked: false, available: false };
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

  const again = action(panel, 'empty.again', () => {
    site = undefined;
    failure = false;
    render();
    read();
  });

  const render = () => {
    const lang = localeOf(doc);
    panel.hidden = !state.visible;
    again.hidden = state.why !== undefined || state.linked;
    if (state.why) {
      setText(title, state.why === 'resuming' ? 'terminal.resuming' : 'empty.none');
      commands = undefined;
      setText(message, state.why === 'resuming' ? 'empty.resuming' : 'stop.restart');
    } else if (!state.linked) {
      setText(title, 'empty.none');
      const missing = missingSiteValues(site);
      commands = site && connectCommands(site as SiteConnection);
      if (commands) setText(message, 'empty.commands');
      else if (!site) setText(message, failure ? 'empty.failed' : 'empty.loading');
      // The normal answer of production: it says nothing about the workstations already enrolled.
      else if (missing.length === 1 && site.enrolmentRef === undefined) {
        commands = statusCommand;
        setText(message, ['empty.status', 'empty.ask']);
      } else setText(message, 'empty.incomplete');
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
    setText(again, 'empty.again');
    if (commands === undefined || !state.visible) {
      snippet.remove();
      copy.remove();
      feedback.remove();
      feedback.textContent = '';
    } else {
      code.textContent = commands;
      again.before(snippet, copy, feedback);
    }
  };

  return {
    panel,
    setSiteConnection(values: Partial<SiteConnection>) {
      site = values;
      failure = false;
      render();
    },
    setSiteConnectionFailed() {
      site = undefined;
      failure = true;
      render();
    },
    /** `why`: the site comes back by itself, or everything was stopped and the person starts Remote again on the workstation. */
    update(visible: boolean, linked: boolean, available: boolean, why?: 'resuming' | 'halted') {
      state = { visible, linked, available, why };
      render();
    },
  };
}
