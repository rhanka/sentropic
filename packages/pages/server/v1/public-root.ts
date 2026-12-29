import type { IncomingMessage } from 'node:http';
import { formPage, plainLine, sayFor } from './form-page.ts';

function publicPage(req: IncomingMessage, heading: string, body: string, status: number) {
  const response = formPage(sayFor(req.headers['accept-language']), heading, body, status);
  const csp = response.headers.get('content-security-policy');
  if (csp) response.headers.set('Content-Security-Policy', csp.replace("form-action 'self'", "form-action 'none'"));
  response.headers.set('Referrer-Policy', 'no-referrer');
  return req.method === 'HEAD' ? new Response(null, response) : response;
}

export function publicNotFound(req: IncomingMessage) {
  const say = sayFor(req.headers['accept-language']);
  return publicPage(req, say('Page introuvable', 'Page not found'), '', 404);
}

export function publicRoot(req: IncomingMessage, path: string, contact: string) {
  if (path !== '/' || (req.method !== 'GET' && req.method !== 'HEAD')) return publicNotFound(req);
  const say = sayFor(req.headers['accept-language']);
  const subject = '[Signalement Pages] <page id>';
  const recipient = encodeURIComponent(contact).replace('%40', '@');
  const link = `<a href="mailto:${recipient}?subject=${encodeURIComponent(subject)}">${plainLine(contact)}</a>`;
  return publicPage(req, 'Sentropic Pages', `<p>${say(
    'Sentropic héberge ces pages. Leurs propriétaires les écrivent.',
    'Sentropic hosts these pages. Their owners write them.')}</p><p>${say(
    `Un problème avec une page ? Écrivez à ${link} en collant son lien.`,
    `A problem with a page? Write to ${link} and paste the page link.`)}</p><p>${say(
    `Utilisez l’objet <code>${plainLine(subject)}</code> en remplaçant <code>&lt;page id&gt;</code> par l’identifiant de la page.`,
    `Use the subject <code>${plainLine(subject)}</code> and replace <code>&lt;page id&gt;</code> with the page ID.`)}</p>`, 200);
}
