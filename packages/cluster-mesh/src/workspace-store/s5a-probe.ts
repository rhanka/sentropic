export interface S5aExportStatsV1 {
  readonly uid: number;
  readonly freeBytes: number;
  readonly quotaBytes: number;
}
export interface S5aProbePortsV1 {
  statExport(): Promise<S5aExportStatsV1>;
  publish(key: string, generation: string): Promise<void>;
  readNodeA(key: string): Promise<string | null>;
  readNodeB(key: string): Promise<string | null>;
  now?(): number;
}
export interface S5aProbeInputV1 { readonly key: string; readonly generation: string }
export type S5aProbeVisibilityV1 = 'consistent' | 'stale';
export interface S5aProbeResultV1 {
  readonly key: string;
  readonly publishedGeneration: string;
  readonly nodeAGeneration: string;
  readonly nodeBGeneration: string | null;
  readonly visibility: S5aProbeVisibilityV1;
  readonly staleLookup: boolean;
  readonly latencyMs: number;
  readonly exportUid: number;
  readonly freeBytes: number;
  readonly quotaBytes: number;
}
export type S5aProbeStageV1 = 'input' | 'stat_export' | 'publish' | 'read_node_a' | 'read_node_b' | 'clock';
export type S5aProbeErrorCodeV1 = 'invalid_input' | 'port_failed' | 'invalid_measurement' | 'publish_not_visible';
export interface S5aProbeErrorV1 {
  readonly code: S5aProbeErrorCodeV1;
  readonly stage: S5aProbeStageV1;
  readonly message: string;
}
export type S5aProbeOutcomeV1 =
  | { readonly ok: true; readonly value: S5aProbeResultV1 }
  | { readonly ok: false; readonly error: S5aProbeErrorV1 };
type Failure = Extract<S5aProbeOutcomeV1, { ok: false }>;
const fail = (code: S5aProbeErrorCodeV1, stage: S5aProbeStageV1, message: string): Failure =>
  ({ ok: false, error: { code, stage, message } });
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const validBytes = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

async function callPort<T>(
  stage: S5aProbeStageV1,
  fn: () => Promise<T> | T,
): Promise<{ readonly ok: true; readonly value: T } | Failure> {
  try { return { ok: true, value: await fn() }; }
  catch (error) { return fail('port_failed', stage, error instanceof Error ? error.message : `Port failed at ${stage}`); }
}

/** Measure export UID/capacity and two-node read visibility across injected S5a ports. */
export async function runS5aProbeV1(ports: S5aProbePortsV1, input: S5aProbeInputV1): Promise<S5aProbeOutcomeV1> {
  if (!nonEmpty(input.key) || !nonEmpty(input.generation)) {
    return fail('invalid_input', 'input', 'Probe key and generation must be non-empty strings');
  }
  const clock = () => (ports.now ? ports.now() : performance.now());
  const stats = await callPort('stat_export', () => ports.statExport());
  if (!stats.ok) return stats;
  const { uid, freeBytes, quotaBytes } = stats.value;
  if (!Number.isInteger(uid) || uid < 0 || !validBytes(freeBytes) || !validBytes(quotaBytes)) {
    return fail('invalid_measurement', 'stat_export', 'Export stats require non-negative integer UID and finite byte counts');
  }
  const published = await callPort('publish', () => ports.publish(input.key, input.generation));
  if (!published.ok) return published;
  const started = await callPort('clock', clock);
  if (!started.ok) return started;
  const nodeA = await callPort('read_node_a', () => ports.readNodeA(input.key));
  if (!nodeA.ok) return nodeA;
  if (nodeA.value !== input.generation) {
    return fail('publish_not_visible', 'read_node_a', 'Node A did not observe the generation it published');
  }
  const nodeB = await callPort('read_node_b', () => ports.readNodeB(input.key));
  if (!nodeB.ok) return nodeB;
  const finished = await callPort('clock', clock);
  if (!finished.ok) return finished;
  if (!Number.isFinite(started.value) || !Number.isFinite(finished.value)) {
    return fail('invalid_measurement', 'clock', 'Clock port must return finite millisecond timestamps');
  }
  return {
    ok: true,
    value: {
      key: input.key, publishedGeneration: input.generation,
      nodeAGeneration: nodeA.value, nodeBGeneration: nodeB.value,
      visibility: nodeB.value === input.generation ? 'consistent' : 'stale',
      staleLookup: nodeB.value === null,
      latencyMs: Math.max(0, finished.value - started.value),
      exportUid: uid, freeBytes, quotaBytes,
    },
  };
}
