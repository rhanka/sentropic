import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { WORKSPACE_STORE_VERSION as version, workspaceStoreKeyV1, type WorkspaceStoreRecipeV1 } from './identity.js';
import { collectTree, type LocalTree } from './local-gc.js';
import { publishTree, syncPath, verifyTree, type LocalNpmBuilder, type TreeIdentity } from './local-tree.js';
import type { WorkspaceStoreHandleV1, WorkspaceStoreLaneOwnerV1, WorkspaceStoreOutcomeV1, WorkspaceStorePortsV1 } from './ports.js';
type Reservation = WorkspaceStoreHandleV1 & { request: string; consumed?: boolean };
type Lease = { version: typeof version; id: string; tree: string; owner: WorkspaceStoreLaneOwnerV1;
  generations: number[]; expiresAtMs: number; released?: boolean };
type Journal = { version: typeof version; trees: LocalTree[]; reservations: Reservation[]; leases: Lease[] };
type Failure = Extract<WorkspaceStoreOutcomeV1<never>, { ok: false }>;
const fail = (code: Failure['error']['code'], message: string): Failure => ({ ok: false, error: { code, message } });
const ok = <T>(value: T) => ({ ok: true as const, value });
const matchesScope = (a: TreeIdentity['scope'], b: TreeIdentity['scope']) => a.tenant === b.tenant && a.repo === b.repo;
const stale = () => fail('stale_generation', 'The lease has a different lane generation');
export interface LocalWorkspaceStoreHostV1 {
  /** Exclusive across broker processes and held until the operation settles. */
  lock<T>(operation: () => Promise<T>): Promise<T>;
  build(input: TreeIdentity & { lockHash: string; recipe: WorkspaceStoreRecipeV1 }, ...args: Parameters<LocalNpmBuilder>): ReturnType<LocalNpmBuilder>;
  /** Positive authority for every controller that could still have a mount. */
  detached(lease: Readonly<Lease>): boolean | Promise<boolean>;
  collectable(tree: TreeIdentity): boolean | Promise<boolean>;
  now?(): number;
}
export function openLocalWorkspaceStoreV1(path: string, host: LocalWorkspaceStoreHostV1): WorkspaceStorePortsV1 {
  const root = resolve(path);
  const trees = join(root, 'trees');
  const journal = join(root, 'journal.json');
  const now = () => host.now?.() ?? Date.now();
  const save = (state: Journal) => {
    mkdirSync(trees, { mode: 0o700, recursive: true });
    const next = join(root, `.journal-${randomUUID()}`);
    writeFileSync(next, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
    syncPath(next);
    renameSync(next, journal);
    syncPath(root);
  };
  const run = <T>(operation: (state: Journal) => Promise<WorkspaceStoreOutcomeV1<T>>) => host.lock(async () => {
    try {
      const state: Journal = lstatSync(journal, { throwIfNoEntry: false })
        ? JSON.parse(readFileSync(journal, 'utf8')) : { version, trees: [], reservations: [], leases: [] };
      return state.version === version ? await operation(state) : fail('incompatible', 'Unsupported workspace store version');
    } catch {
      return fail('unavailable', 'Workspace store transaction failed');
    }
  });
  const mount = (lease: Lease) => ok({ leaseId: lease.id, mount: {
    kind: 'local' as const, readOnly: true as const, path: join(trees, lease.tree, 'node_modules'),
  } });
  return {
    ensure: (lockHash, recipe, scope, request) => run(async (state) => {
      let storeKey: string;
      try { storeKey = workspaceStoreKeyV1(lockHash, recipe, scope); } catch {
        return fail('incompatible', 'Invalid workspace store recipe');
      }
      const prior = state.reservations.find(item => item.request === request && matchesScope(item.scope, scope));
      if (prior && prior.storeKey !== storeKey) return fail('incompatible', 'Request already names another recipe');
      const tree = state.trees.find(item => !item.purge && item.storeKey === storeKey) ?? { scope, storeKey, treeGeneration: randomUUID() };
      if (!state.trees.includes(tree)) {
        state.trees.push(tree);
        save(state);
      }
      try {
        const siblings = state.trees.filter(item => item !== tree && !item.purge && matchesScope(item.scope, scope));
        await publishTree(trees, tree, recipe, (...args) => host.build({ ...tree, lockHash, recipe }, ...args), false, siblings);
      } catch { return fail('integrity', 'Build or generation verification failed'); }
      if (prior?.treeGeneration === tree.treeGeneration && prior.expiresAtMs > now()) return ok(prior);
      const reservation = { ...tree, version, request, reservationId: randomUUID(), expiresAtMs: now() + 60_000 };
      state.reservations = [reservation, ...state.reservations.filter(item => item !== prior || item.consumed)];
      save(state);
      return ok(reservation);
    }),
    lease: (handle, owner, generation) => run(async (state) => {
      const tree = state.trees.find(item => !item.purge && item.treeGeneration === handle.treeGeneration
        && item.storeKey === handle.storeKey && matchesScope(item.scope, handle.scope));
      const reservation = state.reservations.find(item => item.reservationId === handle.reservationId);
      if (handle.version !== version || !tree || reservation?.treeGeneration !== tree.treeGeneration) {
        return fail('reservation_expired', 'Re-ensure the workspace store reservation');
      }
      try { verifyTree(join(trees, tree.treeGeneration), tree); } catch { return fail('integrity', 'Generation verification failed'); }
      const prior = state.leases.find(item => item.tree === tree.treeGeneration
        && item.owner.sessionId === owner.sessionId && item.owner.laneId === owner.laneId);
      if (prior && !prior.released) return prior.generations.at(-1) === generation ? mount(prior) : stale();
      if (prior && generation <= prior.generations.at(-1)!) return stale();
      if (reservation.consumed || reservation.expiresAtMs <= now()) return fail('reservation_expired', 'Re-ensure the workspace store reservation');
      if (!Number.isSafeInteger(generation) || generation < 0) return stale();
      const lease = { version, id: randomUUID(), tree: tree.treeGeneration, owner, generations: [generation], expiresAtMs: now() + 60_000 };
      reservation.consumed = true;
      state.leases.unshift(lease);
      save(state);
      return mount(lease);
    }),
    transfer: (id, expected, next) => run(async (state) => {
      const lease = state.leases.find(item => item.id === id);
      if (!lease || next !== expected + 1 || !Number.isSafeInteger(next)) return stale();
      if (lease.generations.at(-1) === next && lease.generations.at(-2) === expected) return ok(undefined);
      if (lease.released || lease.generations.at(-1) !== expected) return stale();
      lease.generations.push(next);
      save(state);
      return ok(undefined);
    }),
    renew: (id, generation) => run(async (state) => {
      const lease = state.leases.find(item => item.id === id && !item.released);
      if (!lease || lease.generations.at(-1) !== generation) return stale();
      lease.expiresAtMs = now() + 60_000;
      save(state);
      return ok({ expiresAtMs: lease.expiresAtMs });
    }),
    release: (id, generation) => run(async (state) => {
      const lease = state.leases.find(item => item.id === id);
      if (!lease || lease.generations.at(-1) !== generation) return stale();
      if (lease.released) return ok(undefined);
      if (await host.detached(lease) !== true) return fail('detach_required', 'Workspace store readers may still be mounted');
      lease.released = true;
      save(state);
      return ok(undefined);
    }),
    gc: (scope, budget, dry) => run(async (state) => {
      const report = { reclaimed: 0, pending: 0, protected: 0, blocked: 0, bytes: 0 };
      for (const tree of state.trees.filter(entry => matchesScope(entry.scope, scope))) {
        const generation = tree.treeGeneration;
        try {
          if (state.leases.some(lease => lease.tree === generation && !lease.released)
            || state.reservations.some(item => item.treeGeneration === generation && !item.consumed && item.expiresAtMs > now())
            || await host.collectable(tree) !== true) { report.protected++; continue; }
          const bytes = collectTree(trees, tree, budget - report.bytes, dry, () => save(state));
          if (bytes === null) { report.pending++; continue; }
          report.bytes += bytes;
          report.reclaimed++;
          if (!dry) {
            state.trees = state.trees.filter(item => item !== tree);
            state.reservations = state.reservations.filter(item => item.treeGeneration !== generation);
            save(state);
          }
        } catch { report.blocked++; }
      }
      return ok(report);
    }),
  };
}
