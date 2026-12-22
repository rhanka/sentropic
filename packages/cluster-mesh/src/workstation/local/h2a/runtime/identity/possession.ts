// Preparation parses sources outside identity possession. Admission reads only
// the receipt's fixed ranges and file metadata, under the registry lock.
import { createHash, createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { withLockSync, LockTimeoutError } from '../local-files/locks.js';
import { syncDirectory, syncFile } from './durable.js';

export const digestBytes = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');
export class BindingCommitIntegrityError extends Error {
  readonly reasonCode = 'binding-commit-integrity';
  readonly retryable = false;
  constructor(detail: string) { super(`Identity binding commit integrity: ${detail}`, { cause: 'identity_storage_failed' }); }
}
export class BindingFenceStaleError extends LockTimeoutError {
  constructor() { super('identity/.lock', undefined, 0); this.message = 'Identity possession receipt changed; prepare again outside the fence'; }
}
export class BindingCommitConflictError extends LockTimeoutError {
  constructor() {super('identity/.lock',undefined,0);this.message='Identity binding CAS conflict; the existing winner is retained';}
}
export interface ProofSource {
  file: string; dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number;
  offset: number; length: number; sha256: string;
}
export interface PossessionReceipt { instance: string; sources: ProofSource[]; publicKeySha256: string; }
const verifiedReceipts=new WeakSet<PossessionReceipt>();
export const isPreparedPossession=(receipt:PossessionReceipt):boolean=>verifiedReceipts.has(receipt);
const stamp = (file: string, offset: number, bytes: Buffer): ProofSource => {
  const st = statSync(file);
  return { file, dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs,
    offset, length: bytes.length, sha256: digestBytes(bytes) };
};
function parseRows(bytes: Buffer): Array<{ row: Record<string, unknown>; offset: number; bytes: Buffer }> {
  if (bytes.length && bytes.at(-1) !== 10) throw new BindingCommitIntegrityError('unterminated registry source');
  const out = []; let offset = 0;
  for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, offset)) {
    const line = bytes.subarray(offset, end + 1);
    if (line.toString().trim()) {
      let row;
      try { row = JSON.parse(line.toString()); } catch { throw new BindingCommitIntegrityError('invalid registry source'); }
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new BindingCommitIntegrityError('invalid registry record');
      out.push({ row, offset, bytes: line });
    }
    offset = end + 1;
  }
  return out;
}

function rows(file: string, registryLock: string): ReturnType<typeof parseRows> {
  const before = statSync(file, { throwIfNoEntry: false });
  if (!before) return [];
  const bytes = readFileSync(file);
  try {
    return parseRows(bytes);
  } catch (error) {
    if (!(error instanceof BindingCommitIntegrityError)) throw error;
    // A read can capture the registry midway through a locked append. Check
    // the snapshot's metadata after the writer releases the lock, without
    // scanning the registry while holding it.
    return withLockSync(registryLock, () => {
      const current = statSync(file, { throwIfNoEntry: false });
      if (!current || current.dev !== before.dev || current.ino !== before.ino ||
          current.size !== before.size || current.mtimeMs !== before.mtimeMs || current.ctimeMs !== before.ctimeMs) {
        throw new BindingFenceStaleError();
      }
      throw error;
    }, { timeoutMs: 250 });
  }
}

