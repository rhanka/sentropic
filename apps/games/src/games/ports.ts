// SPDX-License-Identifier: Apache-2.0

import type { SiteLoginSession } from '../../../../packages/auth-hono/src/site-login/types.ts';
import type { FeedbacksStorage } from '../../../../packages/cluster-mesh/src/feedbacks/storage.ts';

export const gamesApp = 'games';
export class GamesUnavailable extends Error {}
export type Account = { id: string; age: 'declared' | 'verified' };
export type GamesData = {
  ready(waitForRecovery?: boolean): Promise<void>;
  find(userId: string): Promise<Account | null>;
  declare(userId: string): Promise<Account>;
  erase(userId: string): Promise<void>;
  hasGame(id: string): boolean;
  opinions: FeedbacksStorage;
};

export type GamesLogin = {
  readSession(request: Request): Promise<SiteLoginSession | null>;
  route(request: Request): Promise<Response>;
};
