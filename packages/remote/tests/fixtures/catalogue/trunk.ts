import assert from 'node:assert/strict';
import type { TrunkUpgradePort } from '../../../src/ports/remote.ts';
import type {
  CatalogueAttachment, CatalogueLink, CatalogueRecord, CatalogueRow, CatalogueTrunkServer,
} from '../../../src/catalogue/read-model.ts';

export const nodeA: CatalogueAttachment = {
  meshId: 'remote-preprod', tenantId: 'owner', userId: 'user',
  enrolmentRef: 'enrol-a', nodeId: 'node-a',
};
export const nodeB: CatalogueAttachment = { ...nodeA, enrolmentRef: 'enrol-b', nodeId: 'node-b' };
export const otherTenant: CatalogueAttachment = {
  ...nodeA, tenantId: 'isolation-fixture', enrolmentRef: 'enrol-other',
};

export function row(index: number, fields: Partial<CatalogueRow> = {}): CatalogueRow {
  return { sid: String(index).padStart(4, '0'), operable: true, workStatus: 'unknown', ...fields };
}

export function rows(count: number): CatalogueRow[] {
  return Array.from({ length: count }, (_, index) => row(index + 1));
}

type CataloguePayload<Record = CatalogueRecord> = Record extends CatalogueRecord
  ? Omit<Record, 'ch' | 'v' | 'catSeq' | 's' | 'nodeId'>
  : never;

export function snapshot(visible: readonly CatalogueRow[], truncatedRows = 0, snapId = 'snap') {
  const records: CataloguePayload[] = [];
  for (let index = 0; index < visible.length; index += 16) {
    records.push({
      t: 'cat.snapshot.part', snapId, part: index / 16, rows: visible.slice(index, index + 16),
    });
  }
  records.push({
    t: 'cat.snapshot.end', snapId, partCount: records.length,
    totalRows: visible.length, truncatedRows,
  });
  return records;
}

export function trunkFixture() {
  let installed: CatalogueTrunkServer | undefined;
  const port: TrunkUpgradePort<CatalogueTrunkServer> = {
    install(server, path) {
      assert.equal(path, '/trunk/v1');
      installed = server;
    },
  };

  return {
    port,
    connect(attachment: CatalogueAttachment) {
      assert.ok(installed);
      const link: CatalogueLink = installed.onAdmitted(attachment);
      let catSeq = 0;
      // Link s can advance on other channels between two catalogue records.
      const send = (payload: CataloguePayload, encodedBytes?: number, nodeId = attachment.nodeId) => {
        catSeq += 1;
        const record = { ...payload, v: 1, ch: 1, s: catSeq * 2, catSeq, nodeId } as const;
        return link.receive(record, encodedBytes ?? Buffer.byteLength(JSON.stringify(record)));
      };
      return { send, disconnect: () => link.disconnect() };
    },
  };
}

export const joinedRows = [
  row(1, { terminalHost: 'native' }), // Live PTY with no presence.
  row(2, { operable: false, name: 'Presence only', lastHeartbeat: '2026-11-29T15:00:00.000Z' }),
  row(3, {
    cliHost: 'codex', name: 'Joined', workspaceLabel: 'project', workStatus: 'working',
    startedAt: '2026-11-29T14:00:00.000Z', lastHeartbeat: '2026-11-29T15:00:00.000Z',
    terminalHost: 'native', instanceId: 'instance-a', instanceStatus: 'live',
  }),
  row(4, { name: 'Stale presence', terminalHost: 'native' }),
  row(5, { name: 'Exits on next poll', terminalHost: 'native' }),
];
