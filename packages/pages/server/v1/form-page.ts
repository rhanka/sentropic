import { createHash } from 'node:crypto';
import type { SiteActor } from '../ports.ts';

/** Gives the text in the language of the browser. */
export type Say = (fr: string, en: string) => string;

/** The rule of the site (shell/svelte/src/locale.ts): the first of the two languages the browser asks for, else French. */
export function sayFor(acceptLanguage: string | null | undefined): Say {
  for (const language of (acceptLanguage ?? '').toLowerCase().split(',')) {
    const primary = language.trim().split(/[-;]/, 1)[0];
    if (primary === 'en') return (_fr, en) => en;
    if (primary === 'fr') break;
  }
  return (fr) => fr;
}

const escaped = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** A text written by a person, on one line. The characters that change the direction of the text are left out. */
export const plainLine = (text: string) => escaped(text.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
  .replace(/[\s\p{Cc}]+/gu, ' ').trim());

/** The title of a page between quotes, or `otherwise` when it has none. */
export function quotedTitle(say: Say, title: string | null, otherwise: string) {
  const line = plainLine(title ?? '') || otherwise;
  return line && say(`« ${line} »`, `"${line}"`);
}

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
  display: grid; justify-items: center; align-content: start; gap: 1.25rem; padding: 2.5rem 1rem 3rem;
  color: var(--ink); background: var(--page); overflow-wrap: anywhere;
  font: 1rem/1.5 Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
small { font-size: .875rem; color: var(--soft); }
header { display: flex; align-items: center; gap: .75rem; font-weight: 700; line-height: 1.1; }
header small { display: block; margin-top: .125rem; font-size: .75rem; font-weight: 600; }
header svg { width: 2rem; height: 2rem; fill: var(--logo); }
main { display: grid; gap: .75rem; width: 100%; max-width: 32rem; padding: 2rem; background: var(--card); border: 1px solid var(--line); border-radius: .5rem; }
h1 { margin-bottom: .25rem; font-size: 1.25rem; line-height: 1.25; text-wrap: balance; }
form { padding-top: .25rem; }
a { display: inline-block; color: var(--link); text-underline-offset: .15em; }
button {
  min-height: 2.25rem; padding: .25rem 1rem; border: 1px solid transparent; border-radius: .375rem;
  color: var(--on); background: var(--blue); font: inherit; font-size: .9375rem; font-weight: 600; line-height: 1.2; cursor: pointer;
}
button:hover { background: var(--blue-2); }
/* Closing is neutral. Blocking, and deleting (the form without an address), are red. */
form[action="?to=private"] button { color: var(--ink); background: var(--page); border-color: var(--edge); }
form[action="?to=private"] button:hover { background: var(--hover); }
form[action="?to=block"] button, form:not([action]) button { background: var(--red); }
form[action="?to=block"] button:hover, form:not([action]) button:hover { background: var(--red-2); }
:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
@media (max-width: 36rem) {
  main { padding: 1.5rem 1.25rem; }
  a { padding: .625rem 0; }
  button { width: 100%; min-height: 2.75rem; }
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
const shapes = [0, 82.7, 165.8].map((y, row) => [0, 82.7, 165.8].map((x, column) =>
  (row + column) % 2 ? `<circle cx="${x + 31.9}" cy="${y + 31.9}" r="31.9" opacity=".6"/>`
    : `<rect x="${x}" y="${y}" width="63.8" height="63.8" rx="10"/>`).join('')).join('');
const brand = `<header><svg width="32" height="32" viewBox="0 0 229.5 229.5" aria-hidden="true">${shapes}</svg><span>Sentropic<small>Pages</small></span></header>`;

/** `same-origin`: under `no-referrer`, a browser sends the form with `Origin: null`, which the site refuses. */
const headers = {
  'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'same-origin', 'Cache-Control': 'no-store',
  'Content-Security-Policy': `default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; style-src 'sha256-${styleHash}'`,
};

/** A page without script. `heading` and `body` are HTML. */
export const formPage = (say: Say, heading: string, body: string, status = 200) => new Response(
  `<!doctype html><html lang="${say('fr', 'en')}"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1"><title>${heading}</title><style>${style}</style>
  ${brand}<main><h1>${heading}</h1>${body}</main></html>`, { status, headers });

export const signedInAs = (say: Say, actor: SiteActor) =>
  say(`Compte utilisé : ${plainLine(actor.email || actor.name)}.`, `Account in use: ${plainLine(actor.email || actor.name)}.`);

export const readOnlyPage = (say: Say) => formPage(say, say('Les changements sont arrêtés pour le moment', 'Changes are paused for now'),
  `<p>${say("Rien n'a changé. Réessayez plus tard.", 'Nothing has changed. Try again later.')}</p>`, 503);

/** After a failure nobody knows whether the change was saved. The link reads the state again and sends no form. */
export const failurePage = (say: Say, changing: boolean, here: string) => formPage(say, changing
  ? say("Le changement n'a pas pu être confirmé", 'The change could not be confirmed')
  : say("L'état actuel n'a pas pu être lu", 'The current state could not be read'),
`<p><a href="${here}">${say("Rechargez pour voir l'état actuel.", 'Reload to see the current state.')}</a></p>`, 503);
