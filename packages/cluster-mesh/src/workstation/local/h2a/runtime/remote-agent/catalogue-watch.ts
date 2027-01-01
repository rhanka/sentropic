/**
 * Watched catalogue projector and local open/share gate (LH-06).
 *
 * Joins asynchronous native terminal host inventory with local presence files
 * (excluding internal `*.h2a` MCP companion PTYs and mirrored presences),
 * applies the mirror allowlist + display scalar filter, enforces account-level
 * exclusions, bounds snapshots to <= 512 rows / <= 512 B/row / <= 256 KiB,
 * coalesces deltas in a fixed 250 ms window, polls every 2 s without overlap,
 * schedules exact 15 000 ms presence expiry timers between polls, and gates
 * `resolveOpen` and `withShareAllowed` for LH-08.
 */

// PORT-EDGE: inject (P8)
import { loadH2aRuntime } from "../../inject-ports.js";
import { filterCatalogueForWire } from "../../../../catalogue-privacy/index.js";
import type { H2ASession } from "../../session.js";
import { listPresenceWithDiagnostics } from "../local-files/presence.js";
import { classifyLaunchHost } from "./fleet-inventory.js";
import { CATALOGUE_MAX_ROWS, type CatalogueInstanceStatus, type CatalogueSessionRow } from "./types.js";
import {
  isCanonicalCatalogueSid,
  isInternalCompanionNativeId,
  nativeCatalogueSid,
  presenceCatalogueSid,
  projectJoinedCatalogueRow
} from "./catalogue.js";
import { wireInstanceId } from "./wire-ids.js";
import { planCatalogueUpdate, type CatalogueProjection } from "./catalogue-plan.js";
import {
  isSidExcluded,
  linkExclusionAlias,
  resolveExclusionsDir,
  readExclusions,
  writeCatalogueIdsIndex,
  type ShareAllowedResult
} from "./exclusions.js";
import { readRemoteControlServingState } from "./serving-state.js";
import { readShareAllowlist, UNCHECKED_SHARES, withShareGateDecision, type StoredShareOptInEntry } from "./share-allowlist.js";
import { sameOwner, verifyAutomaticShares } from "./resume-shares.js";
import { isConversationAllowed } from "./conversation-consent.js";
import type { ClaudeSession } from "../../../../conversation/claude-session.js";
import type { Binding, Cli } from "../../../../conversation/adapters/contract.js";
import { projectCapture } from "./capture-identity.js";
import { readLauncherCaptureEvidence } from "./capture-launcher.js";
import { cliHost, sameBinding } from "../../../../conversation/adapters/registry.js";
import { provenHere } from "../../../../conversation/adapters/qualified.js";
import { readLoops } from "../../../../conversation/pane-loops.js";
import { preparePane, readPane, sweepPane } from "../../../../conversation/pane-file.js";
import { LiveTextFiles } from "../../../../conversation/live-files.js";
import { PLACEMENT_MAX_ROWS, placeSessions, type SessionFacts } from "../../../../portfolio/placement.js";
import { SeatReader } from "../../../../portfolio/seats.js";
import { SessionFactsReader } from "../../../../portfolio/session-facts.js";
import { readPortfolioRecord } from "../../../../portfolio/store.js";
import { rowAbilities } from "./row-abilities.js";
import { FinishedRows } from "./finished-rows.js";
import { JobQueue } from "../../../../conversation/pane-jobs.js";
import { SummaryPublisher, type SummaryBindings, type SummarySink, type SummaryTarget } from "../../../../conversation/summary.js";
import { withHandoff, type CaptureSource, type Handoff } from "../../../../conversation/handoff.js";
import { readOpenOwner } from "../../../../shared/catalogue-open.js";
import { CatalogueContinuity, denyMissingOwner } from "../../../../shared/catalogue-continuity.js";
import { captureBindingProof, captureShareIdentity } from "./launch-share.js";

export const CATALOGUE_DEFAULT_POLL_INTERVAL_MS = 2_000 as const;
export const CATALOGUE_DEFAULT_COALESCE_WINDOW_MS = 250 as const;
export const CATALOGUE_DEFAULT_PRESENCE_FRESHNESS_MS = 15_000 as const;

function grantedCaptureTool(grant: StoredShareOptInEntry | undefined, generation?: string, incarnation?: string) {
  if (!grant || grant.hostGeneration !== generation || grant.incarnation !== incarnation) return;
  if (grant.captureConsent) return grant.captureConsent.tool;
  if (grant.claudeProof && grant.liveChatRevision === grant.shareRevision && grant.historyRevision === grant.shareRevision) {
    return "claude";
  }
}

/** What the last readings said of one shared session. It arranges a display and allows nothing. */
interface RowMemory {
  readonly identity: string;
  nativeId?: string;
  facts?: SessionFacts;
  allowed?: boolean;
  installed?: boolean;
  /** The conversation of the last proof, except for Claude, whose own record gives it. */
  conversationId?: string;
  plugin?: boolean;
}

export interface RemoteNativeSessionSnapshot {
  readonly id: string;
  readonly cliHost?: Cli | null;
  readonly generation: string;
  readonly incarnation: string;
  readonly pid?: number;
  readonly startedAt?: number;
  readonly status: "running" | "stopping" | "exited";
  readonly socketPath: string;
  readonly exit?: { readonly exitCode: number; readonly signal?: number } | null;
  readonly cols?: number;
  readonly rows?: number;
  readonly controlled?: boolean;
  readonly holderKind?: "none" | "human" | "automation" | "remote";
}

export interface RemoteNativeInventory {
  readonly complete: boolean;
  readonly sessions: readonly RemoteNativeSessionSnapshot[];
}

export type RemoteNativeInventoryReader = (options: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
}) => Promise<RemoteNativeInventory>;

export interface CatalogueTimerHandle {
  unref?: () => void;
}

export interface CatalogueClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): CatalogueTimerHandle;
  clearTimeout(handle: CatalogueTimerHandle): void;
}

export interface CatalogueAuditEvent {
  readonly kind: "catalogue-truncated";
  readonly truncatedRows: number;
  readonly at: number;
}

export type CatalogueUnavailableReason = "exit" | "excluded" | "catalogue-stale";

export interface CatalogueUnavailableEvent {
  readonly sid: string;
  readonly reason: CatalogueUnavailableReason;
  readonly generation?: string;
  readonly incarnation?: string;
  readonly exit?: { readonly exitCode: number; readonly signal?: number } | null;
}

export type CatalogueEmitMessage = CatalogueProjection;

export interface ResolvedOpenTarget {
  readonly pid?: number;
  readonly startedAt?: number;
  readonly cliHost?: Cli | null;
  readonly ok: true;
  readonly sid: string;
  readonly nativeId: string;
  readonly socketPath: string;
  readonly generation: string;
  readonly incarnation: string;
}

export interface RefusedOpenTarget {
  readonly ok: false;
  readonly sid: string;
  readonly reason: "unknown-session" | "excluded" | "not-operable" | "exclusion-state-unavailable" | "catalogue-stale";
}

export type ResolveOpenResult = ResolvedOpenTarget | RefusedOpenTarget;

export interface CatalogueProjectorOptions {
  readonly automatic?: { selected(): boolean; withheld(count: number, noNative?: true): void };
  readonly findConversation?: (pid: number, prior?: ClaudeSession) => Promise<ClaudeSession | null>;
  readonly root: string;
  readonly configDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly readNativeInventory?: RemoteNativeInventoryReader;
  readonly readPresences?: (root: string) => readonly H2ASession[];
  readonly clock?: CatalogueClock;
  readonly pollIntervalMs?: number;
  readonly coalesceWindowMs?: number;
  readonly presenceFreshnessMs?: number;
  readonly onAudit?: (event: CatalogueAuditEvent) => void;
  readonly ch?: number;
}

