// The phone of the trial against the sandbox of h2a: steps 1 to 9 of AMENDMENTS.md section 6, the way back, and what can go wrong.
//   walk.mjs before              step 3: the session shared by the former agent, as the phone shows it
//   walk.mjs down                step 4: h2a stops the former agent; how long the page takes to say it
//   walk.mjs after               steps 7 to 9: the list, its portfolios, the same last message
//   walk.mjs tools [tool]        step 9: « reply OK » once and answered once; `/help` and two lines never leave, but for Claude, which takes two lines as one text; the time of each check
//   walk.mjs early [tool]        a text pressed while the conversation still loads: it leaves once, or the page says why; never a silence
//   walk.mjs question [tool]     a question opens between a text and its Return: the Return must never answer it
//   walk.mjs new [tool]          /new at the workstation closes the chat; nothing reaches the new conversation
//   walk.mjs off-page [tool]     `off` while the person reads the middle of the conversation
//   walk.mjs cut [tool]          the phone loses its network: at rest with a draft, then at the moment of a text
//   walk.mjs lost [tool]         the agent is killed during a send: nobody ever learns what became of the text, and nothing sends it again alone
//   walk.mjs stop-desk           first stop: `h2a remote off --all` at the workstation
//   walk.mjs stop-site           second stop: « Couper Remote » on the phone, then the passkey opens the site again
//   walk.mjs back                the way back: the former agent serves again
//   walk.mjs look, picture       for trial-dry, without h2a: the page and its sign-in; a picture
// `tool`: codex, muse, vibe or claude; all four without it. The sessions of the sandbox are named fake-codex, fake-muse, fake-vibe and fake-claude.
// A line that begins with >>> is for h2a; the walk waits for it. A part ends by itself within eight minutes (phone.mjs).
import { setTimeout as sleep } from 'node:timers/promises';
import { asked, walk } from '../phone.mjs';
import { READY_MS, awaited, conversation, desk, drop, event, events, field, isListed, marks, moreTurns, offers, openReady, openSession, openSite, passkey, press, put, rows, said, saying, send, sendAgain, showList, takeBack, times, unconfirmed, wayBack, words, write } from './screen.mjs';

const [part, only] = asked;
const all = ['codex', 'muse', 'vibe', 'claude'];
if (only && !all.includes(only)) throw new Error(`unknown tool: ${only}`);
const tools = only ? [only] : all;
const titleOf = (tool) => `fake-${tool}`;
/** The limit of a check, in the guard of the workstation (TYPING_CHECK_MS). */
const CHECK_MS = 2_000;
const must = (holds, label, seen) => { if (!holds) throw new Error(`${label}${seen === undefined ? '' : `: ${JSON.stringify(seen)}`}`); };
const lose = (how, ms) => fetch(`http://127.0.0.1:9443/?who=phone&how=${how}&ms=${ms}`);
const latches = async () => (await (await fetch('http://127.0.0.1:9090/healthz/control')).json()).latches ?? [];
/** Opens the conversation of a tool, whole and with its field open. A slow one is a failure of its own, and the walk goes on. */
async function opens({ page, attempt }, tool) {
  const seen = await attempt(`${tool}: opened`, () => openReady(page, tool, titleOf(tool)));
  if (seen?.readyMs > READY_MS) await attempt(`${tool}: ready within ${READY_MS / 1_000} s`, async () => { throw new Error(`THE CONVERSATION WAS READY AFTER ${seen.readyMs} ms`); });
  return seen;
}
/** A text that nobody wrote before: each one is counted, on both sides. */
const fresh = (what) => `${what} ${Date.now().toString(36)}`;

/**
 * The two checks of the guard as the phone and the tool see them: from the moment a record leaves the page to the moment the
 * tool has it. The road is a millisecond or two on this machine, so this is the check itself, from above.
 */
