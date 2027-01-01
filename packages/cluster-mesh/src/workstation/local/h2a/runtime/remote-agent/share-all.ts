/**
 * `h2a remote on --all`: every running session of this workstation, in one
 * question and one write. The list is read once, shown once, and only what was
 * shown can be written.
 */
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { cliHost, type Cli } from "../../../../conversation/adapters/contract.js";
import { isSidExcluded, readExclusions, resolveExclusionsDir, type ExclusionsLocationOptions, type StoredExclusionsFile } from "../../../../link/exclusions.js";
import { askShareListConsent, HISTORY_CONSENT } from "../../../../conversation/consent.js";
import { readRemoteControlKillFlag } from "../../../../consent/stop-state.js";
import type { RemoteEnvironment } from "../../../remote-setting.js";
import { listPresenceWithDiagnostics } from "../local-files/presence.js";
import { pickFreshSessions, type H2ASession } from "../../session.js";
import { isPhoneName } from "../../../../../trunk/index.js";
import { sanitizePresenceForMirror } from "../mirror/sanitize.js";
import { boundCatalogueLabel, collectLocalLeakValues, isInternalCompanionNativeId, sanitizeCatalogueLabel, sanitizeDisplayScalar } from "./catalogue.js";
import {
  defaultListNativeInventoryForRemote, type RemoteNativeInventory, type RemoteNativeInventoryReader, type RemoteNativeSessionSnapshot
} from "./catalogue-watch.js";
import { BUSY, CAPTURE_TOOLS, captureProof, findCapture, UNVERIFIED } from "./conversation-consent.js";
import { claudeProof, sameOwner, type FindClaude } from "./resume-shares.js";
import { deadRunnerLock, outdatedAgent, outdatedAgentMessage, readRunnerLockOwner } from "./runner-lock.js";
import { readRemoteControlServingState } from "./serving-state.js";
import {
  readShareAllowlist, reserveShareRevision, setShareOptIns, shareStoreStamp, type StoredShareAllowlistFile, type StoredShareOptInEntry
} from "./share-allowlist.js";
import { nativeCatalogueSid, presenceCatalogueSid } from "./wire-ids.js";

export const INVENTORY_EXTRA_READS = 5;
export const INVENTORY_RETRY_DELAY_MS = 500;
const NAME_MAX_CHARS = 40;
/** Six characters of the confirmation alphabet standing alone, as the real code does. The prompt accepts either case. */
const FALSE_CODE = /(?<![\p{L}\p{N}])[A-HJ-NP-Z2-9]{6}(?![\p{L}\p{N}])/u;

const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms); });

/** A loaded workstation can miss the reader's own limit. Never answer with a partial list. */
export async function readCompleteInventory(read: RemoteNativeInventoryReader, env: RemoteEnvironment,
  sleep: (ms: number) => Promise<void> = defaultSleep): Promise<RemoteNativeInventory | null> {
  for (let extra = 0; ; extra += 1) {
    try {
      const inventory = await read({ env });
      if (inventory.complete) return inventory;
    } catch { /* Read again like an incomplete answer. */ }
    if (extra === INVENTORY_EXTRA_READS) return null;
    await sleep(INVENTORY_RETRY_DELAY_MS);
  }
}

type Refusal = { readonly ok: false; readonly reason: string; readonly message: string };
const refused = (reason: string, message: string): Refusal => ({ ok: false, reason, message });

/** Beside the share list, private, one folder per line. Written by the owner only. */
export const KEPT_FOLDERS_FILENAME = "kept-folders";

/** The folders whose sessions stay on this workstation, links resolved. No file means none. Any doubt is a refusal. */
export function readKeptFolders(options: ExclusionsLocationOptions): { readonly ok: true; readonly folders: readonly string[] } | Refusal {
  const path = join(resolveExclusionsDir(options), KEPT_FOLDERS_FILENAME);
  const bad = (why: string) => refused("kept-folders-unavailable", `Nothing was shared. The list of folders kept on this workstation ${why}: ${path}`);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { ok: true, folders: [] } : bad("cannot be read");
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) return bad("must be your own private file (mode 0600)");
    const folders: string[] = [];
    for (const [index, line] of new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd)).split("\n").entries()) {
      if (!line) continue;
      try {
        if (!isAbsolute(line) || !statSync(line).isDirectory()) throw new Error("not a folder");
        folders.push(realpathSync(line));
      } catch { return bad(`needs the full path of an existing folder on line ${index + 1}`); }
    }
    return { ok: true, folders };
  } catch { return bad("cannot be read"); }
  finally { closeSync(fd); }
}

