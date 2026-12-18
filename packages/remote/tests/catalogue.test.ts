import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogueReadModel } from '../src/catalogue/read-model.ts';
import { joinedRows, nodeA, nodeB, otherTenant, row, rows, snapshot, trunkFixture } from './fixtures/catalogue/trunk.ts';

function setup() {
  const model = new CatalogueReadModel();
  const trunk = trunkFixture();
  model.installTrunk(trunk.port);
  return { model, connect: trunk.connect };
}

test('should publish two 512-row attachments independently and replace only at snapshot end', () => {
  const { model, connect } = setup();
  const a = connect(nodeA);
  const b = connect(nodeB);
  const first = rows(512);
  const second = first.map((entry) => ({ ...entry, name: 'Node B' }));

  const [firstPart, ...rest] = snapshot(first);
  assert.equal(a.send(firstPart).kind, 'staged');
  for (const record of snapshot(second)) b.send(record);
  assert.equal(model.read(nodeA), undefined);
  const sliceB = model.read(nodeB);
  assert.equal(sliceB?.rows.length, 512);
  assert.equal(sliceB?.rows[0].name, 'Node B');

  for (const record of rest) a.send(record);
  assert.deepEqual(model.read(nodeA)?.rows.map((entry) => entry.sid), first.map((entry) => entry.sid));
  const previous = model.read(nodeA);
  const [part] = snapshot([row(1, { name: 'Interrupted' })]);
  assert.equal(a.send(part).kind, 'staged');
  a.disconnect();
  assert.equal(model.read(nodeA), previous);

  const replacement = connect(nodeA);
  for (const record of snapshot([row(1, { name: 'Replacement' })])) replacement.send(record);
  assert.equal(model.read(nodeA)?.rows[0].name, 'Replacement');
  assert.equal(model.read(nodeA)?.rows.length, 1);
  assert.equal(model.read(nodeB), sliceB);
});

test('should replace a truncated frontier atomically and expose only visible rows and omission counts', () => {
  const { model, connect } = setup();
  const link = connect(nodeA);
  const all = rows(513);
  const first = all.slice(0, 512);
  const replace = (visible: typeof all, omitted: number) => {
    const previous = model.read(nodeA);
    const parts = snapshot(visible, omitted);
    const end = parts.pop()!;
    for (const part of parts) {
      assert.equal(link.send(part).kind, 'staged');
      assert.equal(model.read(nodeA), previous);
    }
    return link.send(end);
  };

  assert.deepEqual(replace(first, 1), { kind: 'published', omissionChanged: 1 });
  const inserted = [row(0), ...all.slice(0, 511)];
  assert.deepEqual(replace(inserted, 2), { kind: 'published', omissionChanged: 2 });
  assert.equal(model.read(nodeA)?.rows.at(-1)?.sid, '0511');

  // Remove at the visible frontier, then change the omission count outside the slice.
  const shifted = [row(0), ...all.slice(0, 510), row(512)];
  assert.deepEqual(replace(shifted, 1), { kind: 'published', omissionChanged: 1 });
  assert.equal(model.read(nodeA)?.rows.at(-1)?.sid, '0512');
  assert.deepEqual(replace(shifted, 0), { kind: 'published', omissionChanged: 0 });
  assert.deepEqual(replace(shifted, 1), { kind: 'published', omissionChanged: 1 });

  const sameOmission = [...shifted.slice(0, -1), row(511)];
  assert.deepEqual(replace(sameOmission, 1), { kind: 'published' });
  assert.equal(model.read(nodeA)?.rows.at(-1)?.sid, '0511');

  assert.deepEqual(link.send({
    t: 'cat.delta', upserts: [row(511, { workStatus: 'working' })], removes: [],
  }), { kind: 'published' });
  const previous = model.read(nodeA);
  assert.equal(previous?.rows.at(-1)?.workStatus, 'working');

  assert.equal(link.send({ t: 'cat.delta', upserts: [all[512]], removes: ['0511'] }).kind, 'protocol-error');
  assert.equal(model.read(nodeA), previous);
  assert.equal(previous?.rows.some((entry) => entry.sid === '0513'), false);
});

