import { createHash } from 'node:crypto';
import type { Reason } from './public-rules.ts';

const style = `/* Plain pages of Sentropic Pages: open, close, block, delete, refusals. No script, no outside file.
   formPage puts this text, unchanged, in its style element. The security header allows it by its hash. */
:root {
  color-scheme: light dark;
  --page: #f8fafc; --card: #fff; --ink: #0f172a; --soft: #475569; --line: #e2e8f0; --edge: #94a3b8;
  --blue: #0069a8; --blue-2: #003665; --on: #fff; --link: #0069a8; --logo: #133d5e;
  --red: #dc2626; --red-2: #b91c1c; --hover: #e2e8f0;
}
* { box-sizing: border-box; margin: 0; }
body {
  min-width: 0;
  color: var(--ink); background: var(--page); overflow-wrap: anywhere;
  font: 1rem/1.5 Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
small { font-size: .875rem; color: var(--soft); }
header {
  display: flex; align-items: center; justify-content: flex-start; gap: .75rem;
  width: 100%; min-height: 3.75rem; padding: .625rem 1rem;
  background: var(--card); border-bottom: 1px solid var(--line);
  font-weight: 700; line-height: 1.1;
}
header small { display: block; margin-top: .125rem; font-size: .75rem; font-weight: 600; }
header svg { flex: none; width: 2rem; height: 2rem; fill: var(--logo); }
main { display: grid; gap: .75rem; width: calc(100% - 2rem); min-width: 0; max-width: 34rem; margin: 2rem auto; padding: 2rem; background: var(--card); border: 1px solid var(--line); border-radius: .5rem; }
h1 { margin-bottom: .25rem; font-size: 1.375rem; line-height: 1.25; }
.plain-title { display: flex; align-items: baseline; gap: .625rem; }
.plain-title .icon { align-self: center; width: 1.25rem; height: 1.25rem; }
.icon {
  width: 1rem; height: 1rem; flex: none; fill: none; stroke: currentColor;
  stroke-width: 2; stroke-linecap: round; stroke-linejoin: round;
}
.plain-value {
  display: block; min-width: 0; max-width: 100%; padding: .625rem .75rem;
  overflow-x: auto; white-space: nowrap; user-select: text;
  background: var(--page); border: 1px solid var(--line); border-radius: .375rem;
  font-family: ui-monospace, monospace;
}
.plain-actions { display: flex; flex-wrap: wrap; gap: .5rem; margin-top: .25rem; }
form { margin: 0; }
a { display: inline-block; color: var(--link); text-underline-offset: .15em; }
button, .plain-button {
  display: inline-flex; align-items: center; justify-content: center; gap: .5rem;
  min-height: 2.25rem; padding: .25rem 1rem; border: 1px solid transparent; border-radius: .375rem;
  color: var(--on); background: var(--blue); font: inherit; font-size: .9375rem; font-weight: 600; line-height: 1.2; cursor: pointer; text-decoration: none;
}
button:hover, .plain-button:hover { background: var(--blue-2); }
.plain-button.secondary { color: var(--ink); background: var(--page); border-color: var(--edge); }
.plain-button.secondary:hover { background: var(--hover); }
/* Closing is neutral. Blocking, and deleting (the form without an address), are red. */
form[action="?to=private"] button { color: var(--ink); background: var(--page); border-color: var(--edge); }
form[action="?to=private"] button:hover { background: var(--hover); }
form[action="?to=block"] button, form:not([action]) button { background: var(--red); }
form[action="?to=block"] button:hover, form:not([action]) button:hover { background: var(--red-2); }
:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
@media (max-width: 36rem) {
  main { margin-block: 1rem; padding: 1.25rem; }
  a:not(.plain-button) { padding: .625rem 0; }
  button, .plain-button { min-height: 2.75rem; }
}
@media (pointer: coarse) {
  button, .plain-button { min-height: 2.75rem; }
}
@media (prefers-color-scheme: dark) {
  :root {
    --page: #080c10; --card: #13191f; --ink: #eff2f5; --soft: #b2b8bf; --line: #2e343a; --edge: #5b636c;
    --blue: #008ed8; --blue-2: #2fa7f3; --on: #0b1015; --link: #4fadef; --logo: #fff;
    --red: #e9504d; --red-2: #f66d67; --hover: #292e35;
  }
}
`;
const styleHash = createHash('sha256').update(style).digest('base64');
const policy = `default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; style-src 'sha256-${styleHash}'`;