/**
 * Why a session must stay here. All processes of its terminal count, since a
 * launcher can start the tool in another folder. An unreadable place is refused.
 */
function keptHere(pid: number | undefined, folders: readonly string[]): string | undefined {
  if (folders.length === 0) return undefined;
  const unknown = "its folder cannot be read";
  if (pid === undefined) return unknown;
  const queue = [pid];
  for (const id of queue) {
    if (queue.length > 1024) return unknown;
    try {
      const cwd = readlinkSync(`/proc/${id}/cwd`);
      if (folders.some(folder => cwd === folder || cwd.startsWith(folder === "/" ? folder : `${folder}/`))) return "kept on this workstation";
      for (const task of readdirSync(`/proc/${id}/task`)) {
        try { queue.push(...(readFileSync(`/proc/${id}/task/${task}/children`, "utf8").match(/\d+/g) ?? []).map(Number)); }
        catch { /* This thread just ended. */ }
      }
    } catch (err) {
      // A process below can end meanwhile. The terminal itself cannot.
      const { code } = err as NodeJS.ErrnoException;
      if (id === pid || (code !== "ENOENT" && code !== "ESRCH")) return unknown;
    }
  }
  return undefined;
}

/** Evidence of the one conversation a terminal shows, and the tool that wrote it. */
export interface ConversationProof {
  readonly tool: Cli;
  readonly value: string;
}

/** The only place that chooses what a listed session shares. */
export function listedKind(proof: ConversationProof | undefined, liveChat: boolean): "conversation" | "terminal" {
  return liveChat && proof ? "conversation" : "terminal";
}

/** A name that can only be a short text on one line, or nothing. */
export function printableName(value: string | undefined): string | undefined {
  const text = sanitizeDisplayScalar(value)?.replace(/\p{Cf}/gu, "").replace(/\s+/gu, " ").trim();
  if (!text || /\p{Cs}/u.test(text)) return undefined;
  const chars = [...text];
  const cut = chars.length > NAME_MAX_CHARS ? `${chars.slice(0, NAME_MAX_CHARS - 1).join("")}…` : text;
  // The question prints this one word itself, as the name of the tool.
  return FALSE_CODE.test(cut.normalize("NFKC").toUpperCase().replaceAll("CLAUDE", "-")) ? undefined : cut;
}

