import { closeSync, existsSync, fsyncSync, linkSync, openSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BindingCommitIntegrityError, BindingCommitConflictError, BindingFenceStaleError, digestBytes, preparePossession, receiptMatches, withPossession, isPreparedPossession, type PossessionReceipt } from './possession.js';
import { appendDurable, ensureDurableDirectory, syncDirectory, syncFile, writeComplete } from './durable.js';
import { LockTimeoutError } from '../local-files/locks.js';
import { isFallbackProviderSessionId } from './resolver.js';

export interface BindingCommitSlot {
  version: 1; kh: string; pred: string; fenceEpoch: string;
  line: string; lineId: string; proof: PossessionReceipt;
}
export const bindingKeyHash = (host: string, providerSessionId: string): string => digestBytes(`${host}\0${providerSessionId}`).slice(0, 32);
/**
 * Canonical slot/journal identity. `line` is the exact journal record:
 * `JSON.stringify(row)` as written by `transact` (bindings.ts):
 * `{...key, instance, agentUuid, at}`, i.e. key order host, providerSessionId,
 * workspaceId, instance, agentUuid, at (no whitespace, non-ASCII unescaped) followed by ONE
 * line feed (0x0a). `lineId` is the lowercase hex SHA-256 of the UTF-8 bytes of
 * that string INCLUDING the trailing line feed. A slot is durably committed iff
 * some LF-terminated record of `identity/bindings.jsonl` (its bytes plus its LF)
 * hashes to the slot's `lineId` — byte equality, no JSON re-serialisation.
 */
export const bindingLineId = (line: string): string => digestBytes(line);
export interface PreparedBindingSlot { sha256:string; receipt?:PossessionReceipt; excluded?:true; }
export type PreparedBindingSlots = Map<string,PreparedBindingSlot>;
const journal = (dir: string): string => join(dir, 'bindings.jsonl');

export const neutralizedBindingTails = (dir: string): string => join(dir, 'bindings.neutralized');

export function readBindingJournal(dir: string) {
  if (!existsSync(journal(dir))) return { records: [], tail: 0 };
  const bytes = readFileSync(journal(dir));
  const markers = neutralizedBindingTails(dir);
  const hasMarkers = existsSync(markers);
  const records: Array<{ bytes: Buffer; offset: number; number: number }> = [];
  let offset = 0;
  let number = 0;
  for (let start = 0, end = bytes.indexOf(0x0a); end !== -1; start = end + 1, end = bytes.indexOf(0x0a, start)) {
    offset = end + 1;
    number++;
    if (hasMarkers && existsSync(join(markers, `${start}.${digestBytes(bytes.subarray(start, end))}`))) continue;
    records.push({ bytes: bytes.subarray(start, offset), offset: start, number });
  }
  return { records, tail: bytes.length - offset };
}

function lines(dir: string): string[] {
  const records: string[] = [];
  for (const { bytes: record } of readBindingJournal(dir).records) {
    if (record.length === 1) continue;
    const line = record.toString('utf8');
    // A lossy decode cannot attest byte equality with a slot's JSON line.
    if (!line.includes('\uFFFD') || Buffer.from(line).equals(record)) records.push(line);
  }
  return records;
}
function keyOf(line: string): string | undefined {
  try { const row = JSON.parse(line); return typeof row.host === 'string' && typeof row.providerSessionId === 'string' ? bindingKeyHash(row.host, row.providerSessionId) : undefined; }
  catch { return undefined; }
}
function latest(dir: string, host: string, providerSessionId:string): string {
  return lines(dir).filter(line => {try{const row=JSON.parse(line);return row.host===host && row.providerSessionId===providerSessionId;}catch{return false;}}).map(bindingLineId).at(-1) ?? 'genesis';
}
function requireHeld(held: () => boolean): void {
  if (!held()) throw new BindingCommitIntegrityError('fence changed during protected mutation');
}

