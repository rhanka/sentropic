// A real Chromium at the size of a phone (or 1440 px wide), driven over its own debugging
// pipe: the browser image holds no library to drive it, and the lab installs nothing.
import { spawn } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { appendFileSync, readdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { paneHelpers } from './pane.mjs';

/** Asked before every touch and every key: steps.mjs, which sees the workstation, answers for gate.mjs. Refused, the walk stops. */
export const gate = { ask: async () => {}, refuse: async (why) => { console.error(why); process.exit(3); } };
export const wide = process.argv.includes('1440');
/** What the journey was asked, without the size of the screen. */
export const asked = process.argv.slice(2).filter((value) => value !== '1440');
const screen = wide ? { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }
  : { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true };
const agent = `Mozilla/5.0 (${wide ? 'X11; Linux x86_64' : 'Linux; Android 10; K'}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 ${wide ? '' : 'Mobile '}Safari/537.36`;

// Put in every page before its own scripts. It reads the page; the one thing it moves is a
// button that lies outside the screen, which it scrolls into view as a person would.
const helpers = `globalThis.lab = {
  all: (root = document) => [...root.querySelectorAll('*:not(#terminal-output .xterm *)')].flatMap((node) => [node, ...(node.shadowRoot ? lab.all(node.shadowRoot) : [])]),
  shown: (node) => !node.closest('[inert]') && node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden',
  label: (node) => (node.getAttribute('aria-label') || node.innerText || node.value || node.placeholder || '').replace(/\\s+/g, ' ').trim(),
  controls: 'button, a[href], [role="button"], [role="tab"], input, textarea, #terminal-output',
  /** What a person can press, by its name; '=1' asks for the exact name. */
  find: (name, selector = lab.controls) => lab.all().find((node) => node.matches(selector) && !node.disabled && lab.shown(node) &&
    (!name || (name[0] === '=' ? lab.label(node) === name.slice(1) : lab.label(node).includes(name)))),
  target(name, selector) {
    const node = lab.find(name, selector);
    node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const { x, y, width, height } = node.getBoundingClientRect();
    return { x: x + width / 2, y: y + height / 2, width: Math.round(width), height: Math.round(height) };
  },
  /** The rows of the grid of the terminal, in its frame or not: the older ones are not in the page. */
  rows: () => [...document.querySelectorAll('#terminal-output .xterm-rows > div')].map((row) => row.textContent.replaceAll('\\u00a0', ' ').trimEnd()),
  text: () => lab.rows().join('\\n'),
  /** Whether the page takes the person for one who is at the end of the terminal: it then offers no way back to it. */
  atEnd() { const back = document.querySelector('.remote-screen-end'); return back && back.hidden; },
  /** What a person sees of the terminal: the rows that lie whole in its frame, the place of the first one among all the lines, and whether the last row that holds something is there. */
  seen() {
    const host = document.querySelector('#terminal-output');
    const [box, panel, grid] = [host, host.closest('#terminal-panel'), host.querySelector('.remote-grid') ?? host].map((node) => node.getBoundingClientRect());
    const margin = parseFloat(getComputedStyle(host.querySelector('.xterm')).paddingTop) || 0;
    const rows = [...host.querySelectorAll('.xterm-rows > div')].map((node) => { const { top, bottom, height } = node.getBoundingClientRect(); return { text: node.textContent.replaceAll('\\u00a0', ' ').trimEnd(), top, bottom, height }; });
    const whole = rows.filter(({ top, bottom }) => top >= Math.max(box.top, panel.top) - 1 && bottom <= Math.min(box.bottom, panel.bottom, innerHeight) + 1);
    const [height, first, last] = [parseFloat(host.querySelector('.xterm-rows > div').style.height) || rows[0].height, whole[0], rows.findLast(({ text }) => text)];
    const linesAbove = Math.round((parseFloat(host.style.getPropertyValue('--remote-older')) || 0) / height);
    return { rows: whole.map(({ text }) => text), line: first ? Math.round((first.top - grid.top - margin) / height) : null, px: first ? Math.round(first.top - box.top) : null, linesAbove, rowPx: height,
      end: Boolean(last && whole.includes(last) && host.scrollTop >= linesAbove * height - 2) };
  },
  /** Whether a person sees each letter of a text in the terminal, whose rows have so many columns. */
  inSight(text, columns) {
    const box = document.querySelector('#terminal-output').getBoundingClientRect();
    if (!lab.seen().rows.some((row) => row.includes(text))) return false;
    const row = [...document.querySelectorAll('#terminal-output .xterm-rows > div')].findLast((node) => node.textContent.includes(text));
    const { left, width } = row.getBoundingClientRect();
    const [from, to] = [0, text.length].map((letters) => left + (row.textContent.indexOf(text) + letters) * width / columns);
    return from >= Math.max(0, box.left) - 1 && to <= Math.min(innerWidth, box.right) + 1;
  },
  /** Every line that the terminal keeps, by its place, as its frame shows them when it goes from the first one to the last. The frame then goes back to where it was. */
  async lines() {
    const host = document.querySelector('#terminal-output');
    const [kept, from] = [[], host.scrollTop];
    for (let top = 0; ; top += host.clientHeight * 0.8) {
      host.scrollTop = top;
      await new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done))); }); // The page, then its terminal, draw it.
      const { rows, line } = lab.seen();
      rows.forEach((text, index) => { kept[line + index] = text; });
      if (host.scrollTop + host.clientHeight >= host.scrollHeight - 1) break;
    }
    host.scrollTop = from;
    return kept;
  },
  /** Where the terminal is and what it holds, to tell whether anything moved. */
  spot: () => JSON.stringify([document.querySelector('#terminal-output').scrollLeft, document.querySelector('#terminal-output').scrollTop, lab.text()]),
  /** Until lab.stop, each time that what a person sees of the terminal changes: when, the first line in the frame, and whether its end is there. */
  async follow() {
    const states = [];
    lab.stop = false;
    for (let last; !lab.stop; await new Promise((next) => setTimeout(next, 16))) {
      const { rows, line, px, linesAbove, end } = lab.seen();
      const state = { first: rows.slice(0, 3).join('\\n'), line, px, linesAbove, end };
      if (JSON.stringify(state) !== last) states.push({ at: lab.now(), ...state });
      last = JSON.stringify(state);
    }
    return states;
  },
  /** Until lab.stop, each screen that the terminal shows a person: when, its first row, how many lines are above, and whether it is the last one of all. In lab.waits, what the page says in place of a screen that is not there yet. */
  async passing() {
    const screens = [];
    lab.stop = false;
    lab.waits = [];
    for (let last; !lab.stop; await new Promise((next) => setTimeout(next, 16))) {
      const [host, wait] = ['#terminal-output', '.remote-screen-wait'].map((name) => document.querySelector(name));
      const says = wait && lab.shown(wait) ? lab.label(wait) : '';
      if (says !== (lab.waits.at(-1)?.says ?? '')) lab.waits.push({ at: lab.now(), says });
      if (!host || !lab.shown(host)) continue;
      const [text, above] = [lab.text(), parseFloat(host.style.getPropertyValue('--remote-older')) || 0];
      if (text + above !== last && text.trim()) screens.push({ at: lab.now(), text, above });
      last = text + above;
    }
    const height = parseFloat(document.querySelector('#terminal-output .xterm-rows > div').style.height);
    return screens.map(({ at, text, above }) => ({ at, row: text.trim().split('\\n')[0].slice(0, 40), linesAbove: Math.round(above / height), present: text === screens.at(-1).text && above === screens.at(-1).above }));
  },
  frame() {
    const host = document.querySelector('#terminal-output');
    const size = (node) => { const { x, y, width, height } = node.getBoundingClientRect(); return [x, y, width, height].map(Math.round); };
    const drawn = host.querySelector('.xterm-screen');
    return { workstationGrid: host.dataset.hostGrid === 'true', visibleBox: size(host), drawnText: size(drawn), rows: lab.rows().length,
      scrolled: [host.scrollLeft, host.scrollTop], canScroll: [host.scrollWidth - host.clientWidth, host.scrollHeight - host.clientHeight],
      fontPx: getComputedStyle(host.querySelector('.xterm-rows')).fontSize, window: [innerWidth, innerHeight],
      page: [document.documentElement.scrollWidth, document.documentElement.scrollHeight] };
  },
  status: () => document.querySelector('#terminal-panel > section p[role="status"]')?.textContent ?? '',
  /** Every sentence the page says about its state, and every way out it offers. */
  state: () => ({
    says: [...new Set(lab.all().filter((node) => node.matches('[role="status"], [role="alert"], small, .st-badge') && lab.shown(node)).map((node) => node.innerText.replace(/\\s+/g, ' ').trim()).filter(Boolean))],
    offers: [...new Set(lab.all().filter((node) => node.matches('button, a[href]') && !node.disabled && lab.shown(node)).map(lab.label).filter(Boolean))],
    terminal: Boolean(document.querySelector('#terminal-output')), written: lab.rows().filter(Boolean).length,
    typing: Boolean(lab.find('', '.st-chatComposer input')),
  }),
  now: () => performance.timeOrigin + performance.now(),
  /** From now on, notes each change of the main sentence of the terminal in lab.said. */
  listen() {
    const read = () => document.querySelector('#terminal-output') ? lab.status() : 'no terminal on the page';
    lab.said = [[lab.now(), read()]];
    clearInterval(lab.ear);
    lab.ear = setInterval(() => { if (read() !== lab.said.at(-1)[1]) lab.said.push([lab.now(), read()]); }, 20);
  },
  /** Tells the page that another application comes in front of it, or that it is back in front. */
  hide(hidden) {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => hidden ? 'hidden' : 'visible' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  },
  /** The time of the first moment the condition holds, or null. */
  async until(holds, limitMs) {
    for (const end = performance.now() + limitMs; ; await new Promise((next) => setTimeout(next, 10))) {
      let value;
      try { value = holds(); } catch { /* Not there yet. */ }
      if (value) return lab.now();
      if (performance.now() > end) return null;
    }
  },
  /** The first moment each mark shows in the terminal, until lab.stop. */
  async first(marks) {
    const at = {};
    lab.stop = false;
    for (; !lab.stop && marks.some((mark) => !at[mark]); await new Promise((next) => setTimeout(next, 10))) {
      const text = lab.text();
      for (const mark of marks) if (!at[mark] && text.includes(mark)) at[mark] = lab.now();
    }
    return marks.map((mark) => at[mark] ?? null);
  },
};
{ // The way from the page to the site, and the last key that left by it: see page.wire.
  // While lab.lateScreen holds a number, all that comes behind the opening that follows a loss reaches the page so many ms later, in its order, as on a slow network.
  const { addEventListener } = WebSocket.prototype;
  if (!addEventListener.lab) {
    WebSocket.prototype.addEventListener = function (type, listener, ...options) {
      if (type !== 'message' || typeof listener !== 'function') return addEventListener.call(this, type, listener, ...options);
      let held;
      let lost = false;
      const take = (event) => {
        if (held) { held.push(event); return; }
        listener.call(this, event);
        const kind = lab.lateScreen && typeof event.data === 'string' ? /"t":"term\\.(gap|opened)"/.exec(event.data)?.[1] : undefined;
        if (kind === 'gap') lost = true;
        if (kind !== 'opened' || !lost) return;
        lost = false;
        held = [];
        lab.heldAt = lab.now();
        setTimeout(() => { const all = held; held = undefined; lab.givenAt = lab.now(); all.forEach(take); }, lab.lateScreen);
      };
      return addEventListener.call(this, type, take, ...options);
    };
    WebSocket.prototype.addEventListener.lab = true;
  }
  const { send } = WebSocket.prototype;
  if (!send.lab) {
    WebSocket.prototype.send = function (data) {
      if (typeof data === 'string') { lab.way = this; if (data.includes('"term.in"')) lab.lastKey = data; }
      return send.call(this, data);
    };
    WebSocket.prototype.send.lab = true;
  }
}
${paneHelpers}`;

function launch() {
  const folder = `/ms-playwright/${readdirSync('/ms-playwright').findLast((name) => name.startsWith('chromium_headless_shell-'))}`;
  const inner = readdirSync(folder).find((name) => /^chrom/.test(name));
  const program = readdirSync(`${folder}/${inner}`).find((name) => ['chrome-headless-shell', 'headless_shell'].includes(name));
  // Known by the fingerprint of its key, the certificate is good for this browser. It then keeps the files of the site for as long as the site says, as a phone does: it keeps nothing of a site whose certificate is wrong.
  const known = createHash('sha256').update(new X509Certificate(readFileSync('/run-dir/gate/tls.crt')).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  const chrome = spawn(`${folder}/${inner}/${program}`, [
    `--ignore-certificate-errors-spki-list=${known}`,
    // The certificate of the lab is self-signed, as in the browser gate. The phone comes in by its own network.
    '--no-sandbox', '--remote-debugging-pipe', '--ignore-certificate-errors', '--host-resolver-rules=MAP * 127.0.0.2',
    '--disable-dev-shm-usage', '--no-first-run', '--user-data-dir=/work/phone', '--lang=fr-CA',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const waiting = new Map();
  const listeners = new Set();
  let rest = '';
  let last = 0;
  chrome.stdio[4].setEncoding('utf8').on('data', (data) => {
    const messages = (rest + data).split('\0');
    rest = messages.pop();
    for (const message of messages.map((text) => JSON.parse(text))) {
      const call = waiting.get(message.id);
      waiting.delete(message.id);
      // A window that is gone answers nothing more: whoever waits for it is told.
      if (message.method === 'Target.detachedFromTarget') for (const [id, { reject, sessionId }] of waiting) if (sessionId === message.params.sessionId) { waiting.delete(id); reject(new Error('the window is closed')); }
      if (!call) for (const listener of listeners) listener(message);
      else if (message.error) call.reject(new Error(`${call.method}: ${message.error.message}`));
      else call.resolve(message.result);
    }
  });
  const send = (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
    waiting.set(last += 1, { resolve, reject, method, sessionId });
    chrome.stdio[3].write(`${JSON.stringify({ id: last, method, params, sessionId })}\0`);
  });
  return { chrome, listeners, send };
}

function pageOf(send, listeners, session, targetId, prefix) {
  const begins = ['touchStart', 'mousePressed', 'mouseWheel', 'rawKeyDown', 'keyDown'];
  const call = async (method, params) => {
    if (method === 'Input.insertText' || (method.startsWith('Input.') && begins.includes(params.type))) await gate.ask();
    return await send(method, params, session);
  };
  // One at a time: a touch made while the browser takes a picture may never reach the page. A picture that hangs holds nobody long.
  let free = Promise.resolve();
  const alone = (act) => {
    const done = free.then(act);
    free = Promise.race([done.catch(() => {}), sleep(3_000)]);
    return done;
  };
  const touch = async ({ x, y }) => {
    if (wide) await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    else await call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    const at = Date.now();
    if (wide) await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    else await call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    return at;
  };
  const page = {
    session, targetId, send: call,
    /** Script errors, console errors and refused requests, in order. */
    problems: [],
    /** The connections of the page and every record it received, without the text of the terminal. */
    received: [],
    /** How much text of the terminal reached the browser, then each record of it. */
    output: { records: 0, bytes: 0 },
    texts: [],
    /** What the page says it has taken of each channel, by the clock of the browser. */
    credits: [],
    /** Every key and every text that left the page for the terminal, from the person or from the terminal itself. */
    typed: [],
    /** Every other record that the page sent, and each request that changes something. */
    asks: [],
    /** Called with each record that the page receives, as it came: for a walk that looks for something in all of them. */
    frame: undefined,
    /** What the site answered to each stop that the page sent: when, the status, the first words. */
    replies: [],
    /** The columns and rows the page gave for its last opening. */
    grid: undefined,
    /** Stops the page as a phone stops one that is behind another application; its connection stays. */
    async freeze() {
      page.frozen = false;
      await call('Debugger.enable');
      await page.evaluate('lab.hide(true); clearInterval(lab.clock); lab.ran = 0; lab.clock = setInterval(() => { lab.ran += 1; }, 200)');
      await call('Debugger.pause'); // It takes effect at the next statement: the clock above.
      for (const end = Date.now() + 5_000; !page.frozen; await sleep(10)) if (Date.now() > end) throw new Error('the page never stopped');
    },
    /** The page runs again and is in front; returns how many fifths of a second it ran meanwhile. */
    async thaw() {
      const ran = page.evaluate('lab.hide(false); lab.ran');
      await call('Debugger.resume');
      await call('Debugger.disable');
      return await ran;
    },
    frozen: false,
    async evaluate(expression) {
      const { result, exceptionDetails } = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    },
    /** `condition` is an expression of the page, whose clock is the clock of this script. */
    async until(label, condition, limitMs = 20_000) {
      for (const end = Date.now() + limitMs; ; await sleep(20)) {
        // A page that navigates away loses the wait: ask the next one.
        const at = await page.evaluate(`lab.until(() => ${condition}, ${Math.max(1, end - Date.now())})`).catch(() => undefined);
        if (at) return at;
        if (at === null || Date.now() > end) throw new Error(`not seen after ${limitMs} ms: ${label}`);
      }
    },
    /** One touch, or one click at 1440 px, at a place of the screen. Returns the moment the finger leaves it. */
    touch: (place) => alone(() => touch(place)),
    /** The same without waiting for a picture that is being taken. */
    touchAtOnce: touch,
    /** One finger, or the wheel at 1440 px, brings what is higher up down by so many pixels, or what is on the right to the left. It rests before it leaves: nothing slides on. */
    drag: ({ x, y }, down, left = 0) => alone(async () => {
      if (wide) return await call('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: left, deltaY: -down });
      const finger = (type, part) => call('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: x - left * part, y: y + down * part }] });
      await finger('touchStart', 0);
      for (let step = 1; step <= 10; step += 1) { await finger('touchMove', step / 10); await sleep(16); }
      await sleep(100);
      await finger('touchMove', 1);
      return await finger('touchEnd');
    }),
    /** The keyboard of the phone takes the lower part of the screen: the page keeps so many pixels. Without a number, all of it again. */
    height: (px = screen.height) => call('Emulation.setDeviceMetricsOverride', { ...screen, height: px }),
    /** Once no picture is being taken. */
    still: () => free,
    /** The same in the middle of a control, by its name. */
    async tap(name, selector, limitMs = 10_000) {
      const asked = [name, selector].filter((value) => value !== undefined).map((value) => JSON.stringify(value)).join(', ');
      await page.until(`"${name || selector}" to press`, `lab.find(${asked})`, limitMs);
      await gate.ask(); // Before the place is read: a wait here must not make it old.
      return await alone(async () => {
        // A person presses what they see at rest: a button that comes with a sentence above it moves once more in the same moment.
        let place = await page.evaluate(`lab.target(${asked})`);
        for (const limit = Date.now() + 1_000; Date.now() < limit;) {
          await sleep(40);
          const now = await page.evaluate(`lab.target(${asked})`);
          const rests = now.x === place.x && now.y === place.y;
          place = now;
          if (rests) break;
        }
        const { x, y, width, height } = place;
        return { at: await touch({ x, y }), width, height };
      });
    },
    async type(text) {
      await gate.ask();
      const at = Date.now();
      await send('Input.insertText', { text }, session);
      return at;
    },
    /** Letters straight on the way to the site, as the next key of the last control that this page held: the page itself may offer none any more. */
    async wire(text) {
      await gate.ask();
      return await page.evaluate(`(() => { if (!lab.lastKey || lab.way?.readyState !== 1) return null; const key = JSON.parse(lab.lastKey); key.inSeq += 1; key.dataB64 = btoa(${JSON.stringify(text)}); lab.way.send(JSON.stringify(key)); return { at: lab.now(), epoch: key.epoch, inSeq: key.inSeq }; })()`);
    },
    async key(key, keyCode, modifiers = 0) {
      const event = { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers };
      await call('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event });
      await call('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
    },
    /** What the browser puts on the screen, image by image, at its own moments. The end of the film keeps the images between two moments, as files. */
    async film() {
      const images = [];
      page.filmed = ({ data, metadata, sessionId: number }) => {
        images.push({ at: metadata.timestamp * 1_000, data });
        call('Page.screencastFrameAck', { sessionId: number }).catch(() => {});
      };
      await call('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: 824, everyNthFrame: 1 });
      return async (name, from, to) => {
        await call('Page.stopScreencast');
        page.filmed = undefined;
        return images.filter(({ at }) => at >= from && at <= to).map(({ at, data }) => {
          const file = `${prefix}-${name}-${Math.round(at - from)}-ms.jpg`;
          writeFileSync(`/out/${file}`, Buffer.from(data, 'base64'));
          return file;
        });
      };
    },
    async shot(name) {
      const { data } = await alone(() => call('Page.captureScreenshot', { format: 'png' }));
      writeFileSync(`/out/${prefix}-${name}.png`, Buffer.from(data, 'base64'));
      return `${prefix}-${name}.png`;
    },
  };
  listeners.add(({ sessionId: from, method, params }) => {
    if (from !== session) return;
    if (method === 'Network.webSocketCreated' || method === 'Network.webSocketClosed') page.received.push({ at: Date.now(), t: method.slice(17) });
    if (method === 'Page.screencastFrame') page.filmed?.(params);
    if (method === 'Debugger.paused' || method === 'Debugger.resumed') page.frozen = method === 'Debugger.paused';
    if (method === 'Network.webSocketFrameSent') {
      const { t, ch, cols, rows, receivedThroughSeq, dataB64, origin } = JSON.parse(params.response.payloadData);
      if (t === 'term.in') page.typed.push({ at: Date.now(), origin, text: Buffer.from(dataB64, 'base64').toString() });
      if (t === 'term.open') page.grid = [cols, rows];
      if (!['term.in', 'credit', 'ping', 'pong'].includes(t)) page.asks.push({ at: Date.now(), t, ch });
      if (t === 'credit') page.credits.push({ at: params.timestamp, ch, through: receivedThroughSeq });
    }
    if (method === 'Network.requestWillBeSent' && params.request.method === 'POST') page.asks.push({ at: Date.now(), t: `POST ${new URL(params.request.url).pathname}` });
    if (method === 'Network.webSocketFrameReceived') {
      page.frame?.(params.response.payloadData);
      const { t, ch, code, retryable, state, reason, result, dataB64, firstSeq, lastSeq, seg, latestSeq, fromSeq, toSeq, gap, filled, mode, latches } = JSON.parse(params.response.payloadData);
      if (t === 'term.out') {
        page.output.records += 1;
        page.output.bytes += Buffer.byteLength(dataB64, 'base64');
        page.texts.push({ at: Date.now(), clock: params.timestamp, ch, firstSeq, lastSeq, seg, text: Buffer.from(dataB64, 'base64').toString() });
      } else page.received.push({ at: Date.now(), t, ch, code, retryable, state, reason, result, latestSeq, fromSeq, toSeq, gap, filled, ...(t === 'conn.state' ? { mode, latches } : {}) });
    }
    if (method === 'Runtime.exceptionThrown') page.problems.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    if (method === 'Runtime.consoleAPICalled' && params.type === 'error') page.problems.push(params.args.map(({ value, description }) => value ?? description).join(' '));
    if (method === 'Network.responseReceived' && /\/api\/v1\/(?:kill|stop)/u.test(params.response.url)) page.replies.push({ at: Date.now(), status: params.response.status, request: params.requestId });
    if (method === 'Network.loadingFinished') {
      const reply = page.replies.find(({ request }) => request === params.requestId);
      if (reply) call('Network.getResponseBody', { requestId: params.requestId }).then(({ body }) => { reply.body = body.slice(0, 300); }, () => {});
    }
    if (method === 'Network.responseReceived' && params.response.status >= 400) page.problems.push(`${params.response.status} ${params.response.url}`);
    if (method === 'Network.loadingFailed' && !params.canceled) page.problems.push(`${params.errorText} (${params.type})`);
  });
  return page;
}

async function openPhone(prefix) {
  const { chrome, listeners, send } = launch();
  const windows = [];
  listeners.add(({ method, params }) => {
    if (method === 'Target.detachedFromTarget') for (const one of windows) if (one.session === params.sessionId) one.closed = true;
    if (method !== 'Target.attachedToTarget') return;
    if (params.targetInfo.type !== 'page') { send('Runtime.runIfWaitingForDebugger', {}, params.sessionId).catch(() => {}); return; }
    const page = pageOf(send, listeners, params.sessionId, params.targetInfo.targetId, prefix);
    windows.push(page);
    for (const [command, values] of [
      ['Page.enable'], ['Runtime.enable'], ['Network.enable'], ['Emulation.setDeviceMetricsOverride', screen],
      ...(wide ? [] : [['Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }]]),
      ['Emulation.setUserAgentOverride', { userAgent: agent, acceptLanguage: 'fr-CA', platform: wide ? 'Linux x86_64' : 'Android' }],
      ['Page.addScriptToEvaluateOnNewDocument', { source: helpers }], ['Runtime.evaluate', { expression: helpers }], ['Runtime.runIfWaitingForDebugger'],
    ]) page.send(command, values).catch(() => {}); // A window may close first. The page waits for the last command.
  });
  await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const windowOf = async (known, limitMs, enough = () => false) => {
    for (const end = Date.now() + limitMs; Date.now() < end && !enough(); await sleep(10)) {
      const page = windows.find((one) => known ? one.targetId === known : one.targetId !== targetId && !one.seen && !one.closed);
      if (page) return Object.assign(page, { seen: true });
    }
    return undefined;
  };
  const page = await windowOf(targetId, 10_000);
  await sleep(300);
  for (const one of windows) one.seen = true; // The browser starts with a window of its own.
  const atStart = windows.length;
  const ended = new Promise((resolve) => { chrome.once('exit', () => resolve(true)); });
  return {
    page,
    /** Asks the browser to close: Linux refuses it a signal here (EACCES). False when it stays. */
    async close() {
      send('Browser.close').catch(() => {});
      return await Promise.race([ended, sleep(5_000).then(() => false)]);
    },
    /** How many windows the page opened: each one asks for the passkey. */
    passkeys: () => windows.length - atStart,
    /** The next window the page opens, or undefined after the limit or once `enough` says so. */
    popup: (limitMs = 1_500, enough = undefined) => windowOf(undefined, limitMs, enough),
    shut: (window) => send('Target.closeTarget', { targetId: window.targetId }),
    /** A page on another device of the same person: nothing that this browser keeps is there, neither the files of the site nor the sign-in. */
    async device() {
      const { browserContextId } = await send('Target.createBrowserContext', { disposeOnDetach: true });
      const { targetId: second } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
      const window = await windowOf(second, 10_000);
      await sleep(300);
      return window;
    },
    /** A second page of the same person, on the same browser. */
    async another() {
      const { targetId: second } = await send('Target.createTarget', { url: 'about:blank' });
      const window = await windowOf(second, 10_000);
      await sleep(300);
      return window;
    },
  };
}

/**
 * Runs one journey. Each step is printed and added to /out/measures.jsonl, so the tries of
 * several runs add up; every capture carries the time of its run.
 */
export async function walk(name, run) {
  const started = new Date();
  const prefix = `${name}-${screen.width}-${started.toTimeString().slice(0, 8).replaceAll(':', '')}`;
  let failures = 0;
  const note = (step, fields) => {
    const line = JSON.stringify({ at: new Date().toISOString(), run: prefix, width: screen.width, step, ...fields });
    console.log(line);
    appendFileSync('/out/measures.jsonl', `${line}\n`);
  };
  const phone = await openPhone(prefix);
  const failure = async (step, error, from = 0) => {
    process.exitCode = 1;
    note(step, {
      FAILED: error.message, ...await phone.page.evaluate('lab.state()').catch(() => ({})),
      // What the site answered since the step began: the page says the same sentence for every refusal.
      received: phone.page.received.filter(({ at, t }) => at >= from && !['cat', 'credit'].includes(t)).slice(-12),
      problems: phone.page.problems.slice(-6).map((one) => String(one).slice(0, 300)),
      capture: await phone.page.shot(`failure-${failures += 1}`).catch(() => null),
    });
  };
  /** One step: a failure is noted with what the page says, and the journey goes on. */
  const attempt = async (step, act) => {
    const from = Date.now();
    const { records, bytes } = phone.page.output;
    try {
      const fields = await act();
      const refused = phone.page.received.filter(({ at, t }) => at >= from && t === 'err');
      const terminalText = { records: phone.page.output.records - records, bytes: phone.page.output.bytes - bytes };
      note(step, { ...fields, terminalText, ...(refused.length ? { refused } : {}) });
      return fields;
    } catch (error) { await failure(step, error, from); return undefined; }
  };
  const least = Number(process.env.LAB_LEAST_MIB || 45_000);
  const guard = setInterval(async () => {
    const { bavail, bsize } = statfsSync('/out');
    const why = bavail * bsize / 2 ** 20 < least ? `under ${least} MiB of free disk` : Date.now() - started > 480_000 ? 'longer than eight minutes' : undefined;
    if (!why) return;
    note('the journey was stopped', { FAILED: why });
    await phone.close();
    process.exit(3);
  }, 5_000);
  gate.refuse = async (why) => {
    note('the journey was stopped', { FAILED: why, capture: await phone.page.shot('stopped').catch(() => null) });
    gate.ask = async () => {}; // To give the control back sends nothing to Claude.
    if (await phone.page.evaluate("Boolean(lab.find('Rendre le contrôle'))").catch(() => false)) {
      await phone.page.tap('Rendre le contrôle').catch(() => {});
      await sleep(500);
    }
    await phone.close();
    process.exit(3);
  };
  note('run', { site: process.env.LAB_SITE, height: screen.height, arguments: process.argv.slice(2) });
  try { await run({ ...phone, note, attempt }); } catch (error) { await failure('the journey stopped', error); }
  // A browser that leaves with the control blocks the next one for a minute: see refusals.mjs reload.
  if (await phone.page.evaluate("Boolean(lab.find('Rendre le contrôle'))").catch(() => false)) {
    await phone.page.tap('Rendre le contrôle').catch(() => {});
    await sleep(500);
  }
  clearInterval(guard);
  note('end of the run', { seconds: Math.round((Date.now() - started) / 1_000), problemsOfThePage: phone.page.problems.slice(0, 20), browserClosed: await phone.close() });
  process.exit();
}
