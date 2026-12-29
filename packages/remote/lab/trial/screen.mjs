// The one place that knows the screen of PR 1423: its words (packages/remote/src/ui/i18n/messages.ts and chat/words.ts, French) and its
// marks. When the screen changes, this file changes and no other. Written against e873aee0f5.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

export const words = {
  send: 'Envoyer le message', checked: "J'ai vérifié sur mon poste, reprendre", retry: 'Réessayer', clear: 'Effacer ici',
  list: 'Portefeuilles et conversations', more: 'Options des portefeuilles', expandAll: 'Tout développer', older: 'Messages précédents',
  command: 'Commence par un mot', oneLine: 'Mets ton texte sur une seule ligne', kept: 'Ton texte n’est pas parti', keptUnread: 'Non envoyé',
  unconfirmed: /On ne sait pas si ton texte est arrivé/u, cut: 'Reconnexion du chat', cutField: 'Liaison coupée',
  gone: /n’est plus partagée|retirée du partage|Conversation fermée|Conversation indisponible/u,
  away: /poste absent|n’est plus relié|Aucun poste connecté/u,
  stop: 'Couper Remote', confirmStop: 'Confirmer l’arrêt', stopped: 'Tu as tout arrêté', reopen: 'Rouvrir avec ma passkey', menu: 'Menu',
  code: '#workstation-code', review: 'Examiner la demande', approve: 'Approuver avec ta passkey', enrolled: /Poste inscrit/u,
};
/** The doubt about a text: Claude has the sentence of the terminal, and the other one only while its conversation cannot be read. */
export const unconfirmed = (tool) => tool === 'claude' ? /Ton texte n’est pas confirmé|On ne sait pas si ton texte est arrivé/u : words.unconfirmed;
export const marks = {
  row: 'button[data-session-id]:not([aria-disabled])', anyRow: '[data-session-id]', field: '#conversation textarea', hint: '#conversation .compose p[role="status"]',
  thread: '#conversation [role="log"]', turn: '#conversation .st-chatMessage', person: '.st-chatMessage--user', text: '.st-chatMessage__text',
};
const site = `https://${process.env.TRIAL_HOST}/`;
const quoted = JSON.stringify;
const press = 'button, a[href], [role="button"], [role="menuitem"]';

/** Everything that a person reads now, as one text. */
export const said = (page) => page.evaluate('document.body.innerText.replace(/\\s+/g, " ")');
export const saying = (page, label, words, limitMs) => page.until(label, `${words}.test(document.body.innerText)`, limitMs);
const row = (title) => `lab.find(${quoted(title)}, ${quoted(marks.row)})`;
const listed = (title) => `lab.all().some((node) => node.matches(${quoted(marks.anyRow)}) && lab.shown(node) && lab.label(node).includes(${quoted(title)}))`;

