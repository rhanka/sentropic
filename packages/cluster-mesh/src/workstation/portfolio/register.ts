/** What the h2a register alone knows of a terminal: the terminal that started it. */
import { loadH2aRuntime, readMcpDelegationAttestations } from '../local/h2a/inject-ports.js';

const REGISTER_WAIT_MS = 400;

const text = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined;

/** The parent of each terminal, by name. The host decodes the register off the main loop. Throws when it cannot be read. */
export async function readParents(root: string, env: NodeJS.ProcessEnv): Promise<ReadonlyMap<string, string>> {
  const runtime = await loadH2aRuntime();
  const path = runtime.resolveRegistryPath?.(env);
  if (!path || !runtime.readTempAuditRegistryAsync) throw new Error('No register');
  const { state, entries } = await runtime.readTempAuditRegistryAsync(path, AbortSignal.timeout(REGISTER_WAIT_MS));
  if (state !== 'ok' || !Array.isArray(entries)) throw new Error('Unreadable register');
  const parents = new Map<string, string>();
  const rows = entries.filter((row): row is Record<string, unknown> => !!row && typeof row === 'object');
  const seen = (row: Record<string, unknown>) => Date.parse(text(row.lastSeenAt) ?? '') || 0;
  // The latest entry of a terminal decides, so it is written last.
  for (const row of rows.sort((a, b) => seen(a) - seen(b))) {
    const name = text(row.tmuxSession);
    if (!name) continue;
    const parent = row.delegationOrigin === 'cli:h2a-delegate' ? text(row.delegatorTmuxSession) : undefined;
    if (parent) parents.set(name, parent); else parents.delete(name);
  }
  const proofs = readMcpDelegationAttestations(root, []);
  for (const proof of proofs.known ? proofs.values : []) parents.set(proof.workerTmuxSession, proof.delegatorTmuxSession);
  return parents;
}
