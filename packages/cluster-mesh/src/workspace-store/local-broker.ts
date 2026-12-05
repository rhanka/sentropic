import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { WORKSPACE_STORE_VERSION as version, workspaceStoreKeyV1, type WorkspaceStoreRecipeV1 } from './identity.js';
import { collectTree, type LocalTree } from './local-gc.js';
import { publishTree, syncPath, verifyTree, type LocalNpmBuilder, type TreeIdentity } from './local-tree.js';
import { attachWorkspaceStoreViewV1, materializeWorkspaceStoreViewV1 } from './local-view.js';
import type { WorkspaceStoreHandleV1, WorkspaceStoreLaneOwnerV1, WorkspaceStoreMountV1, WorkspaceStoreOutcomeV1, WorkspaceStorePortsV1 } from './ports.js';
type Reservation = WorkspaceStoreHandleV1 & { request: string; consumed?: boolean };
type Lease = { version: typeof version; id: string; tree: string; owner: WorkspaceStoreLaneOwnerV1;
  generations: number[]; expiresAtMs: number; released?: boolean };
type Journal = { version: typeof version; trees: LocalTree[]; reservations: Reservation[]; leases: Lease[] };
type Failure = Extract<WorkspaceStoreOutcomeV1<never>, { ok: false }>;
const fail = (code: Failure['error']['code'], message: string): Failure => ({ ok: false, error: { code, message } });
const ok = <T>(value: T) => ({ ok: true as const, value });
const matchesScope = (a: TreeIdentity['scope'], b: TreeIdentity['scope']) => a.tenant === b.tenant && a.repo === b.repo;
const stale = () => fail('stale_generation', 'The lease has a different lane generation');
const laneLeases = (state: Journal, owner: WorkspaceStoreLaneOwnerV1) => state.leases.filter(item =>
  item.owner.sessionId === owner.sessionId && item.owner.laneId === owner.laneId);
// Lease history is retained in the durable journal even after release and collection.
const laneGeneration = (leases: Lease[]) => leases.reduce((latest, item) => Math.max(latest, item.generations.at(-1)!), -1);
const current = (state: Journal, lease: Lease, generation: number) =>
  lease.generations.at(-1) === generation && laneGeneration(laneLeases(state, lease.owner)) === generation;

