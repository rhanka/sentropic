import type { ClusterMeshHonoNamespaceModule } from '../../packages/cluster-mesh/src/hono/plugin.ts';
import type { ClusterMeshRuntime } from '../../packages/cluster-mesh/src/runtime/generation.ts';
import type { Slot } from './config.ts';

export interface Service {
  module: ClusterMeshHonoNamespaceModule;
  authority?: Authority;
  state(): 'serving' | 'locked' | 'unavailable';
  stop(): void;
  close(): Promise<void>;
}
export interface Input {
  instance: string;
  slot: Slot;
  generationId: string;
  signal: AbortSignal;
  onSuperseded(): void;
}
export type Factory = (input: Input) => Promise<Service>;
export interface WorkerAdapter {
  connect(input: Input, unixSocket: string): Promise<Service>;
}
export interface Entry {
  namespace: Service['module']['namespace'];
  bindings: readonly string[];
  migration?: boolean;
  maxReplicas?: number;
  parse(options: Record<string, unknown>): unknown;
  load(): Promise<Factory>;
}
export type Authority = Pick<ClusterMeshRuntime, 'context' | 'receiptPort'>;
export const registry: ReadonlyMap<string, Entry> = new Map();

export function lookup(catalog: ReadonlyMap<string, Entry>, use: string) {
  if (use === 'sign-in' || use === 'auth') throw Error('use ' + use + ' not available yet');
  const entry = catalog.get(use);
  if (!entry) throw Error('invalid use');
  return entry;
}
