import '../modules/topology-guard-llm-mesh.js';
import { accountTransportProviderIds, providerIds } from '@sentropic/llm-mesh';
import { ACCOUNT_INVENTORY_VERSION, inventoryCodes, type AccountInventoryV1 as Snapshot,
  type InventoryIssueV1 as Issue, type InventoryRowV1 as Row } from '@sentropic/llm-mesh/inventory';
import { loadLlmMeshNode } from '../loaders/llm-mesh/node.js';
import type { ClusterMeshModules } from '../modules/contracts.js';
export { ACCOUNT_INVENTORY_VERSION };

type NodePort = Pick<Awaited<ReturnType<typeof loadLlmMeshNode>>, 'readLocalSourceHintsV1' | 'readEnrollmentMetadataV1'>;
type Result = ReturnType<ReturnType<NodePort['readEnrollmentMetadataV1']>>;
type Async<T> = T | Promise<T>;
type Plan = Pick<Snapshot['coverage'], 'basis' | 'reconciled'> & {
  discoveryCodes: readonly typeof inventoryCodes.discovery[number][];
  sources: readonly { read(source: number, observedAt: number): Async<Result> }[];
};
const instant = (n: number) => Number.isInteger(n) && Math.abs(n) <= 8_640_000_000_000_000;
const stages = new Map(Object.entries(inventoryCodes).flatMap(([stage, codes]) =>
  codes.map(code => [code, stage] as const)));

function project({ providerId, targetProviderId, state, enrolledAt, updatedAt }: Row,
  sourceRef: Row['sourceRef'], ordinal: number, observedAt: number): Row {
  if ((providerId !== 'other' && !accountTransportProviderIds.includes(providerId))
    || (targetProviderId !== null && !providerIds.includes(targetProviderId))
    || !['active', 'disabled', 'reauth_required', 'cooldown', 'idle', 'exhausted', 'unknown'].includes(state)
    || ![enrolledAt, updatedAt].every(t => t === null || instant(t))) throw 'invalid_snapshot';
  return { accountRef: `local:${sourceRef}:${ordinal}`, sourceRef, ephemeral: true, label: `${sourceRef}/${ordinal}`,
    providerId, targetProviderId, state, enrolledAt, updatedAt, observedAt, health: 'unknown',
    origins: [{ nodeRef: 'local', sourceRef, kind: 'local_mesh', method: 'unknown', observedAt }],
    cooldownUntil: null, rateLimitUntil: null, explicitRetryUntil: null, quotas: null, links: null,
    lastAttemptAt: null, lastUsedAt: null };
}

export function createAccountInventoryV1<C>(ports: {
  modules: ClusterMeshModules; clock(): number; authorizeLocal(context: C): Async<boolean>;
  bindLocal(context: C, node: NodePort): Async<Plan>;
}) {
  return { async list(context: C): Promise<Snapshot> {
    const coverage: Snapshot['coverage'] = { basis: 'implicit', reconciled: false,
      expected: 0, answered: 0, affected: 0, current: 0, stale: 0 };
    const out: Snapshot = { version: 1, scope: 'local', observedAt: 0, completeness: 'unavailable',
      coverage, rows: [], sources: [], issues: [], staleRows: [], continuation: null };
    function issue(code: Issue['code'], sourceRef: Issue['sourceRef'] = null) {
      if (code === 'unbound_scope_present') sourceRef = null;
      if (!out.issues.some(i => i.sourceRef === sourceRef && i.code === code))
        out.issues.push({ stage: stages.get(code), code, sourceRef, observedAt: out.observedAt,
          retryable: code === 'store_unreadable' || code === 'revision_changed' } as Issue);
      return out;
    }
    try {
      const observedAt = ports.clock();
      if (!instant(observedAt)) return issue('invalid_snapshot');
      out.observedAt = observedAt;
      if (await ports.authorizeLocal(context) !== true) return issue('denied');
      if (process.platform !== 'linux') return issue('unsupported_platform');
      const node = await loadLlmMeshNode(ports.modules);
      const { readLocalSourceHintsV1, readEnrollmentMetadataV1 } = node;
      if (node.ACCOUNT_INVENTORY_VERSION !== 1 || typeof readLocalSourceHintsV1 !== 'function'
        || typeof readEnrollmentMetadataV1 !== 'function') return issue('service_unavailable');
      const { basis, reconciled, discoveryCodes, sources } =
        await ports.bindLocal(context, { readLocalSourceHintsV1, readEnrollmentMetadataV1 });
      if (!['implicit', 'configured', 'isolated'].includes(basis) || typeof reconciled !== 'boolean'
        || !Array.isArray(sources) || !Array.isArray(discoveryCodes)
        || [...discoveryCodes].some(c => stages.get(c) !== 'discovery')) return issue('invalid_snapshot');
      Object.assign(coverage, { basis, reconciled, expected: sources.length });
      for (const code of discoveryCodes) issue(code);
      if (!reconciled) issue('manifest_incomplete');
      let usable = false;
      for (const [i, source] of [...sources].entries()) {
        const sourceRef = `S${i + 1}` as const;
        const entry: Snapshot['sources'][number] = { nodeRef: 'local', sourceRef, name: sourceRef,
          kind: 'local_mesh', state: 'unreadable', observedAt: null };
        out.sources.push(entry);
        try {
          const { disposition, rows, codes }: Result = await source.read(i + 1, observedAt);
          if (!Array.isArray(rows) || !Array.isArray(codes) || [...codes].some(c => !stages.has(c))
            || !(disposition === 'answered' || (disposition === 'failed' && !rows.length && codes.length)
              || (disposition === 'empty' && !i && basis !== 'isolated' && !rows.length && !codes.length))) throw 'invalid_snapshot';
          const accepted = Array.from(rows, (row, n) => project(row, sourceRef, n + 1, observedAt));
          for (const code of codes) issue(code, sourceRef);
          if (codes.some(c => c === 'source_unbound' || c === 'binding_conflict')) entry.state = 'unbound';
          if (disposition !== 'failed') {
            usable ||= disposition === 'answered' || coverage.expected === 1;
            coverage.answered++;
            entry.observedAt = observedAt;
            entry.state = codes.length ? 'partial' : accepted.length ? 'ok' : 'empty';
            for (const row of accepted) out.rows.push(row);
          }
        } catch (e) { issue(e === 'invalid_snapshot' ? e : 'store_unreadable', sourceRef); }
        if (entry.state !== 'ok' && entry.state !== 'empty') coverage.affected++;
      }
      coverage.current = out.rows.length;
      out.rows.sort((a, b) => a.providerId.localeCompare(b.providerId));
      if (usable) out.completeness = out.issues.length ? 'partial' : 'complete';
      else if (!out.issues.length) issue('incomplete');
      return out;
    } catch { return issue('service_unavailable'); }
  } };
}