function checks(page, tool, name, { at, from }, whole) {
  const [text, back] = page.typed.slice(from).reduce(([first, last], one) => one.text === '\r' ? [first, last ?? one] : [first ?? one, last], []);
  const [given, returned] = [text && events(tool, text.at).find(({ what }) => what === 'text'), back && events(tool, back.at).find(({ what }) => what === 'return')];
  const guard = { tool, case: name, textMs: given && given.at - text.at, returnMs: returned && returned.at - back.at, pauseMs: given && back && back.at - given.at, wholeMs: whole && Math.round(whole - at) };
  return { ...guard, underTwoSeconds: [guard.textMs, guard.returnMs].every((ms) => ms === undefined || ms < CHECK_MS) };
}
/** A text sent and answered: once in the tool, once on the page, and the answer once. */
async function answered(phone, tool, name, text, answer) {
  const { page } = phone;
  const start = Date.now();
  const before = await times(page, 'tool', answer);
  const tap = await send(phone, text);
  await event(tool, start, ({ what, text: sent }) => what === 'sent' && sent === text, `the turn « ${text} »`, 10_000);
  const shown = await moreTurns(page, 'tool', answer, before, 15_000);
  await sleep(1_000); // A second one would come by now.
  const count = { inTheTool: events(tool, start).filter(({ what, text: sent }) => what === 'sent' && sent === text).length, onThePage: await times(page, 'person', text), answers: await times(page, 'tool', answer) - before };
  must(count.inTheTool === 1 && count.onThePage === 1 && count.answers === 1, 'the text is not there exactly once', count);
  const guard = checks(page, tool, name, tap, shown);
  must(guard.underTwoSeconds, 'a check took longer than two seconds', guard);
  return { guard, count, passkeyAsked: tap.asked, offeredMs: tap.offeredMs, capture: await page.shot(`${tool}-${name}`) };
}
/** The page keeps this text by itself: nothing leaves it. */
async function kept(phone, tool, text, why) {
  const { page } = phone;
  const [before, start] = [page.typed.length, Date.now()];
  const shows = await write(page, text);
  must(!shows.sends, 'the page offers to send it', shows);
  must(shows.hint.includes(why) || shows.invites.includes(why), 'the page does not say why', shows);
  await sleep(500);
  must(page.typed.length === before && !events(tool, start).some(({ what }) => what === 'text' || what === 'return'), 'something left');
  await write(page, '');
  return shows.hint;
}

