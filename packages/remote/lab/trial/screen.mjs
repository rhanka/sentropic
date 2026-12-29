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
  passing: /L’agent travaille|Liaison|Reconnexion/u, code: '#workstation-code', review: 'Examiner la demande', approve: 'Approuver avec ta passkey', enrolled: /Poste inscrit/u,
};
/** The doubt about a text: Claude has the sentence of the terminal, and the other one only while its conversation cannot be read. */
export const unconfirmed = (tool) => tool === 'claude' ? /Ton texte n’est pas confirmé|On ne sait pas si ton texte est arrivé/u : words.unconfirmed;
export const marks = {
  row: 'button[data-session-id]:not([aria-disabled])', anyRow: '[data-session-id]', field: '#conversation textarea', hint: '#conversation .compose p[role="status"]',
  thread: '#conversation [role="log"]', turn: '#conversation .st-chatMessage', person: '.st-chatMessage--user', text: '.st-chatMessage__text',
};
const site = `https://${process.env.TRIAL_HOST}/`;
const quoted = JSON.stringify;
const pressable = 'button, a[href], [role="button"], [role="menuitem"]';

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
    if (await page.evaluate(`Boolean(lab.find(${quoted(words.expandAll)}, ${quoted(pressable)}))`)) await page.tap(words.expandAll, pressable);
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
/** A conversation that takes longer than this to be there is a failure, and nobody waits for it beyond the second number. */
export const READY_MS = 10_000;
const READY_LIMIT_MS = 15_000;
const plain = (text) => text.replace(/\s+/gu, ' ').trim();
/** The last turn that a fake tool wrote, by its own notes and the rules of sandbox/fake-tool.mjs: what was asked, what it answered. */
export function lastTurn(tool) {
  const noted = events(tool);
  const madeUp = (number) => ({ asked: `made-up question ${number}`, answer: `made-up answer ${number} of ${tool}` });
  for (const { what, id } of noted.toReversed()) {
    if (what === 'answered') {
      const { text } = noted.find((one) => one.what === 'sent' && one.id === id);
      const count = Math.min(200, Number(/^long (\d+)/u.exec(text)?.[1] ?? 0));
      return { asked: plain(text), answer: count ? Array.from({ length: count }, (_, index) => `line ${index + 1} of ${tool}`).join(' ') : /reply OK/u.test(text) ? `OK ${tool}` : plain(`${tool} read: ${text}`) };
    }
    if (what === 'question-closed' && tool !== 'claude') return { asked: 'a check asked for by the trial', answer: 'May I run the made-up command? 1. Yes 2. No' };
    if (what === 'new' && tool === 'vibe') break; // Its new conversation is empty.
    if (what === 'new') return madeUp(1);
    if (what === 'ready') return madeUp(noted.some((one) => one.what === 'new' && one.id === id) ? 1 : 70);
  }
  throw new Error(`${tool} noted no turn: is it started?`);
}
/**
 * Opens a session and waits until its last turn is the one that the tool wrote last and its field takes a text. `readyMs`: how long
 * after the tap. `said`: each sentence that the field showed meanwhile, with its time after the tap: the tool is at rest all along.
 */
