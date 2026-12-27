// SPDX-License-Identifier: Apache-2.0

import { digest } from './rules.js';

export interface StopListOptions {
  /** The opaque id of who has signed in less than a minute ago, by `authTime` of `site-login`: the one of `createAccounts` names them for longer. Nothing here looks at a time. If it fails, nobody is here. */
  readonly signedIn: (request: Request) => Promise<string | undefined>;
  /** Whether the list of the app, a setting, has this id. It is read at each question; if that fails, it has nobody. */
  readonly isListed: (id: string) => boolean;
}

export interface StopList {
  /** Whoever `signedIn` names on this device, with the id to write in the list. `undefined`: nobody. */
  here(request: Request): Promise<{ readonly id: string; readonly listed: boolean } | undefined>;
  /** Two different people, and the list has both of them now. It looks at no sign-in: both ids come from `here`, never from a page. */
  areTwo(first: string, second: string): boolean;
}

/**
 * Who may stop the whole app, alone, and who may open it again, two together. Nothing here comes from the base: the day when the app has to stop can be the
 * day when its base is wrong. The id is the digest of a sign-in: neither an e-mail nor a name, and the same on every device.
 */
export function createStopList({ signedIn, isListed }: StopListOptions): StopList {
  /** `true` alone is a yes: a list that answers by a promise has nobody either. */
  const has = (id: string): boolean => { try { return typeof id === 'string' && /^[\w-]{43}$/.test(id) && isListed(id) === true; } catch { return false; } };
  return {
    async here(request) {
      try {
        const subject = await signedIn(request);
        const id = subject && digest(subject);
        return id ? { id, listed: has(id) } : undefined;
      } catch { return undefined; }
    },
    areTwo: (first, second) => first !== second && has(first) && has(second),
  };
}
