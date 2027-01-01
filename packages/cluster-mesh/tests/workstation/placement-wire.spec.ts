import { describe, expect, it } from 'vitest';
import { createStaticTrunkContractProvider as linkCodec, isTrunkRecord, type CatalogueSessionRow } from '../../src/workstation/link/index.js';
import { createStaticTrunkContractProvider as stationCodec } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';

const sid = 'n-' + 'a'.repeat(32);
const base = { sessionId: sid, state: 'running', hostKind: 'native', operable: true, name: 'Water the plants' } as const;
const good = { portfolioId: '01JGAAAAAAAAAAAAAAAAAAAAAA', portfolioName: 'Garden tools', portfolioOrder: 0,
  repoId: '01JGBBBBBBBBBBBBBBBBBBBBBB', repoOrder: 999, role: 'conductor', parentSid: 'p-' + 'b'.repeat(32),
  canSend: true, canAnswer: false, canRead: true };
type Field = keyof typeof good;
const without = (...fields: string[]) => Object.fromEntries(Object.entries(good).filter(([key]) => !fields.includes(key)));

describe.each([['link', linkCodec], ['station', stationCodec]] as const)('placement fields of the %s contract', (_name, create) => {
  function wire(fields: object) {
    const row = { ...base, ...fields } as CatalogueSessionRow;
    const request = { nodeId: 'desk', nextCatSeq: 1, nextSeq: 1, cursor: null };
    const snapshot = create().prepareNextCatalogueRecord({ ...request, mode: 'snapshot', rows: [row], snapId: 'one', truncatedRows: 0 })!.record;
    const delta = create().prepareNextCatalogueRecord({ ...request, mode: 'delta', upserts: [row], removes: [] })!.record;
    if (snapshot.t !== 'cat.snapshot.part' || delta.t !== 'cat.delta') throw new Error('Missing row');
    expect(isTrunkRecord(snapshot) && isTrunkRecord(delta)).toBe(true);
    expect(delta.upserts).toEqual(snapshot.rows);
    return snapshot.rows[0]!;
  }
  const plain = () => wire({});

  it('sends the ten fields, and the row of before without them', () => {
    expect(wire(good)).toEqual({ ...plain(), ...good });
    expect(plain()).toEqual({ sid, name: base.name, terminalHost: 'native', operable: true });
    expect(wire({ ...good, folder: '/home/example', conversationId: 'private' })).toEqual({ ...plain(), ...good });
  });

  it('sends the seat role and grouping through the existing fields', () => {
    const outside = { role: 'conductor', repoId: good.repoId, workspaceLabel: 'garden' };
    expect(wire({ ...outside, folder: '/fixture/garden', instance: 'fixture', reason: 'fixture' }))
      .toEqual({ ...plain(), ...outside });
  });

  it('masks the names of a portfolio and of a role', () => {
    const row = wire({ ...good, portfolioName: 'token=orchid-moon', role: 'token=orchid-moon' });
    expect(row).toMatchObject({ portfolioId: good.portfolioId, portfolioName: 'token=[masked]', role: 'token=[masked]' });
  });

  it('drops a bad field alone, or the three portfolio fields together, and never the row', () => {
    const portfolio = ['portfolioId', 'portfolioName', 'portfolioOrder'];
    const words = ['', '  ', 'two\nlines', 'turned\u202Eback', 'zero\u200Bwidth', 'cut\u2028here', 7, null, {}];
    const ids = ['', good.repoId.toLowerCase(), good.repoId + 'B', '/home/example', 1, null];
    const orders = [-1, 1000, 1.5, '1', null];
    const cases: [Field, unknown[], string[]][] = [
      ['portfolioId', [...ids, undefined], portfolio],
      ['portfolioName', [...words, undefined, 'x'.repeat(65), 'é'.repeat(33), '"'.repeat(33)], portfolio],
      ['portfolioOrder', orders, portfolio],
      ['repoId', [...ids, undefined], ['repoId', 'repoOrder']],
      ['repoOrder', orders, ['repoOrder']],
      ['role', [...words, 'r'.repeat(41)], ['role']],
      ['parentSid', [sid, 'session', 'n-' + 'A'.repeat(32), 3, null], ['parentSid']],
      ['canSend', ['true', 1, null], ['canSend']],
      ['canAnswer', ['true', 1, null], ['canAnswer']],
      ['canRead', ['true', 1, null], ['canRead']],
    ];
    for (const [key, values, lost] of cases) for (const value of values) {
      expect(wire({ ...good, [key]: value }), `${key}: ${JSON.stringify(value)}`).toEqual({ ...plain(), ...without(...lost) });
    }
  });
});