export async function openReady(page, tool, title) {
  const { asked, answer } = lastTurn(tool);
  const opened = await openSession(page, title);
  const seen = await page.evaluate(`(async () => {
    const plain = (text) => text.replace(/\\s+/g, ' ').trim();
    const said = [];
    for (const end = ${opened.at + READY_LIMIT_MS}; ; await new Promise((next) => setTimeout(next, 16))) {
      const [node, hint] = [${quoted(marks.field)}, ${quoted(marks.hint)}].map((mark) => document.querySelector(mark));
      const sentence = node ? plain(hint?.innerText || (node.readOnly || node.disabled ? node.placeholder : '')) : 'no field';
      if (sentence !== (said.at(-1)?.says ?? '') && said.length < 80) said.push({ ms: Math.round(lab.now() - ${opened.at}), says: sentence });
      const [before, last] = (${turns}).slice(-2).map(({ who, text }) => who + ' ' + plain(text));
      const there = before === ${quoted(`person ${asked}`)} && last === ${quoted(`tool ${answer}`)};
      if ((there && node && !node.readOnly && !node.disabled && !sentence) || lab.now() > end) return { at: there && !sentence ? lab.now() : null, there, last, said };
    }
  })()`);
  const { at, there, last, said } = seen;
  if (!at) throw new Error(`NOT READY after ${READY_LIMIT_MS / 1_000} s: ${JSON.stringify({ openMs: opened.openMs, lastTurnThere: there, expected: answer, last, said: said.slice(-12) })}`);
  return { ...opened, last: (await conversation(page)).at(-1), readyMs: Math.round(at - opened.at), said };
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
/** What a person sees around the button at this moment: the button, the field, and the row under it. */
const around = (page, name) => page.evaluate(`(() => {
  const node = [...document.querySelectorAll('#conversation button')].findLast((one) => lab.shown(one) && lab.label(one) === ${quoted(name)});
  const box = node?.getBoundingClientRect();
  const field = document.querySelector(${quoted(marks.field)});
  return { button: node ? { open: !node.disabled, x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) } : null,
    field: field && { holds: field.value, closed: field.readOnly || field.disabled }, row: document.querySelector(${quoted(marks.hint)})?.innerText.trim() ?? '' };
})()`);
/** From now on the page notes each touch that reaches it, on what, and each time that a button by the field opens or closes. */
const listen = (page) => page.evaluate(`(() => {
  lab.deaf?.();
  const notes = lab.touches = [];
  const note = (what, fields) => { if (notes.length < 60) notes.push({ at: lab.now(), what, ...fields }); };
  const heard = (event) => { const on = event.composedPath()[0]; const button = on.closest?.('button'); note(event.type, { on: button ? lab.label(button) : on.localName, open: button ? !button.disabled : undefined, y: Math.round(event.clientY) }); };
  const kinds = ['pointerdown', 'pointerup', 'pointercancel', 'click'];
  for (const kind of kinds) addEventListener(kind, heard, true);
  const eye = new MutationObserver((changes) => { for (const { target } of changes) if (target.matches('.compose button')) note(target.disabled ? 'closes' : 'opens', { on: lab.label(target), y: Math.round(target.getBoundingClientRect().y) }); });
  eye.observe(document.querySelector('#conversation'), { subtree: true, attributes: true, attributeFilter: ['disabled'] });
  lab.deaf = () => { eye.disconnect(); for (const kind of kinds) removeEventListener(kind, heard, true); lab.deaf = undefined; };
})()`);
const EFFECT_MS = 2_500;
/**
 * One press on a button by the field, as a person does it. Within a moment something must come of it: a record leaves, the field changes
 * or closes, the button is another one, or the page says a sentence. « The agent works » and the words of the link are none: they come and go without a press.
 * A press without any effect is a failure, whatever the second one does: that one only tells whether a second press works.
 */
export async function press(phone, name) {
  const { page } = phone;
  const from = page.typed.length;
  const once = async () => {
    const before = await around(page, name);
    const { at } = await page.tap(`=${name}`, 'button');
    for (const end = Date.now() + EFFECT_MS; ; await sleep(40)) {
      const now = await around(page, name);
      const effect = page.typed.length > from || !now.button || !now.field || now.field.closed !== before.field?.closed || now.field.holds !== before.field?.holds ||
        (now.row && now.row !== before.row && !words.passing.test(now.row)) || (name !== words.send && !now.button.open);
      if (effect || Date.now() > end) return { at, effect: Boolean(effect), before, now };
    }
  };
  /** The notes of the page, in milliseconds after a moment. */
  const notes = async (since) => (await page.evaluate('lab.touches')).map(({ at, ...one }) => ({ ms: Math.round(at - since), ...one })).filter(({ ms }) => ms > -1_000).slice(0, 30);
  await listen(page);
  try {
    const start = Date.now();
    let first;
    // The button was there to press, and closed before the finger came: nothing was pressed.
    try { first = await once(); } catch (error) {
      if (!/scrollIntoView/u.test(error.message)) throw error;
      throw new Error(`THE BUTTON CLOSED UNDER THE FINGER: ${JSON.stringify({ ...await around(page, name), touches: await notes(start) })}`);
    }
    if (first.effect) return { at: first.at, from };
    const touches = await notes(first.at);
    let second;
    try {
      const again = await once();
      second = again.effect ? 'a second press works' : 'a second press has no effect either';
      if (again.effect) {
        await passkey(phone, () => page.typed.length > from);
        // What it sent must not meet the next step.
        await page.until('the end of the second press', `!document.querySelector(${quoted(marks.field)})?.value`, 10_000).catch(() => { second += ', and its text stays in the field'; });
      }
    } catch (error) { second = `a second press was not possible: ${error.message.split('\n')[0]}`; }
    throw new Error(`THE PRESS HAD NO EFFECT: ${JSON.stringify({ second, atThePress: first.before, afterIt: first.now, touches, records: page.received.filter(({ at, t }) => at >= first.at && !t.startsWith('cat')).slice(0, 12) })}`);
  } finally { await page.evaluate('lab.deaf?.()').catch(() => {}); }
}
/** One tap on the button of the field. Its text leaves at once, or after the passkey. `offeredMs`: how long the button stayed closed for this text. */
export async function send(phone, text) {
  const { page } = phone;
  await write(page, text);
  const written = Date.now();
  const offeredMs = Math.max(0, Math.round(await page.until('the text may leave', `lab.find(${quoted(`=${words.send}`)}, 'button')`, 10_000) - written));
  const { at, from } = await press(phone, words.send);
  const asked = await passkey(phone, () => page.typed.length > from);
  return { at, from, asked, offeredMs };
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
  await press(phone, tool === 'claude' ? words.send : words.retry);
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