/** A pending winner is prepared before acquiring the fence; it forbids remint. */
export function pendingBindingWinner(dir: string, kh: string): Record<string,string> | undefined {
  const commits=join(dir,'commits');if(!existsSync(commits))return undefined;
  const candidates=readdirSync(commits).filter(name=>name.startsWith(kh+'.') && name.endsWith('.json'));
  if(!candidates.length)return undefined;
  const records = lines(dir);
  const complete = new Set(records);
  const slots=candidates.map(name=>{
    try{const slot=JSON.parse(readFileSync(join(commits,name),'utf8')) as BindingCommitSlot;
      if(slot.kh!==kh || !slot.line.endsWith('\n') || bindingLineId(slot.line)!==slot.lineId)throw new Error();
      return slot;
    }catch{throw new BindingCommitIntegrityError('pending winner incomplete or incoherent');}
  }).filter(slot=>!complete.has(slot.line));
  const last = records.reverse().find(line => keyOf(line) === kh);
  let pred = last === undefined ? 'genesis' : bindingLineId(last);
  let winner: BindingCommitSlot | undefined;
  const byPred = new Map(slots.map(slot => [slot.pred, slot]));
  while (byPred.has(pred)) {
    const next = byPred.get(pred)!;
    byPred.delete(pred);
    winner = next;
    pred = next.lineId;
  }
  return winner && JSON.parse(winner.line);
}

/** Cold possession preparation happens before election/normal possession. */
export function prepareBindingSlots(dir:string,exclude:readonly string[]=[]):PreparedBindingSlots {
  const commits=join(dir,'commits');const prepared:PreparedBindingSlots=new Map();
  if(!existsSync(commits))return prepared;
  let complete: Set<string> | undefined;
  for(const name of readdirSync(commits)) {
    // Named by the operator quarantine, which moves them aside under this fence.
    if(exclude.includes(name)){prepared.set(name,{sha256:'',excluded:true});continue;}
    if(!name.endsWith('.json') || name.includes('.tmp.'))continue;
    const bytes=readFileSync(join(commits,name));
    complete ??= new Set(lines(dir));
    const receipt = prepareSlotPossession(dirname(dir), bytes, complete);
    prepared.set(name,{sha256:digestBytes(bytes),...(receipt?{receipt}:{})});
  }
  return prepared;
}

function prepareSlotPossession(root: string, bytes: Buffer, complete: ReadonlySet<string>): PossessionReceipt | undefined {
  try {
    const slot = JSON.parse(bytes.toString()) as BindingCommitSlot;
    // The fence verifies both the slot and the committed line again under the lock.
    if (complete.has(slot.line)) return undefined;
    const row = JSON.parse(slot.line);
    if (typeof row.providerSessionId === 'string' && isFallbackProviderSessionId(row.providerSessionId)) return undefined;
    if (slot.proof?.instance === row.instance && receiptMatches(root, slot.proof, true)) {
      return preparePossession(root, row.instance);
    }
  } catch (error) {
    // Shared registry lock contention is retryable. An unreadable or invalid
    // proof source leaves this slot unproved, including errors during re-read.
    if (error instanceof LockTimeoutError) throw error;
  }
  return undefined;
}

export function repairBindingSlots(dir: string, held: () => boolean, prepared: PreparedBindingSlots): ReadonlySet<string> {
  const isolated = new Set<string>();
  const commits = join(dir, 'commits');
  if (!existsSync(commits)) return isolated;
  const pending: BindingCommitSlot[] = [];
  const names = readdirSync(commits).filter(name => !name.includes('.tmp.') && !prepared.get(name)?.excluded);
  if (!names.length) return isolated;
  const records = lines(dir);
  const complete = new Set(records);
  const latestByKey = new Map<string, string>();
  const confirmedByKey = new Map<string, Set<string>>();
  for (const line of records) {
    const kh = keyOf(line);
    if (!kh) continue;
    const id = bindingLineId(line);
    latestByKey.set(kh, id);
    const confirmed = confirmedByKey.get(kh) ?? new Set(['genesis']);
    confirmed.add(id);
    confirmedByKey.set(kh, confirmed);
  }
  for (const name of names) {
    if (!/^[0-9a-f]{32}\.(genesis|[0-9a-f]{64})\.json$/.test(name)) throw new BindingCommitIntegrityError('unsupported slot name');
    let slot: BindingCommitSlot;
    const bytes=readFileSync(join(commits,name));
    const preparation=prepared.get(name);
    if(!preparation || preparation.sha256!==digestBytes(bytes))throw new BindingFenceStaleError();
    try { slot = JSON.parse(bytes.toString()); }
    catch { throw new BindingCommitIntegrityError('incomplete slot'); }
    if (!slot || slot.version !== 1 || typeof slot.line !== 'string' || !slot.line.endsWith('\n') || slot.line.slice(0, -1).includes('\n')
      || keyOf(slot.line) !== slot.kh || bindingLineId(slot.line) !== slot.lineId || name !== `${slot.kh}.${slot.pred}.json`
      || !/^[0-9a-f]{32}$/.test(slot.fenceEpoch)) throw new BindingCommitIntegrityError('incoherent slot content or predecessor');
    // The fence has already synced the journal. A committed slot needs no proof
    // and must not prevent replay of a pending successor for the same key.
    if (complete.has(slot.line)) continue;
    const latest = latestByKey.get(slot.kh);
    if (latest !== undefined && slot.pred !== latest && confirmedByKey.get(slot.kh)?.has(slot.pred)) continue;
    if (!hasCurrentSlotProof(dirname(dir), slot, preparation)) {
      isolated.add(slot.kh);
      continue;
    }
    syncFile(join(commits, name));
    pending.push(slot);
  }
  for (let i = pending.length - 1; i >= 0; i--) if (isolated.has(pending[i].kh)) pending.splice(i, 1);
  while (pending.length) {
    const i = pending.findIndex(slot => slot.pred === (latestByKey.get(slot.kh) ?? 'genesis'));
    if (i < 0) throw new BindingCommitIntegrityError('slot predecessor missing, superseded or cyclic');
    const [slot] = pending.splice(i, 1);
    if (!complete.has(slot.line)) { requireHeld(held); appendDurable(journal(dir), slot.line, held); complete.add(slot.line); }
    latestByKey.set(slot.kh, slot.lineId);
  }
  return isolated;
}

