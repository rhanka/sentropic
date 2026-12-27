// SPDX-License-Identifier: Apache-2.0

import { SourceStopped, sourceStop } from '../../transcript-file.js';
import type { Adapter, Binding, Root } from '../contract.js';
import { nativeFiles, recordSourceKey, within, type RecordFiles } from './record-input.js';
import type { RecordOwner, RecordOwnerPort } from './record-owner.js';
import { recordSource, type ProjectRecords } from './record-source.js';

export type RecordPorts = { owner: RecordOwnerPort; files?: RecordFiles };

const sameRoot = (a: Root, b: Root) =>
  a.sid === b.sid && a.identity === b.identity && a.pid === b.pid && a.start === b.start && a.uid === b.uid;

const sameBinding = (a: Binding, b: Binding) =>
  sameRoot(a.root, b.root) && a.cli === b.cli && a.pid === b.pid && a.start === b.start &&
  a.cwd === b.cwd && a.nativeId === b.nativeId && a.sourceKey === b.sourceKey && a.version === b.version;

type Format = {
  cli: 'gemini' | 'agy';
  version: string;
  matches(owner: RecordOwner): boolean;
  project: ProjectRecords;
};

export function recordAdapter(format: Format, ports?: RecordPorts): Adapter {
  const files = ports?.files ?? nativeFiles;
  async function locate(root: Root, prior: Binding | null, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!ports) return { state: 'unsupported' } as const;
    const proof = await ports.owner(root, format.cli, signal);
    signal.throwIfAborted();
    if (proof.state !== 'bound') return proof;
    const { binding, directory, path, instance } = proof.owner;
    if (!sameRoot(root, binding.root) || binding.cli !== format.cli || !instance ||
        !within(directory, path) || !format.matches(proof.owner)) return { state: 'refused' } as const;
    if (binding.version !== format.version) return { state: 'unsupported' } as const;
    try {
      const file = await files(path, signal);
      signal.throwIfAborted();
      if (!file) return { state: prior ? 'changed' : 'absent' } as const;
      if (proof.owner.fileKey && file.key !== proof.owner.fileKey) return { state: 'changed' } as const;
      const sourceKey = recordSourceKey(root.sid, instance, file.key, path);
      const current = { ...binding, root: { ...binding.root }, sourceKey };
      if (prior && !sameBinding(prior, current)) return { state: 'changed' } as const;
      return { state: 'bound', binding: current, file, authorize: proof.owner.authorize } as const;
    } catch (error) {
      signal.throwIfAborted();
      if (sourceStop(error)) return { state: 'refused' } as const;
      throw error;
    }
  }

  return {
    cli: format.cli,
    async probe(root, prior, signal) {
      const found = await locate(root, prior, signal);
      return found.state === 'bound' ? { state: 'bound', binding: found.binding } : found;
    },
    async open(binding, signal) {
      const found = await locate(binding.root, binding, signal);
      if (found.state !== 'bound') throw new SourceStopped('access-refused');
      const pinned = found.binding;
      const revision = await found.authorize?.(signal);
      if (found.authorize && !revision) throw new SourceStopped('access-refused');
      return recordSource(pinned, signal, format.project, async readSignal => {
        const start = await locate(pinned.root, pinned, readSignal);
        if (start.state !== 'bound') throw new SourceStopped('identity-changed');
        if (await start.authorize?.(readSignal) !== revision) throw new SourceStopped('access-refused');
        const bytes = await start.file.read(readSignal);
        const end = await locate(pinned.root, pinned, readSignal);
        if (end.state !== 'bound') throw new SourceStopped('identity-changed');
        if (await end.authorize?.(readSignal) !== revision) throw new SourceStopped('access-refused');
        return bytes;
      });
    },
  };
}