export interface CatalogueProjector {
  startWatch(emit: (message: CatalogueEmitMessage) => void, summary?: SummarySink, authorized?: () => Promise<boolean>): void;
  stopWatch(): void;
  catalogueStale?(): boolean;
  applyRevokedInstances(ids: Iterable<string>): void;
  setInstanceStatus(instanceId: string, status: CatalogueInstanceStatus): void;
  resolveOpen(sid: string): Promise<ResolveOpenResult>;
  withShareAllowed(
    sid: string,
    enqueue: () => void,
    frame?: { readonly shareRevision?: string }
  ): ShareAllowedResult;
  /** Check the current live grant at each synchronous read or enqueue. */
  withLiveChatAllowed(sid: string, shareRevision: string, enqueue: () => void, tool?: Cli | null): ShareAllowedResult;
  captureBindingAllowed?(sid: string, revision: string, binding: Binding): boolean;
  captureInstalled?(sid: string, revision: string, binding: Binding): Promise<boolean>;
  /** Check the still-open identity and the current on-disk consent revision. */
  conversationAllowed(sid: string, shareRevision: string, generation: string, incarnation: string, tool?: Cli | null,
    source?: CaptureSource | null): Promise<boolean>;
  conversationHandoff(sid: string, shareRevision: string, generation: string, incarnation: string,
    authorized: () => Promise<boolean>, tool?: Cli | null): Handoff;
  /** Reading comes back with an automatic start. Answering needs an agreement given since. */
  answersAllowed(shareRevision: string): boolean;
  onUnavailable(callback: (event: CatalogueUnavailableEvent) => void): () => void;
  getProjection(): CatalogueProjection | null;
  /** Sids whose share is currently admitted on disk; null when a store is unreadable. */
  currentShareSids?(): readonly string[] | null;
}

const DEFAULT_CLOCK: CatalogueClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimeout: (handle) => {
    clearTimeout(handle as NodeJS.Timeout);
  }
};

/**
 * Default native-inventory reader over the injected runtime loader
 * (P13/F2): the peer loads in host scope, never by name from here.
 */
export async function defaultListNativeInventoryForRemote(options: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
}): Promise<RemoteNativeInventory> {
  const runtime = (await loadH2aRuntime()) as {
    listNativeInventoryForRemote?: RemoteNativeInventoryReader;
  };
  if (typeof runtime.listNativeInventoryForRemote !== "function") {
    throw new Error("runtime native inventory reader is unavailable");
  }
  return runtime.listNativeInventoryForRemote(options);
}

function defaultReadPresences(root: string, now?: number): readonly H2ASession[] {
  return listPresenceWithDiagnostics(root, {
    includeExpired: true,
    sweep: false,
    ...(now !== undefined ? { now } : {})
  }).sessions;
}

interface EvaluatedPresence {
  readonly session: H2ASession;
  readonly beatMs: number;
  readonly validBeat: boolean;
  readonly fresh: boolean;
}

function evaluatePresence(
  session: H2ASession,
  now: number,
  freshnessMs: number
): EvaluatedPresence {
  const beatMs = Date.parse(session.heartbeatAt);
  const validBeat = Number.isFinite(beatMs) && beatMs <= now;
  const notClosed = session.state !== "closed" && session.state !== "expired";
  const fresh = validBeat && notClosed && now - beatMs < freshnessMs;
  return { session, beatMs, validBeat, fresh };
}

function compareEvaluatedPresence(a: EvaluatedPresence, b: EvaluatedPresence): number {
  if (a.fresh !== b.fresh) return a.fresh ? -1 : 1;
  if (a.validBeat !== b.validBeat) return a.validBeat ? -1 : 1;
  if (a.validBeat && b.validBeat && a.beatMs !== b.beatMs) {
    return b.beatMs - a.beatMs;
  }
  return a.session.sessionId < b.session.sessionId
    ? -1
    : a.session.sessionId > b.session.sessionId
      ? 1
      : 0;
}

interface PrivateTargetEntry {
  readonly missingRevision?: string;
  readonly instanceId?: string;
  readonly nativeId: string;
  readonly socketPath: string;
  readonly generation: string;
  readonly incarnation: string;
  readonly status: "running" | "stopping" | "exited";
  readonly ambiguous: boolean;
}

interface LiveNativeRecord {
  readonly generation: string;
  readonly incarnation: string;
  readonly socketPath: string;
  readonly status: "running" | "stopping";
}