const icons = {
  open: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  cancel: '<path d="M18 6 6 18M6 6l12 12"/>',
  view: '<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  checking: '<path d="M21 12a9 9 0 1 1-6.219-8.56"/>',
  refresh: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
  alert: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  accept: '<path d="M20 6 9 17l-5-5"/>',
  account: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  back: '<path d="m12 19-7-7 7-7M19 12H5"/>',
};
const icon = (name: keyof typeof icons) =>
  `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${icons[name]}</svg>`;
const shapes = [0, 82.7, 165.8].map((y, row) => [0, 82.7, 165.8].map((x, column) =>
  (row + column) % 2 ? `<circle cx="${x + 31.9}" cy="${y + 31.9}" r="31.9" opacity=".6"/>`
    : `<rect x="${x}" y="${y}" width="63.8" height="63.8" rx="10"/>`).join('')).join('');
const brand = `<header><svg class="brand-logo" width="32" height="32" viewBox="0 0 229.5 229.5" aria-hidden="true">${shapes}</svg><span class="brand-name">Sentropic<small>Pages</small></span></header>`;

type Label = readonly [fr: string, en: string, icon: keyof typeof icons];
const publishingFailed = ['Publication impossible', 'Publishing failed', 'alert'] as const;
const headings = {
  question: ['Rendre publique ?', 'Make public?', 'open'],
  open: ['Page publique', 'Public page', 'open'],
  checking: ['Vérification…', 'Checking…', 'checking'],
  refused: ['Page refusée', 'Page refused', 'alert'],
  closed: ['Page privée', 'Private page', 'lock'],
  suspended: ['Publication suspendue', 'Publishing suspended', 'clock'],
  rate_limited: ['Trop d’essais', 'Too many attempts', 'clock'],
  invalid_request: ['Lien incorrect', 'Invalid link', 'alert'],
  page_not_found: ['Page introuvable', 'Page not found', 'alert'],
  unreadable: ['État indisponible', 'Status unavailable', 'alert'],
  provider_unavailable: ['Vérification indisponible', 'Check unavailable', 'alert'],
  email_not_verified: publishingFailed,
  limit_exceeded: publishingFailed,
  pages_read_only: ['Publication impossible', 'Publishing failed', 'lock'],
  not_confirmed: publishingFailed,
  not_published: publishingFailed,
  own_account: publishingFailed,
  blocked: ['Compte bloqué', 'Account blocked', 'lock'],
  block: ['Bloquer le compte ?', 'Block account?', 'lock'],
  accept: ['Accepter la version ?', 'Accept this version?', 'accept'],
  refuse: ['Refuser la version ?', 'Refuse this version?', 'alert'],
  lift: ['Lever la suspension ?', 'Lift the suspension?', 'clock'],
  delete_sign_in: ['Connectez-vous pour confirmer cette suppression', 'Sign in to confirm this deletion', 'account'],
  delete_invalid: ["Ce lien n'est plus valable, ou appartient à un autre compte",
    'This link is no longer valid, or belongs to another account', 'alert'],
  delete_approved: ['Votre accord est enregistré', 'Your approval is saved', 'accept'],
  delete: ['Supprimer cette page ?', 'Delete this page?', 'alert'],
  visitor_closed: ['Page indisponible', 'Page unavailable', 'lock'],
  public_root: ['Sentropic Pages', 'Sentropic Pages', 'open'],
} satisfies Record<string, Label>;

