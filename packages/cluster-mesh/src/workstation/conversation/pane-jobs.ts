import { setImmediate } from 'node:timers/promises';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { loadH2aRuntime, readMcpDelegationAttestations, type McpDelegationAttestationRecord } from '../local/h2a/inject-ports.js';

type Inventory = ReadonlyMap<string, readonly { pid?: number; status: string }[]>;
type Counts = { open: number; attention: number };
type Job = {
  id: string; kind: string; role?: string; sessionClass?: string; jobState?: string; endedAt?: string;
  tmuxSession?: string; pid?: number; delegationOrigin?: string; delegatorInstance?: string;
  delegatorTmuxSession?: string; callbackTo?: string; parent?: string;
};

function parent(session: string, instance: string) {
  if (typeof session !== 'string' || !session.trim() || typeof instance !== 'string' || !instance.trim()) {
    throw new Error('Missing parent');
  }
  return JSON.stringify([session, instance]);
}

async function index(entries: Job[], proofs: McpDelegationAttestationRecord[], signal: AbortSignal) {
  const owners = new Map<string, Counts>();
  const unverified = new Set<string>();
  const workers = new Map<string, { pid: number; key: string; mcp: boolean }>();
  const ids = new Set<string>();
  const byWorker = new Map(proofs.map(value => [value.workerTmuxSession, value]));
  if (byWorker.size !== proofs.length) return;
  let processed = 0;
  for (const row of entries) {
    if (++processed % 256 === 0) await setImmediate(undefined, { signal });
    if (!row || !["local-native", "local-tmux", "local", "remote"].includes(row.kind) ||
        typeof row.id !== "string" || !row.id.trim() || ids.has(row.id)) return;
    ids.add(row.id);
    if (row.role !== undefined && row.role !== "job") return;
    if (row.sessionClass !== undefined && !["background", "human"].includes(row.sessionClass)) return;
    if (row.sessionClass === "human" && row.role === "job") return;
    if (row.role !== "job" && row.sessionClass !== "background") {
      if (row.sessionClass !== "human" || row.jobState !== undefined || row.callbackTo !== undefined ||
          row.parent !== undefined || row.delegationOrigin !== undefined || row.delegatorInstance !== undefined ||
          row.delegatorTmuxSession !== undefined) return;
      continue;
    }
    const state = row.jobState;
    if (state !== undefined && !["running", "pending", "failed", "throttled", "done"].includes(state)) return;
    if (row.endedAt !== undefined && (typeof row.endedAt !== "string" || !Number.isFinite(Date.parse(row.endedAt)))) return;
    if (state === "done" || (row.sessionClass === "background" && row.endedAt !== undefined && state !== "failed")) continue;
    const worker = row.tmuxSession;
    const proof = worker ? byWorker.get(worker) : undefined;
    if (proof ? proof.origin !== 'mcp:h2a_run' : row.delegationOrigin !== 'cli:h2a-delegate') return;
    const source = proof ?? row;
    if (!source.delegatorTmuxSession?.trim() || !source.delegatorInstance?.trim()) return;
    const key = parent(source.delegatorTmuxSession, source.delegatorInstance);
    // Pending and failed CLI jobs may have no live worker. We trust registry writers
    // on this workstation to declare their exact parent session and instance.
    if (proof || (state !== 'pending' && state !== 'failed')) {
      const pid = row.pid;
      if (!worker || !pid || !Number.isSafeInteger(pid) || pid < 2 || workers.has(worker) ||
          row.kind !== 'local-native' || row.endedAt !== undefined || (proof && proof.workerPid !== pid)) {
        if (proof || (worker && workers.has(worker))) return;
        unverified.add(key);
        continue;
      }
      workers.set(worker, { pid, key, mcp: !!proof });
    }
    const count = owners.get(key) ?? { open: 0, attention: 0 };
    if (state !== 'failed') count.open++;
    if (state === 'pending' || state === 'failed' || state === 'throttled') count.attention++;
    owners.set(key, count);
  }
  let last: object | undefined;
  let lookup: ((session: string, instance: string) => Counts | undefined) | undefined;
  return (inventory: Inventory, revision: object) => {
    if (revision === last) return lookup;
    last = revision;
    lookup = undefined;
    const stale = new Set<string>();
    for (const [worker, { pid, key, mcp }] of workers) {
      const rows = inventory.get(worker);
      if (rows?.length === 1 && rows[0]?.pid === pid && rows[0].status === 'running') continue;
      if (mcp) return; // Without the live binding even the parent is uncertain.
      stale.add(key);
    }
    lookup = (session: string, instance: string) => {
      const key = parent(session, instance);
      if (!unverified.has(key) && !stale.has(key)) return owners.get(key) ?? { open: 0, attention: 0 };
    };
    return lookup;
  };
}

async function stamp(path: string, optional = false) {
  const file = await lstat(path, { bigint: true }).catch(error => {
    if (!optional || error.code !== 'ENOENT') throw error;
  });
  if (!file) return 'absent';
  if (!file.isFile() || file.size > (optional ? 32768 : 16777216)) throw new Error('Invalid queue');
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':');
}

/** One index per projector. Only a change to either authority requires decoding the queue. */
export class JobQueue {
  private cached?: { version: string; project: Awaited<ReturnType<typeof index>> };
  private next = -Infinity;
  private warned = false;
  private busy = false;

  constructor(private readonly root: string, private readonly env: NodeJS.ProcessEnv,
    private readonly now = () => performance.now()) {}

  private warn() {
    if (this.warned) return;
    this.warned = true;
    console.warn('Pane jobs unavailable. Check registry and attestation readability, format and size.');
  }

  async snapshot(inventory: Inventory, revision: object = {}) {
    if (this.busy) return;
    this.busy = true;
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.lookup(inventory, revision, controller.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(new Error('Registry deadline')); }, 400);
        }),
      ]);
    } catch { this.warn(); return; }
    finally { clearTimeout(timer); this.busy = false; }
  }

  private async lookup(inventory: Inventory, revision: object, signal: AbortSignal) {
    const runtime = await loadH2aRuntime();
    const path = runtime.resolveRegistryPath?.(this.env);
    if (!path || !runtime.readTempAuditRegistryAsync) { this.warn(); return; }
    const sidecar = join(this.root, 'registry', 'mcp-delegations.jsonl');
    const versionOf = async () => JSON.stringify([path, ...await Promise.all([stamp(path), stamp(sidecar, true)])]);
    const version = await versionOf();
    signal.throwIfAborted();
    if (this.cached?.version !== version) {
      const now = this.now();
      if (now < this.next) return;
      this.next = now + 10000;
      const registry = await runtime.readTempAuditRegistryAsync(path, signal);
      signal.throwIfAborted();
      const proofs = readMcpDelegationAttestations(this.root, []);
      const known = registry?.state === 'ok' && Array.isArray(registry.unreadable) && registry.unreadable.length === 0 &&
        Array.isArray(registry.entries) && proofs.known;
      const project = known ? await index(registry.entries as Job[], proofs.values, signal) : undefined;
      if (await versionOf() !== version) return;
      signal.throwIfAborted();
      if (!project) this.warn();
      this.cached = { version, project };
    }
    return this.cached.project?.(inventory, revision);
  }
}
