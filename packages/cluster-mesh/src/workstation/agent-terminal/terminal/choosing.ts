import { chooseStart, keepModel, usable } from '../models/config.js';
import type { Models } from '../models/index.js';
import type { ModelRow, SessionStore } from '../types.js';
import type { Keyboard } from './keyboard.js';
import type { PlainScreen } from './screen.js';
import { TEXTS } from './texts.js';
import { programOf } from '../engines/index.js';

export interface ChoosingParts {
  readonly screen: PlainScreen;
  readonly models: Models;
  /** Null when nobody can answer: nothing is asked then. */
  readonly keyboard: Keyboard | null;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** A number between 1 and `count`, another accepted word, or null when the owner leaves the question. */
export async function pick(keyboard: Keyboard, screen: PlainScreen, prompt: string, count: number, words: readonly string[] = []): Promise<number | string | null> {
  for (;;) {
    const typed = await keyboard.read(prompt);
    if (typed.kind !== 'line') return null;
    const answer = typed.text.trim().toLowerCase();
    if (answer === '') return words.includes('') ? '' : null;
    if (words.includes(answer)) return answer;
    if (/^\d{1,4}$/.test(answer) && Number(answer) >= 1 && Number(answer) <= count) return Number(answer) - 1;
    screen.line('notice', TEXTS.notInList);
  }
}

/** The menu of the seats: one after the other, until the owner leaves it. True when a seat was enrolled. */
export async function seatMenu({ keyboard, screen, models }: ChoosingParts): Promise<boolean> {
  let enrolled = false;
  if (!keyboard) return enrolled;
  for (;;) {
    const seats = await models.seats();
    // A seat that the provider refuses for this program has no number: a new login repairs nothing there.
    const open = seats.filter(({ state }) => state !== 'refused');
    screen.text([TEXTS.seatsTitle, ...open.map((seat, index) => TEXTS.seatRow(String(index + 1), seat)),
      ...seats.filter(({ state }) => state === 'refused').map((seat) => TEXTS.seatRow('-', seat)), TEXTS.seatsKeys].join('\n'));
    const choice = await pick(keyboard, screen, TEXTS.seatsPrompt, open.length);
    if (typeof choice !== 'number') return enrolled;
    const seat = open[choice]!;
    screen.line('notice', TEXTS.enrolling(seat.name));
    const { worked, reloaded } = await models.enrol(seat);
    enrolled ||= worked;
    screen.line(worked ? 'notice' : 'warning', worked ? TEXTS.enrolled(seat.name) : TEXTS.notEnrolled(seat.name));
    if (worked && !reloaded) screen.line('warning', TEXTS.sharedGatewayRestart);
  }
}

/** The list of the models that can serve. `seats` opens the menu of the seats. Null when the owner chooses none. */
export async function modelMenu(parts: ChoosingParts, offerToKeep: boolean): Promise<ModelRow | null> {
  const { keyboard, screen, models, env } = parts;
  if (!keyboard) return null;
  let local = models.local?.() ?? [];
  for (;;) {
    // The models with tools first.
    const offered = local.length ? local : await models.models();
    const rows = offered.filter(usable).sort((a, b) => Number(a.state === 'answers') - Number(b.state === 'answers'));
    const unavailable = offered.filter(row => row.local && !usable(row));
    if (rows.length === 0 && !local.length) {
      screen.line('warning', TEXTS.noModel);
      if (!await seatMenu(parts)) return null;
      continue;
    }
    screen.text([...(rows.length ? [TEXTS.modelsTitle] : []), ...rows.map((row, index) => TEXTS.modelRow(String(index + 1), row)),
      ...unavailable.map(row => TEXTS.modelRow('-', row))].join('\n'));
    const choice = await pick(keyboard, screen, local.length ? TEXTS.localPrompt : TEXTS.modelPrompt, rows.length, local.length ? ['s', 'g'] : ['s']);
    if (choice === 'g') { local = []; continue; }
    if (choice === 's') { await seatMenu(parts); continue; }
    if (typeof choice !== 'number') return null;
    const row = rows[choice]!;
    if (offerToKeep) {
      const kept = await keyboard.read(TEXTS.keepPrompt(row.id));
      if (kept.kind === 'line' && /^y(es)?$/i.test(kept.text.trim())) {
        const problem = keepModel(env, row.id);
        screen.line(problem ? 'warning' : 'notice', problem ?? TEXTS.kept(row.id));
      }
    }
    return row;
  }
}

/** The model of the start. Null when the owner leaves, or when nobody is there to choose. */
export async function startModel(parts: ChoosingParts, wanted: string | null, configured: boolean): Promise<ModelRow | null> {
  const { screen, models, keyboard } = parts;
  const local = models.local?.() ?? [];
  if (local.length && wanted === null && keyboard) return modelMenu(parts, !configured);
  const rows = local.some(usable) || (wanted && models.local && programOf(wanted)) ? local : await models.models();
  const found = wanted === null ? null : rows.find(({ id }) => id === wanted) ?? await models.find(wanted);
  const choice = chooseStart(wanted, found, rows);
  if (choice.kind === 'use') return choice.row;
  if (choice.refused) screen.line('warning', TEXTS.modelRefused(choice.refused.id, choice.refused.why));
  if (!keyboard) {
    screen.line('error', choice.kind === 'enrol' ? TEXTS.noModel : TEXTS.nobodyChooses);
    return null;
  }
  // A model that cannot serve today stays the configured one, unless the owner says otherwise.
  return modelMenu(parts, !configured);
}

/** `/model <name>`: the exact name, or the only one that contains the word. */
export async function namedModel({ screen, models }: ChoosingParts, words: string): Promise<ModelRow | null> {
  const [name = '', again] = words.trim().split(/\s+/);
  const rows = models.local && programOf(name) ? models.local() : await models.models();
  const near = rows.filter(({ id, local }) => !local && id.includes(name));
  const row = rows.find(({ id }) => id === name) ?? (near.length === 1 ? near[0]! : await models.find(name));
  if (!row) {
    screen.line('warning', near.length > 1 ? TEXTS.severalModels(near.map(({ id }) => id)) : TEXTS.modelRefused(name, TEXTS.unknownModel));
    return null;
  }
  if (usable(row)) return row;
  // The refusal of a provider is kept. Only these words of the owner send one more call.
  if (!row.local && row.state === 'down' && again === TEXTS.anywayWord) return models.tryAgain(row);
  screen.line('warning', TEXTS.modelRefused(row.id, row.note ?? ''));
  if (!row.local && row.state === 'down') screen.line('notice', TEXTS.anywayHint(row.id));
  return null;
}

export type AskedSession = 'offer' | 'last' | 'choose' | { readonly id: string };
/** The session to open: an identifier, nothing for a new one, or null when the owner leaves. */
export async function chosenSession(asked: AskedSession, { store, keyboard, screen, conductor }: { readonly conductor: boolean; readonly store: SessionStore; readonly keyboard: Keyboard | null; readonly screen: PlainScreen }): Promise<string | undefined | null> {
  if (typeof asked === 'object') return asked.id;
  const rows = (await store.list()).filter((row) => row.conductor === conductor), free = rows.filter(({ busy }) => !busy);
  if (free.length === 0) {
    if (asked !== 'offer') screen.line('notice', rows.length > 0 ? TEXTS.sessionsBusy : TEXTS.noSession);
    return undefined;
  }
  if (asked !== 'last' && !keyboard && conductor) screen.line('notice', TEXTS.conductorNewSession);
  if (asked === 'last' || !keyboard) return asked === 'last' ? free[0]!.id : undefined;
  if (asked === 'offer') {
    const typed = await keyboard.read(TEXTS.continueOffer(free[0]!));
    if (typed.kind !== 'line') return null;
    return /^(c|y|yes)$/i.test(typed.text.trim()) ? free[0]!.id : undefined;
  }
  screen.text([TEXTS.sessionsTitle, ...free.map((row, index) => TEXTS.sessionRow(index + 1, row))].join('\n'));
  const choice = await pick(keyboard, screen, TEXTS.sessionPrompt, free.length);
  return typeof choice === 'number' ? free[choice]!.id : null;
}
