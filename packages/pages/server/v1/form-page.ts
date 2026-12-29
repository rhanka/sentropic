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

/** `same-origin`: under `no-referrer`, a browser sends the form with `Origin: null`, which the site refuses. */
const headers = {
  'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

/** A page without script. `heading` and `body` are HTML. */
export const formPage = (say: Say, heading: string, body: string, status = 200) => new Response(
  `<!doctype html><html lang="${say('fr', 'en')}"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1"><title>${heading}</title>
  <main><h1>${heading}</h1>${body}</main></html>`, { status, headers });

export const signedInAs = (say: Say, actor: SiteActor) =>
  say(`Tu es connecté avec ${plainLine(actor.email || actor.name)}.`, `You are signed in as ${plainLine(actor.email || actor.name)}.`);

export const readOnlyPage = (say: Say) => formPage(say, say('Les changements sont arrêtés pour le moment.', 'Changes are paused for now.'),
  `<p>${say("Rien n'a changé. Réessaie plus tard.", 'Nothing has changed. Try again later.')}</p>`, 503);

/** After a failure nobody knows whether the change was saved. The link reads the state again and sends no form. */
export const failurePage = (say: Say, changing: boolean, here: string) => formPage(say, changing
  ? say("Le changement n'a pas pu être confirmé.", 'The change could not be confirmed.')
  : say("L'état actuel n'a pas pu être lu.", 'The current state could not be read.'),
`<p><a href="${here}">${say('Recharge cette page pour voir son état actuel.', 'Reload this page to see its current state.')}</a></p>`, 503);
