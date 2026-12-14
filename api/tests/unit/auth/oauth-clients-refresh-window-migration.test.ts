import { like } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { db } from '../../../src/db/client';
import { oauthClients } from '../../../src/db/schema';

const now = new Date('2026-01-01T00:00:00.000Z');

const insertWindowClient = (label: string, refreshMaxSessionAgeSeconds: number | null) =>
  db.insert(oauthClients).values({
    allowedScopes: ['openid'],
    clientId: `l1a-window-${label}`,
    createdAt: now,
    id: `l1a-window-${label}`,
    name: `L1a Window ${label}`,
    redirectUris: ['http://localhost:5397/auth/oauth/callback'],
    refreshMaxSessionAgeSeconds,
    updatedAt: now,
  });

const cleanup = () => db.delete(oauthClients).where(like(oauthClients.clientId, 'l1a-window-%'));

describe('oauth_clients.refresh_max_session_age_seconds migration (L1a)', () => {
  beforeEach(cleanup);
  afterEach(cleanup);

  it.each([
    ['null', null],
    ['min', 28800],
    ['max', 43200],
  ] as Array<[string, number | null]>)('accepts and stores %s window', async (label, value) => {
    await insertWindowClient(label, value);
    const [row] = await db.select().from(oauthClients)
      .where(like(oauthClients.clientId, `l1a-window-${label}`));
    expect(row?.refreshMaxSessionAgeSeconds).toBe(value);
  });

  it.each([
    ['below', 28799],
    ['above', 43201],
  ])('rejects %s window %s via the CHECK constraint', async (label, value) => {
    await expect(insertWindowClient(label, value))
      .rejects.toThrow(/refresh_max_session_age_seconds|check constraint/i);
  });
});
