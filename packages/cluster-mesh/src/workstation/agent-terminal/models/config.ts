// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import type { ModelRow } from '../types.js';
import { TEXTS } from '../terminal/texts.js';
type Env = Readonly<Record<string, string | undefined>>;

const LIMIT = 64 * 1024;
/** The only thing that a configuration file chooses today. */
const MODEL = 'defaultModel';

/** `~/.config/sentropic/stp/config.json`, the file that the first stp already reads. */
export const userConfigFile = (env: Env): string =>
  join(env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(env.HOME || homedir(), '.config'), 'sentropic', 'stp', 'config.json');
/** Read only in a trusted folder, and only for the name of the model. */
export const repositoryConfigFile = (root: string): string => join(root, '.stp', 'config.json');

type Read = { readonly values: Record<string, unknown> } | { readonly problem: string } | null;
function read(file: string): Read {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : { problem: TEXTS.configUnreadable(file) };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > LIMIT) return { problem: TEXTS.configUnreadable(file) };
    const values: unknown = JSON.parse(readFileSync(fd, 'utf8'));
    return typeof values === 'object' && values !== null && !Array.isArray(values) ? { values: values as Record<string, unknown> } : { problem: TEXTS.configUnreadable(file) };
  } catch { return { problem: TEXTS.configUnreadable(file) }; } finally { closeSync(fd); }
}
/** Every value of the file of the owner; nothing when it cannot be read. */
export function ownerValues(env: Env): Readonly<Record<string, unknown>> {
  const own = read(userConfigFile(env));
  return own && 'values' in own ? own.values : {};
}
/** `gatewayIdleMinutes`: how long the shared gateway stays open when no client or request remains. */
export function gatewayIdleMs(env: Env): number {
  const minutes = ownerValues(env)['gatewayIdleMinutes'];
  return (Number.isSafeInteger(minutes) && (minutes as number) >= 0 && (minutes as number) <= 1440 ? minutes as number : 5) * 60_000;
}
const modelName = (value: unknown): string | null => (typeof value === 'string' && /^[\w.:/-]{1,128}$/.test(value.trim()) ? value.trim() : null);

export interface StartModel { readonly id: string | null; readonly source: 'user' | 'repository' | null; readonly notices: readonly string[] }

/** The model of the start: the file of the owner, then the one of the repository when its folder is trusted. */
export function configuredModel(options: { readonly env: Env; readonly root: string; readonly trusted: boolean }): StartModel {
  const notices: string[] = [];
  let id: string | null = null, source: StartModel['source'] = null;
  const own = read(userConfigFile(options.env));
  if (own && 'problem' in own) notices.push(own.problem);
  if (own && 'values' in own && modelName(own.values[MODEL])) { id = modelName(own.values[MODEL]); source = 'user'; }
  const file = repositoryConfigFile(options.root), theirs = options.trusted ? read(file) : null;
  if (theirs && 'problem' in theirs) notices.push(theirs.problem);
  if (theirs && 'values' in theirs) {
    // An address, a key, an account or a permission never comes from a repository.
    const ignored = Object.keys(theirs.values).filter((name) => name !== MODEL);
    if (ignored.length > 0) notices.push(TEXTS.repositoryKeysIgnored(ignored));
    const chosen = modelName(theirs.values[MODEL]);
    if (chosen && chosen !== id) { id = chosen; source = 'repository'; notices.push(TEXTS.repositoryModel(chosen)); }
  }
  return { id, source, notices };
}

/** Keeps the choice in the file of the owner. Its other values stay. Null when it worked. */
export function keepModel(env: Env, id: string): string | null {
  const file = userConfigFile(env), known = read(file);
  if (known && 'problem' in known) return known.problem;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const draft = `${file}.${randomBytes(6).toString('hex')}`;
    writeFileSync(draft, `${JSON.stringify({ ...known?.values, [MODEL]: id }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(draft, file);
    return null;
  } catch { return TEXTS.configNotWritten(file); }
}

export type StartChoice =
  | { readonly kind: 'use'; readonly row: ModelRow }
  /** The configured model cannot serve, or several can. The owner chooses. */
  | { readonly kind: 'ask'; readonly rows: readonly ModelRow[]; readonly refused: { readonly id: string; readonly why: string } | null }
  /** Nothing can serve: a seat is needed. */
  | { readonly kind: 'enrol'; readonly refused: { readonly id: string; readonly why: string } | null };

export const usable = (row: ModelRow): boolean => row.state === 'ready' || row.state === 'answers';

/** The rule of the start. `wanted` is the configured model, or the one of a session that continues. */
export function chooseStart(wanted: string | null, found: ModelRow | null, rows: readonly ModelRow[]): StartChoice {
  if (found && usable(found)) return { kind: 'use', row: found };
  const serving = rows.filter(usable);
  const refused = wanted ? { id: wanted, why: found?.note ?? TEXTS.unknownModel } : null;
  if (serving.length === 0) return { kind: 'enrol', refused };
  // A provider is never changed without a word: with a configured model that cannot serve, even one other model is asked.
  return !refused && serving.length === 1 ? { kind: 'use', row: serving[0]! } : { kind: 'ask', rows: serving, refused };
}
