// How the memory adds its entries to the configuration of a CLI, and takes them
// back. An edit is a pure function of the file: it knows its own entries by the
// frozen hook command, keeps every other one, and gives the text back unchanged
// when there is nothing to do. It never shows a content: a CLI file may hold secrets.
import { isJson, type Json } from '../hook/adapter.js';

export type AttachMode = 'attach' | 'detach';
export interface AttachPlace { readonly home: string; readonly env: Readonly<Record<string, string | undefined>> }
export interface AttachEdit {
  /** The new content, null to remove the file, or undefined when it is already right. */
  readonly text: string | null | undefined;
  /** The own entries added or removed, for the owner. */
  readonly entries: readonly string[];
}
export interface AttachTarget {
  /** The folder of the CLI. When it is absent, the CLI is not used on this account. */
  folder(place: AttachPlace): string;
  /** The file to change, inside `folder`. */
  readonly file: string;
  edit(text: string | undefined, mode: AttachMode): AttachEdit;
}
/** A file that cannot be changed without a doubt on what the owner has in it. */
export class AttachRefusal extends Error {
  constructor(readonly code: 'attach-file-invalid' | 'attach-file-unsupported') { super(code); }
}

/** It names no version, so an update of the package changes no entry and codex asks for no new trust. */
export const hookCommand = (cli: string): string =>
  `"$HOME/.local/share/sentropic/mesh/node" "$HOME/.local/share/sentropic/mesh/bin/cluster-mesh" memory hook --cli ${cli}`;
/** The entries of one CLI. One that names another CLI is left as it is, even in this file. */
const ownOf = (cli: string) => (handler: unknown): boolean => isJson(handler) && typeof handler.command === 'string' && handler.command.endsWith(`/sentropic/mesh/bin/cluster-mesh" memory hook --cli ${cli}`);

export const folderOf = (override: string | undefined, fallback: string): string => (override?.startsWith('/') ? override : fallback);

export const readJsonFile = (text: string | undefined): Json => {
  if (text === undefined || text.trim() === '') return {};
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new AttachRefusal('attach-file-invalid'); }
  if (!isJson(value)) throw new AttachRefusal('attach-file-unsupported');
  return value;
};
/** Keeps the indentation of the file. */
export const writeJsonFile = (before: string | undefined, value: Json): string => `${JSON.stringify(value, null, /^\{\r?\n([ \t]+)"/.exec(before ?? '')?.[1] ?? 2)}\n`;

export interface HookEntry { readonly event: string; readonly matcher?: string; readonly handler: Json }

/** The file format that Claude Code, codex and Muse share: `{ "hooks": { event: [{ matcher, hooks: [handler] }] } }`. */
export const editHookGroups = (cli: string, text: string | undefined, mode: AttachMode, wanted: readonly HookEntry[]): AttachEdit => {
  const isOwn = ownOf(cli);
  const file = readJsonFile(text);
  const events = file.hooks ?? {};
  if (!isJson(events)) throw new AttachRefusal('attach-file-unsupported');
  const present: HookEntry[] = [];
  const kept: [string, Json[]][] = [];
  for (const [event, groups] of Object.entries(events)) {
    if (!Array.isArray(groups) || !groups.every((group) => isJson(group) && Array.isArray(group.hooks))) throw new AttachRefusal('attach-file-unsupported');
    const others = (groups as Json[]).flatMap((group) => {
      const handlers = group.hooks as unknown[];
      const own = handlers.filter(isOwn) as Json[];
      present.push(...own.map((handler) => ({ event, ...(typeof group.matcher === 'string' ? { matcher: group.matcher } : {}), handler })));
      if (own.length === 0) return [group];
      return own.length === handlers.length ? [] : [{ ...group, hooks: handlers.filter((handler) => !isOwn(handler)) }];
    });
    if (others.length > 0 || groups.length === 0) kept.push([event, others]);
  }
  const names = (list: readonly HookEntry[]): string[] => list.map(({ event, matcher }) => (matcher === undefined ? event : `${event} (${matcher})`));
  const goal = mode === 'attach' ? wanted : [];
  const same = (list: readonly HookEntry[]): string => JSON.stringify(list.map(({ event, matcher, handler }) => JSON.stringify([event, matcher, Object.entries(handler).sort()])).sort());
  if (same(present) === same(goal)) return { text: undefined, entries: names(goal) };
  // Own entries always go last: codex ties its trust to the position of the others.
  const next = new Map(kept);
  for (const { event, matcher, handler } of goal) next.set(event, [...(next.get(event) ?? []), { ...(matcher === undefined ? {} : { matcher }), hooks: [handler] }]);
  const { hooks: _hooks, ...rest } = file;
  const hooks = Object.fromEntries(next);
  const changed = Object.keys(file).includes('hooks') && next.size > 0 ? { ...file, hooks } : { ...rest, ...(next.size > 0 ? { hooks } : {}) };
  return { text: writeJsonFile(text, changed), entries: names(mode === 'attach' ? goal : present) };
};
