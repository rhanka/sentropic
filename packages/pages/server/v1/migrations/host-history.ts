// PV1a: host receipts port shaped like PgHostHistory. cluster-mesh is not a
// Pages dependency yet (LL00-LL20), so this cites instead of importing it:
// read/complete at packages/cluster-mesh/src/storage/postgres/migrations.ts
// :29-33, over a session with execute at .../postgres/protocol.ts:21-23.
export interface HostSession {
  execute(stmt: { text: string; values: readonly unknown[] }): Promise<{ rows: readonly any[] }>;
}
export interface HostReceipt {
  id: string; order: number; checksum: string; appliedChecksum: string;
  hostMigrationId: string; hostChecksum: string; schemaFingerprint: string;
  status: 'complete'; conversionState: 'not-required';
  dialect: string; mode: string; fromVersion: number; toVersion: number;
  requires: readonly string[]; schemaRole?: string | null;
}
const SELECT = `SELECT json_build_object('id', id, 'order', asset_order, 'checksum', checksum, 'appliedChecksum', applied_checksum, 'hostMigrationId', host_migration_id, 'hostChecksum', host_checksum, 'schemaFingerprint', schema_fingerprint, 'status', 'complete', 'conversionState', 'not-required', 'dialect', 'postgresql', 'mode', 'transactional', 'fromVersion', from_version, 'toVersion', to_version, 'requires', requires, 'schemaRole', schema_role)::text AS receipt FROM pages_app.migration_receipts ORDER BY asset_order, id`;
export async function readReceipts(session: HostSession): Promise<HostReceipt[]> {
  const { rows } = await session.execute({ text: SELECT, values: [] });
  return rows.map((row) => JSON.parse(String(row.receipt)) as HostReceipt);
}
export async function appendReceipt(session: HostSession, r: HostReceipt): Promise<void> {
  await session.execute({
    text: 'INSERT INTO pages_app.migration_receipts(id, asset_order, checksum, applied_checksum, host_migration_id, host_checksum, schema_fingerprint, schema_role, from_version, to_version, requires) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
    values: [r.id, r.order, r.checksum, r.appliedChecksum, r.hostMigrationId, r.hostChecksum, r.schemaFingerprint, r.schemaRole ?? null, r.fromVersion, r.toVersion, JSON.stringify(r.requires)],
  });
}
