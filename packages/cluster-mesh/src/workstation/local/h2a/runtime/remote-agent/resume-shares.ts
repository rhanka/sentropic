import { createHash } from "node:crypto";
import { lstatSync, type BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { ClaudeMetadataUnreadable, findClaudeSession, sameClaudeSource, type ClaudeSession, type ClaudeSource } from "../../../../conversation/claude-session.js";
import type { RemoteEnvironment } from "../../../remote-setting.js";
import { isInternalCompanionNativeId } from "./catalogue.js";
import type { RemoteNativeInventory, RemoteNativeInventoryReader, RemoteNativeSessionSnapshot } from "./catalogue-watch.js";
import { bindResumedShares, readShareAllowlist, shareStoreStamp, UNCHECKED_SHARES } from "./share-allowlist.js";
import { nativeCatalogueSid } from "./wire-ids.js";

export type FindClaude = (pid: number) => Promise<ClaudeSession | null>;

function findOwner(owner: RemoteNativeSessionSnapshot, env: RemoteEnvironment, find?: FindClaude) {
  if ((owner.cliHost && owner.cliHost !== "claude") || !owner.pid || owner.pid <= 1 || !Number.isSafeInteger(owner.pid)) return null;
  return find ? find(owner.pid) : findClaudeSession(owner.pid, { env });
}

/** Also usable after exit, from the identity retained with a delivered summary. */
export function transcriptProof(session: ClaudeSource, birth = session.transcript?.birthtimeNs) {
  const file = session.transcript;
  if (!file || !birth || birth === "0") return;
  return createHash("sha256").update(JSON.stringify([session.sessionId, session.cwd,
    file.path, String(file.dev), String(file.ino), birth])).digest("hex");
}

/** No transcript bytes or display names. Only a checked, live session can name the file. */
function fingerprint(session: ClaudeSource, stat: BigIntStats): string | undefined {
  const file = session.transcript;
  if (!file || !stat.isFile() || Number(stat.uid) !== process.getuid?.() || (stat.mode & 0o022n) ||
      stat.nlink !== 1n || stat.birthtimeNs <= 0n ||
      String(stat.dev) !== String(file.dev) || String(stat.ino) !== String(file.ino) ||
      (file.birthtimeNs !== undefined && file.birthtimeNs !== String(stat.birthtimeNs))) return;
  return transcriptProof(session, String(stat.birthtimeNs));
}

async function proofFor(owner: RemoteNativeSessionSnapshot, session: ClaudeSession | null) {
  if (!session?.transcript || (session.route && session.route.client !== owner.id)) return;
  try { return fingerprint(session, await lstat(session.transcript.path, { bigint: true })); }
  catch { return; }
}

export async function claudeProof(owner: RemoteNativeSessionSnapshot, env: RemoteEnvironment, find?: FindClaude) {
  try { return await proofFor(owner, await findOwner(owner, env, find)); }
  catch (error) {
    if (error instanceof ClaudeMetadataUnreadable) throw error;
  }
}

/** Legacy terminal-scoped grants still require a live match for new bytes.
 * They can replay an already delivered summary during a missing lookup. */
export async function matchesClaude(owner: RemoteNativeSessionSnapshot, env: RemoteEnvironment, find: FindClaude | undefined,
  sampled: (ClaudeSource & { cached?: true }) | null | undefined, expected: string | undefined) {
  try {
    const current = await findOwner(owner, env, find);
    if (!current) return !expected && sampled?.cached === true;
    if (sampled && !sameClaudeSource(current, sampled)) return false;
    return !expected || await proofFor(owner, current) === expected;
  } catch (error) {
    if (!(error instanceof ClaudeMetadataUnreadable)) return false;
    if (sampled?.transcript && expected) {
      const stat = await lstat(sampled.transcript.path, { bigint: true }).catch(() => undefined);
      if (!stat || fingerprint(sampled, stat) !== expected) return false;
    }
    throw error;
  }
}

function owners(inventory: RemoteNativeInventory) {
  const bySid = new Map<string, RemoteNativeSessionSnapshot | undefined>();
  if (inventory.complete) for (const row of inventory.sessions) {
    const sid = nativeCatalogueSid(row.id);
    bySid.set(sid, bySid.has(sid) || row.status !== "running" || isInternalCompanionNativeId(row.id) ? undefined : row);
  }
  return bySid;
}

export function sameOwner(owner: RemoteNativeSessionSnapshot, next?: RemoteNativeSessionSnapshot): boolean {
  return !!next && next.status === "running" && next.id === owner.id && next.socketPath === owner.socketPath &&
    next.pid === owner.pid && next.startedAt === owner.startedAt && next.generation === owner.generation &&
    next.incarnation === owner.incarnation;
}

interface ResumeOptions {
  readonly env: RemoteEnvironment;
  readonly configDir?: string;
  readonly find?: FindClaude;
  readonly read: RemoteNativeInventoryReader;
  readonly signal?: AbortSignal;
  readonly current: () => boolean;
  readonly aliases: (id: string) => readonly string[];
  readonly revoked: (owner: RemoteNativeSessionSnapshot) => boolean;
  readonly captureOnly?: boolean;
  readonly returned?: Set<string>;
}

/** Count all running owners, including excluded or revoked duplicates. Only
 * process metadata and file identities are needed, never transcript content. */
async function inspect(inventory: RemoteNativeInventory, options: ResumeOptions, needProof: boolean) {
  const bySid = owners(inventory);
  const byProof = new Map<string, RemoteNativeSessionSnapshot | undefined>();
  const evidence = new Map<RemoteNativeSessionSnapshot, string>();
  const sessions = new Map<RemoteNativeSessionSnapshot, ClaudeSession>();
  if (needProof) {
    const running = inventory.sessions.filter(row => row.status === "running");
    const counts = new Map<string, number>();
    let failed = false;
    for (let offset = 0; offset < running.length; offset += 8) {
      if (!options.current()) return;
      await Promise.all(running.slice(offset, offset + 8).map(async row => {
        let session;
        try { session = await findOwner(row, options.env, options.find); }
        catch { failed = true; return; }
        if (!session) return;
        sessions.set(row, session);
        counts.set(session.sessionId, (counts.get(session.sessionId) ?? 0) + 1);
        const proof = await proofFor(row, session);
        if (proof) evidence.set(row, proof);
      }));
      if (failed) return;
    }
    for (const [owner, proof] of evidence) {
      const eligible = bySid.get(nativeCatalogueSid(owner.id)) === owner && counts.get(sessions.get(owner)!.sessionId) === 1;
      byProof.set(proof, !eligible || byProof.has(proof) ? undefined : owner);
    }
  }
  return { bySid, byProof, evidence, sessions };
}

/** A terminal with no evidence stays on its exact tuple. Activation can learn
 * evidence there. Only an already proven conversation can move to a new ID. */
export async function verifyAutomaticShares(inventory: RemoteNativeInventory, options: ResumeOptions) {
  if (!inventory.complete || !options.current()) return UNCHECKED_SHARES;
  const stamp = shareStoreStamp(options);
  const grants = readShareAllowlist(options);
  if (!grants.ok) return UNCHECKED_SHARES;
  if (!grants.file.entries.length) return new Map<string, string>();
  const initial = new Map(grants.file.entries.map(entry => [entry.sid, entry]));
  const proofs = new Map<string, number>();
  for (const { claudeProof } of grants.file.entries) {
    if (claudeProof) proofs.set(claudeProof, (proofs.get(claudeProof) ?? 0) + 1);
  }
  const needProof = !!options.captureOnly || proofs.size > 0;
  const first = await inspect(inventory, options, needProof);
  if (!first || !options.current()) return UNCHECKED_SHARES;
  const latest = needProof ? await options.read({ env: options.env, signal: options.signal }) : inventory;
  if (!latest.complete || !options.current()) return UNCHECKED_SHARES;
  const second = needProof ? await inspect(latest, options, true) : first;
  if (!second || !options.current()) return UNCHECKED_SHARES;
  return bindResumedShares({ ...options, stamp, match(grant) {
    const before = initial.get(grant.sid);
    if (!before || grant.shareRevision !== before.shareRevision || grant.claudeProof !== before.claudeProof ||
        grant.hostGeneration !== before.hostGeneration || grant.incarnation !== before.incarnation) return;
    if (options.captureOnly && (grant.claudeProof || grant.captureConsent)) return;
    const exact = first.bySid.get(grant.sid);
    const proof = grant.claudeProof ?? (options.captureOnly && exact ? first.evidence.get(exact) : undefined);
    if (options.captureOnly && !proof) return;
    if (proof && (proofs.get(proof) ?? 0) > (grant.claudeProof ? 1 : 0)) return;
    const owner = proof ? first.byProof.get(proof) : exact;
    const next = proof ? second.byProof.get(proof) : second.bySid.get(grant.sid);
    if (!owner || !next || !sameOwner(owner, next) || options.revoked(owner)) return;
    if (proof) {
      const original = first.sessions.get(owner);
      const session = second.sessions.get(next);
      if (!original || !session?.transcript || original.pid !== session.pid || original.procStart !== session.procStart) return;
      // Check the last possible file replacement inside the exclusions lock.
      const stat = lstatSync(session.transcript.path, { bigint: true, throwIfNoEntry: false });
      if (!stat || fingerprint(session, stat) !== proof) return;
    }
    return { sid: nativeCatalogueSid(owner.id), generation: owner.generation, incarnation: owner.incarnation,
      proof, aliases: options.aliases(owner.id) };
  } });
}
