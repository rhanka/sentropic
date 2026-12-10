// Bounded streaming hash of a retained local archive (section 4.3 step 3).
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { StoredLocalObservation } from './ledger.js';

export const hashLocalFile = async (path: string, observedAt: string): Promise<StoredLocalObservation> => {
  const before = await stat(path, { bigint: true });
  if (!before.isFile()) throw new Error(`local archive is not a regular file: ${path}`);
  const hash = createHash('sha256');
  let bytes = 0n;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    bytes += BigInt((chunk as Buffer).length);
  }
  const after = await stat(path, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || bytes !== after.size) {
    throw new Error(`local archive changed while hashing: ${path}`);
  }
  return {
    path, sizeBytes: Number(after.size), sha256: hash.digest('hex'),
    dev: String(after.dev), ino: String(after.ino), mode: Number(after.mode & 0o7777n),
    mtimeNs: String(after.mtimeNs), ctimeNs: String(after.ctimeNs), observedAt,
  };
};
