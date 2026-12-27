// SPDX-License-Identifier: Apache-2.0

import type { Binding, Cli, Probe, Root } from '../contract.js';

export type RecordOwner = {
  binding: Omit<Binding, 'sourceKey'>;
  directory: string;
  path: string;
  instance: string;
  fileKey?: string;
  hook: unknown;
  authorize?(signal: AbortSignal): Promise<string | null>;
};

/** The workstation handoff authenticates the hook and freshly verifies consent,
 * exclusions, UID, executable, foreground ownership, canonical cwd and root and
 * child start ticks. A unique main conversation is required on every call. */
export type RecordOwnerPort = (root: Root, cli: Cli, signal: AbortSignal) =>
  Promise<{ state: 'bound'; owner: RecordOwner } | Exclude<Probe, { state: 'bound' }>>;

const rootKey = (root: Root) => JSON.stringify([root.sid, root.identity, root.pid, root.start, root.uid]);

/** The local launcher registers its verified owner port for a share lifetime.
 * Hook handlers never register themselves or submit unverified native paths. */
export function recordOwners() {
  const registrations = new Map<string, Set<RecordOwnerPort>>();

  function attach(root: Root, verify: RecordOwnerPort): () => void {
    const key = rootKey(root);
    const ports = registrations.get(key) ?? new Set<RecordOwnerPort>();
    const registration: RecordOwnerPort = (request, cli, signal) => verify(request, cli, signal);
    ports.add(registration);
    registrations.set(key, ports);
    return () => {
      ports.delete(registration);
      if (ports.size === 0 && registrations.get(key) === ports) registrations.delete(key);
    };
  }

  const owner: RecordOwnerPort = async (root, cli, signal) => {
    signal.throwIfAborted();
    const key = rootKey(root);
    const ports = registrations.get(key);
    if (!ports) return { state: 'unsupported' };
    if (ports.size !== 1) return { state: 'ambiguous' };
    const verify = ports.values().next().value!;
    const result = await verify(root, cli, signal);
    signal.throwIfAborted();
    if (registrations.get(key) !== ports || !ports.has(verify)) return { state: 'ended' };
    return ports.size === 1 ? result : { state: 'ambiguous' };
  };

  return { owner, attach };
}