test('should enforce inclusive record and cumulative byte bounds and preserve the last committed slice', () => {
  const { model, connect } = setup();
  const link = connect(nodeA);
  const records = snapshot(rows(512));
  const parts = records.slice(0, -1);
  const end = records.at(-1)!;

  // Exact adapter-reported lengths exercise the guards independently of the row schema.
  // A schema-valid snapshot cannot reach 256 KiB.
  for (const [index, part] of parts.entries()) {
    assert.equal(link.send(part, index === 31 ? 7936 : 8192).kind, 'staged');
  }
  assert.equal(link.send(end, 256).kind, 'published');
  const previous = model.read(nodeA);
  assert.equal(previous?.rows.length, 512);

  for (const [index, part] of parts.entries()) {
    assert.equal(link.send(part, index === 31 ? 7936 : 8192).kind, 'staged');
  }
  assert.equal(link.send(end, 257).kind, 'protocol-error');
  assert.equal(model.read(nodeA), previous);
  assert.equal(link.send(end, 256).kind, 'protocol-error');

  const reconnect = connect(nodeA);
  assert.equal(reconnect.send(parts[0], 8193).kind, 'protocol-error');
  assert.equal(model.read(nodeA), previous);
});

test('should reflect all five host and presence join outcomes carried by the agent', () => {
  const { model, connect } = setup();
  const link = connect(nodeA);
  for (const record of snapshot(joinedRows)) link.send(record);
  const slice = model.read(nodeA);
  assert.ok(slice);
  const [hostOnly, presenceOnly, joined, stalePresence] = slice.rows;
  assert.equal(hostOnly.operable, true);
  assert.equal(hostOnly.name, undefined);
  assert.equal(hostOnly.workStatus, 'unknown');
  assert.equal(presenceOnly.operable, false);
  assert.equal(presenceOnly.name, 'Presence only');
  for (const [key, value] of Object.entries(joinedRows[2])) {
    assert.equal(joined[key as keyof typeof joined], value);
  }
  assert.equal(stalePresence.operable, true);
  assert.equal(stalePresence.workStatus, 'unknown');

  // The agent reports the exited PTY at its next poll and expires presence-only after 15 s.
  link.send({ t: 'cat.delta', upserts: [], removes: ['0005'] });
  assert.deepEqual(model.read(nodeA)?.rows.map((entry) => entry.sid), ['0001', '0002', '0003', '0004']);
  link.send({ t: 'cat.delta', upserts: [], removes: ['0002'] });
  assert.deepEqual(model.read(nodeA)?.rows.map((entry) => entry.sid), ['0001', '0003', '0004']);
});

test('should carry the row `excluded` flag through snapshots and deltas without touching `operable`', () => {
  const { model, connect } = setup();
  const link = connect(nodeA);
  const published = [row(1, { excluded: true }), row(2, { excluded: false }), row(3)];
  for (const record of snapshot(published)) link.send(record);

  const slice = model.read(nodeA);
  assert.deepEqual(slice?.rows.map((entry) => entry.excluded), [true, false, undefined]);
  // The flag is a presence hint of the row, never a second operand on the gate.
  assert.deepEqual(slice?.rows.map((entry) => entry.operable), [true, true, true]);

  link.send({ t: 'cat.delta', upserts: [row(2, { excluded: true })], removes: [] });
  assert.deepEqual(model.read(nodeA)?.rows.map((entry) => entry.excluded), [true, true, undefined]);
});

test('should isolate the same node and session IDs in different admitted tenants', () => {
  const { model, connect } = setup();
  const owner = connect(nodeA);
  const isolated = connect(otherTenant);
  for (const record of snapshot([row(1, { name: 'Owner' })])) owner.send(record);
  for (const record of snapshot([row(1, { name: 'Isolated' })])) isolated.send(record);

  assert.equal(model.read(nodeA)?.rows[0].name, 'Owner');
  assert.equal(model.read(otherTenant)?.rows[0].name, 'Isolated');
  assert.equal(model.read({ ...nodeA, tenantId: otherTenant.tenantId }), undefined);
  assert.equal(model.read({ ...nodeA, userId: 'another-user' }), undefined);
  assert.equal(model.read({ ...nodeA, meshId: 'remote-prod' }), undefined);

  assert.equal(owner.send(snapshot([])[0], undefined, nodeB.nodeId).kind, 'protocol-error');
  assert.equal(model.read(nodeA)?.rows[0].name, 'Owner');
  assert.equal(model.read(otherTenant)?.rows[0].name, 'Isolated');
  model.removeAttachment(nodeA);
  assert.equal(model.read(nodeA), undefined);
  assert.equal(model.read(otherTenant)?.rows[0].name, 'Isolated');
});
