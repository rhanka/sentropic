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

const labels = {
  en: {
    title: 'Connect a workstation',
    message: "Run these commands in a terminal on the workstation. The agent then runs in the background. Replace 'SESSION_NAME' with the native session name.",
    loading: 'Reading the connection values…',
    failedLoad: 'The connection values could not be read. Reload the page.',
    lockedButton: 'The site is locked. Use the button at the top of this page first; no workstation can connect before that.',
    lockedWaiting: 'The site is locked. Wait for the message at the top of this page to clear; no workstation can connect before that.',
    missing: (names: string[]) => `Missing on this site: ${names.join(', ')}.`,
    copy: 'Copy commands', copied: 'Commands copied', failed: 'Select the commands and copy them manually.',
    select: 'Select a session', open: 'Choose a session from the list to view its live terminal.',
    waiting: 'No sessions available',
    start: "Share a session by its native name, replacing 'SESSION_NAME' in the command.",
  },
  fr: {
    title: 'Connecter un poste de travail',
    message: "Exécute ces commandes dans un terminal sur le poste. L'agent tourne alors en arrière-plan. Remplace 'SESSION_NAME' par le nom natif de la session.",
    loading: 'Lecture des valeurs de connexion…',
    failedLoad: 'Les valeurs de connexion n\'ont pas pu être lues. Recharge la page.',
    lockedButton: 'Le site est verrouillé. Utilise d\'abord le bouton en haut de cette page ; aucun poste ne peut se connecter avant.',
    lockedWaiting: 'Le site est verrouillé. Attends que le message en haut de cette page disparaisse ; aucun poste ne peut se connecter avant.',
    missing: (names: string[]) => `Manquant sur ce site : ${names.join(', ')}.`,
    copy: 'Copier les commandes', copied: 'Commandes copiées', failed: 'Sélectionne les commandes et copie-les manuellement.',
    select: 'Sélectionner une session', open: 'Choisis une session dans la liste pour afficher son terminal en direct.',
    waiting: 'Aucune session disponible',
    start: "Partage une session par son nom natif, en remplaçant 'SESSION_NAME' dans la commande.",
  },
};

export function sessionEmptyState(doc: Document) {
  const panel = Object.assign(doc.createElement('section'), { className: 'st-empty-state', hidden: true });
  const content = Object.assign(doc.createElement('div'), { className: 'st-empty-state__content' });
  const title = Object.assign(doc.createElement('h2'), { className: 'st-empty-state__title' });
  const message = Object.assign(doc.createElement('p'), { className: 'st-empty-state__message' });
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
  let state: { visible: boolean; linked: boolean; available: boolean; locked?: 'button' | 'waiting' } =
    { visible: false, linked: false, available: false };
  const copy = action(panel, '', async () => {
    const lang = doc.documentElement.lang === 'fr' ? 'fr' : 'en';
    const text = labels[lang];
    if (commands === undefined) return;
    const copied = commands;
    try {
      await doc.defaultView!.navigator.clipboard.writeText(copied);
      if (commands === copied && lang === (doc.documentElement.lang === 'fr' ? 'fr' : 'en')) {
        feedback.textContent = text.copied;
      }
    } catch {
      if (commands === copied && lang === (doc.documentElement.lang === 'fr' ? 'fr' : 'en')) {
        feedback.textContent = text.failed;
      }
    }
  });

  const render = () => {
    const lang = doc.documentElement.lang === 'fr' ? 'fr' : 'en';
    const text = labels[lang];
    panel.hidden = !state.visible;
    if (state.locked) {
      title.textContent = text.title;
      commands = undefined;
      message.textContent = state.locked === 'button' ? text.lockedButton : text.lockedWaiting;
    } else if (!state.linked) {
      title.textContent = text.title;
      const missing = missingSiteValues(site);
      commands = missing.length || !site ? undefined : connectCommands(site as SiteConnection);
      message.textContent = commands ? text.message
        : failure ? text.failedLoad
        : site === undefined ? text.loading
        : text.missing(missing);
    } else if (state.available) {
      title.textContent = text.select;
      message.textContent = text.open;
      commands = undefined;
    } else {
      title.textContent = text.waiting;
      message.textContent = text.start;
      commands = shareCommand;
    }
    if (commands !== drawnCommands || lang !== drawnLang) feedback.textContent = '';
    drawnCommands = commands;
    drawnLang = lang;
    copy.textContent = text.copy;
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
      failure = false;
      render();
    },
    setSiteConnectionFailed() {
      // Keep values already read: a later failed re-read must not erase them.
      if (site === undefined) failure = true;
      render();
    },
    update(visible: boolean, linked: boolean, available: boolean, locked?: 'button' | 'waiting') {
      state = { visible, linked, available, locked };
      render();
    },
  };
}