export function preparePossession(root: string, instance: string): PossessionReceipt | undefined {
  const keyName = instance.replace(/[:/]/g, '-');
  const privateFile = join(root, 'keys', `${keyName}.key.pem`);
  const publicFile = join(root, 'keys', `${keyName}.pub.pem`);
  if (!existsSync(privateFile) || !existsSync(publicFile)) return undefined;
  const instancesFile = join(root, 'registry', 'instances.jsonl');
  const keysFile = join(root, 'registry', 'keys.jsonl');
  const registryLock = join(root, 'registry', '.lock');
  for (let attempt = 0; attempt < 3; attempt++) {
    const privateBytes = readFileSync(privateFile); const publicBytes = readFileSync(publicFile);
    const registration = rows(instancesFile, registryLock).find(({ row }) => row.id === instance);
    const events = rows(keysFile, registryLock);
    if (!registration || !Array.isArray(registration.row.publicKeys)) return undefined;
    const active = new Set(registration.row.publicKeys as string[]);
    for (const { row } of events) if (row.instance === instance && row.type === 'added') active.add(row.publicKey as string);
    for (const { row } of events) if (row.instance === instance && row.type === 'revoked') active.delete(row.publicKey as string);
    try {
      const expected = createPublicKey(privateBytes).export({ type: 'spki', format: 'der' });
      if (!expected.equals(createPublicKey(publicBytes).export({ type: 'spki', format: 'der' }))) return undefined;
      const nonce = randomBytes(32); const signature = sign(null, nonce, privateBytes);
      if (![...active].some(pem => verify(null, nonce, pem, signature))) return undefined;
    } catch { return undefined; }
    for (const file of [privateFile, publicFile, instancesFile, ...(existsSync(keysFile) ? [keysFile] : [])]) syncFile(file);
    syncDirectory(root);
    const sources = [stamp(privateFile, 0, privateBytes), stamp(publicFile, 0, publicBytes),
      stamp(instancesFile, registration.offset, registration.bytes),
      ...(existsSync(keysFile) ? [stamp(keysFile, 0, Buffer.alloc(0))] : [])];
    const publicPem = publicBytes.toString();
    if (!(registration.row.publicKeys as string[]).includes(publicPem)) {
      const added = events.find(({ row }) => row.instance === instance && row.type === 'added' && row.publicKey === publicPem);
      if (!added) return undefined;
      sources.push(stamp(keysFile, added.offset, added.bytes));
    }
    if (!existsSync(keysFile)) sources.push({ file: keysFile, dev: 0, ino: 0, size: 0, mtimeMs: 0, ctimeMs: 0, offset: 0, length: 0, sha256: digestBytes('') });
    const receipt = { instance, sources: sources.map(s => ({ ...s, file: s.file.slice(root.length + 1) })), publicKeySha256: digestBytes(publicBytes) };
    // Hold registry/.lock only for the O(1) stamp verification, never for the full registry scan or fsyncs.
    const matched = withLockSync(registryLock, () => receiptMatches(root, receipt), { timeoutMs: 250 });
    if (matched) { verifiedReceipts.add(receipt); return receipt; }
  }
  throw new BindingFenceStaleError();
}

export function receiptMatches(root: string, receipt: PossessionReceipt, cold = false): boolean {
  return receiptMismatch(root, receipt, cold) === undefined;
}

/**
 * Same admission rule as {@link receiptMatches}, returning the first reason the
 * receipt no longer revalidates (undefined when it does). Read-only: no lock,
 * no write. Used by the operator quarantine diagnosis to say WHY a slot proof
 * is stale (inode/device change after a reboot, removed key, rewritten registry).
 */
export function receiptMismatch(root: string, receipt: PossessionReceipt, cold = false): string | undefined {
  if (!receipt || typeof receipt.instance !== 'string' || !Array.isArray(receipt.sources) || receipt.sources.length < 3) return 'receipt malformed';
  for (const source of receipt.sources) {
    if (!source || typeof source.file !== 'string' || !/^(keys\/[A-Za-z0-9._-]+\.(key|pub)\.pem|registry\/(instances|keys)\.jsonl)$/.test(source.file)) return 'unsupported proof source';
    const file = join(root, source.file);
    if (source.ino === 0) { if (!cold && existsSync(file)) return `${source.file}: appeared after the proof`; continue; }
    let fd: number | undefined;
    try {
      fd = openSync(file, 'r'); const st = fstatSync(fd);
      if (st.dev !== source.dev) return `${source.file}: device changed (${source.dev} -> ${st.dev})`;
      if (st.ino !== source.ino) return `${source.file}: inode changed (${source.ino} -> ${st.ino})`;
      if (st.size < source.size) return `${source.file}: truncated (${source.size} -> ${st.size} bytes)`;
      if (!cold && (st.size !== source.size || st.mtimeMs !== source.mtimeMs || st.ctimeMs !== source.ctimeMs)) return `${source.file}: metadata changed`;
      if (!Number.isSafeInteger(source.offset) || !Number.isSafeInteger(source.length) || source.offset < 0 || source.length < 0 || source.offset + source.length > st.size) return `${source.file}: proved range out of bounds`;
      const bytes = Buffer.alloc(source.length); let offset = 0;
      while (offset < bytes.length) { const n = readSync(fd, bytes, offset, bytes.length - offset, source.offset + offset); if (!n) return `${source.file}: short read`; offset += n; }
      if (digestBytes(bytes) !== source.sha256) return `${source.file}: proved bytes changed`;
      const current = statSync(file);
      if (current.ino !== st.ino || current.dev !== st.dev || current.size !== st.size || current.ctimeMs !== st.ctimeMs) return `${source.file}: replaced during check`;
    } catch (e) { return `${source.file}: ${(e as NodeJS.ErrnoException).code ?? 'unreadable'}`; } finally { if (fd !== undefined) closeSync(fd); }
  }
  return undefined;
}

export function withPossession<T>(root: string, receipt: PossessionReceipt, fn: () => T): T {
  return withLockSync(join(root, 'registry', '.lock'), () => {
    if (!isPreparedPossession(receipt) || !receiptMatches(root, receipt)) throw new BindingFenceStaleError();
    return fn();
  }, { timeoutMs: 250 });
}