const controls = {
  publish: ['Rendre publique', 'Make public', 'open'],
  close: ['Rendre privée', 'Make private', 'lock'],
  cancel: ['Annuler', 'Cancel', 'cancel'],
  view: ['Voir', 'View', 'view'],
  retry: ['Réessayer', 'Try again', 'refresh'],
  refresh: ['Actualiser', 'Refresh', 'refresh'],
  block: ['Bloquer', 'Block', 'lock'],
  unblock: ['Débloquer', 'Unblock', 'open'],
  accept: ['Accepter', 'Accept', 'accept'],
  refuse: ['Refuser', 'Refuse', 'cancel'],
  lift: ['Lever', 'Lift', 'accept'],
  switch: ['Autre compte', 'Other account', 'account'],
  my_pages: ['Mes pages', 'My pages', 'back'],
  sign_in: ['Connexion', 'Sign in', 'account'],
  delete: ['Supprimer', 'Delete', 'cancel'],
} satisfies Record<string, Label>;

const reasonLabels = {
  password_field: ['Champ de mot de passe', 'Password field'],
  card_field: ['Champ de carte bancaire', 'Card number field'],
  program_link: ['Programme ou commande à lancer', 'Program or command to run'],
  leaves_page: ['Redirection automatique vers un site', 'Automatic redirect to another site'],
  hidden_code: ['Code caché', 'Hidden code'],
  secret: ['Clé secrète', 'Secret key'],
  too_large: ['Page trop volumineuse', 'Page too large'],
  collects: ['Données sensibles envoyées ailleurs', 'Sensitive data sent elsewhere'],
  administrator: ['Refus par un administrateur', 'Refused by an administrator'],
  not_checked: ['Vérification impossible', 'Unable to check'],
  markup_limit: ['Balisage trop volumineux', 'Markup too large'],
} satisfies Record<Reason['code'] | NonNullable<Reason['detail']>, [string, string]>;

export type PlainScreen = keyof typeof headings;
export type PlainAction = { code: keyof typeof controls } & ({ href: string } | { post: string | null });
type Values = {
  title?: string | null;
  fallbackTitle?: string;
  artifactId?: string;
  address?: string;
  previous?: boolean;
  reason?: Reason;
  administratorRequired?: boolean;
  retryAfterSeconds?: number | null;
  maxOpenPages?: number;
  publicAcceptance?: boolean;
  refusalSuspends?: boolean;
  contact?: string;
  actions?: readonly PlainAction[];
};

const escaped = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const attribute = (text: string) => escaped(text).replaceAll('&#38;', '&amp;');
const plainLine = (text: string) => text.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
  .replace(/[\s\p{Cc}]+/gu, ' ').trim();
const paragraph = (text: string) => `<p>${text}</p>`;
const codeBox = (text: string) =>
  `<code class="plain-value" tabindex="0" title="${attribute(text)}">${escaped(text)}</code>`;

function locale(acceptLanguage: string | null | undefined) {
  for (const language of (acceptLanguage ?? '').toLowerCase().split(',')) {
    const primary = language.trim().split(/[-;]/, 1)[0];
    if (primary === 'en') return 'en';
    if (primary === 'fr') break;
  }
  return 'fr';
}
type Say = (fr: string, en: string) => string;

function retry(say: Say, seconds: number) {
  const wait = seconds < 60 ? `${seconds} s` : seconds < 3600 ? `${Math.ceil(seconds / 60)} min`
    : seconds < 86400 ? `${Math.ceil(seconds / 3600)} h` : say(`${Math.ceil(seconds / 86400)} j`, `${Math.ceil(seconds / 86400)} d`);
  return say(`Réessayez dans ${wait}.`, `Try again in ${wait}.`);
}

const reportSubject = (id: string) => `[Signalement Pages] ${id}`;
export const reportUrl = (contact: string, id: string) =>
  `mailto:${encodeURIComponent(contact)}?subject=${encodeURIComponent(reportSubject(id))}`;