export function createCatalogueProjector(
  options: CatalogueProjectorOptions
): CatalogueProjector {
  const root = options.root;
  const jobs = new JobQueue(root, options.env ?? process.env);
  const configDir = options.configDir;
  const env = options.env;
  const readNativeInventory = options.readNativeInventory ?? defaultListNativeInventoryForRemote;
  const clock = options.clock ?? DEFAULT_CLOCK;
  const continuity = new CatalogueContinuity(clock);
  const readPresences =
    options.readPresences ?? ((presenceRoot: string) => defaultReadPresences(presenceRoot, clock.now()));
  const pollIntervalMs = options.pollIntervalMs ?? CATALOGUE_DEFAULT_POLL_INTERVAL_MS;
  const coalesceWindowMs = options.coalesceWindowMs ?? CATALOGUE_DEFAULT_COALESCE_WINDOW_MS;
  const presenceFreshnessMs = options.presenceFreshnessMs ?? CATALOGUE_DEFAULT_PRESENCE_FRESHNESS_MS;
  const onAudit = options.onAudit;
  const ch = options.ch ?? 1;

  let watching = false;
  // Only a finished check replaces this answer. After a missed poll or a
  // restart, the age of the list keeps every effect closed. A share that
  // was confirmed waits behind it instead of being refused.
  let confirmed: ReadonlyMap<string, string> = new Map();
  // A new watch publishes no share before its own finished check.
  let checked = !options.automatic;
  let withheld: number | undefined;
  let noNative = false;
  function permitted(sid: string, revision?: string): boolean {
    return !options.automatic || (options.automatic.selected() && confirmed.has(sid) &&
      (revision === undefined || confirmed.get(sid) === revision));
  }
  // Shares that came back by themselves: those an automatic worker finds at its
  // start, then each one it moves. No phone answer rests on their agreement.
  const kept = options.automatic && readShareAllowlist({ configDir, env });
  const returned = new Set(kept?.ok ? kept.file.entries.map(entry => entry.shareRevision) : []);
  const finished = new FinishedRows();
  const bindings: SummaryBindings = new Map();
  const memories = new Map<string, RowMemory>();
  const sessionFacts = new SessionFactsReader(root, env ?? process.env);
  const seats = new SeatReader(root, env ?? process.env);
  const liveText = new LiveTextFiles(env ?? process.env);
  const answersAllowed = (shareRevision: string) => (!kept || kept.ok) && !returned.has(shareRevision);

  function memoryOf({ sessionId: sid, generation, incarnation, shareRevision }: CatalogueSessionRow): RowMemory {
    const identity = JSON.stringify([sid, generation, incarnation, shareRevision]);
    const current = memories.get(sid);
    if (current?.identity === identity) return current;
    const next: RowMemory = { identity };
    memories.delete(sid);
    memories.set(sid, next);
    if (memories.size > 2 * CATALOGUE_MAX_ROWS) memories.delete(memories.keys().next().value!);
    return next;
  }

  /** The owner's yes and the limit of the list decide for the names and the places. */
  function portfolioOf(rows: readonly CatalogueSessionRow[]) {
    if (rows.length > PLACEMENT_MAX_ROWS) return null;
    const record = readPortfolioRecord({ configDir, env });
    return record?.namesAllowedAt ? record : null;
  }

  /** The facts come from memory: a slow reading only delays the place of a row. */
  function readFacts(rows: readonly CatalogueSessionRow[], record: ReturnType<typeof portfolioOf>,
    natives: ReadonlyMap<string, readonly RemoteNativeSessionSnapshot[]>,
    toolOf: (row: CatalogueSessionRow) => string | undefined): void {
    if (!record) return;
    const live = rows.map(row => {
      const memory = memoryOf(row);
      const nativeId = finished.matches(row) ? undefined : privateIndex.get(row.sessionId)?.nativeId;
      if (nativeId) memory.nativeId = nativeId;
      const pid = nativeId ? natives.get(nativeId)?.[0]?.pid : undefined;
      return { memory, pid, session: { sid: row.sessionId, nativeId: memory.nativeId, pid, tool: toolOf(row),
        conversationId: memory.conversationId } };
    });
    const facts = sessionFacts.collect(record, live.map(item => item.session));
    for (const [index, { memory, pid }] of live.entries()) {
      const item = facts[index]!;
      if (pid !== undefined) memory.facts = item;
      else if (item.folder || item.repository || item.conversationId || item.parentSid)
        memory.facts = { ...memory.facts, ...item };
    }
  }

  function placeRows(rows: CatalogueSessionRow[], record: ReturnType<typeof portfolioOf>,
    grants: ReadonlyMap<string, StoredShareOptInEntry>, toolOf: (row: CatalogueSessionRow) => string | undefined,
    natives: ReadonlyMap<string, readonly RemoteNativeSessionSnapshot[]>): CatalogueSessionRow[] {
    if (rows.length > PLACEMENT_MAX_ROWS) {
      seats.clear();
      return rows;
    }
    const facts = rows.map(row => memoryOf(row).facts ?? { sid: row.sessionId });
    const seatRows = record ? rows.flatMap((row, index) => {
      const item = facts[index]!;
      const target = privateIndex.get(row.sessionId);
      if (!item.folder || !target || target.ambiguous || finished.matches(row) || row.instanceStatus === "revoked") return [];
      const native = natives.get(target.nativeId);
      if (native?.length !== 1 || native[0]?.status !== "running" || !native[0].pid) return [];
      if (item.repository?.linked) return [];
      return [{ sid: row.sessionId, nativeId: target.nativeId, pid: native[0].pid, identity: memoryOf(row).identity,
        folder: item.folder, repoFolder: item.repository?.root, labelled: Boolean(row.workspaceLabel) }];
    }) : [];
    if (!record) seats.clear();
    const placed = placeSessions(record, facts, record ? seats.collect(seatRows, facts.map(item => item.sid)) : undefined);
    // What the page can do names nothing, so it needs no yes.
    return rows.map(row => {
      const { allowed, installed, plugin } = memoryOf(row);
      const grant = grants.get(row.sessionId);
      const revision = grant?.shareRevision;
      const shared = revision !== undefined && revision === row.shareRevision;
      const agreed = shared && grant?.liveChatRevision === revision && grant?.historyRevision === revision
        ? grant?.captureConsent?.tool ?? "claude" : undefined;
      // A list that does not name the tool for a moment takes nothing from the agreement.
      const tool = cliHost(toolOf(row)) ?? agreed;
      const over = finished.matches(row) || row.instanceStatus === "revoked";
      const placement = placed.get(row.sessionId);
      const workspaceLabel = placement?.workspaceLabel ?? row.workspaceLabel ?? (placement?.repoId ? "Repository" : undefined);
      return { ...row, ...placement, ...(workspaceLabel === undefined ? {} : { workspaceLabel }), ...rowAbilities({
        shared, tool, running: over ? false : row.operable || undefined,
        agreed: agreed !== undefined && agreed === tool,
        proven: tool === "claude" ? allowed : allowed && installed,
        answers: shared && plugin === true && answersAllowed(revision) && liveText.answersEnabled()
      }) };
    });
  }
  void preparePane(env ?? process.env);
  let nextSweep = 0;
  let summaries: SummaryPublisher | undefined;
  let watchCycleId = 0;
  let emitFn: ((message: CatalogueEmitMessage) => void) | null = null;
  let activeAbort: AbortController | null = null;
  let pollTimer: CatalogueTimerHandle | null = null;
  let expiryTimer: CatalogueTimerHandle | null = null;
  let coalesceTimer: CatalogueTimerHandle | null = null;
  let pollInFlight = false;

  const revokedInstances = new Set<string>();
  // A presence can disappear on the very next poll. It must not turn a
  // revoked incarnation into an anonymous, eligible native session.
  const revokedSessions = new Map<string, PrivateTargetEntry>();
  const unavailableListeners = new Set<(event: CatalogueUnavailableEvent) => void>();

  let lastNativeInventory: RemoteNativeInventory = { complete: false, sessions: [] };
  const knownLiveNatives = new Map<string, LiveNativeRecord>();
  const notifiedExitIncarnations = new Set<string>();
  const exitedTombstones = new Map<string, { readonly generation: string; readonly incarnation: string }>();
  const knownExcludedSids = new Set<string>();
  const privateIndex = new Map<string, PrivateTargetEntry>();
  const knownNonNativeSids = new Set<string>();
  const sidAliases = new Map<string, readonly string[]>();

  let lastPublishedProjection: CatalogueProjection | null = null;
  let lastAuditedTruncatedRows = 0;
  let latestProjection: CatalogueProjection | null = null;
  // The rows as they were before the withdrawal filter: a later incomplete
  // reading still announces a withdrawal the filter already removed here.
  let preFilterProjection: CatalogueProjection | null = null;

  function emitUnavailable(event: CatalogueUnavailableEvent): void {
    for (const listener of [...unavailableListeners]) {
      listener(event);
    }
  }

  function emitExitOnce(
    nativeId: string,
    generation: string,
    incarnation: string,
    exit?: { readonly exitCode: number; readonly signal?: number } | null
  ): void {
    const key = `${nativeId}\0${generation}\0${incarnation}`;
    if (notifiedExitIncarnations.has(key)) return;
    notifiedExitIncarnations.add(key);
    if (notifiedExitIncarnations.size > 2 * CATALOGUE_MAX_ROWS) {
      notifiedExitIncarnations.delete(notifiedExitIncarnations.values().next().value!);
    }
    bindings.delete(nativeCatalogueSid(nativeId));
    finished.exit(nativeCatalogueSid(nativeId), generation, incarnation, clock.now());
    revokedSessions.delete(nativeCatalogueSid(nativeId));
    emitUnavailable({
      sid: nativeCatalogueSid(nativeId),
      reason: "exit",
      generation,
      incarnation,
      ...(exit !== undefined ? { exit } : {})
    });
  }

  function clearTimer(handle: CatalogueTimerHandle | null): null {
    if (handle !== null) clock.clearTimeout(handle);
    return null;
  }

  function emitTruncationAuditIfChanged(projection: CatalogueProjection, at: number): void {
    if (projection.truncatedRows !== lastAuditedTruncatedRows) {
      lastAuditedTruncatedRows = projection.truncatedRows;
      onAudit?.({ kind: "catalogue-truncated", truncatedRows: projection.truncatedRows, at });
    }
  }

  // A row leaves only while its exact grant is still admitted. Re-read at
  // publish time and again when a coalesced flush fires, so a withdrawal in
  // between cannot send the row. Unreadable stores admit nothing.
  function dropWithdrawnRows(projection: CatalogueProjection): CatalogueProjection {
    const shares = readShareAllowlist({ configDir, env });
    if (!shares.ok) {
      return projection.rows.length === 0 ? projection : { rows: [], truncatedRows: 0 };
    }
    const grants = new Map(shares.file.entries.map(entry => [entry.sid, entry]));
    const kept = projection.rows.filter(row => {
      const grant = grants.get(row.sessionId);
      if (!grant) return false;
      if (row.shareRevision !== undefined && grant.shareRevision !== row.shareRevision) return false;
      if (row.generation !== undefined && grant.hostGeneration !== row.generation) return false;
      if (row.incarnation !== undefined && grant.incarnation !== row.incarnation) return false;
      return true;
    });
    if (kept.length === projection.rows.length) return projection;
    // A capped list shortened here no longer fills the cap: report it
    // complete rather than truncated until the next poll refills it.
    return { rows: kept, truncatedRows: 0 };
  }

  function currentShareSids(): readonly string[] | null {
    const shares = readShareAllowlist({ configDir, env });
    return shares.ok ? shares.file.entries.map(entry => entry.sid) : null;
  }

  function flushCoalesced(cycleId: number): void {
    coalesceTimer = null;
    if (!watching || cycleId !== watchCycleId || !emitFn || !latestProjection || !lastPublishedProjection) {
      return;
    }
    latestProjection = dropWithdrawnRows(latestProjection);
    const plan = planCatalogueUpdate(lastPublishedProjection, latestProjection);
    if (plan.kind === "none") return;
    const at = clock.now();
    lastPublishedProjection = latestProjection;
    emitTruncationAuditIfChanged(latestProjection, at);
    emitFn(latestProjection);
  }

  function publishOrSchedule(projection: CatalogueProjection, at: number, cycleId: number, complete = false): void {
    if (!watching || cycleId !== watchCycleId || !emitFn) return;
    preFilterProjection = projection;
    const filtered = dropWithdrawnRows(projection);
    continuity.update(filtered.rows, complete, at, () => {
      if (lastNativeInventory.complete) lastNativeInventory = { complete: false, sessions: [] };
      reprojectFromPresences(cycleId);
    });
    for (const sid of continuity.expiredSessions(latestProjection?.rows ?? [], filtered.rows)) {
      emitUnavailable({ sid, reason: "catalogue-stale" });
    }
    latestProjection = filtered;

    if (lastPublishedProjection === null) {
      lastPublishedProjection = filtered;
      emitTruncationAuditIfChanged(filtered, at);
      emitFn(filtered);
      return;
    }

    const plan = planCatalogueUpdate(lastPublishedProjection, filtered);
    if (plan.kind !== "none" && coalesceTimer === null) {
      const armedCycle = cycleId;
      coalesceTimer = clock.setTimeout(() => flushCoalesced(armedCycle), coalesceWindowMs);
    }
  }

  function scheduleNextExpiryTimer(
    evaluatedPresences: readonly EvaluatedPresence[],
    now: number,
    cycleId: number
  ): void {
    expiryTimer = clearTimer(expiryTimer);
    if (!watching || cycleId !== watchCycleId) return;
    let soonestDelayMs: number | null = null;
    for (const ev of evaluatedPresences) {
      if (!ev.fresh) continue;
      const delayMs = ev.beatMs + presenceFreshnessMs - now;
      if (delayMs >= 0 && (soonestDelayMs === null || delayMs < soonestDelayMs)) {
        soonestDelayMs = delayMs;
      }
    }
    if (soonestDelayMs === null) return;
    expiryTimer = clock.setTimeout(() => {
      expiryTimer = null;
      if (!watching || cycleId !== watchCycleId) return;
      reprojectFromPresences(cycleId);
    }, soonestDelayMs);
  }

  function evaluateAndProject(
    inventory: RemoteNativeInventory,
    rawPresences: readonly H2ASession[],
    now: number,
    cycleId: number,
    isNativePoll: boolean,
    conclusive = true
  ): void {
    if (!watching || cycleId !== watchCycleId) return;
    // Without a finished share check, a complete inventory renews nothing.
    const renewed = isNativePoll && inventory.complete && conclusive;

    // 1. Filter out internal MCP companion PTYs (`*.h2a`) before join/sid/index/count.
    const nativesById = new Map<string, RemoteNativeSessionSnapshot[]>();
    for (const session of inventory.sessions) {
      if (isInternalCompanionNativeId(session.id)) continue;
      const list = nativesById.get(session.id);
      if (list) list.push(session);
      else nativesById.set(session.id, [session]);
    }

    // 2. Filter out imported/mirrored presences and presences naming `*.h2a` companions.
    const evaluatedAll: EvaluatedPresence[] = [];
    const presencesByNativeId = new Map<string, EvaluatedPresence[]>();
    const nonNativePresences: EvaluatedPresence[] = [];

    for (const p of rawPresences) {
      if (p.mirroredAt !== undefined) continue;
      const targetNative = p.launchContext?.nativePty?.session;
      if (targetNative && isInternalCompanionNativeId(targetNative)) continue;
      const ev = evaluatePresence(p, now, presenceFreshnessMs);
      evaluatedAll.push(ev);
      if (targetNative) {
        const list = presencesByNativeId.get(targetNative);
        if (list) list.push(ev);
        else presencesByNativeId.set(targetNative, [ev]);
      } else {
        nonNativePresences.push(ev);
      }
    }

    // Pick single winning presence per nativeId.
    const winnerByNativeId = new Map<string, EvaluatedPresence>();
    for (const [nativeId, list] of presencesByNativeId.entries()) {
      list.sort(compareEvaluatedPresence);
      winnerByNativeId.set(nativeId, list[0]!);
    }

    // 3. Read exclusions; promote p- exclusion to carry n- alias before rendering operable.
    let exclRes = readExclusions({ configDir, env });
    if (exclRes.ok) {
      for (const [nativeId, winner] of winnerByNativeId.entries()) {
        if (!exclRes.ok) break;
        const nSid = nativeCatalogueSid(nativeId);
        const pSid = presenceCatalogueSid(winner.session.sessionId);
        if (isSidExcluded(exclRes.file, pSid) && !isSidExcluded(exclRes.file, nSid)) {
          exclRes = linkExclusionAlias(pSid, nSid, {
            configDir,
            env,
            now: () => clock.now()
          });
        }
      }
    }

    // 4. Native lifecycle tracking & exit notifications (only during real native polls).
    if (isNativePoll) {
      // Each responding socket lists all its sessions, even when a different socket failed.
      const responded = new Set(inventory.sessions.map(session => session.socketPath));
      for (const [nativeId, prev] of [...knownLiveNatives.entries()]) {
        const matches = nativesById.get(nativeId) ?? [];
        if (matches.length === 1) {
          const cur = matches[0]!;
          if (cur.status === "exited") {
            emitExitOnce(nativeId, prev.generation, prev.incarnation, cur.exit);
            exitedTombstones.set(nativeId, {
              generation: cur.generation,
              incarnation: cur.incarnation
            });
            knownLiveNatives.delete(nativeId);
          } else if (
            cur.generation !== prev.generation ||
            cur.incarnation !== prev.incarnation
          ) {
            emitExitOnce(nativeId, prev.generation, prev.incarnation);
            exitedTombstones.delete(nativeId);
            knownLiveNatives.set(nativeId, {
              generation: cur.generation,
              incarnation: cur.incarnation,
              socketPath: cur.socketPath,
              status: cur.status
            });
          } else {
            knownLiveNatives.set(nativeId, {
              generation: cur.generation,
              incarnation: cur.incarnation,
              socketPath: cur.socketPath,
              status: cur.status
            });
          }
        } else if (matches.length === 0) {
          if (inventory.complete || responded.has(prev.socketPath)) {
            emitExitOnce(nativeId, prev.generation, prev.incarnation);
            exitedTombstones.set(nativeId, {
              generation: prev.generation,
              incarnation: prev.incarnation
            });
            knownLiveNatives.delete(nativeId);
          }
          // Silence from the owning socket alone never proves an exit.
        }
      }

      for (const [nativeId, matches] of nativesById.entries()) {
        if (knownLiveNatives.has(nativeId)) continue;
        if (matches.length === 1) {
          const cur = matches[0]!;
          if (cur.status === "running" || cur.status === "stopping") {
            const tomb = exitedTombstones.get(nativeId);
            if (!tomb || tomb.generation !== cur.generation || tomb.incarnation !== cur.incarnation) {
              exitedTombstones.delete(nativeId);
              knownLiveNatives.set(nativeId, {
                generation: cur.generation,
                incarnation: cur.incarnation,
                socketPath: cur.socketPath,
                status: cur.status
              });
            }
          } else if (cur.status === "exited") {
            exitedTombstones.set(nativeId, {
              generation: cur.generation,
              incarnation: cur.incarnation
            });
          }
        }
      }
    }

    // 5. Build projected rows and refresh private index.
    continuity.prepareIndex(privateIndex, knownLiveNatives, inventory.complete);
    knownNonNativeSids.clear();
    sidAliases.clear();
    let shareRes = readShareAllowlist({ configDir, env });
    if (shareRes.ok) for (const { sid, priorSids } of shareRes.file.entries) {
      if (priorSids) sidAliases.set(sid, priorSids);
    }

    const stale = !renewed && continuity.stale();
    const rows: CatalogueSessionRow[] = [];
    const admissibleSids: string[] = [];
    const candidateNativeIds = new Set<string>([
      ...knownLiveNatives.keys(),
      ...nativesById.keys(),
      ...winnerByNativeId.keys()
    ]);

    const wasInitialPoll = lastPublishedProjection === null;

    for (const nativeId of candidateNativeIds) {
      if (isInternalCompanionNativeId(nativeId)) continue;
      const matches = nativesById.get(nativeId) ?? [];
      const winner = winnerByNativeId.get(nativeId);
      const liveRec = knownLiveNatives.get(nativeId);
      const nSid = nativeCatalogueSid(nativeId);
      const pSid = winner ? presenceCatalogueSid(winner.session.sessionId) : undefined;
      const formerIds = sidAliases.get(nSid) ?? [];
      const aliases = pSid ? [pSid, ...formerIds] : formerIds;
      if (pSid) sidAliases.set(nSid, aliases);

      // Suppressed exited PTY: residual presence never resurrects it.
      if (exitedTombstones.has(nativeId) && !liveRec) {
        continue;
      }

      const excluded = exclRes.ok
        ? isSidExcluded(exclRes.file, nSid, aliases)
        : false;
      const rawInstanceId = winner?.session.instance;
      const instanceWireId = rawInstanceId ? wireInstanceId(rawInstanceId) : undefined;
      const instanceStatus: CatalogueInstanceStatus | undefined =
        instanceWireId !== undefined
          ? (revokedInstances.has(instanceWireId) ? "revoked" : "live")
          : undefined;

      if (matches.length > 1) {
        // Ambiguous owner across multiple sockets: visible, NOT operable.
        privateIndex.set(nSid, {
          nativeId,
          socketPath: "",
          generation: "",
          incarnation: "",
          status: "running",
          ambiguous: true
        });
        admissibleSids.push(nSid);
        rows.push(
          projectJoinedCatalogueRow({
            sessionId: nSid,
            hostKind: "native",
            operable: false,
            excluded,
            state: winner && winner.fresh ? winner.session.state : "running",
            presence: winner?.session,
            presenceFresh: winner?.fresh ?? false,
            instanceStatus
          })
        );
      } else if (matches.length === 1 && (matches[0]!.status === "running" || matches[0]!.status === "stopping")) {
        const cur = matches[0]!;
        privateIndex.set(nSid, {
          nativeId,
          socketPath: cur.socketPath,
          instanceId: instanceWireId ?? (isNativePoll ? undefined : continuity.instanceId(nSid)),
          generation: cur.generation,
          incarnation: cur.incarnation,
          status: cur.status,
          ambiguous: false
        });
        if (instanceStatus === "revoked") revokedSessions.set(nSid, privateIndex.get(nSid)!);
        admissibleSids.push(nSid);
        const operable = !stale && cur.status === "running" && exclRes.ok && !isRevoked(nSid, cur);
        const state =
          stale ? "unknown" :
          cur.status === "stopping"
            ? "stopping"
            : winner && winner.fresh
              ? winner.session.state
              : "running";
        rows.push(
          projectJoinedCatalogueRow({
            sessionId: nSid,
            hostKind: "native",
            operable,
            excluded,
            state,
            presence: winner?.session,
            presenceFresh: winner?.fresh ?? false,
            instanceStatus,
            socketPath: cur.socketPath,
            generation: cur.generation,
            incarnation: cur.incarnation
          })
        );
      } else if (matches.length === 0 && liveRec) {
        // Only a previously visible share can survive a missed read.
        const prior = latestProjection?.rows.find(row => row.sessionId === nSid);
        if (!prior?.shareRevision) continue;
        const instance = continuity.instanceId(nSid);
        const confirmed = continuity.keeps(nSid, liveRec, prior.shareRevision);
        const operable = confirmed && liveRec.status === "running" && exclRes.ok && !isRevoked(nSid, liveRec) &&
          instanceStatus !== "revoked" && (!instance || !revokedInstances.has(instance));
        privateIndex.set(nSid, {
          missingRevision: prior.shareRevision,
          instanceId: instance ?? instanceWireId,
          nativeId,
          socketPath: liveRec.socketPath,
          generation: liveRec.generation,
          incarnation: liveRec.incarnation,
          status: liveRec.status,
          ambiguous: false
        });
        admissibleSids.push(nSid);
        rows.push(
          projectJoinedCatalogueRow({
            sessionId: nSid,
            hostKind: "native",
            operable,
            excluded,
            state: !confirmed ? "unknown" : winner && winner.fresh ? winner.session.state : liveRec.status,
            presence: winner?.session,
            presenceFresh: winner?.fresh ?? false,
            instanceStatus,
            socketPath: liveRec.socketPath,
            generation: liveRec.generation,
            incarnation: liveRec.incarnation
          })
        );
      } else if (matches.length === 0 && !liveRec && winner && winner.fresh) {
        // Presence naming a native target before host discovery: uses `n-` sid, inoperable.
        knownNonNativeSids.add(nSid);
        admissibleSids.push(nSid);
        rows.push(
          projectJoinedCatalogueRow({
            sessionId: nSid,
            hostKind: "native",
            operable: false,
            excluded,
            state: winner.session.state,
            presence: winner.session,
            presenceFresh: true,
            instanceStatus
          })
        );
      } else {
        continue;
      }

      if (excluded) {
        if (!knownExcludedSids.has(nSid)) {
          knownExcludedSids.add(nSid);
          if (!wasInitialPoll || cycleId > 1) {
            const target = privateIndex.get(nSid);
            emitUnavailable({
              sid: nSid,
              reason: "excluded",
              ...(target && target.generation ? { generation: target.generation } : {}),
              ...(target && target.incarnation ? { incarnation: target.incarnation } : {})
            });
          }
        }
      } else {
        knownExcludedSids.delete(nSid);
      }
    }

    for (const ev of nonNativePresences) {
      if (!ev.fresh) continue;
      const pSid = presenceCatalogueSid(ev.session.sessionId);
      knownNonNativeSids.add(pSid);
      admissibleSids.push(pSid);
      const hostKind = classifyLaunchHost(ev.session.launchContext);
      const excluded = exclRes.ok ? isSidExcluded(exclRes.file, pSid) : false;
      const instanceStatus: CatalogueInstanceStatus =
        ev.session.instance && revokedInstances.has(wireInstanceId(ev.session.instance))
          ? "revoked"
          : "live";
      rows.push(
        projectJoinedCatalogueRow({
          sessionId: pSid,
          hostKind,
          operable: false,
          excluded,
          state: ev.session.state,
          presence: ev.session,
          presenceFresh: true,
          instanceStatus
        })
      );
    }

    // 6. Persist admissible sid index on complete native inventory.
    if (isNativePoll && inventory.complete) {
      try {
        writeCatalogueIdsIndex(admissibleSids, { configDir, env });
      } catch {
        // Non-fatal: catalogue publication still continues.
      }
      // A withdrawal can commit while the index waits for the same lock.
      if (exclRes.ok) exclRes = readExclusions({ configDir, env });
      shareRes = readShareAllowlist({ configDir, env });
    }

    // 7. V9 private-by-default projection via @sentropic/cluster-mesh/workstation/catalogue-privacy.
    const nowIso = new Date(now).toISOString();
    if (shareRes.ok && !inventory.complete) {
      const shared = new Set(shareRes.file.entries.map(entry => entry.sid));
      for (const { sessionId: sid, shareRevision } of preFilterProjection?.rows ?? []) {
        if (shareRevision && privateIndex.has(sid) && !knownExcludedSids.has(sid) && !shared.has(sid)) {
          emitUnavailable({ sid, reason: "excluded" });
        }
      }
    }
    const serving = readRemoteControlServingState(root);
    rows.push(...finished.candidates(now, (sid, row) => {
      if (row.instanceId && revokedInstances.has(row.instanceId)) return true;
      const owner = privateIndex.get(sid);
      if (owner && !owner.ambiguous && !owner.missingRevision) return true;
      if (shareRes.ok) {
        const grant = shareRes.file.entries.find(entry => entry.sid === sid);
        if (!grant || grant.shareRevision !== row.shareRevision || grant.hostGeneration !== row.generation ||
            grant.incarnation !== row.incarnation) return true;
      }
      if (exclRes.ok && isSidExcluded(exclRes.file, sid, [...finished.aliases(sid), ...(sidAliases.get(sid) ?? [])])) return true;
      return !shareRes.ok || !serving.serving || !exclRes.ok || owner || rows.some(candidate => candidate.sessionId === sid)
        ? "hide" : false;
    }));
    const grantsBySid = new Map(shareRes.ok ? shareRes.file.entries.map(entry => [entry.sid, entry]) : []);
    const toolForRow = (row: CatalogueSessionRow) => {
      const target = privateIndex.get(row.sessionId);
      const owners = target && nativesById.get(target.nativeId);
      const native = owners?.length === 1 ? owners[0]?.cliHost : undefined;
      if (native != null) return cliHost(native) ?? undefined;
      return row.host ?? grantedCaptureTool(grantsBySid.get(row.sessionId), row.generation, row.incarnation);
    };
    const privacy = filterCatalogueForWire({
      candidates: rows.map((row) => ({
        sid: row.sessionId,
        hostGeneration: row.generation ?? "",
        incarnation: row.incarnation ?? "",
        name: row.name ?? "",
        workspaceLabel: row.workspaceLabel ?? "",
        cliHost: toolForRow(row) ?? "",
        workStatus: row.workStatus ?? "unknown",
        terminalHost: row.hostKind,
        startedAt: row.startedAt ?? nowIso,
        ...(row.instanceId !== undefined ? { instanceId: row.instanceId } : {}),
        ...(row.instanceStatus !== undefined ? { instanceStatus: row.instanceStatus } : {}),
        ...(row.heartbeatAt !== undefined ? { lastHeartbeat: row.heartbeatAt } : {}),
        operable: row.operable,
        ...(row.workspaceId !== undefined ? { workspaceId: row.workspaceId } : {})
      })),
      allowlist: checked && shareRes.ok && exclRes.ok ? shareRes.file.entries.filter(grant =>
        permitted(grant.sid, grant.shareRevision) && !isSidExcluded(exclRes.file, grant.sid, grant.priorSids)) : [],
      exclusions: rows.filter((r) => r.excluded === true).map((r) => ({ sid: r.sessionId, excludedAt: nowIso })),
      servingState: {
        mode: serving.serving ? "serving" : "stopped",
        updatedAt: nowIso,
        ...(serving.reason !== undefined ? { reason: serving.reason } : {})
      }
    });
    const allowedBySid = new Map(privacy.wireRows.map((w) => [w.sid, w]));
    const visibleRows = rows.flatMap((row) => {
      const wire = allowedBySid.get(row.sessionId);
      const held = privateIndex.get(row.sessionId)?.missingRevision;
      if (!wire || (held && held !== wire.shareRevision)) return [];
      return [{
        ...row,
        ...(toolForRow(row) !== undefined ? { host: toolForRow(row) } : {}),
        ...(row.name !== undefined ? { name: wire.name } : {}),
        ...(row.workspaceLabel !== undefined ? { workspaceLabel: wire.workspaceLabel } : {}),
        ...(wire.shareRevision !== undefined ? { shareRevision: wire.shareRevision } : {}),
        ...(wire.workspaceId !== undefined ? { workspaceId: wire.workspaceId } : {})
      }];
    });
    const record = portfolioOf(visibleRows);
    if (isNativePoll) readFacts(visibleRows, record, nativesById, toolForRow);
    const projection = finished.bound(placeRows(visibleRows, record, grantsBySid, toolForRow, nativesById));
    if (options.automatic && shareRes.ok) {
      const visible = new Set(projection.rows.filter(row => row.operable && row.shareRevision).map(row => row.sessionId));
      const count = shareRes.file.entries.filter(entry => !visible.has(entry.sid)).length;
      const absent = count > 0 && inventory.complete &&
        !inventory.sessions.some(row => row.status === "running" && !isInternalCompanionNativeId(row.id));
      if (count !== withheld || noNative !== absent) {
        if (absent) options.automatic.withheld(count, true);
        else options.automatic.withheld(count);
        withheld = count;
        noNative = absent;
      }
    }
    // Without the fields: they are placed again at each reading, and go with the owner's yes.
    finished.observe(visibleRows, sidAliases);
    publishOrSchedule(projection, now, cycleId, renewed);
    if (summaries && isNativePoll) {
      if (now >= nextSweep) {
        nextSweep = Infinity;
        void sweepPane(env ?? process.env).catch(() => {}).finally(() => { nextSweep = clock.now() + 60000; });
      }
      const publisher = summaries;
      const loops = readLoops(root, env ?? process.env, now);
      void publisher.refresh(projection.rows.flatMap<SummaryTarget>(row => {
        const { sessionId: sid, shareRevision, generation, incarnation } = row;
        if (shareRevision && generation && incarnation && finished.matches(row)) {
          const visible = () => watching && cycleId === watchCycleId && !continuity.stale() && finished.matches(row) &&
            !(row.instanceId && revokedInstances.has(row.instanceId)) &&
            !!latestProjection?.rows.some(item => finished.matches(item) && item.sessionId === sid) &&
            !!lastPublishedProjection?.rows.some(item => item.sessionId === sid && !item.operable &&
              item.workStatus === "done" && finished.matches(item));
          const allowed = async (source?: CaptureSource | null) => visible() && await isConversationAllowed({
            root, sid, shareRevision, configDir, env, aliases: finished.aliases(sid),
            hostGeneration: generation, incarnation, finishedSummary: true, source
          }) && visible();
          const handoff: Handoff = (dispatch, source) => withHandoff(resolveExclusionsDir({ configDir, env }), root, async valid => {
            const current = () => visible() && valid();
            if (await publisher.authorized() && await allowed(source) && current()) dispatch(current);
          });
          return [{ sid, pid: 0, shareRevision, finished: true, allowed, handoff,
            identity: captureShareIdentity({ sid, generation, incarnation }, shareRevision) }];
        }
        const target = privateIndex.get(sid);
        if (target?.missingRevision || !row.operable || !shareRevision || !generation || !incarnation ||
            !target || target.ambiguous || row.instanceStatus === "revoked") return [];
        const pid = nativesById.get(target.nativeId)?.[0]?.pid;
        if (!pid || pid < 2) return [];
        const visible = () => watching && cycleId === watchCycleId && !privateIndex.get(sid)?.missingRevision &&
          latestProjection?.rows.some(item =>
          item.sessionId === sid && item.shareRevision === shareRevision && item.operable &&
          item.instanceStatus !== "revoked") === true;
        const tool = captureTool(sid);
        const memory = memoryOf(row);
        return [{ sid, pid, shareRevision, visible, cliHost: tool,
          bindingAllowed: binding => captureBindingAllowed(sid, shareRevision, binding),
          captureInstalled: async binding => {
            const installed = memory.installed = await captureInstalled(sid, shareRevision, binding);
            memory.conversationId = installed ? binding.nativeId : undefined;
            return installed;
          },
          identity: captureShareIdentity({ sid, generation, incarnation }, shareRevision),
          env: env ?? process.env,
          sampledAt: now,
          jobs: async () => {
            const owners = presencesByNativeId.get(target.nativeId)?.filter(item => item.fresh);
            const owner = owners?.length === 1 && owners[0]?.session.instance;
            if (!owner || !inventory.complete || !visible()) return;
            return (await jobs.snapshot(nativesById))?.(target.nativeId, owner);
          },
          waiting: async counter => {
            const owners = presencesByNativeId.get(target.nativeId)?.filter(item => item.fresh);
            const owner = owners?.length === 1 && owners[0]?.session.instance;
            return counter.sample(root, owner || undefined);
          },
          loop: () => loops(winnerByNativeId.get(target.nativeId)?.session.instance),
          native: { id: target.nativeId, startedAt: nativesById.get(target.nativeId)?.[0]?.startedAt },
          allowed: async source => {
            const allowed = visible() && await conversationAllowed(sid, shareRevision, generation, incarnation, tool, source);
            if (!visible()) return false;
            memory.allowed = allowed;
            // Another conversation in the terminal fails here, before the check above.
            if (!allowed) memory.conversationId = undefined;
            if (allowed && source && !("cli" in source)) {
              void readPane(env ?? process.env, source.sessionId, source.pid, source.procStart)
                .then(facts => { memory.plugin = facts !== undefined; });
            }
            return allowed;
          },
          handoff: conversationHandoff(sid, shareRevision, generation, incarnation,
            async () => visible() && await publisher.authorized() && visible(), tool) }];
      }));
    }

    // 8. Schedule exact expiry timer for the soonest fresh heartbeat.
    scheduleNextExpiryTimer(evaluatedAll, now, cycleId);
  }

  function reprojectFromPresences(cycleId: number): void {
    if (!watching || cycleId !== watchCycleId) return;
    let presences: readonly H2ASession[] = [];
    try {
      presences = readPresences(root);
    } catch {
      presences = [];
    }
    evaluateAndProject(lastNativeInventory, presences, clock.now(), cycleId, false);
  }

  function scheduleNextPoll(cycleId: number): void {
    pollTimer = clearTimer(pollTimer);
    if (!watching || cycleId !== watchCycleId) return;
    pollTimer = clock.setTimeout(() => {
      pollTimer = null;
      void runPollCycle(cycleId);
    }, pollIntervalMs);
  }

  async function runPollCycle(cycleId: number): Promise<void> {
    if (!watching || cycleId !== watchCycleId || pollInFlight) return;
    pollInFlight = true;
    const signal = activeAbort?.signal;
    try {
      const inventory = await readNativeInventory({ env, signal });
      if (!watching || cycleId !== watchCycleId || signal?.aborted) return;
      lastNativeInventory = inventory;
      let presences: readonly H2ASession[] = [];
      try {
        presences = readPresences(root);
      } catch {
        presences = [];
      }
      let conclusive = true;
      const previous = confirmed;
      if (options.automatic) {
        const current = () => watching && cycleId === watchCycleId && !signal?.aborted && options.automatic!.selected();
        const related = (id: string) => presences.filter(p => !p.mirroredAt && p.launchContext?.nativePty?.session === id);
        const verified = await verifyAutomaticShares(inventory, {
          configDir, env: env ?? process.env, current, signal, returned, find: options.findConversation, read: readNativeInventory,
          aliases: id => related(id).map(p => presenceCatalogueSid(p.sessionId)),
          revoked: owner => isRevoked(nativeCatalogueSid(owner.id), owner) ||
            related(owner.id).some(p => p.instance && revokedInstances.has(wireInstanceId(p.instance)))
        });
        if (!watching || cycleId !== watchCycleId || signal?.aborted) return;
        conclusive = verified !== UNCHECKED_SHARES;
        if (conclusive) {
          confirmed = verified;
          checked = true;
        }
      }
      evaluateAndProject(inventory, presences, clock.now(), cycleId, true, conclusive);
      if (options.automatic && conclusive) {
        // A quiet or credit-paused terminal cannot rely on the next output gate.
        for (const sid of previous.keys()) {
          if (privateIndex.has(sid) && !confirmed.has(sid) && !knownExcludedSids.has(sid)) {
            emitUnavailable({ sid, reason: "excluded" });
          }
        }
      }
    } catch {
      if (!watching || cycleId !== watchCycleId || signal?.aborted) return;
      // Failed inventory read is treated as incomplete (never proves death).
      lastNativeInventory = { complete: false, sessions: [] };
      let presences: readonly H2ASession[] = [];
      try {
        presences = readPresences(root);
      } catch {
        presences = [];
      }
      evaluateAndProject(lastNativeInventory, presences, clock.now(), cycleId, true);
    } finally {
      pollInFlight = false;
      if (watching && cycleId === watchCycleId) {
        scheduleNextPoll(cycleId);
      }
    }
  }

  function startWatch(emit: (message: CatalogueEmitMessage) => void, summary?: SummarySink, authorized?: () => Promise<boolean>): void {
    if (watching) return;
    if (summary && authorized) summaries = new SummaryPublisher(options.findConversation,
      summary, authorized, finished.cache, bindings);
    watching = true;
    continuity.start();
    watchCycleId += 1;
    const cycleId = watchCycleId;
    emitFn = emit;
    activeAbort = new AbortController();
    lastPublishedProjection = null;
    latestProjection = null;
    preFilterProjection = null;
    lastAuditedTruncatedRows = 0;
    pollInFlight = false;
    void runPollCycle(cycleId);
  }

  function stopWatch(): void {
    seats.clear();
    checked = !options.automatic;
    withheld = undefined;
    noNative = false;
    continuity.stop();
    summaries?.stop();
    summaries = undefined;
    watchCycleId += 1;
    watching = false;
    emitFn = null;
    pollTimer = clearTimer(pollTimer);
    expiryTimer = clearTimer(expiryTimer);
    coalesceTimer = clearTimer(coalesceTimer);
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    pollInFlight = false;
    lastPublishedProjection = null;
    latestProjection = null;
    preFilterProjection = null;
    lastAuditedTruncatedRows = 0;
  }

  function applyRevokedInstances(ids: Iterable<string>): void {
    revokedInstances.clear();
    for (const id of ids) {
      if (typeof id === "string" && id.length > 0) revokedInstances.add(id);
    }
    rememberRevokedSessions();
    if (watching && latestProjection) {
      reprojectFromPresences(watchCycleId);
    }
  }

  function setInstanceStatus(instanceId: string, status: CatalogueInstanceStatus): void {
    if (status === "revoked") revokedInstances.add(instanceId);
    else revokedInstances.delete(instanceId);
    rememberRevokedSessions();

    if (!watching || !latestProjection) return;
    if (status === "revoked") return reprojectFromPresences(watchCycleId);
    const updatedRows = latestProjection.rows.map((row) =>
      row.instanceId === instanceId && row.instanceStatus !== status
        ? { ...row, instanceStatus: status }
        : row
    );
    const projection: CatalogueProjection = {
      rows: updatedRows,
      truncatedRows: latestProjection.truncatedRows
    };
    publishOrSchedule(projection, clock.now(), watchCycleId);
  }

  async function resolveOpen(sid: string): Promise<ResolveOpenResult> {
    if (!watching || !permitted(sid)) return { ok: false, sid, reason: "not-operable" };
    if (!isCanonicalCatalogueSid(sid)) {
      return { ok: false, sid, reason: "unknown-session" };
    }

    const target = privateIndex.get(sid);
    const isKnownNonNative = knownNonNativeSids.has(sid);

    if (!target && !isKnownNonNative) {
      return { ok: false, sid, reason: "unknown-session" };
    }
    if (target && isInternalCompanionNativeId(target.nativeId)) {
      return { ok: false, sid, reason: "unknown-session" };
    }

    // Check exclusions BEFORE touching any native socket.
    const aliases = sidAliases.get(sid) ?? [];
    const preExcl = readExclusions({ configDir, env });
    if (!preExcl.ok) {
      return { ok: false, sid, reason: "exclusion-state-unavailable" };
    }
    if (isSidExcluded(preExcl.file, sid, aliases)) {
      return { ok: false, sid, reason: "excluded" };
    }

    if (!target || target.ambiguous || target.status !== "running" || isRevoked(sid, target)) {
      return { ok: false, sid, reason: "not-operable" };
    }

    if (continuity.stale()) return { ok: false, sid, reason: "catalogue-stale" };
    const cycle = watchCycleId;
    const owner = await readOpenOwner(readNativeInventory, target, clock, env, activeAbort?.signal);
    const current = privateIndex.get(sid);
    if (cycle === watchCycleId && continuity.stale()) return { ok: false, sid, reason: "catalogue-stale" };
    if (!owner || !permitted(sid) || cycle !== watchCycleId || !current || current.ambiguous || current.status !== "running" ||
        isRevoked(sid, current) || current.generation !== owner.generation || current.incarnation !== owner.incarnation) {
      return { ok: false, sid, reason: "not-operable" };
    }

    // Re-read exclusions before returning the private target.
    const postExcl = readExclusions({ configDir, env });
    if (!postExcl.ok) {
      return { ok: false, sid, reason: "exclusion-state-unavailable" };
    }
    if (isSidExcluded(postExcl.file, sid, [...aliases, ...(sidAliases.get(sid) ?? [])])) {
      return { ok: false, sid, reason: "excluded" };
    }

    return {
      ok: true,
      sid,
      cliHost: captureTool(sid),
      nativeId: owner.id,
      pid: owner.pid, startedAt: owner.startedAt,
      socketPath: owner.socketPath,
      generation: owner.generation,
      incarnation: owner.incarnation
    };
  }

  /**
   * The share gate the native host and the bridges call: the opt-in store is
   * the authorization, exclusions stay an additional deny, and the caller's
   * effect runs inside the same critical section as a revocation.
   */
  function withShareAllowed(
    sid: string,
    enqueue: () => void,
    frame: { readonly shareRevision?: string } = {},
    liveChat = false,
    tool?: Cli | null
  ): ShareAllowedResult {
    const aliases = sidAliases.get(sid) ?? [];
    const identity = privateIndex.get(sid);
    if (!identity && watching && !lastNativeInventory.complete) {
      return denyMissingOwner(sid, readShareAllowlist({ configDir, env }));
    }
    if (!identity || identity.ambiguous || (liveChat && identity.status !== "running")) {
      return { allowed: false, reason: "not-operable" };
    }
    if (isRevoked(sid, identity)) return { allowed: false, reason: "excluded" };
    if (!permitted(sid, frame.shareRevision)) return { allowed: false, reason: "excluded" };
    const revision = frame.shareRevision ?? identity.missingRevision ?? confirmed.get(sid);
    return continuity.decision(withShareGateDecision(
      {
        sid,
        hostGeneration: identity.generation,
        incarnation: identity.incarnation,
        ...(liveChat ? { liveChat: true, captureTool: tool,
          captureCurrent: () => captureTool(sid) === tool } : {}),
        catalogueStale: () => identity.missingRevision
          ? !continuity.keeps(sid, identity, revision) : continuity.stale(),
        aliases,
        ...(revision !== undefined ? { shareRevision: revision } : {}),
        configDir,
        env
      },
      enqueue
    ));
  }

  function onUnavailable(callback: (event: CatalogueUnavailableEvent) => void): () => void {
    unavailableListeners.add(callback);
    return () => {
      unavailableListeners.delete(callback);
    };
  }

  function getProjection(): CatalogueProjection | null {
    return latestProjection;
  }

  function isRevoked(sid: string, target: { generation: string; incarnation: string }): boolean {
    const revoked = revokedSessions.get(sid);
    return revoked?.generation === target.generation && revoked.incarnation === target.incarnation;
  }

  function rememberRevokedSessions(): void {
    for (const [sid, target] of privateIndex) {
      if (target.instanceId && revokedInstances.has(target.instanceId)) revokedSessions.set(sid, target);
    }
  }

  function currentSession(sid: string, generation: string, incarnation: string, shareRevision: string): boolean {
    const target = privateIndex.get(sid);
    return permitted(sid, shareRevision) && !continuity.stale() && !!target && !target.ambiguous && target.status === "running" &&
      (!target.missingRevision || continuity.keeps(sid, target, shareRevision)) &&
      !isRevoked(sid, target) &&
      target.generation === generation && target.incarnation === incarnation;
  }

  function captureOwner(sid: string) {
    const target = privateIndex.get(sid);
    if (!target || target.ambiguous || target.missingRevision || !lastNativeInventory.complete) return;
    const matches = lastNativeInventory.sessions.filter(row => row.id === target.nativeId);
    return matches.length === 1 && matches[0]?.status === "running" ? matches[0] : undefined;
  }

  function captureOwnerMatches(sid: string, owner: RemoteNativeSessionSnapshot | undefined): boolean {
    const latest = captureOwner(sid);
    return owner ? sameOwner(owner, latest) : latest === undefined;
  }

  function captureTool(sid: string): Cli | null {
    const owner = captureOwner(sid);
    if (owner?.cliHost != null) return cliHost(owner.cliHost);
    const host = latestProjection?.rows.find(row => row.sessionId === sid)?.host;
    if (host !== undefined) return cliHost(host);
    const shares = readShareAllowlist({ configDir, env });
    const grant = shares.ok ? shares.file.entries.find(entry => entry.sid === sid) : undefined;
    return owner ? grantedCaptureTool(grant, owner.generation, owner.incarnation) ?? null : null;
  }

  function captureBindingAllowed(sid: string, revision: string, binding: Binding): boolean {
    const owner = captureOwner(sid);
    if (!owner || binding.root.sid !== sid || owner.pid !== binding.root.pid || binding.cli !== captureTool(sid)) return false;
    const shares = readShareAllowlist({ configDir, env });
    const grant = shares.ok && shares.file.entries.find(entry => entry.sid === sid && entry.shareRevision === revision);
    return !!grant && grant.captureConsent?.tool === binding.cli &&
      grant.captureConsent.proof === captureBindingProof(binding, owner);
  }

  async function captureInstalled(sid: string, revision: string, binding: Binding): Promise<boolean> {
    if (!captureBindingAllowed(sid, revision, binding)) return false;
    if (provenHere(binding)) return true;
    const target = await resolveOpen(sid);
    if (!target.ok || target.cliHost !== binding.cli || target.pid !== binding.root.pid) return false;
    try {
      const candidates = await readLauncherCaptureEvidence(target);
      const evidence = candidates.length === 1 ? candidates[0] : undefined;
      const observed = evidence?.binding;
      return !!evidence && !!observed && sameBinding(observed, binding) &&
        captureBindingAllowed(sid, revision, binding) &&
        projectCapture(target, revision, evidence, clock.now())?.structuredDeltas === "installed-qualified";
    } catch { return false; }
  }

  async function conversationAllowed(sid: string, shareRevision: string, generation: string, incarnation: string,
    tool = captureTool(sid), source?: CaptureSource | null) {
    const owner = captureOwner(sid);
    const current = () => captureOwnerMatches(sid, owner) && captureTool(sid) === tool &&
      currentSession(sid, generation, incarnation, shareRevision);
    if (!current()) return false;
    return await isConversationAllowed({
      root, sid, shareRevision, configDir, env, aliases: sidAliases.get(sid) ?? [],
      hostGeneration: generation, incarnation, tool, owner, findClaude: options.findConversation, source
    }) && current();
  }

  function conversationHandoff(sid: string, shareRevision: string, generation: string, incarnation: string,
    authorized: () => Promise<boolean>, tool = captureTool(sid)): Handoff {
    return (dispatch, source) => withHandoff(resolveExclusionsDir({ configDir, env }), root, async valid => {
      const owner = captureOwner(sid);
      const current = () => captureOwnerMatches(sid, owner) && captureTool(sid) === tool &&
        currentSession(sid, generation, incarnation, shareRevision) && valid();
      if (tool === "claude" && !source) return;
      if (await authorized() && current() &&
          (!source || !("cli" in source) || await captureInstalled(sid, shareRevision, source)) &&
          await conversationAllowed(sid, shareRevision, generation, incarnation, tool, source) && current()) {
        dispatch(current);
      }
    });
  }

  return {
    startWatch,
    stopWatch,
    catalogueStale: () => continuity.stale(),
    applyRevokedInstances,
    setInstanceStatus,
    resolveOpen,
    withShareAllowed,
    withLiveChatAllowed(sid, shareRevision, enqueue, tool = "claude") {
      return withShareAllowed(sid, enqueue, { shareRevision }, true, tool);
    },
    conversationAllowed,
    captureBindingAllowed,
    captureInstalled,
    conversationHandoff,
    answersAllowed,
    onUnavailable,
    getProjection,
    currentShareSids
  };
}