/** Signs in when the site asks for it, then waits for the list, or for the page that says why there is none. */
export async function openSite(page) {
  const from = Date.now();
  await page.send('Page.navigate', { url: site });
  const there = `lab.all().some((node) => node.matches(${quoted(marks.anyRow)})) || (document.querySelector('#main-panel') && lab.find(${quoted(`=${words.menu}`)}, 'button')) || /${words.away.source}/u.test(document.body.innerText)`;
  await page.until('the sign-in screen or the site', `lab.find('passkey', 'button') || ${there}`, 30_000);
  const signsIn = await page.evaluate("Boolean(lab.find('passkey', 'button')) && !document.querySelector('#main-panel')");
  if (signsIn) await page.tap('passkey', 'button');
  return { signsIn, listMs: Math.round(await page.until('the site', there, 30_000) - from) };
}
/** Brings the list, with its portfolios open. */
export async function showList(page) {
  if (await page.evaluate(`Boolean(lab.find(${quoted(`=${words.list}`)}, 'button'))`)) { await page.tap(`=${words.list}`, 'button'); await sleep(400); }
  if (await page.evaluate(`Boolean(lab.find(${quoted(words.more)}, 'button'))`)) {
    await page.tap(words.more, 'button');
    await sleep(200);
    if (await page.evaluate(`Boolean(lab.find(${quoted(words.expandAll)}, ${quoted(press)}))`)) await page.tap(words.expandAll, press);
    else await page.key('Escape', 27);
    await sleep(200);
  }
}
/** Each row of the list: its name with its state, and whether a tap opens it. */
export const rows = (page) => page.evaluate(`lab.all().filter((node) => node.matches(${quoted(marks.anyRow)}) && lab.shown(node)).map((node) => ({ says: lab.label(node), opens: node.matches(${quoted(marks.row)}) }))`);
export async function openSession(page, title, limitMs = 15_000) {
  if (!await page.evaluate(`Boolean(${row(title)})`)) await showList(page);
  await page.until(`the row ${title}`, row(title), limitMs);
  const { at } = await page.tap(title, marks.row);
  const shown = await page.until('the session', `document.querySelector('#conversation') && !document.querySelector('#conversation').hidden && (${turns}).length`, 10_000).catch(() => null);
  return { at, openMs: shown && Math.round(shown - at), last: (await conversation(page)).at(-1), says: shown ? undefined : (await said(page)).slice(0, 600) };
}
const turns = `[...document.querySelectorAll(${quoted(marks.turn)})].map((node) => ({ who: node.matches(${quoted(marks.person)}) ? 'person' : 'tool', text: node.querySelector(${quoted(marks.text)})?.innerText.trim() ?? '' }))`;
/** What the conversation shows, turn after turn. */
export const conversation = (page) => page.evaluate(turns);
export const times = async (page, who, text) => (await conversation(page)).filter((turn) => turn.who === who && turn.text === text).length;
export const seenTurn = (page, who, text, limitMs) => page.until(`« ${text} » in the conversation`, `(${turns}).some(({ who, text }) => who === ${quoted(who)} && text === ${quoted(text)})`, limitMs);
/** Until the conversation holds more of these turns than before: the same answer can be there from a former walk. */
export const moreTurns = (page, who, text, before, limitMs) => page.until(`« ${text} » once more in the conversation`, `(${turns}).filter((turn) => turn.who === ${quoted(who)} && turn.text === ${quoted(text)}).length > ${before}`, limitMs);
export const isListed = (page, title) => page.evaluate(listed(title));

/** Whether a button is there to press, by its exact name. */
export const offers = (page, name) => page.evaluate(`Boolean(lab.find(${quoted(`=${name}`)}, 'button'))`);
export const field = (page) => page.evaluate(`(() => { const node = document.querySelector(${quoted(marks.field)}); return node && { holds: node.value, invites: node.placeholder, closed: node.readOnly || node.disabled, hint: document.querySelector(${quoted(marks.hint)})?.innerText.trim() ?? '', sends: Boolean(lab.find(${quoted(`=${words.send}`)}, 'button')) }; })()`);
/** Puts a text in the field in the place of what it holds, and sends nothing. */
export async function write(page, text) {
  await page.until('the field open', `(() => { const node = document.querySelector(${quoted(marks.field)}); return node && !node.readOnly && !node.disabled; })()`, 10_000);
  await page.tap('', marks.field);
  await page.evaluate(`document.querySelector(${quoted(marks.field)}).select()`);
  if ((await field(page)).holds) await page.key('Backspace', 8);
  if (text) await page.type(text);
  await sleep(100);
  return await field(page);
}
/** The passkey, when a window asks for it. `enough`: what makes it useless to wait for one. */
export async function passkey({ popup, shut }, enough, limitMs = 4_000) {
  const window = await popup(limitMs, enough);
  if (!window) return false;
  await window.until('the passkey', "lab.find('passkey', 'button')", 10_000);
  await window.tap('passkey', 'button');
  for (const end = Date.now() + 8_000; !window.closed && Date.now() < end;) await sleep(50);
  if (!window.closed) await shut(window).catch(() => {});
  return true;
}
/** One tap on the button of the field. Its text leaves at once, or after the passkey. */
export async function send(phone, text) {
  const { page } = phone;
  await write(page, text);
  const from = page.typed.length;
  const { at } = await page.tap(`=${words.send}`, 'button');
  const asked = await passkey(phone, () => page.typed.length > from);
  return { at, from, asked };
}

