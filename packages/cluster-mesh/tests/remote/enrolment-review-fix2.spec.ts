// RM-E review fix round 2 (REVIEW-r2-deepseek): regression tests for
// the round-2 MAJOR and PARTIAL findings, each written RED before its
// fix. Frozen contract: WET-2.2 section 6 and section 7.7 Suites 8-9.
import { describe, expect, it } from 'vitest';
import { createPostgresEnrolmentAdapter } from '../../src/node-enrolment/index.js';

describe('RM-E review fixes round 2: PostgreSQL DDL scope (MAJOR)', () => {
  const makeFakePool = (failOn?: string) => {
    const calls: string[] = [];
    let released = false;
    const client = {
      query: async (text: string) => {
        calls.push(`client:${text}`);
        if (failOn !== undefined && text.includes(failOn)) {
          throw Object.assign(new Error('ddl exploded'), { code: '42601' });
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => { released = true; },
    };
    return {
      calls,
      released: () => released,
      pool: {
        query: async (text: string) => {
          calls.push(`pool:${text}`);
          return { rows: [], rowCount: 0 };
        },
        connect: async () => {
          calls.push('connect');
          return client;
        },
      },
    };
  };

  it('runs DDL on a checked-out client and commits it there', async () => {
    const fake = makeFakePool();
    const adapter = createPostgresEnrolmentAdapter({ pool: fake.pool as never, schema: 'enrol' });
    await adapter.execDDL('CREATE TABLE IF NOT EXISTS t (x TEXT);');
    expect(fake.calls).toContain('connect');
    expect(fake.calls.some((call) => call.startsWith('pool:'))).toBe(false);
    expect(fake.calls.some((call) => call.includes('pg_advisory_xact_lock'))).toBe(true);
    expect(fake.calls.some((call) => call.includes('SET LOCAL search_path = "enrol"'))).toBe(true);
    expect(fake.calls).toContain('client:COMMIT');
    expect(fake.released()).toBe(true);
  });

  it('rolls back and releases the client when DDL fails', async () => {
    const fake = makeFakePool('BOOM');
    const adapter = createPostgresEnrolmentAdapter({ pool: fake.pool as never, schema: 'enrol' });
    await expect(adapter.execDDL('CREATE TABLE BOOM (x TEXT);')).rejects.toThrow(/ddl exploded/);
    expect(fake.calls).toContain('client:ROLLBACK');
    expect(fake.calls).not.toContain('client:COMMIT');
    expect(fake.released()).toBe(true);
  });

  it('quotes schema and table identifiers', async () => {
    const fake = makeFakePool();
    const adapter = createPostgresEnrolmentAdapter({ pool: fake.pool as never, schema: 'we"ird' });
    expect(adapter.qualify('cme_enrolments')).toBe('"we""ird"."cme_enrolments"');
    await adapter.execDDL('SELECT 1;');
    expect(fake.calls.some((call) => call.includes('SET LOCAL search_path = "we""ird"'))).toBe(true);
  });
});
