// SPDX-License-Identifier: Apache-2.0
import { ownerList, type OwnerList } from './list.js';
import type { Env } from '../messages/environment.js';
import { TEXTS } from '../terminal/texts.js';
import type { BudgetLimits } from './budget.js';

export interface ConductorSettings extends BudgetLimits {
  readonly list?: OwnerList;
  /** Name in the lists of h2a. */
  readonly name: string | null;
  /** 0: no loop. */
  readonly everyMinutes: number;
}

/**
 * `conductor` in the configuration file of the owner. A repository never sets it. The usual budget of one hour: about
 * 40,000 tokens for one message, twelve messages and three regular looks, with some room.
 */
export function conductorSettings(env: Env, active = true): { readonly settings: ConductorSettings; readonly notices: readonly string[] } {
  const list = active ? ownerList(env) : undefined;
  const own = list?.values.conductor, notices: string[] = list ? [list.notice] : [];
  const given = (typeof own === 'object' && own !== null ? own : {}) as Record<string, unknown>;
  const take = <T>(name: string, usual: T, fits: (value: unknown) => boolean): T => {
    if (given[name] === undefined) return usual;
    if (fits(given[name])) return given[name] as T;
    notices.push(TEXTS.conductorSettingIgnored(name));
    return usual;
  };
  const count = (from: number, to: number) => (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= from && (value as number) <= to;
  const settings: ConductorSettings = {
    list,
    name: take<string | null>('name', null, (value) => typeof value === 'string' && /^\w[\w.-]{0,59}$/.test(value)),
    coordinator: take<string | null>('coordinator', null, (value) => typeof value === 'string' && /^[\w.-]+:[\w.:~-]{1,200}$/.test(value)),
    everyMinutes: take('everyMinutes', 20, count(0, 1440)),
    repliesPerHour: take('repliesPerHour', 12, count(0, 120)),
    turnsPerHour: take('turnsPerHour', 30, count(1, 1_000)),
    tokensPerHour: take('tokensPerHour', 600_000, count(1_000, 100_000_000)),
    repliesInARow: take('repliesInARow', 1, count(1, 10)),
  };
  return { settings, notices };
}