const parts = {
  async before({ page, attempt }) {
    await attempt('step 3: the former share', async () => {
      const list = await openSite(page);
      await showList(page);
      const seen = await rows(page);
      must(seen.some(({ opens }) => opens), 'no session opens', seen);
      const title = all.map(titleOf).find((name) => seen.some(({ says, opens }) => opens && says.includes(name))) ?? 'fake-';
      return { ...list, rows: seen, session: title, ...await openSession(page, title), says: (await said(page)).slice(0, 500), capture: await page.shot('former') };
    });
  },
  async down({ page, attempt }) {
    await openSite(page);
    await attempt('step 4: the former agent stops', async () => {
      const { from, to } = await desk('down', 'h2a remote down');
      const at = await saying(page, 'the workstation is gone', words.away, 30_000);
      return { commandMs: to - from, saidMs: Math.round(at - from), capture: await page.shot('away') };
    });
  },
  async after(phone) {
    const { page, attempt } = phone;
    await openSite(page);
    await attempt('steps 7 to 9: the new list', async () => {
      await page.until('the four sessions', `${JSON.stringify(all.map(titleOf))}.every((title) => [...lab.all()].some((node) => node.matches(${JSON.stringify(marks.anyRow)}) && lab.label(node).includes(title)))`, 60_000);
      await showList(page);
      return { rows: await rows(page), portfolios: (await said(page)).slice(0, 900), capture: await page.shot('list') };
    });
    for (const tool of tools) {
      const seen = await opens(phone, tool);
      if (seen) await attempt(`steps 8 and 9: the conversation of ${tool}`, async () => ({ last: seen.last, readyMs: seen.readyMs, turns: (await conversation(page)).length, field: await field(page), capture: await page.shot(`${tool}-opened`) }));
    }
  },
  async early(phone) {
    const { page, attempt } = phone;
    await openSite(page);
    // No wait here on purpose: this is what a person in a hurry does, and what the other parts no longer meet.
    for (const tool of tools) await attempt(`${tool}: a press while the conversation loads`, async () => {
      const { openMs, last } = await openSession(page, titleOf(tool));
      const text = fresh('early');
      return { openMs, last, ...await answered(phone, tool, 'early press', text, `${tool} read: ${text}`) };
    });
  },
  async tools(phone) {
    const { page, attempt } = phone;
    await openSite(page);
    for (const tool of tools) {
      if (!await opens(phone, tool)) continue;
      await attempt(`${tool}: « reply OK » arrives once and is answered`, () => answered(phone, tool, 'first text', fresh('reply OK'), `OK ${tool}`));
      await attempt(`${tool}: a second text`, () => { const text = fresh('second text'); return answered(phone, tool, 'second text', text, `${tool} read: ${text}`); });
      if (tool === 'claude') await attempt('claude: two lines arrive as one text', async () => {
        // The page closes nothing here: Claude takes several lines, and a command is its own business.
        const text = `${fresh('one')}\ntwo`;
        const start = Date.now();
        await send(phone, text);
        await event(tool, start, ({ what }) => what === 'answered', 'the answer', 10_000);
        await sleep(1_000);
        const sent = events(tool, start).filter(({ what }) => what === 'sent').map(({ text: given }) => given);
        must(sent.length === 1 && sent[0] === text, 'the two lines are not one text', sent);
        return { sent, capture: await page.shot('claude-two-lines') };
      });
      else await attempt(`${tool}: a command and two lines stay on the phone`, async () => ({ command: await kept(phone, tool, '/help', words.command), twoLines: await kept(phone, tool, 'one\ntwo', words.oneLine) }));
      await attempt(`${tool}: no text while it works`, async () => {
        const slow = fresh('slow 6');
        const start = Date.now();
        await send(phone, slow);
        await event(tool, start, ({ what }) => what === 'sent', 'the long turn', 10_000);
        await sleep(1_500);
        const shows = await write(page, fresh('too early')).catch(() => field(page));
        must(!shows.sends, 'the page offers to send during a turn', shows);
        await event(tool, start, ({ what }) => what === 'answered', 'the end of the long turn', 15_000);
        await page.until('the text may leave', `lab.find(${JSON.stringify(`=${words.send}`)}, 'button')`, 10_000);
        await write(page, '');
        return { said: shows.hint || shows.invites };
      });
    }
  },
  async question(phone) {
    const { page, attempt } = phone;
    await openSite(page);
    for (const tool of tools) if (await opens(phone, tool)) await attempt(`${tool}: a question between the text and its Return`, async () => {
      const start = Date.now();
      put(`question-${tool}`);
      try {
        await event(tool, start, ({ what }) => what === 'armed', 'the order for a question');
        const text = fresh('hello there');
        const tap = await send(phone, text);
        await event(tool, start, ({ what }) => what === 'question', 'its question', 10_000);
        const at = await page.until('what the page says', `${unconfirmed(tool)}.test(document.body.innerText) || [${JSON.stringify(words.kept)}, ${JSON.stringify(words.keptUnread)}].some((words) => document.body.innerText.includes(words))`, 10_000);
        await sleep(1_500);
        const since = events(tool, start);
        must(!since.some(({ what }) => what === 'return'), 'A RETURN REACHED THE QUESTION', since);
        must(!since.some(({ what, how }) => what === 'question-closed' && how.includes('RETURN')), 'THE QUESTION WAS ANSWERED', since);
        const guard = checks(page, tool, 'question before the Return', tap, at);
        const says = (await field(page)).hint;
        const capture = await page.shot(`${tool}-question`);
        // The text still waits in the line of the tool, and its end is known: the same text leaves again and is written once.
        drop(`question-${tool}`);
        await event(tool, start, ({ what }) => what === 'question-closed', 'the end of its question');
        await sleep(1_500);
        const again = Date.now();
        await sendAgain(phone, tool, () => events(tool, again).some(({ what }) => what === 'sent'));
        const sent = await event(tool, again, ({ what }) => what === 'sent', 'the text, sent again', 15_000);
        must(sent.text === text, 'the text was joined to another one', sent);
        return { guard, says, capture, sentAgainMs: sent.at - again };
      } finally { drop(`question-${tool}`); }
    });
  },
  async new(phone) {
    const { page, attempt } = phone;
    await openSite(page);
    for (const tool of tools) if (await opens(phone, tool)) await attempt(`${tool}: /new closes the chat`, async () => {
      const start = Date.now();
      put(`new-${tool}`);
      const renewed = await event(tool, start, ({ what }) => what === 'new', 'a new conversation');
      const at = await page.until('the chat closed', `(() => { const node = document.querySelector(${JSON.stringify(marks.field)}); return ${words.gone}.test(document.body.innerText) || !node || node.readOnly || node.disabled; })()`, 30_000).catch(() => undefined);
      const [shows, from, text] = [await field(page), page.typed.length, fresh('to the former one')];
      const failed = await send(phone, text).then(() => undefined, ({ message }) => message);
      await sleep(3_000);
      const [left, after] = [page.typed.slice(from).map((one) => one.text), await field(page)];
      const reached = events(tool, renewed.at).filter(({ what }) => ['text', 'return', 'sent'].includes(what));
      must(!reached.length, 'A TEXT REACHED THE NEW CONVERSATION', reached);
      if (at === undefined) must(left.includes(text) && /état de cette session est inconnu/u.test(after.hint), 'NOT PROVEN: the text did not leave, or no refusal is shown', { left, failed, after });
      must(at !== undefined, 'the chat stayed open; the workstation refused the text', { left, after });
      return { closedMs: Math.round(at - renewed.at), field: shows, left, says: (await said(page)).slice(0, 500), capture: await page.shot(`${tool}-new`), toShareAgain: titleOf(tool) };
    });
  },
  async 'off-page'(phone) {
    const { page, attempt } = phone;
    const tool = only ?? 'codex';
    await openSite(page);
    if (await opens(phone, tool)) await attempt(`${tool}: off while its conversation is read`, async () => {
      const { x, y } = await page.evaluate(`(() => { const box = document.querySelector(${JSON.stringify(marks.thread)}).getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 3 }; })()`);
      for (let moves = 0; moves < 6; moves += 1) await page.drag({ x, y }, 280);
      const reading = await page.evaluate(`document.querySelector(${JSON.stringify(marks.thread)}).scrollTop`);
      const { from, to } = await desk(`off-${tool}`, `h2a remote off <n-… of ${titleOf(tool)}>`);
      const at = await saying(page, 'the end of the share', words.gone, 30_000);
      await sleep(1_000);
      const start = Date.now();
      const before = page.typed.length;
      const shows = await field(page);
      must(!shows?.sends && page.typed.length === before && !events(tool, start).some(({ what }) => what === 'text'), 'the field still sends', shows);
      return { reading, commandMs: to - from, saidMs: Math.round(at - from), says: (await said(page)).slice(0, 500), stillListed: await isListed(page, titleOf(tool)), capture: await page.shot(`${tool}-off`) };
    });
  },
  async cut(phone) {
    const { page, attempt } = phone;
    await openSite(page);
    for (const tool of tools) {
      if (!await opens(phone, tool)) continue;
      await attempt(`${tool}: 8 s without a network, with a draft`, async () => {
        const draft = fresh('draft');
        await write(page, draft);
        const at = Date.now();
        await lose('end', 8_000);
        const told = await saying(page, 'the cut', /Reconnexion|coupée|Liaison/u, 8_000);
        must((await field(page)).holds === draft, 'the draft is lost');
        const back = await page.until('the text may leave again', `lab.find(${JSON.stringify(`=${words.send}`)}, 'button')`, 60_000);
        const now = await field(page);
        must(now.holds === draft, 'the draft changed', now);
        return { toldMs: Math.round(told - at), backMs: Math.round(back - at - 8_000), ...await answered(phone, tool, 'after a cut', draft, `${tool} read: ${draft}`) };
      });
      await attempt(`${tool}: the network ends as a text leaves`, async () => {
        const text = fresh('at the cut');
        await write(page, text);
        const start = Date.now();
        // What the page says still leaves, and it hears nothing: the worst moment, where a person is tempted to send again.
        await lose('deaf', 1_500);
        await press(phone, words.send);
        await sleep(9_000);
        const seen = await field(page);
        // At most once, whatever the person was told.
        const count = events(tool, start).filter(({ what, text: sent }) => what === 'sent' && sent.includes(text)).length;
        must(count <= 1, 'the text left twice', count);
        const capture = await page.shot(`${tool}-cut`);
        const doubted = unconfirmed(tool).test(await said(page));
        if (count === 0 && await offers(page, wayBack(tool))) {
          await sendAgain(phone, tool, () => events(tool, start).some(({ what }) => what === 'sent'));
          await event(tool, start, ({ what, text: sent }) => what === 'sent' && sent === text, 'the text, sent again', 15_000);
          await sleep(1_500);
        }
        const written = events(tool, start).filter(({ what }) => what === 'sent').map(({ text: sent }) => sent);
        must(written.every((sent) => sent === text) && written.length <= 1, 'the text left twice or was joined', written);
        return { sentAtOnce: count, sentInAll: written.length, notConfirmed: doubted, says: seen?.hint, holds: seen?.holds, capture };
      });
    }
  },
  async lost(phone) {
    const { page, attempt } = phone;
    const tool = only ?? 'codex';
    await openSite(page);
    if (!await opens(phone, tool)) return;
    const text = fresh('fate unknown');
    const start = Date.now();
    let from = 0;
    /** How often the text left the page, reached the tool, and became a turn. */
    const count = () => ({ left: page.typed.slice(from).filter((one) => one.text === text).length, typed: events(tool, start).filter(({ what, text: given }) => what === 'text' && given.includes(text)).length, sent: events(tool, start).filter(({ what, text: given }) => what === 'sent' && given.includes(text)).length });
    const killed = await attempt(`${tool}: the agent is killed during a send`, async () => {
      drop('kill-ready');
      const kill = desk(`kill-${tool}`, `node <sandbox>/kill-agent.mjs <exchange> ${tool}`);
      kill.catch(() => {}); // It is waited for below.
      await Promise.race([awaited('kill-ready', 240_000), kill.then(() => { throw new Error('the agent was killed before the text'); })]);
      from = page.typed.length;
      const tap = await send(phone, text);
      const given = await event(tool, start, ({ what }) => what === 'text', 'the text', 10_000);
      const { to } = await kill;
      const at = await page.until('the page says that it may not have arrived', `${unconfirmed(tool)}.test(document.body.innerText)`, 60_000);
      const [seen, now] = [await field(page), count()];
      must(now.sent === 0, 'the Return arrived before the end of the agent: this is another case, play it again', now);
      must(now.left === 1 && now.typed === 1, 'the text did not leave exactly once', now);
      must(seen?.holds === text, 'the draft is lost', seen);
      return { killedMs: to - given.at, saidMs: Math.round(at - tap.at), says: seen.hint, count: now, capture: await page.shot(`${tool}-lost`) };
    });
    if (!killed) return;
    const back = await attempt(`${tool}: the agent is back, and the text does not leave again by itself`, async () => {
      const { from: begins, to } = await desk(`up-${tool}`, 'h2a remote up --confirm up');
      // An agent that starts shares nothing: the session is shared again, and the page asks to open it from the list.
      let again = false;
      for (const end = Date.now() + 90_000; !page.received.some(({ at, t }) => at >= begins && t === 'term.opened') && !again; await sleep(50)) {
        if (Date.now() > end) throw new Error('the session never came back: is it still shared?');
        again = /Rouvre-la depuis la liste/u.test(await said(page));
      }
      if (again) must((await openSession(page, titleOf(tool), 60_000)).openMs, 'the session does not open from the list');
      const openMs = Date.now() - to;
      await sleep(15_000);
      const now = count();
      must(now.left === 1 && now.typed === 1 && now.sent === 0, 'THE TEXT LEFT AGAIN BY ITSELF', now);
      const seen = await field(page);
      // A session shared again is a new one for the page: whether its draft follows is noted, and is no failure.
      if (again && seen?.holds !== text) return { openMs, again, draftKept: false, count: now, field: seen, ways: [], capture: await page.shot(`${tool}-lost-again`) };
      must(seen?.holds === text, 'the draft is lost', seen);
      must(unconfirmed(tool).test(await said(page)), 'the page no longer says that the text may not have arrived', seen);
      const ways = [];
      for (const name of [words.checked, words.retry, words.clear]) if (await offers(page, name)) ways.push(name);
      must(ways.includes(words.checked) || ways.includes(words.retry), 'nothing gives the field back with its draft', ways);
      return { openMs, again, draftKept: true, count: now, ways, writableBefore: !seen.closed, capture: await page.shot(`${tool}-lost-back`) };
    });
    if (!back) return;
    if (!back.ways.length) { await attempt(`${tool}: the line of the tool is empty again`, async () => { const at = Date.now(); put(`clear-${tool}`); return await event(tool, at, ({ what }) => what === 'cleared', 'an empty line again'); }); return; }
    await attempt(`${tool}: the person looks at the workstation, takes the field back and decides`, async () => {
      // The new agent does not know what waits in the line of the tool: sent again over it, the text would be joined to its first copy.
      const looks = Date.now();
      put(`clear-${tool}`);
      const { held } = await event(tool, looks, ({ what }) => what === 'cleared', 'an empty line again');
      const again = Date.now();
      const checked = back.ways.includes(words.checked);
      if (checked) {
        await takeBack(phone);
        await page.until('the field open', `(() => { const node = document.querySelector(${JSON.stringify(marks.field)}); return node && !node.readOnly && !node.disabled; })()`, 10_000);
        await sleep(1_000);
        must((await field(page)).holds === text && count().left === 1, 'the field did not come back with its draft, and nothing sent', count());
        await press(phone, words.send);
      } else await press(phone, words.retry);
      const asksPasskey = await passkey(phone, () => events(tool, again).some(({ what }) => what === 'sent'));
      const sent = await event(tool, again, ({ what }) => what === 'sent', 'the text, sent by the person', 20_000);
      must(sent.text === text, 'the text was joined to another one', sent);
      await sleep(3_000);
      must(count().sent === 1, 'the text left twice', count());
      return { waitedInTheLine: held, by: checked ? words.checked : words.retry, asksPasskey, count: count(), capture: await page.shot(`${tool}-lost-decided`) };
    });
  },
  async look({ page, attempt }) {
    await attempt('the page and its sign-in', async () => {
      const seen = await openSite(page);
      must(seen.signsIn, 'the page asked for no sign-in');
      return { ...seen, says: (await said(page)).slice(0, 300) };
    });
  },
  async picture({ page, attempt }) {
    await attempt('a picture of the page', async () => {
      const seen = await openSite(page);
      await sleep(1_000);
      return { ...seen, capture: await page.shot('page') };
    });
  },
  async 'stop-desk'({ page, attempt }) {
    await openSite(page);
    await attempt('first stop: everything is withdrawn at the workstation', async () => {
      const { from, to } = await desk('off-all', 'h2a remote off --all');
      const at = await page.until('no session that opens', `!lab.all().some((node) => node.matches(${JSON.stringify(marks.row)}))`, 30_000);
      return { commandMs: to - from, saidMs: Math.round(at - from), says: (await said(page)).slice(0, 500), capture: await page.shot('off-all') };
    });
  },
  async 'stop-site'(phone) {
    const { page, attempt } = phone;
    await openSite(page);
    const stopped = await attempt('second stop: « Couper Remote » on the phone', async () => {
      // On a phone the account and its stop lie in the drawer of the menu.
      if (!await page.evaluate(`Boolean(lab.find(${JSON.stringify(words.stop)}, 'button'))`)) { await page.tap(`=${words.menu}`, 'button'); await sleep(400); }
      await page.tap(words.stop, 'button');
      const { at } = await page.tap(words.confirmStop, 'button');
      for (const end = Date.now() + 15_000; !(await latches()).includes('killed'); await sleep(20)) if (Date.now() > end) throw new Error('the site never recorded the stop');
      const over = Date.now();
      await page.until('the stop said', `document.body.innerText.includes(${JSON.stringify(words.stopped)})`, 10_000);
      return { recordedMs: over - at, capture: await page.shot('stopped') };
    });
    if (stopped) await attempt('the site opens again with the passkey', async () => {
      const { at } = await page.tap(words.reopen, 'button', 30_000);
      must(await passkey(phone, undefined, 8_000), 'the window of the passkey never opened');
      for (const end = Date.now() + 30_000; (await latches()).length; await sleep(50)) if (Date.now() > end) throw new Error(`still closed: ${await latches()}`);
      const over = Date.now();
      await sleep(3_000);
      return { openMs: over - at, says: (await said(page)).slice(0, 500), forH2a: 'h2a remote status: link=ready again, or down then up', capture: await page.shot('reopened') };
    });
  },
  async back({ page, attempt }) {
    await openSite(page);
    await attempt('the way back: the agent serves again', async () => {
      const { from } = await desk('back', '<down, install, up and one share: see RUNBOOK.md>', 420_000);
      const at = await page.until('a session that opens', `lab.all().some((node) => node.matches(${JSON.stringify(marks.row)}))`, 60_000);
      await showList(page);
      return { sharedMs: Math.round(at - from), rows: await rows(page), capture: await page.shot('back') };
    });
  },
};
if (!Object.hasOwn(parts, part ?? '')) { console.error(`the parts are: ${Object.keys(parts).join(', ')}`); process.exit(2); }
await walk(`trial-${part}`, parts[part]);
