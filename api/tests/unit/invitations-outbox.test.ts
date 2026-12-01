import { describe, expect, it } from 'vitest';
import { getTableName } from 'drizzle-orm';
import { inviteOutbox } from '../../src/db/schema';

describe('A4 invite outbox table', () => {
  it('RED: exposes the leased outbox table', () => {
    expect(getTableName(inviteOutbox)).toBe('invite_outbox');
  });
});
