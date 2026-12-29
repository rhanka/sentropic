// The conversation on the page: what a person reads in it, and how it compares with what Claude wrote. Nothing here
// needs the container, so that a page built in memory can be read by the same code.

/** Added in the page to the helpers of phone.mjs. It reads the page of main and the one of #1344, whose turns are articles. */
export const paneHelpers = `Object.assign(globalThis.lab, {
  /** The turns in the order of the page: who speaks, how it ended, then each text and each call. */
  talk() {
    const word = (root, selector) => root.querySelector(selector)?.textContent ?? '';
    const ofMain = (node) => ({
      who: node.dataset.author, working: node.status === 'processing', end: word(node, ':scope > small'), notice: '',
      parts: [...node.children].filter((part) => !part.matches('strong, small')).map((part) => {
        if (part.matches('p')) return { text: part.textContent };
        if (!part.matches('st-chat-tool-call')) return { permission: part.textContent };
        const [tool, state] = word(part, 'button').split(' · ');
        return { tool, about: '', state, cut: word(part, ':scope > small') };
      }),
    });
    const ofDesignSystem = (node) => ({
      who: node.dataset.role, working: node.getAttribute('aria-busy') === 'true', end: word(node, '.st-chatMessage__outcome'),
      notice: word(node, '.st-chatMessage__body > .st-chatMessage__notice'),
      parts: [...node.querySelectorAll('.st-chatMessage__text, .st-chatToolCall, .st-chatPermission')].map((part) => part.matches('.st-chatMessage__text')
        ? { text: part.textContent } : part.matches('.st-chatPermission') ? { permission: part.textContent, over: part.matches('.st-chatPermission--resolved') } : {
          tool: word(part, '.st-chatToolCall__name'), about: word(part, '.st-chatToolCall__summary'), state: word(part, '.st-statusDot__label'),
          cut: word(part, '.st-chatToolCall__notice') }),
    });
    return [...document.querySelectorAll('#conversation st-chat-message[data-author], #conversation article.st-chatMessage')]
      .map((node) => node.matches('article') ? ofDesignSystem(node) : ofMain(node));
  },
  /** The line of each call, that opens it. */
  calls: () => [...document.querySelectorAll('#conversation st-chat-tool-call > button, #conversation .st-chatToolCall__toggle')],
  /** What a call shows once it is open: what was asked, then what came back, with one row for each line of a file. */
  inside(index) {
    const words = (node) => node.matches('.st-chatCode--lines') ? [...node.children].map((line) => line.textContent).join('\\n') : node.textContent;
    const asked = '.st-chatToolCall__args';
    return [...lab.calls()[index].parentElement.querySelectorAll(asked + ', pre, st-chat-terminal-output')].filter((node) => lab.shown(node) && !node.parentElement.closest(asked))
      .map((node) => node.matches(asked) ? [...node.querySelectorAll('.st-chatArgument__name, .st-chatArgument__text, .st-chatCode--lines')].map(words).join('\\n') : words(node));
  },
  /** How many lines of an open call are shown as removed, then as added. */
  changed: (index) => ['del', 'ins'].map((tag) => lab.calls()[index].parentElement.querySelectorAll(tag + '.st-chatCode__line').length),
  /** Names the line of a call, so that a finger can find it. */
  mark(index) { lab.calls()[index].dataset.lab = index; },
  /** The part of the conversation that scrolls: on the page of #1344 it is inside the element, which does not move. */
  thread: () => document.querySelector('#conversation .st-chatThread') ?? document.querySelector('#conversation st-chat-thread'),
  /** Puts the middle of the line of a call at this height of the thread, from 0 at its top to 1, as a finger would scroll it: the whole line stays in it. */
  bring(index, height) {
    const [box, line] = [lab.thread(), lab.calls()[index]].map((node) => node.getBoundingClientRect());
    lab.thread().scrollTop += line.top + line.height / 2 - box.top - Math.min(box.height * height, box.height - line.height / 2 - 2);
  },
  /** The marks of the last answer, with the pixels from the top of the window to each: all of them, or only one. */
  marks(prefix, only = '[0-9][0-9]') {
    const found = [];
    for (const text of [...document.querySelectorAll('#conversation .st-chatMessage--assistant .st-chatMessage__text')].slice(-3)) {
      const walker = document.createTreeWalker(text, 4); // The nodes that hold text.
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        for (const { 0: mark, index } of node.data.matchAll(new RegExp(prefix + only, 'gu'))) {
          const range = document.createRange();
          range.setStart(node, index);
          range.setEnd(node, index + mark.length);
          found.push([mark, range.getBoundingClientRect().top]);
        }
      }
    }
    return found;
  },
  /** The mark that is the nearest to a height of the screen. */
  nearest: (prefix, y) => lab.marks(prefix).reduce((best, one) => Math.abs(one[1] - y) < Math.abs((best?.[1] ?? Infinity) - y) ? one : best, undefined)?.[0],
  /** What shares the screen with the thread, by its name and its height, at every level above it. */
  around() {
    const all = {};
    for (let node = lab.thread(); node.parentElement && node !== document.body; node = node.parentElement) {
      for (const other of node.parentElement.children) {
        const height = other !== node && lab.shown(other) && Math.round(other.getBoundingClientRect().height);
        if (!height) continue;
        let name = (other.matches('[role="status"], [role="alert"]') && lab.label(other)) || other.className || other.id || other.localName;
        while (name in all) name += ' +';
        all[name] = height;
      }
    }
    return all;
  },
  /** Where a line is on the screen, where its thread is and how high, how far it is scrolled, and whether the round button is there. */
  place(prefix, number) {
    const { top, height } = lab.thread().getBoundingClientRect();
    return [...[lab.marks(prefix, number)[0]?.[1] ?? null, top, height, lab.thread().scrollTop].map((value) => value === null ? null : Math.round(value)), Boolean(lab.arrow())];
  },
  /** From now on, at every frame, notes in lab.places each change of the place of a line, with all that is around it and what the page says. */
  watch(prefix, number) {
    lab.places = [];
    let last;
    const look = () => {
      const place = lab.place(prefix, number);
      if (String(place) !== last) lab.places.push({ at: lab.now(), place, around: lab.around(), says: lab.state().says });
      last = String(place);
      lab.watching = requestAnimationFrame(look);
    };
    look();
  },
  /**
   * From now on, at every frame, notes in lab.tops each change of the place of the message that is now the first one: when, its pixels under the top of the thread, how
   * many messages there are, how far the thread is scrolled and what its top offers. In lab.frozen, the longest time without a frame.
   */
  holdFirst() {
    cancelAnimationFrame(lab.holding);
    const [node] = document.querySelectorAll('#conversation article.st-chatMessage');
    let [last, before] = ['', performance.now()];
    [lab.tops, lab.frozen] = [[], 0];
    const look = (now) => {
      lab.frozen = Math.max(lab.frozen, Math.round(now - before));
      before = now;
      const place = [node.isConnected ? Math.round(node.getBoundingClientRect().top - lab.thread().getBoundingClientRect().top) : null, document.querySelectorAll('#conversation article.st-chatMessage').length, Math.round(lab.thread().scrollTop), lab.past().button];
      if (String(place) !== last) lab.tops.push([lab.now(), ...place]);
      last = String(place);
      lab.holding = requestAnimationFrame(look);
    };
    lab.holding = requestAnimationFrame(look);
  },
  /** From now on, notes in lab.lists what each row of the list says, and since when. */
  watchList() {
    clearInterval(lab.looks);
    lab.lists = [];
    let last;
    const look = () => {
      const rows = [...document.querySelectorAll('.st-chatSessionList__item')].map((node) => [node.innerText.replace(/\\s+/g, ' ').trim(), node.querySelector('[role="img"]')?.getAttribute('aria-label')].filter(Boolean).join(' · '));
      if (rows.length && String(rows) !== last) lab.lists.push([lab.now(), rows]);
      if (rows.length) last = String(rows);
    };
    lab.looks = setInterval(look, 20);
    look();
  },
  /** What the top of the conversation offers: its button, or its sentence. */
  past() {
    const [button, sentence] = ['button', 'p'].map((name) => document.querySelector('#conversation .st-chatThread__past ' + name)?.textContent ?? '');
    return { button, sentence };
  },
  /** The round button that goes back to the end, and the height of its middle in the thread, over 1 when it lies under it; null at the end. */
  arrow() {
    const node = document.querySelector('#conversation .st-chatThread__newMessages');
    if (!node || !lab.shown(node)) return null;
    const [box, { x, y, width, height }] = [lab.thread(), node].map((one) => one.getBoundingClientRect());
    return { label: lab.label(node), height: (y + height / 2 - box.top) / box.height, left: Math.round(x), width: Math.round(width) };
  },
  /** What lies over the middle of the line of a call, so that a finger touches it in its place: its name, or nothing. */
  over(index) {
    const line = lab.calls()[index];
    const { x, y, width, height } = line.getBoundingClientRect();
    const touched = document.elementFromPoint(x + width / 2, y + height / 2);
    return !touched ? 'out of the screen' : line.contains(touched) ? '' : lab.label(touched.closest('button') ?? touched).slice(0, 80) || touched.className;
  },
  /** The sign that Claude is at work, in the last turn of the page of #1344: its size on the screen, or null. */
  pulse() {
    const node = [...document.querySelectorAll('#conversation article.st-chatMessage')].at(-1)?.querySelector('.st-chatMessage__pulse');
    if (!node || !lab.shown(node)) return null;
    const { width, height } = node.getBoundingClientRect();
    return [Math.round(width), Math.round(height)];
  },
  /** Whether the end of the last answer can be read: on the screen, inside the part that scrolls. */
  atLast() {
    const last = [...document.querySelectorAll('#conversation st-chat-message[data-author="assistant"], #conversation article.st-chatMessage[data-role="assistant"]')].at(-1);
    if (!last || !lab.shown(last)) return false;
    const box = lab.thread().getBoundingClientRect();
    const { bottom } = last.getBoundingClientRect();
    return bottom > Math.max(0, box.top) && bottom <= Math.min(innerHeight, box.bottom) + 2;
  },
  /** What the page says while Claude waits for the person: its words, its buttons with their size, what is cut in it, and whether all of it is on the screen. */
  notice() {
    const node = [...document.querySelectorAll('#conversation .st-chatPermission:not(.st-chatPermission--resolved)')].at(-1);
    if (!node || !lab.shown(node)) return null;
    const [box, { top, bottom, height }] = [lab.thread(), node].map((one) => one.getBoundingClientRect());
    const wide = (one) => one.scrollWidth > one.clientWidth + 1 && getComputedStyle(one).display !== 'inline';
    return {
      says: node.innerText, heightPx: Math.round(height), inSight: top >= box.top - 1 && bottom <= box.bottom + 1, cut: [node, ...node.querySelectorAll('*')].filter(wide).map((one) => one.className || one.localName),
      buttons: [...node.querySelectorAll('button')].filter(lab.shown).map((one) => { const { width, height: high } = one.getBoundingClientRect(); return [lab.label(one), Math.round(width), Math.round(high)]; }),
    };
  },
  /** The request as a person reads it: its texts whole, its line breaks, what of each one is in its frame at first, and whether a finger can reach its end. */
  card() {
    const node = [...document.querySelectorAll('#conversation .st-chatPermission:not(.st-chatPermission--resolved)')].at(-1);
    if (!node || !lab.shown(node)) return null;
    const thread = lab.thread().getBoundingClientRect();
    const place = (one) => { const { top, bottom, left, right } = one.getBoundingClientRect(); return top >= Math.max(0, thread.top) - 1 && bottom <= Math.min(innerHeight, thread.bottom) + 1 && left >= 0 && right <= innerWidth + 1; };
    const read = (one) => one && {
      text: one.textContent, lineBreaks: one.textContent.split('\\n').length - 1, inSight: place(one), heightPx: Math.round(one.getBoundingClientRect().height), wholeHeightPx: one.scrollHeight,
      scrolls: one.scrollHeight > one.clientHeight + 1, wider: one.scrollWidth > one.clientWidth + 1, fontPx: getComputedStyle(one).fontSize, linePx: getComputedStyle(one).lineHeight, order: getComputedStyle(one).direction,
      columns: Math.floor(one.clientWidth / (parseFloat(getComputedStyle(one).fontSize) * 0.6)),
    };
    const [title, reason, target] = ['title', 'reason', 'target'].map((name) => node.querySelector('.st-chatPermission__' + name));
    const button = node.querySelector('button');
    return { title: title?.textContent, reason: read(reason), target: read(target), button: button && { label: lab.label(button), inSight: place(button) }, heightPx: Math.round(node.getBoundingClientRect().height), threadPx: Math.round(thread.height) };
  },
  /**
   * What a person who came to answer sees of the keys: whether one can arrive, and otherwise every sentence of the page, the button that one of them names, and
   * whether both are on the screen.
   */
  help() {
    const sight = (node) => { const { top, bottom, left, right, height } = node.getBoundingClientRect(); return lab.shown(node) && height > 0 && top >= -1 && bottom <= innerHeight + 1 && left >= -1 && right <= innerWidth + 1; };
    const [key] = lab.all().filter((node) => node.matches('#terminal-panel button') && lab.label(node) === '1');
    const says = lab.all().filter((node) => node.matches('[role="status"], [role="alert"]') && lab.shown(node) && node.innerText.trim()).map((node) => ({ text: node.innerText.replace(/\\s+/g, ' ').trim(), inSight: sight(node) }));
    const closed = says.find(({ text }) => text.startsWith('Touches fermées'));
    const named = closed && /«\\s*([^»]+?)\\s*»/u.exec(closed.text)?.[1];
    const button = named && lab.find('=' + named, 'button');
    const rows = lab.seen().rows;
    const onTop = ['Reprendre le contrôle', 'Prendre le contrôle', 'J’ai vérifié, reprendre', 'Continuer', 'Réessayer', 'Reconnecter'].find((name) => { const one = lab.find('=' + name, 'button'); return one && !one.closest('#terminal-panel .st-chatComposer') && sight(one); });
    return { status: lab.status(), onTop,
      terminal: lab.shown(document.querySelector('#terminal-panel')), open: Boolean(key && !key.disabled), keyInSight: Boolean(key && sight(key)), closed: closed?.text, closedInSight: Boolean(closed?.inSight), named, button: Boolean(button), buttonInSight: Boolean(button && sight(button)),
      says: says.map(({ text, inSight }) => inSight ? text : '(out of sight) ' + text), question: rows.some((one) => /\\?$/.test(one)), choices: rows.filter((one) => /^\\s*(❯ )?\\d\\. /.test(one)).length, lastRow: lab.seen().end,
    };
  },
  /** From now on, keeps in lab.requests which request the terminal shows, by the words that name each one, and whether the keys are open. */
  watchRequests(names) {
    clearInterval(lab.requestTicks);
    lab.requests = [[lab.now(), 'none', false]];
    lab.requestTicks = setInterval(() => {
      const [host, key] = [document.querySelector('#terminal-output'), lab.all().find((node) => node.matches('#terminal-panel button') && lab.label(node) === '1')];
      const text = host && lab.shown(host) ? lab.text() : '';
      const one = /❯ 1\\. /.test(text) ? Object.keys(names).find((name) => text.includes(names[name])) ?? 'another' : 'none';
      const open = Boolean(key && !key.disabled);
      const [, was, wasOpen] = lab.requests.at(-1);
      if (one !== was || open !== wasOpen) lab.requests.push([lab.now(), one, open]);
    }, 8);
  },
  /** Which side is on the screen, what the page says above the conversation, and what its field says. */
  pane() {
    const [conversation, terminal] = ['#conversation', '#terminal-panel'].map((selector) => document.querySelector(selector));
    const field = conversation.querySelector('textarea');
    return { conversation: lab.shown(conversation), terminal: lab.shown(terminal), says: conversation.querySelector(':scope > [role="status"]')?.textContent ?? '',
      field: field && { open: !field.disabled && !field.readOnly, says: field.closest('st-chat-composer').querySelector('[role="status"], p')?.textContent ?? '' } };
  },
  /** From now on, keeps every state of the conversation and the moment it came, in lab.heard: its last four turns, and how many there are. */
  hear() {
    lab.ears?.disconnect();
    clearInterval(lab.ticks);
    lab.heard = [];
    let last;
    const read = () => {
      if (!document.querySelector('#conversation')) return; // The site asks to sign in again.
      const { conversation, says } = lab.pane();
      const talk = lab.talk();
      const now = { shown: conversation, says, turns: talk.length, calls: lab.calls().length, sign: Boolean(lab.pulse()), talk: talk.slice(-4) };
      const text = JSON.stringify(now);
      if (text !== last) lab.heard.push({ at: lab.now(), ...now });
      last = text;
    };
    lab.ears = new MutationObserver(read);
    lab.ears.observe(document.querySelector('#conversation'), { subtree: true, childList: true, characterData: true, attributes: true });
    lab.ticks = setInterval(read, 50); // The end of a turn changes no text on the page of main.
    read();
  },
});`;

