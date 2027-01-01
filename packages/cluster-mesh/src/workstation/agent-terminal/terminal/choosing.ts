// SPDX-License-Identifier: Apache-2.0
import { chooseStart, keepModel, usable } from '../models/config.js';
import { KeyRefused, ModelProblem, type Models } from '../models/index.js';
import type { ModelRow, SessionStore } from '../types.js';
import type { Keyboard } from './keyboard.js';
import { login } from './login.js';
import type { PlainScreen } from './screen.js';
import { TEXTS } from './texts.js';

const DEFAULT_MODEL = 'mistral-5-flash';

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

export async function enterKey({ keyboard, screen, models }: ChoosingParts): Promise<boolean> {
  if (!keyboard?.readSecret) return false;
  for (;;) {
    const typed = await keyboard.readSecret(TEXTS.keyPrompt);
    if (typed.kind !== 'line' || !typed.text.trim()) return false;
    try {
      await models.importKey(typed.text);
      screen.line('notice', TEXTS.keySaved);
      return true;
    } catch (error) {
      screen.line('warning', error instanceof ModelProblem ? error.message : TEXTS.keyRejected);
      if (!(error instanceof KeyRefused) && await pick(keyboard, screen, TEXTS.retryInventory, 0, ['r']) !== 'r') return false;
    }
  }
}

export async function modelInventory<T>({ keyboard, screen }: ChoosingParts, read: () => Promise<T>): Promise<T | null> {
  for (;;) {
    try { return await read(); }
    catch (error) {
      screen.line('error', error instanceof Error ? error.message : TEXTS.modelsUnreadable);
      if (!keyboard || await pick(keyboard, screen, TEXTS.retryInventory, 0, ['r']) !== 'r') return null;
    }
  }
}

export async function modelMenu(parts: ChoosingParts, offerToKeep: boolean, initial?: readonly ModelRow[]): Promise<ModelRow | null> {
  const { keyboard, screen, models, env } = parts;
  if (!keyboard) return null;
  for (;;) {
    // The models with tools first.
    const offered = initial ?? await modelInventory(parts, () => models.models());
    initial = undefined;
    if (!offered) return null;
    const rows = offered.filter(usable).sort((a, b) => Number(a.state === 'answers') - Number(b.state === 'answers'));
    if (rows.length === 0) screen.line('warning', TEXTS.noModel);
    else screen.text([TEXTS.modelsTitle, ...rows.map((row, index) => TEXTS.modelRow(String(index + 1), row))].join('\n'));
    screen.text(TEXTS.connectionHelp);
    const choice = await pick(keyboard, screen, rows.length ? TEXTS.modelPrompt : TEXTS.connectPrompt, rows.length, ['l', 'k']);
    if (choice === 'l' || choice === 'k') {
      const connected = choice === 'l' ? await login(parts) : await enterKey(parts);
      if (!connected && rows.length === 0) return null;
      continue;
    }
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
  const initial = await modelInventory(parts, async () => {
    const rows = await models.models();
    const found = wanted === null ? rows.find(({ id }) => id === DEFAULT_MODEL) ?? null
      : rows.find(({ id }) => id === wanted) ?? await models.find(wanted);
    return { rows, found };
  });
  if (!initial) return null;
  const { rows, found } = initial;
  const choice = chooseStart(wanted, found, rows);
  if (choice.kind === 'use') return choice.row;
  if (!keyboard) {
    screen.line('error', choice.kind === 'enrol' ? TEXTS.printLogin : TEXTS.nobodyChooses);
    return null;
  }
  if (choice.refused) screen.line('warning', TEXTS.modelRefused(choice.refused.id, choice.refused.why));
  // A model that cannot serve today stays the configured one, unless the owner says otherwise.
  return modelMenu(parts, !configured, rows);
}

/** `/model <name>`: the exact name, or the only one that contains the word. */
export async function namedModel(parts: ChoosingParts, words: string): Promise<ModelRow | null> {
  const { screen, models } = parts;
  const [name = ''] = words.trim().split(/\s+/);
  const rows = await modelInventory(parts, () => models.models());
  if (!rows) return null;
  const near = rows.filter(({ id }) => id.includes(name));
  const row = rows.find(({ id }) => id === name) ?? (near.length === 1 ? near[0]! : await modelInventory(parts, () => models.find(name)));
  if (!row) {
    screen.line('warning', near.length > 1 ? TEXTS.severalModels(near.map(({ id }) => id)) : TEXTS.modelRefused(name, TEXTS.unknownModel));
    return null;
  }
  if (usable(row)) return row;
  if (row.state === 'login') screen.text(TEXTS.connectionHelp);
  screen.line('warning', TEXTS.modelRefused(row.id, row.note ?? ''));
  return null;
}

export type AskedSession = 'offer' | 'last' | 'choose' | { readonly id: string };
/** The session to open: an identifier, nothing for a new one, or null when the owner leaves. */
export async function chosenSession(asked: AskedSession, { store, keyboard, screen, conductor }: { readonly conductor: boolean; readonly store: SessionStore; readonly keyboard: Keyboard | null; readonly screen: PlainScreen }): Promise<string | undefined | null> {
  if (typeof asked === 'object') return asked.id;
  const all = (await store.list()).filter((row) => row.conductor === conductor);
  const rows = conductor || asked === 'choose' ? all : all.filter((row) => row.hasOwnerMessage ?? row.turns > 0);
  const free = rows.filter(({ busy }) => !busy);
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