export interface LocalWorkspaceStoreV1 extends WorkspaceStorePortsV1 {
  attachView(lane: string, leaseId: string, generation: number, requiredRebuilds: readonly string[],
    verifiedWorkspaceLocal?: ReadonlySet<string>): Promise<WorkspaceStoreOutcomeV1<void>>;
  materializeView(lane: string, leaseId: string, generation: number): Promise<WorkspaceStoreOutcomeV1<void>>;
}
export interface LocalWorkspaceStoreHostV1 {
  /** Exclusive across broker processes, including lane view changes, until the operation settles. */
  lock<T>(operation: () => Promise<T>): Promise<T>;
  /** Resolve the lease owner's authorized directory for view operations under the broker lock. */
  laneDirectory?(owner: WorkspaceStoreLaneOwnerV1, generation: number): string | undefined | Promise<string | undefined>;
  build(input: TreeIdentity & { lockHash: string; recipe: WorkspaceStoreRecipeV1 }, ...args: Parameters<LocalNpmBuilder>): ReturnType<LocalNpmBuilder>;
  /** Positive authority for every controller that could still have a mount. */
  detached(lease: Readonly<Lease>): boolean | Promise<boolean>;
  collectable(tree: TreeIdentity): boolean | Promise<boolean>;
  now?(): number;
}
export function openLocalWorkspaceStoreV1(path: string, host: LocalWorkspaceStoreHostV1): LocalWorkspaceStoreV1 {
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
  const changeView = (requested: string, id: string, generation: number,
    change: (lane: string, mount: WorkspaceStoreMountV1, tree: TreeIdentity) => void) =>
    run(async (state) => {
      const lease = state.leases.find(item => item.id === id && !item.released);
      if (!lease || !current(state, lease, generation)) return stale();
      const tree = state.trees.find(item => item.treeGeneration === lease.tree && !item.purge);
      if (!tree) return fail('integrity', 'Leased generation is missing');
      const directory = await host.laneDirectory?.(lease.owner, generation);
      if (!directory) return fail('unavailable', 'The host has no directory for this lease owner and generation');
      try {
        const lane = realpathSync(directory);
        if (realpathSync(requested) !== lane) return fail('stale_generation', 'The lease does not authorize this lane directory');
        change(lane, mount(lease).value.mount, tree);
      } catch (error) {
        return fail('integrity', error instanceof Error ? error.message : 'Workspace store view update failed');
      }
      return ok(undefined);
    });
  return {
    attachView: (lane, id, generation, rebuilds, local) => changeView(lane, id, generation, (directory, mount, tree) =>
      attachWorkspaceStoreViewV1(directory, mount, tree, rebuilds, local)),
    materializeView: (lane, id, generation) => changeView(lane, id, generation, materializeWorkspaceStoreViewV1),
    ensure: (lockHash, recipe, scope, request) => run(async (state) => {
      let storeKey: string;
      try { storeKey = workspaceStoreKeyV1(lockHash, recipe, scope); } catch {
        return fail('incompatible', 'Invalid workspace store recipe');
      }
      const prior = state.reservations.find(item => item.request === request && matchesScope(item.scope, scope));
      if (prior && prior.storeKey !== storeKey) return fail('incompatible', 'Request already names another recipe');
      const tree: LocalTree = state.trees.find(item => !item.purge && item.storeKey === storeKey
        && (!item.stage || lstatSync(join(trees, item.treeGeneration), { throwIfNoEntry: false })))
        ?? { scope, storeKey, treeGeneration: randomUUID() };
      if (!state.trees.includes(tree)) {
        state.trees.push(tree);
        save(state);
      }
      const identity = { scope, storeKey, treeGeneration: tree.treeGeneration };
      try {
        const siblings = state.trees.filter(item => item !== tree && !item.purge && matchesScope(item.scope, scope));
        await publishTree(trees, identity, recipe, (...args) => host.build({ ...identity, lockHash, recipe }, ...args),
          false, siblings, stage => { tree.stage = stage; save(state); });
      } catch { return fail('integrity', 'Build or generation verification failed'); }
      if (prior?.treeGeneration === tree.treeGeneration && prior.expiresAtMs > now()) return ok(prior);
      const reservation = { ...identity, version, request, reservationId: randomUUID(), expiresAtMs: now() + 60_000 };
      state.reservations = [reservation, ...state.reservations.filter(item => item !== prior || item.consumed)];
      save(state);
      return ok(reservation);
    }),
    lease: (handle, owner, generation) => run(async (state) => {
      const leases = laneLeases(state, owner), latest = laneGeneration(leases);
      if (!Number.isSafeInteger(generation) || generation < 0 || generation < latest
        || (generation > latest && leases.some(item => !item.released))) return stale();
      const tree = state.trees.find(item => !item.purge && item.treeGeneration === handle.treeGeneration
        && item.storeKey === handle.storeKey && matchesScope(item.scope, handle.scope));
      const reservation = state.reservations.find(item => item.reservationId === handle.reservationId);
      if (handle.version !== version || !tree || reservation?.treeGeneration !== tree.treeGeneration) {
        return fail('reservation_expired', 'Re-ensure the workspace store reservation');
      }
      try { verifyTree(join(trees, tree.treeGeneration), tree); } catch { return fail('integrity', 'Generation verification failed'); }
      const prior = leases.find(item => item.tree === tree.treeGeneration);
      if (prior && !prior.released) return prior.generations.at(-1) === generation ? mount(prior) : stale();
      if (prior && generation <= prior.generations.at(-1)!) return stale();
      if (reservation.consumed || reservation.expiresAtMs <= now()) return fail('reservation_expired', 'Re-ensure the workspace store reservation');
      const lease = { version, id: randomUUID(), tree: tree.treeGeneration, owner, generations: [generation], expiresAtMs: now() + 60_000 };
      reservation.consumed = true;
      state.leases.unshift(lease);
      save(state);
      return mount(lease);
    }),
    transfer: (id, expected, next) => run(async (state) => {
      const lease = state.leases.find(item => item.id === id);
      if (!lease || next !== expected + 1 || !Number.isSafeInteger(next)) return stale();
      if (current(state, lease, next) && lease.generations.at(-2) === expected) return ok(undefined);
      if (lease.released || !current(state, lease, expected)) return stale();
      for (const item of laneLeases(state, lease.owner)) if (!item.released) item.generations.push(next);
      save(state);
      return ok(undefined);
    }),
    renew: (id, generation) => run(async (state) => {
      const lease = state.leases.find(item => item.id === id && !item.released);
      if (!lease || !current(state, lease, generation)) return stale();
      lease.expiresAtMs = now() + 60_000;
      save(state);
      return ok({ expiresAtMs: lease.expiresAtMs });
    }),
    release: (id, generation) => run(async (state) => {
      const lease = state.leases.find(item => item.id === id);
      if (!lease || !current(state, lease, generation)) return stale();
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
