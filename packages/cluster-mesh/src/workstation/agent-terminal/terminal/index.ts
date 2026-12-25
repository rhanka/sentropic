import { uncertain } from '../messages/dispatch.js';
import { delivery, LOOK_MS } from '../messages/delivery.js';
import { mailKey } from '../messages/journal.js';
import type { Memory } from '../memory/index.js';
import { configuredModel } from '../models/config.js';
import { repeat } from '../repeat/index.js';
import { loopText } from '../repeat/text.js';
import type { Loop, ModelRow, Session, TurnEnd } from '../types.js';
import { saysNothing } from '../session/loop.js';
import { readArguments } from './arguments.js';
import { chosenSession, modelMenu, seatMenu, startModel, type ChoosingParts } from './choosing.js';
import { createCommands, IN_CONDUCTOR, NEED_MESSAGES } from './commands.js';
import type { TerminalParts } from './parts.js';
import { TEXTS } from './texts.js';
import { projectInstructions, trustedFolder } from './trust.js';

const MESSAGES_WAIT_MS = 1_500, INTERRUPT_MS = 2_000;
const cause = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** The whole of stp after its parts are made. Gives the exit code. */
export async function runTerminal(argv: readonly string[], parts: TerminalParts): Promise<number> {
  const request = readArguments(argv);
  const { screen, models, store, env, folder } = parts;
  // The text of `-p` comes from a script: nothing is asked. There, and inside another agent, no text is recorded or sent as words of the owner.
  const script = request.do === 'answer', keyboard = script ? null : parts.keyboard, unsure = script || parts.absent !== null;
  // A conductor speaks in its own name, and only reads whoever starts it.
  const conductor = request.do === 'talk' && request.conductor ? parts.conductor ?? null : null;
  const messages = unsure && !conductor ? null : parts.messages;
  const receiver = messages ?? (!script && env.H2A_NATIVE_PTY_SESSION ? parts.messages : null);
  // /clear changes journals while the bridge keeps the same mailbox.
  const previous = new Set<string>();
  let mail: ReturnType<typeof delivery> | undefined, poller: NodeJS.Timeout | undefined;
  let schedule: ReturnType<typeof repeat> | undefined;
  // Another program can type in the pane of a conductor: no choice of the owner is asked there.
  const choosing: ChoosingParts = { screen, models, keyboard: conductor ? null : keyboard, env };
  let model: ModelRow | null = null, loop: Loop | null = null, session: Session | null = null;
  const memory = unsure || conductor ? null : parts.memory?.(() => model?.provider ?? '') ?? null;
  let instructions: string | undefined;
  async function status(): Promise<void> {
    if (!model) return;
    let timer: NodeJS.Timeout | undefined;
    const unread = receiver && keyboard ? await Promise.race([receiver.count(mail?.seen ?? session?.mail().received).catch(() => null),
      new Promise<null>((done) => { timer = setTimeout(() => done(null), MESSAGES_WAIT_MS); })]) : null;
    clearTimeout(timer);
    screen.status({ folder, branch: parts.branch(), model: model.id, memory: memory?.state().on ? 'on' : 'off', messages: unread,
      commands: await parts.commandsMissing() === null ? 'closed space' : 'refused', ...(conductor && { conductor: conductor.status() }) });
  }

  async function open(id: string | undefined): Promise<void> {
    session = await store.open(id, conductor !== null);
    for (const { to } of session.mail().uncertain) screen.line('warning', uncertain(to));
    for (const { name } of session.unknownEffects) screen.line('warning', TEXTS.unknownEffect(name));
  }
  function startLoop(): void {
    loop = parts.openLoop({ session: session!, model: model!, memory, ...(instructions === undefined ? {} : { instructions }) });
    conductor?.serve(session!);
    if (!conductor && keyboard && (!unsure || env.H2A_NATIVE_PTY_SESSION)) schedule = repeat(session!, () => model!, screen, env);
    if (!conductor && receiver && keyboard) {
      const reader = mail = delivery(session!, receiver, { line: (kind, text) => keyboard.aside(() => screen.line(kind, text)) }, undefined, previous);
      poller = setInterval(() => { void reader.poll(); }, LOOK_MS);
      void reader.poll();
    }
  }
  async function closeSession(): Promise<void> {
    schedule = undefined;
    clearInterval(poller);
    mail?.stop();
    mail = undefined;
    await conductor?.stop();
    if (memory && session) await memory.end(session.id).catch(() => {});
    if (loop) await loop.close();
    else await session?.close();
    loop = session = null;
  }

  async function perform(work: (loop: Loop) => Promise<TurnEnd>) {
    const running = loop!;
    const free = keyboard?.onInterrupt(() => { running.stop(); });
    mail?.pause();
    conductor?.began();
    const end = await work(running).finally(() => free?.());
    screen.settle();
    conductor?.ended(end.status);
    await mail?.resume();
    return end;
  }

  /** One turn. A failure is told in one line, with the reason that the provider gave. Nothing is sent again by itself. */
  async function turn(work: (loop: Loop) => Promise<TurnEnd>, alone = false): Promise<{ ok: boolean; text: string }> {
    const since = Date.now(), skipped = session!.lastSkippedTurn?.();
    const end = await perform(work);
    if (end.status === 'done') return { ok: true, text: end.text };
    if (end.status === 'stopped') { screen.line('notice', TEXTS.stopped); return { ok: false, text: '' }; }
    const reason = await models.explain(model!.id, since).catch(() => null);
    const kind = reason?.kind;
    const problem = kind === 'program-refused' ? TEXTS.modelRefused(model!.id, TEXTS.programRefused(reason!.code))
      : kind === 'login' ? TEXTS.modelRefused(model!.id, TEXTS.loginNeeded) : end.cause ?? TEXTS.failed;
    screen.line('error', !alone && session!.lastSkippedTurn?.() !== skipped
      ? problem + ' This question was not kept in the conversation. Ask it again.' : problem);
    // Without the owner, a question would stop the messages and the loop.
    if (!alone && (kind === 'program-refused' || kind === 'login')) {
      const next = await modelMenu(choosing, false);
      if (next) { await use(next); screen.line('notice', TEXTS.sayAgain(next.id)); }
    } else if (kind === 'limit' || kind === 'unknown-model') screen.line('notice', TEXTS.otherModelHint);
    return { ok: false, text: '' };
  }

  async function use(row: ModelRow): Promise<void> {
    await session!.append({ type: 'switch', model: row.id });
    loop!.useModel(row);
    model = row;
    schedule?.modelChanged();
  }

  const commands = createCommands({ choosing, mask: parts.mask, memory, messages, session: () => session!, poll: () => mail!.poll(), conductor, turn, model: () => model!, use,
    repeat: async rest => schedule ? schedule.command(rest) : screen.line('warning', TEXTS.needsTerminal(parts.absent ?? '')),
    restart: async () => {
      const state = mail && session!.mail();
      const waiting = state?.pending.filter(message => !state.displayed.has(mailKey(message))) ?? [];
      for (const key of mail?.seen ?? []) previous.add(key);
      for (const message of waiting) previous.delete(mailKey(message));
      await closeSession();
      await open(undefined);
      screen.line('notice', TEXTS.cleared);
      try {
        for (const message of waiting) await session!.append({ type: 'received', message });
      } finally { startLoop(); }
    } });

  async function command(line: string): Promise<void | 'leave'> {
    const [, name = '', rest = ''] = /^\/(\S*)\s*([\s\S]*)$/.exec(line)!;
    const action = Object.hasOwn(commands, name) ? commands[name]! : null;
    if (!action) return screen.line('warning', TEXTS.unknownCommand(name));
    if (conductor && !IN_CONDUCTOR.has(name)) return screen.line('warning', TEXTS.commandNotInConductor(name));
    if (NEED_MESSAGES.has(name) && !messages) return screen.line('warning', TEXTS.messagesNone);
    // Outside a turn, Ctrl-C during a command must not end stp.
    const free = keyboard!.onInterrupt(() => {});
    try { return await action(rest.trim()); } catch (error) { screen.line('error', TEXTS.commandFailed(name, cause(error))); } finally { free(); }
  }

  /** One line of the owner. Gives the exit code when he leaves. */
  async function answerLine(typed: string): Promise<number | null> {
    const text = typed.trim();
    if (text.startsWith('/') && /^\/[a-z]*(\s|$)/.test(text)) return await command(text) === 'leave' ? 0 : null;
    const refused = text ? conductor?.turnRefusal() : null;
    if (refused) screen.line('warning', refused);
    else if (text) await turn((running) => running.turn(typed));
    return null;
  }

  async function talk(): Promise<number> {
    let interruptedAt = 0, same = false;
    for (;;) {
      const asked = conductor?.take();
      if (asked) {
        const { ok, text } = await turn((running) => running.turn(asked.text, asked.origin), true);
        same = ok && asked.origin.from === 'loop' && saysNothing(text);
        continue;
      }
      // A look that found nothing leaves no line.
      if (!same) await status();
      same = false;
      const typed = schedule ? await schedule.read(keyboard!) : await keyboard!.read('> ', conductor?.wake(), false, conductor?.interrupt);
      if (typed.kind === 'wake') {
        await schedule?.tick(async () => mail?.poll(), text => perform(running => running.turn(text, { from: 'schedule' })));
        continue;
      }
      if (typed.kind === 'end') return 0;
      if (typed.kind === 'interrupt') {
        conductor?.interrupt();
        if (Date.now() - interruptedAt < INTERRUPT_MS) return 0;
        interruptedAt = Date.now();
        screen.line('notice', TEXTS.interruptAgain);
        continue;
      }
      interruptedAt = 0;
      const code = await answerLine(typed.text);
      if (code !== null) return code;
    }
  }

  try {
    switch (request.do) {
      case 'wrong': screen.line('error', request.why); screen.text(TEXTS.usage); return 2;
      case 'help': screen.text(`${TEXTS.usage}\n\n${TEXTS.commandHelp}\n  ${loopText(env).usage}`); return 0;
      case 'version': screen.text(parts.version); return 0;
      case 'seats': if (!keyboard) { screen.line('error', TEXTS.needsTerminal(parts.absent ?? '')); return 1; } await seatMenu(choosing); return 0;
      case 'models': screen.text(TEXTS.modelsPage(await models.models(), await models.seats())); return 0;
      case 'talk': if (request.conductor && !messages) { screen.line('error', TEXTS.conductorNeedsMessages); return 1; }
        if (!keyboard) { screen.line('error', TEXTS.needsTerminal(parts.absent ?? '')); return 1; } break;
      case 'answer': break;
    }
    const trusted = await trustedFolder(parts.stateDir, folder, env.H2A_NATIVE_PTY_SESSION ? null : choosing.keyboard);
    if (trusted && !conductor) {
      const { text, read, left } = projectInstructions(folder);
      if (text) { instructions = text; screen.line('notice', TEXTS.instructionsRead(read)); }
      if (left.length > 0) screen.line('notice', TEXTS.instructionsLeft(left));
    } else if (!trusted) screen.line('notice', conductor ? TEXTS.notTrustedConductor : TEXTS.notTrusted);

    const id = request.do === 'answer' ? undefined : await chosenSession(request.session, { store, keyboard: choosing.keyboard, screen, conductor: conductor !== null });
    if (id === null) return 0;
    const configured = configuredModel({ env, root: folder, trusted: trusted && !conductor });
    for (const notice of configured.notices) screen.line('notice', notice);
    if (id !== undefined) await open(id);
    // A conversation that continues keeps its model.
    model = await startModel(choosing, (session as Session | null)?.lastModel() ?? configured.id, configured.id !== null);
    if (!model) return 1;
    if (id === undefined) await open(undefined);
    if (model.state === 'answers') screen.line('notice', TEXTS.modelAnswersOnly(model.id));
    startLoop();
    if (request.do === 'answer') {
      const { ok, text } = await turn((running) => running.turn(request.text));
      if (ok) parts.answer.write(`${parts.mask(text)}\n`);
      return ok ? 0 : 1;
    }
    if (conductor) screen.line('notice', TEXTS.conductorOn);
    else if (env.H2A_NATIVE_PTY_SESSION) screen.line('notice', TEXTS.paneReads);
    else if (parts.absent !== null) screen.line('warning', TEXTS.readOnly(parts.absent));
    else {
      const missing = await parts.commandsMissing();
      if (missing !== null) screen.line('warning', TEXTS.commandsRefused(missing));
    }
    screen.line('notice', TEXTS.helpHint);
    const recording = memory?.state();
    if (recording?.on === false) screen.line('notice', TEXTS.memoryOff(recording.why));
    // Between a turn and the next question, a second Ctrl-C must not end stp.
    const free = keyboard!.onInterrupt(() => conductor?.interrupt());
    try { return await talk(); } finally { free(); }
  } catch (error) {
    screen.line('error', cause(error));
    return 1;
  } finally {
    screen.settle();
    await closeSession().catch(() => {});
    await Promise.allSettled([receiver?.close(), models.stop()]);
  }
}

export { createKeyboard, type Keyboard } from './keyboard.js';
export { askingOn, createScreen, type PlainScreen } from './screen.js';
export type { TerminalParts } from './parts.js';