/** The page and the file break lines in their own way. */
export const plain = (text) => text.replace(/\s+/gu, ' ').trim();
/** Claude draws its text on the terminal without the marks of Markdown; the page may show them. */
export const bare = (text) => plain(text.replace(/[*_`#]/gu, ''));
const texts = (content) => typeof content === 'string' ? content : (content ?? []).filter(({ type }) => type === 'text').map(({ text }) => text).join('\n');

/** The conversation as Claude wrote it in its file, read without the code under trial. `line` counts from one. */
export function written(jsonl) {
  const parts = [];
  for (const [index, row] of jsonl.split('\n').entries()) {
    let record;
    try { record = JSON.parse(row); } catch { continue; } // The last line, still being written.
    const { type, subtype, message, isSidechain, isMeta, isApiErrorMessage } = record;
    const where = { at: Date.parse(record.timestamp), line: index + 1 };
    if (isSidechain !== false || isMeta) continue;
    if (type === 'system' && subtype === 'turn_duration') parts.push({ end: 'done', ...where });
    if (type !== 'user' && type !== 'assistant') continue;
    const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
    for (const block of blocks) {
      if (block.type === 'tool_use') parts.push({ who: type, tool: block.name, id: block.id, asked: block.input, ...where });
      else if (block.type === 'tool_result') {
        const call = parts.find(({ id }) => id === block.tool_use_id);
        // Beside an empty result, Claude can keep the text of the tool in another field of the same record.
        if (call) Object.assign(call, { result: texts(block.content), kept: texts(record.hostContent?.[0]?.content), failed: block.is_error === true, answered: where });
      } else if (block.type === 'text' && type === 'user' && block.text.startsWith('[Request interrupted by user')) parts.push({ end: 'interrupted', ...where });
      else if (block.type === 'text') {
        parts.push({ who: type, text: block.text, ...where });
        if (isApiErrorMessage) parts.push({ end: 'error', ...where });
      }
    }
  }
  return parts;
}
/** The same parts as a page groups them: two texts with no call between them are one. */
function grouped(parts) {
  const all = [];
  for (const part of parts) {
    const last = all.at(-1);
    if (part.end) continue;
    if (part.who === 'assistant' && part.text !== undefined && last?.who === 'assistant' && last.text !== undefined) last.text += `\n\n${part.text}`;
    else all.push({ ...part });
  }
  return all;
}
const nameOf = ({ who, tool, text }) => tool ? `${who} calls ${tool}` : `${who}: ${plain(text)}`;
const shownParts = (talk) => talk.flatMap(({ who, parts }) => parts.filter(({ permission }) => permission === undefined).map((part) => ({ who, ...part })));

/**
 * Whether the page shows what Claude wrote: all of it, once, in its order. A long conversation opens with its last twenty
 * questions: what comes before the first question on the page is only counted, as `older`.
 */
export function compareTalk(parts, talk) {
  const [all, here] = [grouped(parts), shownParts(talk)].map((list) => list.map(nameOf));
  const asked = here.findIndex((one) => one.startsWith('user: '));
  const older = asked < 0 ? 0 : Math.max(0, all.indexOf(here[asked]) - asked);
  const there = all.slice(older);
  const count = (list, one) => list.filter((other) => other === one).length;
  const short = (list) => [...new Set(list)].map((one) => one.slice(0, 90));
  const both = here.filter((one) => there.includes(one));
  return {
    partsWritten: there.length, partsOnPage: here.length, older, same: there.join('\n') === here.join('\n'),
    missing: short(there.filter((one) => count(here, one) < count(there, one))), twice: short(here.filter((one) => count(there, one) && count(here, one) > count(there, one))),
    notWritten: short(here.filter((one) => !count(there, one))), inOrder: both.join('\n') === there.filter((one) => here.includes(one)).join('\n'),
  };
}

const markIn = (prefix, list) => list.flatMap(({ who, text = '' }) => who === 'assistant' ? [...text.matchAll(new RegExp(`${prefix}(\\d\\d)`, 'gu'))].map(([mark]) => mark) : []);
/** The numbered marks that Claude wrote after a prefix, in order. */
export const marksWritten = (parts, prefix) => markIn(prefix, parts.filter(({ end }) => !end));
/**
 * Every state the page went through. The marks it shows follow each other as Claude wrote them, each one
 * once; `emptied` counts the times when turns left the page, and how long they stayed away.
 */
export function eachMoment(heard, parts, prefix) {
  const marks = marksWritten(parts, prefix);
  const wrong = heard.filter(({ talk }) => {
    const seen = markIn(prefix, shownParts(talk));
    const start = marks.indexOf(seen[0]); // A state holds the last turns only.
    return seen.some((mark, index) => mark !== marks[start + index]);
  });
  const says = heard.filter(({ says: one }, index) => one !== heard[index - 1]?.says).map(({ at, says: one }) => [at, one]);
  const emptied = [];
  let most = 0;
  for (const { at, turns } of heard) {
    const open = emptied.at(-1);
    if (turns < most && (!open || open.backAt)) emptied.push({ at, left: turns, before: most });
    if (open && !open.backAt && turns >= open.before) open.backAt = at;
    most = Math.max(most, turns);
  }
  return {
    says, states: heard.length, statesOutOfOrderOrTwice: wrong.length, firstWrong: wrong[0] && markIn(prefix, shownParts(wrong[0].talk)),
    emptied: emptied.map(({ at, left, before, backAt }) => ({ at, turnsLeft: left, turnsBefore: before, lastedMs: backAt ? Math.round(backAt - at) : null })),
  };
}

/** What the page shows under the question that names a prefix: the parts of its answer. */
function answerTo(talk, prefix) {
  const question = talk.findLastIndex(({ who, parts }) => who === 'user' && parts.some(({ text }) => text?.includes(`Série ${prefix}`)));
  return question < 0 ? [] : talk.slice(question + 1).flatMap(({ parts }) => parts);
}

/** For each part written since a moment: when Claude wrote it, when the lab copied it, when it left, when the page showed it. */
export function journey(parts, { from, prefix, copied, sent, heard, screens }) {
  const calls = parts.filter(({ tool, at }) => tool && at >= from);
  const start = (part) => plain(part.text).slice(0, 60);
  const showsText = (part) => ({ talk }) => shownParts(talk).some(({ who, text }) => who === part.who && text !== undefined && plain(text).includes(start(part)));
  const showsCall = (part) => ({ talk }) => answerTo(talk, prefix).filter(({ tool }) => tool).length > calls.indexOf(part);
  const left = (part) => sent.find(({ kind, payload: { data } = {} }) => part.tool ? kind === 'tool_call_start' && data.toolCallId === part.id
    : part.who === 'user' ? data.status === 'user_message' && plain(data.metadata.text).startsWith(start(part)) : kind === 'content_delta' && plain(data.delta).startsWith(start(part)));
  return parts.filter(({ end, at }) => !end && at >= from).map((part) => ({
    part: part.tool ? `calls ${part.tool}` : `${part.who}: ${plain(part.text).slice(0, 40)}`,
    written: part.at, copied: copied.find(({ lines }) => lines >= part.line)?.at, sent: left(part)?.at,
    shown: heard.find((state) => state.shown && (part.tool ? showsCall(part) : showsText(part))(state))?.at,
    atWorkstation: part.tool ? undefined : screens.find(([, text]) => text.includes(bare(part.text).slice(0, 30)))?.[0],
  }));
}

/** The parts of an answer as one text, to compare two states of it; a call holds its place by its name. */
const asOne = (parts) => parts.filter(({ permission }) => permission === undefined).map(({ tool, text = '' }) => tool ? `[${tool}]` : plain(text)).filter(Boolean).join(' ');
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)] ?? null;
const between = (start, end) => start && end && Math.round(end - start);
const spread = (values) => ({ median: median(values), worst: values.length ? Math.max(...values) : null });

/**
 * How an answer grew under its question while Claude wrote it. `versions` are the texts that its plugin gave the workstation (live.mjs),
 * `screens` what its terminal showed. Every state of the page has to be a beginning of what Claude wrote in the end, to the letter.
 */
export function growth({ parts, from, asked, prefix, versions: all, screens, sent, heard }) {
  // The last text of the answer before stays in the folder until the next one begins.
  const versions = all.filter(({ at }) => at >= asked);
  const whole = asOne(grouped(parts.filter(({ end, who, at }) => !end && who === 'assistant' && at >= from)));
  const states = [];
  for (const { at, shown, talk } of heard) {
    const text = asOne(answerTo(talk, prefix));
    if (shown && text !== (states.at(-1)?.text ?? '')) states.push({ at, text });
  }
  const before = (index) => states[index - 1]?.text.length ?? 0;
  const grows = states.filter(({ text }, index) => text.length > before(index));
  const [firstWord] = grows;
  const wrong = states.filter(({ text }) => !whole.startsWith(text));
  // An answer leaves again after a cut or a return: the sending that gave the first word counts.
  const left = sent.flatMap(({ payload }, index) => payload?.data?.metadata?.text?.startsWith(`Série ${prefix}`) ? [sent.slice(index).find(({ kind }) => kind === 'content_delta')?.at] : [])
    .findLast((when) => when <= firstWord?.at);
  const start = bare(whole).slice(0, 5);
  const onTerminal = start && screens.find(([, text]) => text.includes(start))?.[0];
  // What a version lets out: its words, without the last one, that may not be finished. The page can show more: a later version.
  const behind = [];
  for (const { at, step, block, text } of versions) {
    const longest = versions.findLast((one) => one.step === step && one.block === block).text;
    const place = whole.indexOf(plain(longest).slice(0, 60));
    const words = plain(text.replace(/\S*$/u, ''));
    if (place >= 0 && words) behind.push(Math.round((states.find((state) => state.text.length >= place + words.length)?.at ?? NaN) - at));
  }
  const ms = (one) => between(asked, one);
  // Words already read that leave the page, until it shows as much again.
  const away = states.flatMap(({ at, text }, index) => text.length < before(index) ? [between(at, states.slice(index).find((one) => one.text.length >= before(index))?.at) ?? 'for good'] : []);
  const full = states.find(({ text }) => text === whole)?.at;
  const last = versions.at(-1)?.at;
  return {
    characters: whole.length, versions: versions.length, pieceMs: ms(versions[0]?.at), terminalMs: ms(onTerminal), leftMs: ms(left), firstWordMs: ms(firstWord?.at),
    behindPieceMs: between(versions[0]?.at, firstWord?.at), behindTerminalMs: between(onTerminal, firstWord?.at), leftAfterPieceMs: between(versions[0]?.at, left), steps: grows.length,
    betweenStepsMs: spread(grows.slice(1).map(({ at }, index) => Math.round(at - grows[index].at))), versionOnPageMs: spread(behind.filter((value) => !Number.isNaN(value))),
    versionsNeverOnPage: behind.filter(Number.isNaN).length, wholeMs: ms(full), wholeAfterLastPieceMs: between(last, full),
    exact: states.at(-1)?.text === whole, statesNotABeginning: wrong.length, firstNotABeginning: wrong[0]?.text.slice(-120),
    awayMs: away, attempts: new Set(versions.map(({ step, attempt, block }) => `${step} ${attempt} ${block}`)).size,
    states: states.map(({ at, text }) => [ms(at), text.length]), pieces: versions.map(({ at, text }) => [ms(at), plain(text).length]),
  };
}

/**
 * Each time the line that a person reads moved on the screen without their finger, and what else changed at that very frame. Until
 * `rest`, when the finger has left, the line follows the scroll of the thread: only what the page adds to it counts. `until` ends the watch.
 */
export function moves(places, rest, until) {
  const all = [];
  for (const [index, { at, place: [line, frame, height, scroll, arrow], around, says }] of places.entries()) {
    const before = places[index - 1];
    if (!before) continue;
    const [lineWas, frameWas, heightWas, scrollWas, arrowWas] = before.place;
    const byHand = at < rest ? scrollWas - scroll : 0;
    if (line !== null && lineWas !== null && Math.abs(line - lineWas - byHand) <= 1) continue; // Half a pixel, rounded twice.
    all.push({
      at, line: [lineWas, line], frame: [frameWas, frame], height: [heightWas, height], scroll: [scrollWas, scroll], arrow: arrow === arrowWas ? null : arrow ? 'comes' : 'goes',
      comes: says.filter((one) => !before.says.includes(one)), goes: before.says.filter((one) => !says.includes(one)),
      around: [...new Set([...Object.keys(before.around), ...Object.keys(around)])].map((name) => [name, before.around[name] ?? 0, around[name] ?? 0]).filter(([, was, now]) => was !== now),
    });
  }
  const own = places.findLast(({ at }) => at <= rest)?.place[0];
  const after = places.filter(({ at }) => at > rest);
  const off = after.reduce((total, { at, place: [line] }, index) => total + (line === own ? 0 : (after[index + 1]?.at ?? until) - at), 0);
  const known = after.map(({ place: [line] }) => line).filter((line) => line !== null);
  return { topPx: own, topAtTheEnd: places.at(-1)?.place[0], worstPx: Math.max(0, ...known.map((line) => Math.abs(line - own))), outOfPlaceMs: Math.round(off), leftThePage: known.length < after.length, moves: all };
}

/** The states that each call went through on the page, with the moment of each, in the turn whose question names the prefix. */
export function callStates(heard, prefix) {
  const all = [];
  for (const { at, talk } of heard) {
    const [question, last] = talk.slice(-2);
    if (last?.who !== 'assistant' || !question.parts.some(({ text }) => text?.includes(prefix))) continue;
    for (const [index, { tool, about, state }] of last.parts.filter((part) => part.tool).entries()) {
      all[index] ??= { tool, states: [] };
      Object.assign(all[index], { about });
      if (all[index].states.at(-1)?.[1] !== state) all[index].states.push([at, state]);
    }
  }
  return all;
}

/**
 * What the page shows after a question, each change with its moment: the question or not, words and calls or not yet, and the
 * sign that Claude is at work or not. A page that shows nothing but its question leaves the person without an answer.
 */
export function signsOfWork(heard, prefix) {
  const all = [];
  for (const { at, shown, sign, talk } of heard) {
    const question = talk.findLastIndex(({ who, parts }) => who === 'user' && parts.some(({ text }) => text?.includes(`Série ${prefix}`)));
    const begun = talk.slice(question + 1).some(({ parts }) => parts.length);
    const now = !shown ? 'the conversation is not on the screen' : question < 0 ? 'no question' : `${begun ? 'words' : 'no word'}, ${sign ? 'sign' : 'no sign'}`;
    if (all.at(-1)?.[1] !== now) all.push([at, now]);
  }
  return all;
}

/** The tools that ask the person in the lab, whatever they are for. */
export const asking = ['Write', 'Edit', 'Bash', 'AskUserQuestion'];
/** What the page has to say of a call that Claude asks for: ASK-IN-CONVERSATION.md, part 1. */
function namesOf({ tool, asked: { command, file_path: path, url, questions, description } }, cwd) {
  return {
    title: { AskUserQuestion: 'Claude te pose une question', ExitPlanMode: 'Claude te propose un plan' }[tool] ?? 'Claude attend ton autorisation',
    detail: description ?? questions?.map(({ question }) => question).join(' ') ?? tool,
    target: command ?? (path?.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path) ?? url ?? questions?.flatMap(({ options }) => options.map(({ label }) => label)).join(', '),
  };
}
/** Two texts are compared without their spaces: the page puts none between two of its lines. */
const tight = (text) => text.replace(/\s+/gu, '');
/**
 * What the page said while Claude waited for the person, for each wait of its record: when its notice came and went, whether it names the call as Claude
 * wrote it in the end, and whether the words before that call were there first. A notice can go while the page shows its other side: only its coming has to be seen.
 */
export function noticesSeen({ waits, heard, parts, from, prefix, cwd, sent }) {
  const states = []; // Each change of the last notice of the page, or of its absence.
  for (const { at, shown, talk } of heard) {
    const says = talk.flatMap(({ parts: all }) => all).findLast(({ permission, over }) => permission !== undefined && !over)?.permission ?? '';
    if (says !== states.at(-1)?.says) states.push({ at, says, talk, seen: shown ? at : undefined });
    else if (shown) states.at(-1).seen ??= at;
  }
  const calls = parts.filter(({ at, tool }) => at >= from && asking.includes(tool));
  const left = (status, after, before = Infinity) => sent.find(({ at, payload }) => at >= after && at < before && payload?.data?.status === status)?.at;
  return waits.map(({ from: begins, to: ends, why }, index) => {
    const next = waits[index + 1]?.from ?? Infinity;
    const mine = states.map((state, place) => ({ ...state, until: states[place + 1]?.at })).filter(({ says, at }) => says && at >= begins - 50 && at < next);
    const [begun, last] = [mine[0], mine.at(-1)];
    const call = calls[index];
    const names = call && last && Object.entries(namesOf(call, cwd)).map(([name, text]) => [name, tight(last.says).includes(tight(text)) || `not: ${text}`]);
    const before = call && asOne(grouped(parts.filter(({ end, who, at, line }) => !end && who === 'assistant' && at >= from && line < call.line)));
    const there = begun && asOne(answerTo(begun.talk, prefix));
    return {
      why, tool: call?.tool, waitedMs: between(begins, ends), leftMs: between(begins, left('approval_required', begins, next)) ?? null, shownMs: between(begins, begun?.seen) ?? null,
      goneLeftMs: between(ends, left('approval_resolved', ends)) ?? null, goneMs: last ? between(ends, last.until) ?? 'still there' : null,
      says: last?.says, withoutDetail: Boolean(last && tight(last.says).includes(tight('Le détail est dans le terminal'))), names: names && Object.fromEntries(names),
      wordsBefore: !call || !begun ? undefined : there.startsWith(before) ? 'all' : `${there.length} of ${before.length}`,
      statesBefore: mine.slice(0, -1).map(({ at, until, says }) => [between(begins, at), between(at, until), says.slice(0, 120)]),
    };
  });
}

/** What the conversation took of the model so far: each request once, with the tokens as Claude counts them. */
export function usage(jsonl) {
  const requests = new Map();
  for (const row of jsonl.split('\n')) {
    if (!row.includes('"usage"')) continue;
    try { const { type, requestId, message } = JSON.parse(row); if (type === 'assistant' && requestId) requests.set(requestId, message.usage); } catch { /* Still being written. */ }
  }
  const all = [...requests.values()];
  const total = (name) => all.reduce((sum, one) => sum + (one[name] ?? 0), 0);
  const last = all.at(-1) ?? {};
  return { requests: all.length, readFromCache: total('cache_read_input_tokens'), written: total('cache_creation_input_tokens') + total('input_tokens'), answered: total('output_tokens'),
    context: (last.cache_read_input_tokens ?? 0) + (last.cache_creation_input_tokens ?? 0) + (last.input_tokens ?? 0) };
}