/** The workstation's own time, to the minute. */
function localMinute(at: number | undefined): string {
  const date = new Date(at ?? NaN);
  if (Number.isNaN(date.getTime())) return "unknown";
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

export function sessionDetail(owner: RemoteNativeSessionSnapshot, sid: string): string {
  return `pid ${owner.pid ?? "unknown"}, since ${localMinute(owner.startedAt)}, ${sid}`;
}

export interface ListedSession {
  readonly owner: RemoteNativeSessionSnapshot;
  readonly sid: string;
  readonly tool: Cli | null;
  readonly name: string;
  readonly label: string;
  /** Fixed before the question, so evidence can be bound to the share it will become. */
  readonly reservation: ReturnType<typeof reserveShareRevision>;
  /** Other identifiers an exclusion can name this session by. */
  readonly aliases: readonly string[];
  /** The tool the session itself named when it was listed, before any evidence. */
  readonly seenTool: Cli | null;
  /** Withdrawn one by one: a group never takes it back. */
  readonly withdrawn: boolean;
  /** The only name a phone may read. */
  readonly phoneName?: string;
  readonly proof?: ConversationProof;
  readonly kind: "conversation" | "terminal";
  /** Why a requested conversation is not shared. */
  readonly reason?: string;
}
type Candidate = Omit<ListedSession, "proof" | "kind" | "reason">;
export interface SessionList {
  readonly toShare: readonly ListedSession[];
  readonly alreadyShared: readonly ListedSession[];
  readonly leftOut: readonly string[];
}

function presencesOf(id: string, presences: readonly H2ASession[]): readonly H2ASession[] {
  return presences.filter(item => item.mirroredAt === undefined && item.launchContext?.nativePty?.session === id);
}

/** The session's own answer, or the one fresh presence that names it. Two answers are no answer. */
export function sessionTool(owner: RemoteNativeSessionSnapshot, presences: readonly H2ASession[]): Cli | null {
  if (owner.cliHost !== undefined) return cliHost(owner.cliHost);
  const fresh = pickFreshSessions(presencesOf(owner.id, presences));
  return fresh.length === 1 ? cliHost(fresh[0]!.host) : null;
}

/** Whether the site revoked this terminal. Given only when a phone reads the list. */
export type Revoked = (owner: RemoteNativeSessionSnapshot, presences: readonly H2ASession[]) => boolean;
/** Any earlier agreement counts, whenever the agent started. */
export const ANY_START = "any";

/** Why a phone cannot choose a running session. An exclusion comes first, then a kept folder. */
function hiddenFromPhone(sid: string, rows: readonly RemoteNativeSessionSnapshot[], aliases: readonly string[], input: {
  readonly exclusions: StoredExclusionsFile; readonly keptFolders: readonly string[];
  readonly presences: readonly H2ASession[]; readonly revoked: Revoked;
}): "excluded" | "kept" | "other" | undefined {
  const valid = (part?: string) => /^[A-Za-z0-9._:-]{1,64}$/.test(part ?? "");
  return isSidExcluded(input.exclusions, sid, aliases) ? "excluded" : rows.some(row => keptHere(row.pid, input.keptFolders)) ? "kept"
    : rows.length > 1 || !valid(rows[0]!.generation) || !valid(rows[0]!.incarnation) || input.revoked(rows[0]!, input.presences) ? "other" : undefined;
}

/** Screened like the catalogue, short, and never a path or the native identifier. */
function phoneName(owner: RemoteNativeSessionSnapshot, presence: H2ASession | undefined): string | undefined {
  const name = boundCatalogueLabel(printableName(presence && sanitizeCatalogueLabel(sanitizePresenceForMirror(presence).name,
    collectLocalLeakValues(presence, owner.socketPath))) ?? "");
  return isPhoneName(name) && !/\S[\\/]\S|~[\\/]/.test(name) && ![name, presence?.name].includes(owner.id) ? name : undefined;
}

interface SearchOptions {
  readonly liveChat: boolean;
  readonly env: RemoteEnvironment;
  readonly find?: FindClaude;
}

/** The finder of the tool answers. For an unknown tool, exactly one of all finders must. */
async function searchConversation({ owner, sid, tool, reservation }: Candidate,
  { liveChat, env, find }: SearchOptions): Promise<Pick<ListedSession, "proof" | "reason"> & { readonly tool?: Cli }> {
  const value = tool === null || tool === "claude" ? await claudeProof(owner, env, find) : undefined;
  const claude: ConversationProof | undefined = value ? { tool: "claude", value } : undefined;
  if (!liveChat) return { proof: claude };
  if (tool === "claude") return claude ? { proof: claude } : { reason: UNVERIFIED };
  const searched = await Promise.all((tool ? [tool] : CAPTURE_TOOLS).map(async cli =>
    ({ cli, found: await findCapture(cli, sid, owner, reservation.revision) })));
  const proven = searched.flatMap(({ cli, found }) => "proof" in found ? [{ cli, ...found }] : []);
  if (proven.length + (claude ? 1 : 0) > 1) return { reason: "several conversations" };
  if (claude) return { proof: claude };
  const only = proven[0];
  if (only) {
    const reason = await only.unreadable();
    return reason ? { tool: only.cli, reason } : { proof: { tool: only.cli, value: only.proof } };
  }
  const reasons = searched.flatMap(({ found }) => "missing" in found ? [found.missing] : []);
  return { reason: tool ? reasons[0] : reasons.includes(BUSY) ? BUSY : UNVERIFIED };
}

/** The same evidence, for one revision of the share. The proof of every tool but Claude depends on it. */
function proofNow(tool: Cli, sid: string, owner: RemoteNativeSessionSnapshot, revision: string,
  { env, find }: Pick<SearchOptions, "env" | "find">): Promise<string | undefined> {
  return tool === "claude" ? claudeProof(owner, env, find) : captureProof(tool, sid, owner, revision);
}

/** Same terminal, same scope, agreed since the agent started. A shared conversation is never reduced. */
function isAlreadyShared(entry: StoredShareOptInEntry | undefined, item: ListedSession, agentStartedAt: string | null): boolean {
  if (!entry || agentStartedAt === null || entry.hostGeneration !== item.owner.generation || entry.incarnation !== item.owner.incarnation) return false;
  if (agentStartedAt === ANY_START) return item.kind === "terminal" || (entry.captureConsent?.proof ?? entry.claudeProof) === item.proof?.value;
  if (item.kind === "terminal" && entry.historyRevision) return true;
  if (entry.priorSids || !(Date.parse(entry.optedInAt) >= Date.parse(agentStartedAt))) return false;
  return item.kind === "terminal" ||
    (entry.historyRevision !== undefined && (entry.captureConsent?.proof ?? entry.claudeProof) === item.proof?.value);
}

async function listed(session: Candidate, input: SearchOptions & { readonly shares: StoredShareAllowlistFile; readonly agentStartedAt: string | null }):
  Promise<{ readonly item: ListedSession; readonly already: boolean }> {
  const { sid, owner } = session;
  const entry = input.shares.entries.find(share => share.sid === sid);
  const agreed = entry?.captureConsent;
  if (input.liveChat && entry && agreed && (session.tool ?? agreed.tool) === agreed.tool) {
    const item: ListedSession = { ...session, tool: agreed.tool, proof: { tool: agreed.tool, value: agreed.proof }, kind: "conversation" };
    // The agreement was bound to its own revision, never to the one reserved for this run.
    if (isAlreadyShared(entry, item, input.agentStartedAt) &&
        await proofNow(agreed.tool, sid, owner, entry.shareRevision, input) === agreed.proof) return { item, already: true };
  }
  const { tool, proof, reason } = await searchConversation(session, input);
  const item: ListedSession = { ...session, tool: proof?.tool ?? tool ?? session.tool, proof, kind: listedKind(proof, input.liveChat),
    ...(reason && { reason }) };
  return { item, already: isAlreadyShared(entry, item, input.agentStartedAt) };
}

export async function listSessions(input: SearchOptions & {
  readonly inventory: RemoteNativeInventory;
  readonly presences: readonly H2ASession[];
  readonly shares: StoredShareAllowlistFile;
  readonly exclusions: StoredExclusionsFile;
  readonly keptFolders: readonly string[];
  /** Null when no agent serves this list: nothing is shared then. */
  readonly agentStartedAt: string | null;
  /** For a phone: `leftOut` then holds only the reasons of `hiddenFromPhone`. */
  readonly revoked?: Revoked;
}): Promise<SessionList> {
  const bySid = new Map<string, RemoteNativeSessionSnapshot[]>();
  for (const row of input.inventory.sessions) {
    if (isInternalCompanionNativeId(row.id)) continue;
    const sid = nativeCatalogueSid(row.id);
    bySid.set(sid, [...bySid.get(sid) ?? [], row]);
  }
  const leftOut: string[] = [];
  const candidates: Candidate[] = [];
  for (const [sid, rows] of bySid) {
    const owner = rows.find(row => row.status === "running");
    if (!owner) continue;
    const entry = input.shares.entries.find(share => share.sid === sid);
    const presences = [...presencesOf(owner.id, input.presences)].sort((a, b) => b.heartbeatAt < a.heartbeatAt ? -1 : 1);
    const name = printableName(presences[0]?.name) ?? printableName(owner.id) ?? sid;
    const folder = printableName(presences[0]?.workspace?.label);
    const aliases = [...presences.map(item => presenceCatalogueSid(item.sessionId)),
      ...entry?.priorSids ?? []];
    const kept = keptHere(owner.pid, input.keptFolders);
    const { revoked } = input;
    const withdrawn = input.shares.withdrawnSids?.includes(sid) === true;
    const reason = revoked ? hiddenFromPhone(sid, [owner, ...rows.filter(row => row !== owner)], aliases, { ...input, revoked })
      : isSidExcluded(input.exclusions, sid, aliases) ? "excluded"
      : withdrawn ? "stopped one by one"
        : rows.length > 1 ? "same identifier on several terminals"
          : !owner.generation || !owner.incarnation ? "no verified terminal"
            : kept && entry?.hostGeneration === owner.generation && entry.incarnation === owner.incarnation
              ? `${kept}, but already shared` : kept;
    const tool = sessionTool(owner, input.presences);
    if (reason) leftOut.push(revoked ? reason : `${name} (${reason})`);
    else candidates.push({ owner, sid, tool, seenTool: tool, withdrawn, phoneName: revoked && phoneName(owner, presences[0]), name, label: folder ? `${name} (${folder})` : name,
      aliases, reservation: reserveShareRevision() });
  }
  const toShare: ListedSession[] = [];
  const alreadyShared: ListedSession[] = [];
  for (let offset = 0; offset < candidates.length; offset += 8) {
    for (const { item, already } of await Promise.all(candidates.slice(offset, offset + 8).map(session => listed(session, input)))) {
      (already ? alreadyShared : toShare).push(item);
    }
  }
  return { toShare, alreadyShared, leftOut };
}

export interface ShareAllOptions {
  readonly root: string;
  readonly configDir?: string;
  readonly env: RemoteEnvironment;
  readonly liveChat?: boolean;
  readonly findConversation?: FindClaude;
  readonly readNativeInventory?: RemoteNativeInventoryReader;
}
export type ShareAllResult = { readonly ok: true; readonly message: string } | Refusal;

const INCOMPLETE = "The list of sessions could not be read completely. Nothing was shared. The workstation may be busy: run the command again.";
const STOPPED = "Remote was stopped, blocked or restarted while you were reading. Nothing was shared.";
const CHANGED = "The share list changed while you were reading. Nothing was shared. Run the command again.";

type Sleep = (ms: number) => Promise<void>;
const lines = (...parts: readonly (string | false)[]): string => parts.filter(Boolean).join("\n");
const omitted = (names: readonly string[]) => names.length > 0 && `Left out: ${names.join(", ")}`;
const readInventory = (options: ShareAllOptions, sleep?: Sleep) =>
  readCompleteInventory(options.readNativeInventory ?? defaultListNativeInventoryForRemote, options.env, sleep);
const readPresences = (root: string) => listPresenceWithDiagnostics(root, { includeExpired: true, sweep: false }).sessions;

export async function readList(options: ShareAllOptions, agentStartedAt: string | null, sleep?: Sleep, revoked?: Revoked): Promise<SessionList | Refusal> {
  const shares = readShareAllowlist(options);
  const exclusions = readExclusions(options);
  if (!shares.ok) return refused(shares.reason, `Nothing was shared. ${shares.message}`);
  if (!exclusions.ok) return refused(exclusions.reason, `Nothing was shared. ${exclusions.message}`);
  const kept = readKeptFolders(options);
  if (!kept.ok) return kept;
  const inventory = await readInventory(options, sleep);
  if (!inventory) return refused("native-inventory-unavailable", INCOMPLETE);
  return listSessions({ inventory, presences: readPresences(options.root), shares: shares.file, exclusions: exclusions.file,
    keptFolders: kept.folders, agentStartedAt, revoked, liveChat: options.liveChat === true, env: options.env, find: options.findConversation });
}

/** What the question would list. It takes no lock, writes nothing and works under any agent, or none. */
export async function previewEverySession(options: ShareAllOptions, sleep?: Sleep): Promise<ShareAllResult> {
  try {
    const agent = deadRunnerLock(options) || outdatedAgent(options) ? null : readRunnerLockOwner(options);
    const list = await readList({ ...options, liveChat: true }, agent?.startedAt ?? null, sleep);
    if ("ok" in list) return list;
    const rows = [...list.toShare, ...list.alreadyShared];
    const tools = [...new Set(rows.map(row => row.tool ?? "unknown"))].sort();
    return { ok: true, message: lines("Preview. Nothing was changed.", rows.length === 0 && "No session can be shared.",
      ...tools.flatMap(tool => {
        const own = rows.filter(row => (row.tool ?? "unknown") === tool);
        const closed = own.filter(row => row.kind === "terminal");
        const readable = own.length - closed.length;
        return [`${tool}: ${readable} conversation${readable === 1 ? "" : "s"} readable, ${closed.length} not readable`,
          ...closed.map(row => `  ${row.label}: ${row.reason ?? UNVERIFIED}`)];
      }),
      list.alreadyShared.length > 0 && `Already shared, unchanged: ${list.alreadyShared.length}`, omitted(list.leftOut),
      list.toShare.length > 0 && "To share them, at this workstation: h2a remote on --all --confirm on --live-chat") };
  } catch (err) {
    return refused("share-allowlist-unavailable", `Nothing was changed. ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function grant({ owner, sid, aliases, reservation, proof, kind }: ListedSession): Parameters<typeof setShareOptIns>[0]["requests"][number] {
  const conversation = kind === "conversation";
  return {
    sid, aliases, reservation, hostGeneration: owner.generation, incarnation: owner.incarnation,
    ...(conversation && { liveChat: true, historyConsent: HISTORY_CONSENT }),
    ...(proof?.tool === "claude" && { claudeProof: proof.value }),
    ...(conversation && proof && proof.tool !== "claude" && { captureConsent: { tool: proof.tool, proof: proof.value } })
  };
}

/** The listed sessions that are still exactly what the person read. */
async function stillSame(listed: readonly ListedSession[], inventory: RemoteNativeInventory, presences: readonly H2ASession[],
  keptFolders: readonly string[], options: ShareAllOptions): Promise<readonly ListedSession[]> {
  const kept: ListedSession[] = [];
  for (let offset = 0; offset < listed.length; offset += 8) {
    const checked = await Promise.all(listed.slice(offset, offset + 8).map(async item => {
      const rows = inventory.sessions.filter(row => nativeCatalogueSid(row.id) === item.sid);
      if (rows.length !== 1 || !sameOwner(item.owner, rows[0]) || (sessionTool(rows[0]!, presences) ?? item.tool) !== item.tool ||
          keptHere(rows[0]!.pid, keptFolders)) return false;
      return !item.proof || await proofNow(item.proof.tool, item.sid, rows[0]!, item.reservation.revision,
        { env: options.env, find: options.findConversation }) === item.proof.value;
    }));
    kept.push(...listed.slice(offset, offset + 8).filter((_, index) => checked[index]));
  }
  return kept;
}

/** For a phone, before any lock: every chosen session is still the one listed, with the same tool and the same evidence. */
export async function allSame(chosen: readonly ListedSession[], options: ShareAllOptions): Promise<"changed" | "unavailable" | undefined> {
  const inventory = await readInventory(options), kept = readKeptFolders(options), presences = readPresences(options.root);
  if (!inventory || !kept.ok) return "unavailable";
  const tool = ({ owner }: ListedSession) => inventory.sessions.filter(row => row.id === owner.id).map(row => sessionTool(row, presences))[0];
  return chosen.every(item => tool(item) === item.seenTool) &&
    (await stillSame(chosen, inventory, presences, kept.folders, options)).length === chosen.length ? undefined : "changed";
}

/** For a phone, under `.exclusions.lock`: nothing written since the list hides one of these sessions. */
export function stillOffered(chosen: readonly ListedSession[], rawStamp: string, options: ShareAllOptions, revoked: Revoked):
  "changed" | "unavailable" | undefined {
  const exclusions = readExclusions(options), kept = readKeptFolders(options), presences = readPresences(options.root);
  if (!exclusions.ok || !kept.ok) return "unavailable";
  const input = { exclusions: exclusions.file, keptFolders: kept.folders, presences, revoked };
  return shareStoreStamp(options) === rawStamp && chosen.every(({ owner, sid, aliases, seenTool }) => sessionTool(owner, presences) === seenTool &&
    !hiddenFromPhone(sid, [owner], [...aliases, ...presencesOf(owner.id, presences).map(item => presenceCatalogueSid(item.sessionId))], input))
    ? undefined : "changed";
}

export async function shareEverySession(options: ShareAllOptions, sleep?: Sleep): Promise<ShareAllResult> {
  const outdated = outdatedAgent(options);
  if (outdated) return refused("agent-outdated", outdatedAgentMessage("on", outdated));
  const running = () => deadRunnerLock(options) ? null : readRunnerLockOwner(options);
  const open = () => readRemoteControlServingState(options.root).serving && !readRemoteControlKillFlag(options.root).kill;
  const agent = running();
  if (!agent) return refused("agent-not-running", "Remote is not running. Nothing was changed. Start it first: h2a remote up --confirm up");
  if (!open()) return refused("serving-disabled", "Remote is blocked. Nothing was changed. Run h2a remote down, then h2a remote up --confirm up.");
  const current = () => running()?.token === agent.token && open();
  try {
    // Taken first: any later write by another program changes it.
    const expectedStoreStamp = shareStoreStamp(options);
    const list = await readList(options, agent.startedAt, sleep);
    if ("ok" in list) return list;
    const { toShare, alreadyShared, leftOut } = list;
    const already = alreadyShared.length;
    if (toShare.length === 0) {
      return { ok: true, message: lines(already === 0 ? "No session can be shared. Nothing changed."
        : already === 1 ? "The only session is already shared. Nothing changed."
          : `All ${already} sessions are already shared. Nothing changed.`, omitted(leftOut)) };
    }
    const answer = await askShareListConsent({ alreadyShared: already, leftOut, rows: toShare.map(item => ({
      kind: item.kind, tool: item.tool ?? "unknown", label: item.label, reason: item.reason, detail: sessionDetail(item.owner, item.sid) })) });
    if (answer !== "accepted") return refused("terminal-gate", "h2a remote on: nothing was shared.");
    if (!current()) return refused("remote-stopped", STOPPED);
    const latest = await readInventory(options, sleep);
    if (!latest) return refused("native-inventory-unavailable", INCOMPLETE);
    const kept = readKeptFolders(options);
    if (!kept.ok) return kept;
    const same = await stillSame(toShare, latest, readPresences(options.root), kept.folders, options);
    const result = setShareOptIns({ ...options, requests: same.map(grant), expectedStoreStamp, current });
    if (!result.ok) {
      return refused(result.reason, result.reason === "share-list-changed" ? CHANGED : result.reason === "remote-stopped" ? STOPPED
        : result.reason === "agent-outdated" ? outdatedAgentMessage("on", outdatedAgent(options) ?? {}) : `Nothing was shared. ${result.message}`);
    }
    const skipped = toShare.filter(item => !same.includes(item)).map(item => item.label);
    const excluded = same.filter(item => result.excluded.includes(item.sid)).map(item => `${item.name} (excluded)`);
    const details = [skipped.length > 0 && `Skipped, changed while you were reading: ${skipped.join(", ")}`, omitted([...leftOut, ...excluded])];
    const count = result.shared.length;
    if (count === 0) return refused("sessions-changed", lines("Nothing was shared.", ...details));
    const conversations = result.shared.filter(entry => entry.historyRevision !== undefined).length;
    return { ok: true, message: lines(`Shared ${count} session${count === 1 ? "" : "s"}${
      conversations ? ` (${conversations} with their conversation)` : ""}.${already ? ` Already shared: ${already}.` : ""}`, ...details) };
  } catch (err) {
    return refused("share-allowlist-unavailable", `Nothing was shared. ${err instanceof Error ? err.message : String(err)}`);
  }
}
