import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { portfolioDesk } from './fixtures/portfolio/desk.ts';
import { seatIn } from './portfolio-path.test.ts';

const [orchard, quay] = ['01JGAAAAAAAAAAAAAAAAAAAAAA', '01JGCCCCCCCCCCCCCCCCCCCCCC'];
const repoId = '01JGBBBBBBBBBBBBBBBBBBBBBB';
const placed = ['portfolioId', 'portfolioName', 'portfolioOrder', 'repoId', 'repoOrder', 'workspaceLabel', 'role'] as const;

/** One Claude session that holds the seat of the garden, and one terminal beside it. */
async function garden(t: TestContext) {
  const desk = portfolioDesk(t);
  const folder = desk.folder('garden');
  const seat = await seatIn(t, folder, 'h2a-one', 'conversation-one');
  const lead = desk.share('h2a-one', 'Water the plants', 'claude', seat.pid);
  const beside = desk.share('two', 'Sharpen the tools', 'codex', desk.process(folder));
  let revision = 0;
  const save = ({ name = 'Orchard', portfolioId = orchard, role = 'CONDUCTOR', yes = true } = {}) => desk.save({
    version: 1, revision: ++revision, namesAllowedAt: yes ? '2026-01-01T00:00:00.000Z' : null,
    portfolios: [{ id: orchard, name, order: 0 }, { id: quay, name: 'Quay', order: 1 }],
    workspaces: [{ id: repoId, portfolioId, label: 'garden', order: 0, active: true, folder,
      seats: [{ role, conversationId: 'conversation-one' }] }] });
  const row = (sid: string) => desk.rows().find(item => item.sid === sid);
  return { desk, lead, beside, save, row, seat };
}

test('a new name, a move and a new role reach the open page, and all of it goes with the yes or the record', async t => {
  const { desk, lead, beside, save, row, seat } = await garden(t);
  save();
  desk.start();
  await desk.until('the first place', () => row(lead)?.role === 'conductor' && desk.shows('Orchard'));
  save({ name: 'Grove' });
  await desk.until('the new name', () => row(beside)?.portfolioName === 'Grove' && desk.shows('Grove') && !desk.shows('Orchard'));
  save({ name: 'Grove', portfolioId: quay });
  await desk.until('the move', () => row(lead)?.portfolioId === quay && row(beside)?.portfolioOrder === 1 && desk.shows('Quay'));
  save({ name: 'Grove', portfolioId: quay, role: 'EXECUTIF' });
  seat.release();
  await desk.until('the new role', () => row(lead)?.role === 'executif' && desk.shows('executif · Water the plants'));

  const bare = () => [lead, beside].every(sid => row(sid) && placed.every(key => row(sid)![key] === undefined));
  save({ yes: false });
  await desk.until('no yes, no name', () => bare() && desk.shows('Water the plants') && !desk.shows('Quay'));
  save();
  await desk.until('the yes again', () => row(lead)?.portfolioName === 'Orchard');
  desk.save('not a record');
  await desk.until('an unreadable record costs no session', () => bare() && desk.shows('Water the plants') && desk.shows('Sharpen the tools'));
});

