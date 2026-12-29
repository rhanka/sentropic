import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createPostgresDomainsStore, type DomainsPgExecutor } from '../src/domains/postgres.js';
import type { DomainRecord } from '../src/domains/contract.js';

const time = '2026-12-29T10:00:00.000Z';
const record: DomainRecord = {
  id: '11111111-2222-4333-8444-555555555555', scope: 'prod', name: 'www.example.test', accountId: 'alice', target: 'page:1',
  label: 'd-x', state: 'waiting_dns', problem: 'records_missing', seen: [{ name: 'www.example.test', type: 'A', value: '192.0.2.9' }],
  certificateUntil: null, provedAt: null, checkedAt: time, nextCheckAt: time, problemSince: null, createdAt: time, endedAt: null, endReason: null,
};
const row = {
  id: record.id, scope: 'prod', name: record.name, account_id: 'alice', target: 'page:1', label: 'd-x',
  state: 'waiting_dns', problem: 'records_missing', seen: record.seen, certificate_until: null, proved_at: null, checked_at: new Date(time),
  next_check_at: new Date(time), problem_since: null, created_at: new Date(time), ended_at: null, end_reason: null,
};

/** Shape of the SQL only. The shared suites run on real PostgreSQL when CM_PG_URL is given. */
const recording = (answer: () => readonly Record<string, unknown>[]) => {
  const statements: Parameters<DomainsPgExecutor['execute']>[0][] = [];
  const executor: DomainsPgExecutor = { execute: async (statement) => { statements.push(statement); return { rows: answer() }; } };
  return { statements, store: createPostgresDomainsStore({ executor, schema: 'mesh' }) };
};

describe('domains PostgreSQL store', () => {
  it('reads a row, with seen as an object or as a text', async () => {
    expect(await recording(() => [row]).store.get(record.id)).toEqual(record);
    expect(await recording(() => [{ ...row, seen: JSON.stringify(row.seen) }]).store.get(record.id)).toEqual(record);
  });

  it('gives each parameter once and in order', async () => {
    const { statements, store } = recording(() => [row]);
    await store.insert(record);
    await store.save(record, { ...record, state: 'waiting_certificate', provedAt: time });
    await store.listAccount('alice', time);
    await store.countAsked('prod', 'alice', time);
    await store.listDue('prod', time, 5);
    await store.listHeld('prod');
    await store.end({ scope: 'prod', target: 'page:1' }, 'target_gone', time);
    for (const { text, values } of statements) {
      const used = new Set([...text.matchAll(/\$(\d+)/g)].map(([, number]) => Number(number)));
      expect([...used].sort((a, b) => a - b)).toEqual(values.map((_, index) => index + 1));
      expect(text).toContain('mesh.domains');
    }
    expect(statements).toHaveLength(7);
    expect(statements[1]?.values.slice(10)).toEqual([record.id, 'waiting_dns', null, time, null, null]);
  });

  it('answers that the write was lost when another account proved the name at the same moment', async () => {
    const failing = (code: string) => recording(() => { throw Object.assign(new Error('pg'), { code }); }).store;
    expect(await failing('23505').save(record, record)).toBeNull();
    await expect(failing('57014').save(record, record)).rejects.toThrow('pg');
  });

  it('counts the requests, given as a text', async () => {
    expect(await recording(() => [{ asked: '20' }]).store.countAsked('prod', 'alice', time)).toBe(20);
  });

  it('refuses a schema that is not a plain name, and ships its table', () => {
    const executor = { execute: async () => ({ rows: [] }) };
    expect(() => createPostgresDomainsStore({ executor, schema: 'a; drop' })).toThrow('invalid schema');
    const sql = readFileSync(new URL('../assets/storage/postgres/domains/001-domains.sql', import.meta.url), 'utf8');
    for (const column of Object.keys(row)) expect(sql).toMatch(new RegExp(`^  ${column} `, 'm'));
  });
});