/** What gives the field back after a doubt: Claude asks for a look at the workstation, the others offer to send again. */
export const wayBack = (tool) => tool === 'claude' ? words.checked : words.retry;
/** « J'ai vérifié sur mon poste, reprendre »: control comes back, with the passkey or without, and the draft stays. Nothing leaves. */
export async function takeBack(phone) {
  await phone.page.tap(`=${words.checked}`, 'button');
  await passkey(phone);
  await phone.page.until('the text may leave', `lab.find(${quoted(`=${words.send}`)}, 'button')`, 10_000);
}
/** The person sends the same text again after a doubt. `enough`: it arrived, and no passkey is waited for. */
export async function sendAgain(phone, tool, enough) {
  if (tool === 'claude') await takeBack(phone);
  await phone.page.tap(`=${tool === 'claude' ? words.send : words.retry}`, 'button');
  return passkey(phone, enough);
}

/** The approval of a workstation, as the owner gives it: the address, the code, the comparison of the key, the passkey. */
export async function approveWorkstation(phone, { approvalUrl, code, fingerprint }) {
  const { page } = phone;
  if (new URL(approvalUrl).origin !== new URL(site).origin) throw new Error('the address of the request is not the one of the trial site');
  await page.send('Page.navigate', { url: approvalUrl });
  const place = `document.querySelector(${quoted(words.code)})`;
  await page.until('the sign-in screen or the place of the code', `lab.find('passkey', 'button') || ${place}`, 30_000);
  if (!await page.evaluate(`Boolean(${place})`)) { await page.tap('passkey', 'button'); await page.until('the place of the code', place, 30_000); }
  await page.tap('', words.code);
  await page.type(code);
  await page.tap(words.review, 'button');
  await page.until('the request', `lab.find(${quoted(words.approve)}, 'button')`, 10_000);
  const values = await page.evaluate("[...document.querySelectorAll('dd')].map((node) => node.innerText.trim())");
  if (!values.includes(fingerprint)) throw new Error('the page shows the key of another workstation: nothing was approved');
  await page.tap(words.approve, 'button');
  if (!await passkey(phone, undefined, 8_000)) throw new Error('the window of the passkey never opened');
  await saying(page, 'the answer of the site', words.enrolled, 20_000);
  return { compared: 'the same key on both sides' };
}

const exchange = '/exchange';
export const put = (name) => writeFileSync(`${exchange}/${name}`, '');
export const drop = (name) => rmSync(`${exchange}/${name}`, { force: true });
export const read = (name) => { try { return JSON.parse(readFileSync(`${exchange}/${name}`, 'utf8')); } catch { return undefined; } };
export async function awaited(name, limitMs) {
  for (const end = Date.now() + limitMs; !existsSync(`${exchange}/${name}`); await sleep(100)) if (Date.now() > end) throw new Error(`${name} did not come in ${limitMs / 1_000} s`);
  return read(name);
}
/** What a fake tool noted since a moment (sandbox/fake-tool.mjs). */
export function events(tool, from = 0) {
  try { return readFileSync(`${exchange}/events-${tool}.jsonl`, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line)).filter(({ at }) => at >= from); } catch { return []; }
}
export async function event(tool, from, holds, label, limitMs = 5_000) {
  for (const end = Date.now() + limitMs; ; await sleep(20)) {
    const found = events(tool, from).find(holds);
    if (found) return found;
    if (Date.now() > end) throw new Error(`${tool} never had ${label}`);
  }
}
/** One command of the workstation side: this walk says it and waits. h2a runs it by desk.sh, in the sandbox. */
export async function desk(step, command, limitMs = 240_000) {
  drop(`done-${step}`);
  console.log(`>>> h2a, in the sandbox:  desk.sh <exchange> ${step} ${command}`);
  const done = await awaited(`done-${step}`, limitMs);
  if (done.exit !== 0) throw new Error(`« ${command} » ended with ${done.exit}`);
  return done;
}