test('a false value costs its field, never the session, which still opens', async t => {
  const { desk, lead, beside, save, row } = await garden(t);
  desk.says.row = said => said.sessionId !== lead || !said.portfolioId ? said : { ...said, portfolioId: '/home/example', repoId: 4,
    role: 'two\nlines', parentSid: lead, canSend: 'yes', canAnswer: 1, canRead: null };
  save();
  desk.start();
  await desk.until('the good row has its place', () => row(beside)?.portfolioName === 'Orchard' && row(lead)?.workspaceLabel === 'garden');
  const wrong = row(lead)!;
  for (const key of [...placed.filter(name => name !== 'workspaceLabel'), 'parentSid', 'canSend', 'canAnswer', 'canRead'] as const) {
    assert.equal(wrong[key], undefined, key);
  }
  assert.deepEqual([wrong.name, wrong.operable], ['Water the plants', true]);
  assert.doesNotMatch(JSON.stringify([desk.sent, desk.shown]), /home\/example|two\\nlines/);
  const opens = () => desk.received.filter(({ t: type, sid }) => type === 'term.open' && sid === lead).length;
  const before = opens();
  desk.h.page().send({ t: 'term.open', ch: 2, sid: lead, nodeId: desk.nodeId, mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  await desk.until('the workstation is asked to open it', () => opens() > before);
});

test('two hundred rows with every field at its limit cross the link and reach the page whole', async t => {
  const desk = portfolioDesk(t);
  const folder = desk.folder('garden');
  const seat = await seatIn(t, folder, 'h2a-plot-0', 'conversation-one');
  const pid = desk.process(folder, 'conversation-one');
  const names = Array.from({ length: 200 }, (_, index) =>
    `Task ${String(index).padStart(3, '0')}: prune every tree of the old orchard near a silent lake`);
  const [portfolioName, label] = ['The large orchard behind the harbour with its lake and its mills',
    'A garden with a wall, one gate, four paths and a well in the sun'];
  assert.ok([...names, portfolioName, label].every(name => Buffer.byteLength(name) === 64));
  const sids = names.map((name, index) => index === 0 ? desk.share('h2a-plot-0', name, 'claude', seat.pid)
    : desk.share(`plot-${index}`, name, 'claude', pid));
  desk.save({ version: 1, revision: 1, namesAllowedAt: '2026-01-01T00:00:00.000Z',
    portfolios: [{ id: orchard, name: portfolioName, order: 999 }],
    workspaces: [{ id: repoId, portfolioId: orchard, label, order: 999, active: true, folder,
      seats: [{ role: 'MANDATAIRE', conversationId: 'conversation-one' }] }] });
  // A register names the parents, and a host names its processes with 36 signs: neither is here.
  const long = '01234567-89ab-cdef-0123-456789abcdef';
  const full = { generation: long, incarnation: long, canSend: false, canAnswer: false, canRead: false, parentSid: 'p-' + 'a'.repeat(32) };
  desk.says.row = row => ({ ...row, ...full });
  desk.start();
  const checkpoint = { sent: 0, shown: 0 };
  await desk.until('the places are known', () => {
    const rows = desk.rows();
    const ready = rows.length === 200 && rows.every(row => row.portfolioId === orchard && row.repoId === repoId &&
      row.role === (row.sid === sids[0] ? 'conductor' : 'mandataire')) && desk.shows(portfolioName);
    if (ready) {
      checkpoint.sent = desk.sent.length;
      checkpoint.shown = desk.shown.length;
    }
    return ready;
  });

  const sent = desk.sent.slice(0, checkpoint.sent);
  const shown = desk.shown.slice(0, checkpoint.shown);
  for (const frames of [sent, shown] as Record<string, unknown>[][]) {
    const endAt = frames.findLastIndex(({ t: type }) => type === 'cat.snapshot.end');
    assert.ok(endAt >= 0);
    const end = frames[endAt]!;
    const parts = frames.slice(0, endAt).filter(({ t: type, snapId }) => type === 'cat.snapshot.part' && snapId === end.snapId);
    const deltas = frames.slice(endAt + 1).filter(({ t: type }) => type === 'cat.delta');
    assert.deepEqual([end.totalRows, end.truncatedRows, end.partCount], [200, 0, parts.length]);
    assert.ok(parts.length <= 32, `${parts.length} parts`);
    assert.ok([...parts, end, ...deltas].every(frame => Buffer.byteLength(JSON.stringify(frame)) <= 8192));
    const snapshotRows = parts.flatMap(part => part.rows as Record<string, unknown>[]);
    assert.deepEqual(snapshotRows.map(({ sid }) => sid).sort(), [...sids].sort());
    // The broker republishes deltas as snapshots. Include them when checking what the workstation sent.
    const rows = new Map(snapshotRows.map(row => [row.sid, row]));
    for (const delta of deltas) {
      for (const sid of delta.removes as string[]) rows.delete(sid);
      for (const row of delta.upserts as Record<string, unknown>[]) rows.set(row.sid, row);
    }
    assert.deepEqual([...rows.keys()].sort(), [...sids].sort());
    for (const row of rows.values()) {
      assert.partialDeepStrictEqual(row, { ...full, name: names[sids.indexOf(row.sid as string)], portfolioId: orchard, portfolioName,
        portfolioOrder: 999, repoId, repoOrder: 999, workspaceLabel: label, role: row.sid === sids[0] ? 'conductor' : 'mandataire' });
    }
  }
  assert.equal(desk.sent.some(({ t: type }) => type === 'err'), false);
});
