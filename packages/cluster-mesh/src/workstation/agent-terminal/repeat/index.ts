import { programOf } from '../engines/index.js';
import { masked } from '../session/mask.js';
import type { Keyboard } from '../terminal/keyboard.js';
import type { ModelRow, Schedule, Screen, Session, TurnEnd } from '../types.js';
import { loopText, type Reason } from './text.js';

const minute = 60_000;

/** The only caller of command is the terminal's keyboard branch. A timer can only end a read.
 * Mail, model calls, keyboard commands and scheduled turns share the terminal's serial queue. */
export function repeat(session: Session, model: () => ModelRow, screen: Screen, env: NodeJS.ProcessEnv) {
  const text = loopText(env);
  let reason: Reason | undefined = 'resume', failures = 0;
  const native = () => !!programOf(model().id, model().provider);
  let pending = !!session.schedule;
  async function show(mode: 'check' | 'accept' | 'tick' = 'check') {
    const plan = session.schedule;
    if (!plan) return screen.line('notice', text.off);
    const budget = session.loopBudget;
    if (await budget.check(native(), mode === 'accept')) screen.line('notice', text.accepted);
    if (mode === 'check' && reason && ['paid', 'lost', 'turnsPerHour', 'turnsPerDay', 'tokensPerHour', 'tokensPerDay'].includes(reason))
      reason = 'ready';
    reason = budget.reason ?? reason;
    screen.line(reason && reason !== 'resume' ? 'warning' : 'notice',
      text.line(plan, native(), reason, reason === 'storage' ? undefined : budget.daily));
  }

  async function save(plan: Schedule | null, accept = false) {
    reason = 'storage';
    await session.append({ type: 'schedule', plan });
    failures = 0;
    reason = undefined;
    await show(accept ? 'accept' : 'check');
  }

  async function command(rest: string) {
    const plan = session.schedule;
    if (!rest) return show();
    if (rest === 'off') return plan ? save(null) : show();
    if (rest === 'on') {
      if (!plan || !reason) return show();
      return save({ ...plan, next: Date.now() + plan.minutes * minute }, reason === 'lost');
    }
    const match = /^(\d{1,4})(m|h)\s+([\s\S]+)$/.exec(rest);
    const minutes = match ? Number(match[1]) * (match[2] === 'h' ? 60 : 1) : 0;
    if (!match || minutes < 5 || minutes > 1440 || !match[3].trim()) return screen.line('warning', text.usage);
    const instruction = masked(match[3].trim());
    if (instruction !== match[3].trim()) screen.line('warning', text.masked);
    await save({ minutes, instruction, next: Date.now() + minutes * minute });
  }

  async function read(keyboard: Keyboard) {
    if (pending) { pending = false; await show(); }
    const plan = session.schedule;
    if (!plan || reason) return keyboard.read('> ');
    const wake = new AbortController();
    // Timers can sleep through a suspend. Recheck UTC without redrawing the prompt or overflowing setTimeout.
    const next = plan.next;
    let timer = setTimeout(check, Math.max(0, Math.min(minute, next - Date.now())));
    function check() {
      const delay = next - Date.now();
      if (delay <= 0) wake.abort();
      else timer = setTimeout(check, Math.min(minute, delay));
    }
    try { return await keyboard.read('> ', wake.signal, true); }
    finally { clearTimeout(timer); }
  }

  async function tick(poll: () => Promise<unknown>, run: (instruction: string) => Promise<TurnEnd>) {
    const plan = session.schedule;
    if (!plan || reason || plan.next > Date.now()) return;
    const budget = session.loopBudget;
    try {
      await poll();
      if (await budget.begin(native())) {
        const period = plan.minutes * minute;
        const late = Math.max(0, Date.now() - plan.next);
        reason = 'storage';
        await session.append({ type: 'tick', next: plan.next + (1 + Math.floor(late / period)) * period });
        reason = undefined;
        const end = await run(plan.instruction);
        failures = end.status === 'failed' ? failures + 1 : 0;
        if (failures >= 3) reason = 'failures';
        if (end.status === 'failed' && end.cause) screen.line('error', masked(end.cause));
      }
      reason ??= budget.reason;
    } catch (error) {
      reason ??= 'error';
      screen.line('error', masked(error instanceof Error ? error.message : String(error)));
    }
    await show('tick');
  }

  return { command, read, tick, modelChanged() { pending = !!session.schedule; } };
}