function hasCurrentSlotProof(root: string, slot: BindingCommitSlot, preparation: PreparedBindingSlot): boolean {
  const row = JSON.parse(slot.line);
  const receipt = preparation.receipt;
  if (isFallbackProviderSessionId(row.providerSessionId) || slot.proof?.instance !== row.instance ||
      !receipt || !isPreparedPossession(receipt)) return false;
  if (!receiptMatches(root, slot.proof, true) || !receiptMatches(root, receipt)) throw new BindingFenceStaleError();
  return true;
}

export function commitBinding(dir: string, row: { host: string; providerSessionId: string; instance: string; agentUuid: string; workspaceId: string; at: string },
  fenceEpoch: string, proof: PossessionReceipt, held: () => boolean, beginMutation: () => void, endMutation: () => void, markDurableCommit: () => void): void {
  const kh = bindingKeyHash(row.host, row.providerSessionId);
  const pred = latest(dir, row.host, row.providerSessionId);
  const line = JSON.stringify(row) + '\n';
  const slot: BindingCommitSlot = { version: 1, kh, pred, fenceEpoch, line, lineId: bindingLineId(line), proof };
  const commits = join(dir, 'commits');
  withPossession(dirname(dir), proof, () => {
    requireHeld(held); beginMutation();
    ensureDurableDirectory(commits);
    const path = join(commits, `${kh}.${pred}.json`);
    if (existsSync(path)) throw new BindingCommitConflictError();
    const tmp = `${path}.tmp.${fenceEpoch}`;
    const fd = openSync(tmp, 'wx', 0o600);
    try { writeComplete(fd, JSON.stringify(slot)); fsyncSync(fd); } finally { closeSync(fd); }
    requireHeld(held);
    try { linkSync(tmp, path); }
    catch (e) {
      const code=(e as NodeJS.ErrnoException).code;
      if(code==='EEXIST')throw new BindingCommitConflictError();
      if(!['EPERM','ENOTSUP','EOPNOTSUPP','ENOSYS'].includes(code??''))throw e;
      // Nominal acquisition remains possible without hard links. A partial
      // fallback slot after a crash fails integrity under the retained barrier.
      requireHeld(held);const slotFd=openSync(path,'wx',0o600);
      try{writeComplete(slotFd,JSON.stringify(slot));fsyncSync(slotFd);}finally{closeSync(slotFd);}
    }
    syncDirectory(commits);
    requireHeld(held); unlinkSync(tmp); syncDirectory(commits);
    requireHeld(held); appendDurable(journal(dir), line, held);
    markDurableCommit(); // explicit proof: the binding line is now durable (appendDurable fsynced file and directory)
    // Conditional cleanup is limited to this key's successfully materialized slot.
    const before = statSync(path);
    if (readFileSync(path, 'utf8') !== JSON.stringify(slot)) throw new BindingCommitIntegrityError('slot changed after append');
    requireHeld(held); const current = statSync(path);
    if (before.dev !== current.dev || before.ino !== current.ino) throw new BindingCommitIntegrityError('slot replaced after append');
    unlinkSync(path); syncDirectory(commits);
    endMutation();
  });
}
