/**
 * R5 host bootstrap through the registry (h2a side).
 *
 * One bridge declaration per host, always under the stable server key `h2a`
 * (contract §7, RC2-M2 continuity): JSON `mcpServers.h2a` for
 * claude/codex/agy/muse, one `[[mcp_servers]]` entry named `h2a` for vibe.
 * The bridge command is the h2a-owned interim
 * `h2a registry-bridge serve --host <host> --profile <profile>` until the
 * later R7a `sentropic-registry` executable ships; the installation receipt
 * records the bridge identity so that swap stays explicit.
 *
 * Only an explicit operator invocation of `installBridgeEntry`,
 * `verifyPluginInstall`, or `uninstallBridgeEntry` (or the CLI verbs wiring
 * them) writes a host config, a receipt, or a `~/.local/bin/h2a` fallback
 * symlink. Rendering and preview write nothing; `registry-bridge serve --auto-upgrade`
 * writes only an absent default plugin lock. Migrating a legacy direct entry
 * (including Vibe's interim direct entry from PR #346) is one previewed atomic
 * transaction: failure restores the original bytes pre-acceptance, and there is
 * never a window with two `h2a` entries.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { replaceJsonEntry } from "../hosts/json-entry.js";
import {
  canonicalJson,
  digestDescriptor,
  normalizeConfiguration,
  RegistryError,
  sha256Hex,
  validateRegistryEntry,
  type RegistryEntry
} from "./descriptors.js";
import {
  BRIDGE_LOCK_FORMAT,
  PRIOR_SHIPPED_ENTRY_DIGESTS,
  defaultPluginBridgeLockPath,
  findVerifiedPluginVersionDir,
  isBridgeLockLive,
  isPublishedPackageVersion,
  isStrictlyNewerSemver,
  pluginBridgeConfigBase,
  provisionBridgeLock,
  quarantineBridgeLock,
  readBridgeLock,
  resolveClaudeConfigPath,
  resolveClaudeConfigRoot,
  resolveCodexConfigRoot,
  rotateBridgeLock,
  type BridgeLock
} from "./bridge-lock.js";
import { currentCliVersion } from "../runtime/upgrade/index.js";
import {
  isBridgeServer as isCodexBridgeServer,
  isH2aServerName as isCodexH2aServerName,
  isLegacyDirectServer as isCodexLegacyDirectServer,
  legacyCodexDeviation,
  parseCodexToml,
  readCodexServers,
  removeCodexH2a,
  upsertCodexH2a,
  type CodexServer
} from "./codex-toml.js";
import { isBridgeServer, isH2aServerName, isLegacyDirectServer, readVibeServers, removeVibeH2a, upsertVibeH2a } from "./vibe-toml.js";

export const BRIDGE_SERVER_KEY = "h2a";
export const SUPPORTED_HOSTS = ["claude", "codex", "agy", "muse", "vibe"] as const;
export type RegistryHost = (typeof SUPPORTED_HOSTS)[number];
export type RegistryMechanism = "plugin" | "file";

function fail(message: string): never {
  throw new RegistryError("invalid_entry", message);
}

export function assertRegistryHost(host: string): asserts host is RegistryHost {
  if (!(SUPPORTED_HOSTS as readonly string[]).includes(host)) {
    throw new RegistryError("unsupported_host", `unknown registry host ${JSON.stringify(host)}: expected one of ${SUPPORTED_HOSTS.join(", ")}`);
  }
}

/** Plugin mechanism exists for claude/codex; agy/muse/vibe migrate file-first. */
export function defaultMechanism(host: RegistryHost): RegistryMechanism {
  void host;
  return "file";
}

/**
 * Per-host identity-establishing context preserved from the legacy direct
 * declarations (file and plugin mechanisms render the same args: one
 * rendering path). Claude keeps auto-open/auto-upgrade; Codex keeps
 * wake/auto-open and never gains auto-upgrade (existing rmcp constraint).
 */
const BRIDGE_CONTEXT_FLAGS: Partial<Record<RegistryHost, string[]>> = {
  claude: ["--auto-open", "--auto-upgrade"],
  codex: ["--wake", "auto", "--auto-open"]
};

export function bridgeArgs(host: RegistryHost, profile: string): string[] {
  if (!profile || /[\s]/.test(profile)) fail("profile must be a nonempty token without whitespace");
  return ["registry-bridge", "serve", "--host", host, "--profile", profile, ...(BRIDGE_CONTEXT_FLAGS[host] ?? [])];
}

export interface BridgeEndpoint {
  command: string;
  args: string[];
}

/** Exactly one bridge declaration, always keyed `h2a`. */
export function renderBridgeEntry(
  host: RegistryHost,
  options: { profile?: string; command?: string; lockPath?: string } = {}
): { entry: { h2a: BridgeEndpoint }; args: string[] } {
  assertRegistryHost(host);
  const profile = options.profile ?? "default";
  const args = bridgeArgs(host, profile);
  if (options.lockPath !== undefined) args.push("--lock", options.lockPath);
  return { entry: { h2a: { command: options.command ?? "h2a", args } }, args };
}

/** Default bridge-lock path provisioned next to the host config (see bridge-lock.ts). */
export function defaultInstallLockPath(configPath: string): string {
  return `${configPath}.h2a-lock.json`;
}

/** Read the installer receipt for a host config, or null when not registry-managed. */
export function readInstallReceipt(configPath: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(receiptPathFor(configPath), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Host-visible qualified tool identifiers. The server key stays `h2a` on
 * every renderer, preserving `mcp__h2a__*` (and, where the host generates
 * it, `mcp__plugin_h2a_h2a__*`). A renamed key must fail this mapping even
 * when wire names match.
 */
export function qualifiedToolId(host: RegistryHost, mechanism: RegistryMechanism, toolName: string): string {
  assertRegistryHost(host);
  if (!/^[a-z0-9_]+$/i.test(toolName)) fail(`tool name ${JSON.stringify(toolName)} is not a qualified-name atom`);
  if (mechanism === "plugin") return `mcp__plugin_h2a_h2a__${toolName}`;
  if (mechanism === "file") return `mcp__h2a__${toolName}`;
  fail(`unknown mechanism ${JSON.stringify(mechanism)}`);
}

/**
 * Test-only interposition seam for deterministic transaction tests: the
 * test harness injects faults (concurrent edits, receipt/lock sabotage) at
 * exact transaction phases. Never set outside tests — there is no published
 * fault-injection surface (no CLI flag, no env var reads this field).
 */
export interface HostBootstrapInterpose {
  /** After the original bytes are captured, before staging is written. */
  afterRead?: (target: string) => void;
  /** After the candidate is published (rename), before the receipt write. */
  afterPublish?: (target: string, published: string) => void;
  /** After the receipt write, before the post-publish commit (lock). */
  afterReceipt?: (target: string) => void;
}

export interface InstallOptions {
  host: string;
  configPath: string;
  profile?: string;
  dryRun?: boolean;
  lockPath?: string;
  interpose?: HostBootstrapInterpose;
  /** Packed entries for in-transaction lock provisioning; absent skips it. */
  h2aEntry?: RegistryEntry;
  trackEntry?: RegistryEntry;
}

export interface InstallPreview {
  action: "install" | "migrate-direct" | "reinstall-identical" | "conflict";
  reason: string;
}

export type InstallLockAction = "provisioned" | "already-present" | "skipped-dry-run" | "skipped-no-entries";

export interface InstallResult {
  action: "installed" | "migrate-direct" | "reinstall-identical";
  backupPath?: string;
  quarantinePath?: string;
  receiptPath: string;
  lockAction: InstallLockAction;
  pathFallback?: {
    linked: string | null;
    warning?: string;
    rejected?: string[];
  };
}

const H2A_COMMAND = /(^|[\\/])h2a(\.cmd|\.exe)?$/i;
const NON_DEFAULT_FLAGS = ["--no-wake", "--name", "--instance", "--backend"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function receiptPathFor(configPath: string): string {
  return `${configPath}.h2a-registry.json`;
}

function writeReceipt(configPath: string, record: Record<string, unknown>): string {
  const receiptPath = receiptPathFor(configPath);
  writeReceiptRecord(receiptPath, record);
  return receiptPath;
}

export interface AtomicWriteReceipt {
  path: string;
  record: Record<string, unknown>;
  snapshot: FileSnapshot;
}

export interface AtomicWriteLock {
  path: string;
  snapshot: FileSnapshot;
}

export interface AtomicWriteOptions {
  receipt?: AtomicWriteReceipt;
  lock?: AtomicWriteLock;
  interpose?: HostBootstrapInterpose;
  /** Post-receipt commit (lock provisioning): runs inside the transaction. */
  commit?: () => void;
}

function writeReceiptRecord(receiptPath: string, record: Record<string, unknown>): void {
  mkdirSync(dirname(receiptPath), { recursive: true });
  const tmpPath = `${receiptPath}.tmp-${process.pid}-${randomUUID()}`;
  const payload = `${JSON.stringify({ format: "h2a.registry-install/v1", ...record }, null, 2)}\n`;
  try {
    writeFileSync(tmpPath, payload, { mode: 0o600, flag: "wx" });
    renameSync(tmpPath, receiptPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup error */
    }
    throw err;
  }
}

/** Prior existence/bytes of a transaction artefact (receipt, lock). */
export interface FileSnapshot {
  exists: boolean;
  bytes: Buffer | null;
}

function snapshotFile(path: string): FileSnapshot {
  try {
    if (statSync(path).isDirectory()) return { exists: true, bytes: null };
    return { exists: true, bytes: readFileSync(path) };
  } catch {
    return { exists: false, bytes: null };
  }
}

/**
 * Restore a snapshotted artefact: pre-existing bytes are rewritten,
 * transaction-created paths are removed. Only the transaction calls this,
 * only for paths it snapshotted at preflight.
 */
function restoreSnapshot(path: string, snapshot: FileSnapshot): void {
  if (snapshot.exists && snapshot.bytes) {
    try {
      if (statSync(path).isDirectory()) rmSync(path, { recursive: true, force: true });
    } catch {
      /* absent: the write below recreates it */
    }
    writeFileSync(path, snapshot.bytes);
    return;
  }
  if (snapshot.exists && !snapshot.bytes) {
    throw new RegistryError("invalid_entry", `cannot snapshot directory at ${path}; refusing to alter it`);
  }
  try {
    if (statSync(path).isDirectory()) rmSync(path, { recursive: true, force: true });
    else unlinkSync(path);
  } catch {
    /* already absent: the pre-install state */
  }
}

/**
 * Compare-and-replace rollback for self-published bytes. Restores the exact
 * pre-install bytes while the target still holds what this transaction
 * published (recreating it when it vanished, removing it when this
 * transaction created it). A concurrent user edit that arrived after
 * publication is preserved and yields the named irrecoverable state instead
 * of being overwritten. A failed restore surfaces distinctly and the
 * transaction record (receipt) names it.
 */
function rollbackPublishedTarget(target: string, published: string, original: Buffer | null, backupPath: string | undefined): void {
  let current: Buffer | null = null;
  try {
    current = existsSync(target) ? readFileSync(target) : null;
  } catch {
    current = null;
  }
  const stillOurs = current !== null && current.toString("utf8") === published;
  if (!stillOurs && current !== null) {
    throw new RegistryError(
      "published_then_edited",
      `host config at ${target} changed after this transaction published; concurrent bytes preserved, ` +
      `pre-install bytes kept at ${backupPath ?? "no backup (target was created by this transaction)"}`
    );
  }
  try {
    if (original) writeFileSync(target, original);
    else if (stillOurs) unlinkSync(target);
    // Created-then-vanished: absence already matches the pre-install state.
  } catch (restoreError) {
    const failure = {
      action: "restore-failed",
      target,
      restoreError: (restoreError as Error)?.message ?? String(restoreError)
    };
    try {
      writeReceiptRecord(receiptPathFor(target), failure);
    } catch {
      /* the receipt itself is unwritable: restore_failed below still carries the cause */
    }
    throw new RegistryError(
      "restore_failed",
      `failed to roll back ${target} (${failure.restoreError}); see ${receiptPathFor(target)}`
    );
  }
}

function atomicWriteWithBackup(target: string, next: string, options: AtomicWriteOptions = {}): { backupPath?: string } {
  const existed = existsSync(target);
  const original = existed ? readFileSync(target) : null;
  if (original && original.toString("utf8") === next) return {};
  const backupPath = existed ? `${target}.backup-${randomUUID()}` : undefined;
  if (backupPath && original) writeFileSync(backupPath, original, { flag: "wx", mode: 0o600 });
  mkdirSync(dirname(target), { recursive: true });
  options.interpose?.afterRead?.(target);
  const staging = `${target}.${randomUUID()}.tmp`;
  let published: string | null = null;
  let commitAttempted = false;
  try {
    writeFileSync(staging, next, { flag: "wx", mode: 0o600 });
    if (existed && readFileSync(target).toString("utf8") !== (original as Buffer).toString("utf8")) {
      throw new RegistryError("invalid_entry", "host config changed while preparing the edit; refusing to overwrite it");
    }
    renameSync(staging, target);
    published = next;
    options.interpose?.afterPublish?.(target, next);
    // The receipt is part of the transaction: a receipt failure after the
    // rename rolls back, never leaving a migrated config without its record.
    if (options.receipt) writeReceiptRecord(options.receipt.path, options.receipt.record);
    options.interpose?.afterReceipt?.(target);
    // Lock provisioning is part of the same transaction: its failure rolls
    // back config and receipt identically.
    if (options.commit) {
      commitAttempted = true;
      options.commit();
    }
  } catch (error) {
    try {
      if (existsSync(staging)) unlinkSync(staging);
    } catch {
      /* staging cleanup is best-effort; the error below carries the failure */
    }
    if (published !== null) {
      // Restore covers only self-published bytes (compare-and-replace). The
      // not-yet-published case never touches the target: a concurrent edit
      // detected before rename stays exactly as the operator left it.
      // Artefact cleanup runs even when the rollback itself reports the
      // named irrecoverable state: the named state takes precedence, a
      // cleanup failure is appended, never silent.
      let rollbackError: unknown = null;
      try {
        rollbackPublishedTarget(target, published, original, backupPath);
      } catch (rollback) {
        rollbackError = rollback;
      }
      let cleanupError: unknown = null;
      try {
        if (options.receipt) restoreSnapshot(options.receipt.path, options.receipt.snapshot);
        if (options.lock && commitAttempted) restoreSnapshot(options.lock.path, options.lock.snapshot);
      } catch (cleanup) {
        cleanupError = cleanup;
      }
      if (rollbackError) {
        if (cleanupError) {
          (rollbackError as Error).message +=
            `; artefact cleanup also failed (${(cleanupError as Error)?.message ?? String(cleanupError)})`;
        }
        throw rollbackError;
      }
      if (cleanupError) throw cleanupError;
    }
    throw error;
  }
  return backupPath ? { backupPath } : {};
}

/** Plugin and file mechanisms for one host/profile are mutually exclusive. */
function refuseConflictingMechanism(host: string, profile: string, configPath: string): void {
  const receipt = readInstallReceipt(configPath);
  if (!receipt) return;
  if (receipt["host"] !== host || (receipt["profile"] ?? "default") !== profile) return;
  const recorded = receipt["mechanism"];
  if (recorded !== undefined && recorded !== "file") {
    throw new RegistryError(
      "invalid_entry",
      `conflicting mechanism ${JSON.stringify(recorded)} recorded for host=${host} profile=${profile} ` +
      `at ${receiptPathFor(configPath)}; file install refused (duplicate mechanism)`
    );
  }
}

export interface InstallPreflight {
  receiptPath: string;
  receiptSnapshot: FileSnapshot;
  lockSnapshot: FileSnapshot;
}

/**
 * Preflight everything preflightable before publishing config bytes: the
 * receipt path must be writable (never a directory) and the lock path must
 * be usable. Preflight failures refuse before publication and are never
 * cited as rollback evidence. Prior receipt/lock bytes are snapshotted for
 * rollback restoration.
 */
function preflightInstall(configPath: string, lockPath: string): InstallPreflight {
  const receiptPath = receiptPathFor(configPath);
  if (existsSync(receiptPath) && statSync(receiptPath).isDirectory()) {
    throw new RegistryError("invalid_entry", `receipt path at ${receiptPath} is a directory; refusing before publication`);
  }
  if (existsSync(lockPath) && statSync(lockPath).isDirectory()) {
    throw new RegistryError("invalid_entry", `lock path at ${lockPath} is a directory; refusing before publication`);
  }
  return { receiptPath, receiptSnapshot: snapshotFile(receiptPath), lockSnapshot: snapshotFile(lockPath) };
}

/** In-transaction lock provisioning for installs carrying packed entries. */
function provisionTxLock(
  lockPath: string,
  host: RegistryHost,
  profile: string,
  h2aEntry: RegistryEntry | undefined,
  trackEntry: RegistryEntry | undefined
): { commit: (() => void) | undefined; getAction: () => InstallLockAction } {
  if (!h2aEntry || !trackEntry) return { commit: undefined, getAction: () => "skipped-no-entries" as const };
  let action: InstallLockAction = "skipped-no-entries";
  // One rendering path: the lock records the exact args the host launches.
  const rendered = renderBridgeEntry(host, { profile, lockPath });
  const bridge = { command: "h2a", args: rendered.args };
  return {
    commit: () => {
      action = provisionBridgeLock({ lockPath, host, profile, bridge, h2aEntry, trackEntry }).action;
    },
    getAction: () => action
  };
}

function legacyJsonDeviation(entry: Record<string, unknown>): string | null {
  const args = entry["args"];
  if (Array.isArray(args)) {
    for (const flag of NON_DEFAULT_FLAGS) {
      if ((args as unknown[]).includes(flag)) {
        return `${flag} is a non-default legacy declaration: migrate it explicitly instead of normalizing it silently`;
      }
    }
  }
  if (entry["env"] !== undefined || entry["url"] !== undefined || entry["type"] !== undefined) {
    return "legacy h2a entry carries env/url/type fields: migrate it explicitly instead of normalizing it silently";
  }
  return null;
}

function isLegacyDirectJson(entry: unknown): boolean {
  if (!isPlainObject(entry)) return false;
  if (typeof entry["command"] !== "string" || !H2A_COMMAND.test(entry["command"] as string)) return false;
  const args = entry["args"];
  if (entry["url"] !== undefined) return false;
  return Array.isArray(args) && (args as unknown[]).includes("mcp-serve");
}

/** Byte-preserving removal of one nested JSON member (complements replaceJsonEntry). */
export function removeJsonEntry(raw: string, path: readonly string[]): string {
  JSON.parse(raw);
  interface Member {
    key: string;
    keyStart: number;
    valueStart: number;
    valueEnd: number;
  }
  const readString = (at: number): { value: string; end: number } => {
    let cursor = at + 1;
    for (;;) {
      const ch = raw[cursor];
      if (ch === "\\") {
        cursor += 2;
        continue;
      }
      if (ch === '"') {
        return { value: JSON.parse(raw.slice(at, cursor + 1)) as string, end: cursor + 1 };
      }
      if (cursor >= raw.length) throw new RegistryError("invalid_entry", "unterminated JSON string");
      cursor++;
    }
  };
  const skipValue = (at: number): number => {
    let cursor = at;
    const ws = (): void => {
      while (cursor < raw.length && /\s/.test(raw[cursor] as string)) cursor++;
    };
    ws();
    const ch = raw[cursor];
    if (ch === '"') return readString(cursor).end;
    if (ch === "{" || ch === "[") {
      cursor++;
      let depth = 1;
      while (cursor < raw.length && depth > 0) {
        const c = raw[cursor] as string;
        if (c === '"') {
          cursor = readString(cursor).end;
          continue;
        }
        if (c === "{" || c === "[") depth++;
        else if (c === "}" || c === "]") depth--;
        cursor++;
      }
      return cursor;
    }
    while (cursor < raw.length && ![",", "}", "]"].includes(raw[cursor] as string)) cursor++;
    return cursor;
  };
  const membersOf = (braceAt: number): { members: Member[]; open: number; close: number } => {
    let cursor = braceAt + 1;
    const members: Member[] = [];
    const seen = new Set<string>();
    for (;;) {
      while (cursor < raw.length && /\s/.test(raw[cursor] as string)) cursor++;
      if (raw[cursor] === "}") return { members, open: braceAt, close: cursor };
      const keyStart = cursor;
      const { value: key, end: keyEnd } = readString(cursor);
      if (seen.has(key)) throw new RegistryError("invalid_entry", `duplicate JSON member ${key}; refusing an ambiguous edit`);
      seen.add(key);
      cursor = keyEnd;
      while (cursor < raw.length && /\s/.test(raw[cursor] as string)) cursor++;
      cursor++; // colon; the whole document already parsed
      while (cursor < raw.length && /\s/.test(raw[cursor] as string)) cursor++;
      const valueStart = cursor;
      const valueEnd = skipValue(cursor);
      members.push({ key, keyStart, valueStart, valueEnd });
      cursor = valueEnd;
      while (cursor < raw.length && /\s/.test(raw[cursor] as string)) cursor++;
      if (raw[cursor] === ",") cursor++;
    }
  };
  const navigate = (braceAt: number, remaining: readonly string[]): { parent: { members: Member[]; open: number; close: number }; member: Member } => {
    const parent = membersOf(braceAt);
    const member = parent.members.find((m) => m.key === remaining[0]);
    if (!member) throw new RegistryError("invalid_entry", `JSON member ${remaining[0]} is absent`);
    if (remaining.length === 1) return { parent, member };
    return navigate(member.valueStart, remaining.slice(1));
  };
  if (path.length === 0) throw new RegistryError("invalid_entry", "JSON entry path is required");
  const { parent, member } = navigate(0, path);
  const siblings = parent.members.filter((m) => m.key !== member.key);
  if (siblings.length === 0) return `${raw.slice(0, parent.open + 1)}${raw.slice(parent.close)}`;
  const index = parent.members.indexOf(member);
  if (index === 0) {
    const next = siblings[0] as Member;
    return raw.slice(0, member.keyStart) + raw.slice(next.keyStart);
  }
  const prevEnd = parent.members[index - 1]?.valueEnd as number;
  return raw.slice(0, prevEnd) + raw.slice(member.valueEnd);
}

function classifyJsonHost(current: unknown, wanted: { h2a: BridgeEndpoint }): InstallPreview {
  if (current === undefined) return { action: "install", reason: "no h2a entry present" };
  if (deepEqualJson(current, wanted.h2a)) return { action: "reinstall-identical", reason: "bridge entry already installed byte-identically" };
  // Accept only the former generated Claude entry, including its exact lock and profile.
  if (flagValue(wanted.h2a.args, "--host") === "claude") {
    const args = [...wanted.h2a.args];
    args.splice(args.indexOf("--auto-open"), 0, "--wake", "auto");
    if (deepEqualJson(current, { ...wanted.h2a, args })) {
      return { action: "migrate-direct", reason: "remove stale Claude bridge wake" };
    }
  }
  if (isLegacyDirectJson(current)) {
    const deviation = legacyJsonDeviation(current as Record<string, unknown>);
    if (deviation) return { action: "conflict", reason: deviation };
    return { action: "migrate-direct", reason: "legacy direct h2a mcp-serve entry" };
  }
  return { action: "conflict", reason: "unknown same-key h2a ownership: refusing to overwrite it" };
}

function installJsonHost(
  host: RegistryHost,
  configPath: string,
  profile: string,
  dryRun: boolean,
  lockPath: string,
  tx: { interpose?: HostBootstrapInterpose; h2aEntry?: RegistryEntry; trackEntry?: RegistryEntry }
): InstallResult {
  const { entry } = renderBridgeEntry(host, { profile, lockPath });
  const raw = existsSync(configPath) ? readFileSync(configPath, "utf8") : "{}\n";
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new RegistryError("invalid_entry", `host config at ${configPath} is not JSON`);
  }
  if (parsed["mcpServers"] !== undefined && !isPlainObject(parsed["mcpServers"])) {
    throw new RegistryError("invalid_entry", "mcpServers must be an object");
  }
  refuseConflictingMechanism(host, profile, configPath);
  const preflight = preflightInstall(configPath, lockPath);
  const preview = classifyJsonHost((parsed["mcpServers"] as Record<string, unknown> | undefined)?.["h2a"], entry);
  if (preview.action === "conflict") throw new RegistryError("invalid_entry", `not migrating ${configPath}: ${preview.reason}`);
  const lockTx = provisionTxLock(lockPath, host, profile, tx.h2aEntry, tx.trackEntry);
  if (preview.action === "reinstall-identical") {
    if (!existsSync(preflight.receiptPath) && !dryRun) {
      writeReceipt(configPath, { host, profile, mechanism: "file", bridge: entry.h2a, lockPath, action: "reinstall-identical" });
    }
    if (dryRun) return { action: "reinstall-identical", receiptPath: preflight.receiptPath, lockAction: "skipped-dry-run" };
    if (lockTx.commit) {
      try {
        lockTx.commit();
      } catch (error) {
        restoreSnapshot(preflight.receiptPath, preflight.receiptSnapshot);
        throw error;
      }
    }
    return { action: "reinstall-identical", receiptPath: preflight.receiptPath, lockAction: lockTx.getAction() };
  }
  const next = replaceJsonEntry(raw, ["mcpServers", BRIDGE_SERVER_KEY], entry.h2a);
  try {
    JSON.parse(next);
  } catch {
    throw new RegistryError("invalid_entry", `rendered candidate for ${configPath} is not JSON; refusing to publish it`);
  }
  const resultAction = preview.action === "install" ? "installed" : preview.action;
  if (dryRun) return { action: resultAction, receiptPath: preflight.receiptPath, lockAction: "skipped-dry-run" };
  const { backupPath } = atomicWriteWithBackup(configPath, next, {
    receipt: {
      path: preflight.receiptPath,
      record: { host, profile, mechanism: "file", bridge: entry.h2a, lockPath, action: preview.action },
      snapshot: preflight.receiptSnapshot
    },
    lock: { path: lockPath, snapshot: preflight.lockSnapshot },
    interpose: tx.interpose,
    commit: lockTx.commit
  });
  return { action: resultAction, ...(backupPath ? { backupPath } : {}), receiptPath: preflight.receiptPath, lockAction: lockTx.getAction() };
}

function classifyCodexHost(current: CodexServer | undefined): InstallPreview {
  if (current === undefined) return { action: "install", reason: "no h2a entry present" };
  if (isCodexBridgeServer(current)) return { action: "reinstall-identical", reason: "bridge entry already installed" };
  if (isCodexLegacyDirectServer(current)) return { action: "migrate-direct", reason: "legacy direct h2a [mcp_servers.h2a] entry" };
  const deviation = legacyCodexDeviation(current);
  if (deviation !== null && (current.args ?? []).includes("mcp-serve")) {
    return { action: "conflict", reason: deviation };
  }
  return { action: "conflict", reason: "unknown same-key h2a ownership: refusing to overwrite it" };
}

function installCodexHost(
  configPath: string,
  profile: string,
  dryRun: boolean,
  lockPath: string,
  tx: { interpose?: HostBootstrapInterpose; h2aEntry?: RegistryEntry; trackEntry?: RegistryEntry }
): InstallResult {
  const { entry } = renderBridgeEntry("codex", { profile, lockPath });
  const raw = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  // Format is chosen by host: a JSON-shaped config.toml is refused here,
  // before any write is considered.
  const servers = readCodexServers(raw);
  const owned = servers.filter((server) => isCodexH2aServerName(server.name));
  let preview: InstallPreview;
  if (owned.length > 1) {
    preview = { action: "conflict", reason: "duplicate h2a [mcp_servers.*] tables: resolve the conflict by hand" };
  } else {
    preview = classifyCodexHost(owned[0] as CodexServer | undefined);
  }
  refuseConflictingMechanism("codex", profile, configPath);
  const preflight = preflightInstall(configPath, lockPath);
  if (preview.action === "conflict") throw new RegistryError("invalid_entry", `not migrating ${configPath}: ${preview.reason}`);
  const lockTx = provisionTxLock(lockPath, "codex", profile, tx.h2aEntry, tx.trackEntry);
  const { text: next, changed } = upsertCodexH2a(raw, entry.h2a.command, entry.h2a.args);
  if (preview.action === "reinstall-identical" || !changed) {
    if (!existsSync(preflight.receiptPath) && !dryRun) {
      writeReceipt(configPath, { host: "codex", profile, mechanism: "file", bridge: entry.h2a, lockPath, action: "reinstall-identical" });
    }
    if (dryRun) return { action: "reinstall-identical", receiptPath: preflight.receiptPath, lockAction: "skipped-dry-run" };
    if (lockTx.commit) {
      try {
        lockTx.commit();
      } catch (error) {
        restoreSnapshot(preflight.receiptPath, preflight.receiptSnapshot);
        throw error;
      }
    }
    return { action: "reinstall-identical", receiptPath: preflight.receiptPath, lockAction: lockTx.getAction() };
  }
  const resultAction = preview.action === "install" ? "installed" : preview.action;
  if (dryRun) return { action: resultAction, receiptPath: preflight.receiptPath, lockAction: "skipped-dry-run" };
  const { backupPath } = atomicWriteWithBackup(configPath, next, {
    receipt: {
      path: preflight.receiptPath,
      record: { host: "codex", profile, mechanism: "file", bridge: entry.h2a, lockPath, action: preview.action },
      snapshot: preflight.receiptSnapshot
    },
    lock: { path: lockPath, snapshot: preflight.lockSnapshot },
    interpose: tx.interpose,
    commit: lockTx.commit
  });
  return { action: resultAction, ...(backupPath ? { backupPath } : {}), receiptPath: preflight.receiptPath, lockAction: lockTx.getAction() };
}

function installVibeHost(
  configPath: string,
  profile: string,
  dryRun: boolean,
  lockPath: string,
  tx: { interpose?: HostBootstrapInterpose; h2aEntry?: RegistryEntry; trackEntry?: RegistryEntry }
): InstallResult {
  const { entry } = renderBridgeEntry("vibe", { profile, lockPath });
  const raw = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  const servers = readVibeServers(raw);
  const owned = servers.filter((server) => isH2aServerName(server.name));
  let preview: InstallPreview;
  if (owned.length > 1) {
    preview = { action: "conflict", reason: "duplicate h2a [[mcp_servers]] blocks: resolve the conflict by hand" };
  } else if (owned.length === 0) {
    preview = { action: "install", reason: "no h2a entry present" };
  } else {
    const target = owned[0] as (typeof owned)[number];
    if (isBridgeServer(target)) {
      preview = { action: "reinstall-identical", reason: "bridge entry already installed" };
    } else if (isLegacyDirectServer(target)) {
      preview = target.transport !== undefined && target.transport !== "stdio"
        ? { action: "conflict", reason: `legacy h2a entry uses transport ${target.transport}: migrate it explicitly` }
        : { action: "migrate-direct", reason: "interim direct h2a [[mcp_servers]] entry" };
    } else {
      preview = { action: "conflict", reason: "unknown same-key h2a ownership: refusing to overwrite it" };
    }
  }
  refuseConflictingMechanism("vibe", profile, configPath);
  const preflight = preflightInstall(configPath, lockPath);
  if (preview.action === "conflict") throw new RegistryError("invalid_entry", `not migrating ${configPath}: ${preview.reason}`);
  const lockTx = provisionTxLock(lockPath, "vibe", profile, tx.h2aEntry, tx.trackEntry);
  // A `disabled = true` h2a block survives the migration: registry install
  // must never re-enable what headless delegation keeps inert.
  const { text: next, changed } = upsertVibeH2a(raw, entry.h2a.command, entry.h2a.args, { preserveDisabled: true });
  if (!changed) {
    if (!existsSync(preflight.receiptPath) && !dryRun) {
      writeReceipt(configPath, { host: "vibe", profile, mechanism: "file", bridge: entry.h2a, lockPath, action: "reinstall-identical" });
    }
    if (dryRun) return { action: "reinstall-identical", receiptPath: preflight.receiptPath, lockAction: "skipped-dry-run" };
    if (lockTx.commit) {
      try {
        lockTx.commit();
      } catch (error) {
        restoreSnapshot(preflight.receiptPath, preflight.receiptSnapshot);
        throw error;
      }
    }
    return { action: "reinstall-identical", receiptPath: preflight.receiptPath, lockAction: lockTx.getAction() };
  }
  const resultAction = preview.action === "install" ? "installed" : preview.action;
  if (dryRun) return { action: resultAction, receiptPath: preflight.receiptPath, lockAction: "skipped-dry-run" };
  const { backupPath } = atomicWriteWithBackup(configPath, next, {
    receipt: {
      path: preflight.receiptPath,
      record: { host: "vibe", profile, mechanism: "file", bridge: entry.h2a, lockPath, action: preview.action },
      snapshot: preflight.receiptSnapshot
    },
    lock: { path: lockPath, snapshot: preflight.lockSnapshot },
    interpose: tx.interpose,
    commit: lockTx.commit
  });
  return { action: resultAction, ...(backupPath ? { backupPath } : {}), receiptPath: preflight.receiptPath, lockAction: lockTx.getAction() };
}

export function previewInstall(options: InstallOptions): InstallPreview {
  assertRegistryHost(options.host);
  const profile = options.profile ?? "default";
  if (options.host === "muse") {
    throw new RegistryError("unsupported_host", "muse file install is blocked until generic stdio bridge pickup is proven; supported install hosts: claude, codex, agy, vibe");
  }
  if (options.host === "codex") {
    const raw = existsSync(options.configPath) ? readFileSync(options.configPath, "utf8") : "";
    const servers = readCodexServers(raw);
    const owned = servers.filter((server) => isCodexH2aServerName(server.name));
    if (owned.length > 1) return { action: "conflict", reason: "duplicate h2a [mcp_servers.*] tables" };
    return classifyCodexHost(owned[0] as CodexServer | undefined);
  }
  if (options.host === "vibe") {
    const raw = existsSync(options.configPath) ? readFileSync(options.configPath, "utf8") : "";
    const servers = readVibeServers(raw);
    const owned = servers.filter((server) => isH2aServerName(server.name));
    if (owned.length > 1) return { action: "conflict", reason: "duplicate h2a [[mcp_servers]] blocks" };
    if (owned.length === 0) return { action: "install", reason: "no h2a entry present" };
    const target = owned[0] as (typeof owned)[number];
    if (isBridgeServer(target)) return { action: "reinstall-identical", reason: "bridge entry already installed" };
    if (isLegacyDirectServer(target)) return { action: "migrate-direct", reason: "interim direct h2a [[mcp_servers]] entry" };
    return { action: "conflict", reason: "unknown same-key h2a ownership" };
  }
  // Narrowed to claude|agy by the explicit dispatch above: JSON adapter.
  const { entry } = renderBridgeEntry(options.host, { profile });
  const raw = existsSync(options.configPath) ? readFileSync(options.configPath, "utf8") : "{}\n";
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { action: "conflict", reason: "host config is not JSON" };
  }
  return classifyJsonHost((parsed["mcpServers"] as Record<string, unknown> | undefined)?.["h2a"], entry);
}

/** Explicit operator write for file-mechanism host config, receipt, and lock. */
export function installBridgeEntry(options: InstallOptions): InstallResult {
  assertRegistryHost(options.host);
  const profile = options.profile ?? "default";
  const dryRun = options.dryRun ?? false;
  // The installer binds the exact caller-resolved lock. A missing lock is
  // never defaulted to a sibling path here: refusing with missing_lock keeps
  // the receipt and the bridge --lock on the lock the caller resolved.
  if (options.lockPath === undefined) {
    throw new RegistryError(
      "missing_lock",
      `no lock path bound for host config at ${options.configPath}; pass the caller-resolved --lock`
    );
  }
  const lockPath = options.lockPath;
  const tx = { interpose: options.interpose, h2aEntry: options.h2aEntry, trackEntry: options.trackEntry };
  // Explicit host dispatch, format chosen by host, never by fallthrough. A
  // host/format pair with no qualified adapter (muse: pickup unproven)
  // returns unsupported_host before any write.
  if (options.host === "vibe") return installVibeHost(options.configPath, profile, dryRun, lockPath, tx);
  if (options.host === "codex") return installCodexHost(options.configPath, profile, dryRun, lockPath, tx);
  if (options.host === "claude" || options.host === "agy") {
    return installJsonHost(options.host, options.configPath, profile, dryRun, lockPath, tx);
  }
  throw new RegistryError("unsupported_host", `muse file install is blocked until generic stdio bridge pickup is proven; supported install hosts: claude, codex, agy, vibe`);
}

export function uninstallBridgeEntry(options: {
  host: string;
  configPath: string;
  mechanism?: string;
  profile?: string;
  checkPresence?: (host: string) => boolean | readonly string[];
}): { action: "uninstalled"; backupPath?: string } {
  assertRegistryHost(options.host);
  if (options.host === "muse") {
    throw new RegistryError("unsupported_host", "muse file install is blocked until generic stdio bridge pickup is proven; supported install hosts: claude, codex, agy, vibe");
  }
  const profile = options.profile ?? "default";
  const existingReceipt = readInstallReceipt(options.configPath);
  if (options.mechanism === "plugin") {
    if (options.host !== "claude" && options.host !== "codex") {
      throw new RegistryError("unsupported_host", `no qualified plugin adapter for host=${options.host}`);
    }
    if (!existingReceipt) {
      throw new RegistryError("invalid_entry", `no plugin install receipt at ${receiptPathFor(options.configPath)} to uninstall`);
    }
    if ((existingReceipt["mechanism"] ?? "file") !== "plugin") {
      throw new RegistryError(
        "invalid_entry",
        `not uninstalling: receipt at ${receiptPathFor(options.configPath)} records mechanism=${JSON.stringify(existingReceipt["mechanism"] ?? "file")}, not "plugin"`
      );
    }
    if (existingReceipt["host"] !== options.host || (existingReceipt["profile"] ?? "default") !== profile) {
      throw new RegistryError(
        "invalid_entry",
        `not uninstalling: receipt at ${receiptPathFor(options.configPath)} belongs to host=${String(existingReceipt["host"])} profile=${String(existingReceipt["profile"] ?? "default")}, not host=${options.host} profile=${profile}`
      );
    }
    const pluginLock = defaultPluginBridgeLockPath(options.host, profile);
    const liveness = isBridgeLockLive(pluginLock, {
      home: process.env.HOME?.trim(),
      ignoreConfigPath: options.configPath,
      checkPresence: options.checkPresence
    });
    if (liveness.live) {
      throw new RegistryError("invalid_entry", `not uninstalling: ${liveness.reason ?? "plugin cache is still active"}`);
    }
    try {
      unlinkSync(receiptPathFor(options.configPath));
    } catch {
      /* receipt may already be absent */
    }
    return { action: "uninstalled" };
  }
  if (existingReceipt?.["mechanism"] === "plugin") {
    throw new RegistryError("invalid_entry", "not uninstalling: receipt records plugin mechanism; plugin locks are live while the plugin is installed");
  }
  const isMatchingFileReceipt = Boolean(
    existingReceipt &&
    (existingReceipt["mechanism"] ?? "file") === "file" &&
    existingReceipt["host"] === options.host &&
    (existingReceipt["profile"] ?? "default") === profile
  );
  if (!existsSync(options.configPath)) {
    if (isMatchingFileReceipt) {
      try {
        unlinkSync(receiptPathFor(options.configPath));
      } catch {
        /* ignore */
      }
      return { action: "uninstalled" };
    }
    throw new RegistryError("invalid_entry", `host config at ${options.configPath} is absent`);
  }
  if (options.host === "codex") {
    const tomlRaw = readFileSync(options.configPath, "utf8");
    const tomlServers = readCodexServers(tomlRaw);
    const tomlOwned = tomlServers.filter((server) => isCodexH2aServerName(server.name));
    if (tomlOwned.length === 0) {
      if (isMatchingFileReceipt) {
        try {
          unlinkSync(receiptPathFor(options.configPath));
        } catch {
          /* ignore */
        }
        return { action: "uninstalled" };
      }
      throw new RegistryError("invalid_entry", "no h2a entry to uninstall");
    }
    if (tomlOwned.length > 1) {
      throw new RegistryError("invalid_entry", "not uninstalling: duplicate h2a [mcp_servers.*] tables (conflict)");
    }
    const tomlTarget = tomlOwned[0] as CodexServer;
    if (!isCodexBridgeServer(tomlTarget) && !isCodexLegacyDirectServer(tomlTarget)) {
      throw new RegistryError("invalid_entry", "not uninstalling: h2a entry is not the installer-owned bridge entry (conflict)");
    }
    const { text: tomlNext } = removeCodexH2a(tomlRaw);
    const { backupPath: tomlBackup } = atomicWriteWithBackup(options.configPath, tomlNext);
    try {
      unlinkSync(receiptPathFor(options.configPath));
    } catch {
      /* receipt may predate this installer */
    }
    return { action: "uninstalled", ...(tomlBackup ? { backupPath: tomlBackup } : {}) };
  }
  if (options.host === "vibe") {
    const raw = readFileSync(options.configPath, "utf8");
    const servers = readVibeServers(raw);
    const owned = servers.filter((server) => isH2aServerName(server.name));
    if (owned.length === 0) {
      if (isMatchingFileReceipt) {
        try {
          unlinkSync(receiptPathFor(options.configPath));
        } catch {
          /* ignore */
        }
        return { action: "uninstalled" };
      }
      throw new RegistryError("invalid_entry", "no h2a entry to uninstall");
    }
    if (!owned.every((server) => isBridgeServer(server))) {
      throw new RegistryError("invalid_entry", "not uninstalling: h2a entry is not the installer-owned bridge entry (conflict)");
    }
    const { text: next } = removeVibeH2a(raw);
    const { backupPath } = atomicWriteWithBackup(options.configPath, next);
    try {
      unlinkSync(receiptPathFor(options.configPath));
    } catch {
      /* receipt may predate this installer */
    }
    return { action: "uninstalled", ...(backupPath ? { backupPath } : {}) };
  }
  // Narrowed to claude|agy by the explicit dispatch above: JSON adapter.
  const raw = readFileSync(options.configPath, "utf8");
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new RegistryError("invalid_entry", `host config at ${options.configPath} is not JSON`);
  }
  const current = (parsed["mcpServers"] as Record<string, unknown> | undefined)?.["h2a"];
  if (current === undefined) {
    if (isMatchingFileReceipt) {
      try {
        unlinkSync(receiptPathFor(options.configPath));
      } catch {
        /* ignore */
      }
      return { action: "uninstalled" };
    }
    throw new RegistryError("invalid_entry", "no h2a entry to uninstall");
  }
  const receipt = readInstallReceipt(options.configPath);
  const expected = (receipt?.["bridge"] as { command: string; args: string[] } | undefined)
    ?? renderBridgeEntry(options.host, { lockPath: defaultInstallLockPath(options.configPath) }).entry.h2a;
  if (!(isLegacyDirectJson(current) && legacyJsonDeviation(current as Record<string, unknown>) === null) && !deepEqualJson(current, expected)) {
    throw new RegistryError("invalid_entry", "not uninstalling: h2a entry is not the installer-owned bridge entry (conflict)");
  }
  const next = removeJsonEntry(raw, ["mcpServers", BRIDGE_SERVER_KEY]);
  const { backupPath } = atomicWriteWithBackup(options.configPath, next);
  try {
    unlinkSync(receiptPathFor(options.configPath));
  } catch {
    /* receipt may predate this installer */
  }
  return { action: "uninstalled", ...(backupPath ? { backupPath } : {}) };
}

export interface PluginInstallOptions {
  host: string;
  /** Receipt rendezvous + hash assertion target; read, never edited. */
  configPath: string;
  profile?: string;
  /** Installed package root carrying the plugin manifest. */
  pluginDir: string;
  h2aEntry?: RegistryEntry;
  trackEntry?: RegistryEntry;
  stderr?: { write(text: string): void };
}

export interface PluginDeclaration {
  manifestPath: string;
  assetPath: string;
  pluginName: string;
  pluginVersion: unknown;
  entry: BridgeEndpoint;
}

function flagValue(args: string[], flag: string): string | null {
  const at = args.indexOf(flag);
  if (at === -1 || at + 1 >= args.length) return null;
  return args[at + 1] as string;
}

/**
 * Read and verify the installed plugin declaration for a host: the manifest
 * must reference the generated host asset (never inline servers), the asset
 * must declare exactly one server keyed `h2a` running the interim bridge
 * (never `mcp-serve`), bound to the requested host/profile, under the stable
 * plugin identity. A legacy plugin still declaring `mcp-serve` is refused.
 */
export function readPluginDeclaration(host: RegistryHost, pluginDir: string, profile: string): PluginDeclaration {
  const candidates = [
    join(pluginDir, "plugin.json"),
    join(pluginDir, host === "claude" ? ".claude-plugin" : ".codex-plugin", "plugin.json")
  ];
  const manifestPath = candidates.find((candidate) => {
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
  if (!manifestPath) {
    throw new RegistryError("invalid_entry", `no plugin manifest for host=${host} under ${pluginDir}`);
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
  } catch {
    throw new RegistryError("invalid_entry", `plugin manifest at ${manifestPath} is not JSON`);
  }
  if (!isPlainObject(manifest)) throw new RegistryError("invalid_entry", `plugin manifest at ${manifestPath} is not an object`);
  if (manifest["name"] !== BRIDGE_SERVER_KEY) {
    throw new RegistryError("invalid_entry", `plugin identity at ${manifestPath} is not ${BRIDGE_SERVER_KEY}; refusing to verify it`);
  }
  const reference = manifest["mcpServers"];
  if (typeof reference !== "string" || !reference.startsWith(".")) {
    const inline = isPlainObject(reference) ? (reference as Record<string, unknown>)["h2a"] : null;
    const inlineArgs = isPlainObject(inline) ? (inline as Record<string, unknown>)["args"] : null;
    if (Array.isArray(inlineArgs) && (inlineArgs as unknown[]).includes("mcp-serve")) {
      throw new RegistryError("invalid_entry", `legacy plugin at ${manifestPath} still declares mcp-serve; migrate it through the generated asset first`);
    }
    throw new RegistryError("invalid_entry", `plugin manifest at ${manifestPath} must reference a generated asset (./<dir>/registry.mcp.json), never inline servers`);
  }
  const assetPath = join(pluginDir, reference);
  if (!resolve(assetPath).startsWith(`${resolve(pluginDir)}${sep}`)) {
    throw new RegistryError("invalid_entry", `plugin asset reference ${reference} escapes ${pluginDir}; refusing to follow it`);
  }
  let asset: unknown;
  try {
    asset = JSON.parse(readFileSync(assetPath, "utf8")) as unknown;
  } catch {
    throw new RegistryError("invalid_entry", `plugin asset at ${assetPath} is not JSON`);
  }
  const servers = isPlainObject(asset) ? (asset as Record<string, unknown>)["mcpServers"] : null;
  if (!isPlainObject(servers) || Object.keys(servers).length !== 1 || !isPlainObject(servers["h2a"])) {
    throw new RegistryError("invalid_entry", `plugin asset at ${assetPath} must declare exactly one server keyed h2a`);
  }
  const endpoint = servers["h2a"] as Record<string, unknown>;
  const args = endpoint["args"];
  if (typeof endpoint["command"] !== "string" || !Array.isArray(args)) {
    throw new RegistryError("invalid_entry", `plugin asset at ${assetPath} declares no h2a bridge endpoint`);
  }
  const stringArgs = (args as unknown[]).filter((arg): arg is string => typeof arg === "string");
  if (stringArgs.includes("mcp-serve")) {
    throw new RegistryError("invalid_entry", `legacy plugin asset at ${assetPath} still declares mcp-serve; regenerate it first`);
  }
  const cmdStr = endpoint["command"] as string;
  const isDirectH2a = H2A_COMMAND.test(cmdStr);
  let isNodeShim = false;
  if (host === "claude" && cmdStr === "node" && typeof stringArgs[0] === "string") {
    const rawShim = stringArgs[0];
    if (rawShim.startsWith("${CLAUDE_PLUGIN_ROOT}/")) {
      const relShim = rawShim.slice("${CLAUDE_PLUGIN_ROOT}/".length);
      const expectedShim = join(resolve(pluginDir), "scripts", "h2a-bridge-shim.mjs");
      try {
        if (
          !isAbsolute(relShim) &&
          resolve(pluginDir, relShim) === expectedShim &&
          existsSync(expectedShim) &&
          statSync(expectedShim).isFile()
        ) {
          isNodeShim = true;
        }
      } catch {
        isNodeShim = false;
      }
    }
  }
  if (!isDirectH2a && !isNodeShim) {
    throw new RegistryError("invalid_entry", `plugin asset at ${assetPath} declares no h2a bridge endpoint`);
  }
  const subArgs = isNodeShim ? stringArgs.slice(1) : stringArgs;
  if (subArgs[0] !== "registry-bridge" || subArgs[1] !== "serve") {
    throw new RegistryError("invalid_entry", `plugin asset at ${assetPath} does not declare the registry bridge`);
  }
  if (flagValue(subArgs, "--host") !== host || flagValue(subArgs, "--profile") !== profile) {
    throw new RegistryError(
      "invalid_entry",
      `plugin asset at ${assetPath} is not bound to host=${host} profile=${profile}; refusing to verify it`
    );
  }
  return {
    manifestPath,
    assetPath,
    pluginName: manifest["name"] as string,
    pluginVersion: manifest["version"] ?? null,
    entry: { command: cmdStr, args: stringArgs }
  };
}

function quoteShellPathForBootstrap(p: string): string {
  return /[^A-Za-z0-9_./:@=-]/.test(p) ? `'${p.replace(/'/g, "'\\''")}'` : p;
}

import { isExclusiveUserPrivateGroup as isExclusiveUserPrivateGroupCore } from "../runtime/handover/upg-trust.js";

export interface UserPrivateGroupOptions {
  uid?: number;
  gid?: number;
  passwdContent?: string;
  groupContent?: string;
}

/**
 * Return true iff `st` is owned by the current user and its group is proven to
 * be that user's exclusive User Private Group (UPG): `st.gid` equals the user's
 * primary GID, no other UID in `/etc/passwd` shares that primary GID, and
 * `/etc/group` lists no other member for that GID. Fails closed on any read or
 * parse error. Under a true UPG (standard Linux `umask 0002`), mode `0775` /
 * `0664` has identical owner-only write semantics to `0755` / `0644`.
 */
export function isExclusiveUserPrivateGroup(
  st: { uid: number; gid?: number },
  options: UserPrivateGroupOptions = {}
): boolean {
  return isExclusiveUserPrivateGroupCore(st, options);
}

function isTrustedStat(st: { uid: number; gid?: number; mode: number }): boolean {
  if ((st.mode & 0o002) !== 0) return false;
  if (typeof process.getuid === "function") {
    const uid = process.getuid();
    if (st.uid !== uid && st.uid !== 0) return false;
  }
  if ((st.mode & 0o020) !== 0) {
    return isExclusiveUserPrivateGroup(st);
  }
  return true;
}

function formatUntrustedReason(targetPath: string, st: { uid: number; gid?: number; mode: number }): string {
  const octalMode = (st.mode & 0o777).toString(8).padStart(4, "0");
  const uid = typeof process.getuid === "function" ? process.getuid() : st.uid;
  const quoted = quoteShellPathForBootstrap(targetPath);
  const ownerMismatch = typeof process.getuid === "function" && st.uid !== uid && st.uid !== 0;
  const modeMismatch = (st.mode & 0o002) !== 0 || ((st.mode & 0o020) !== 0 && !isExclusiveUserPrivateGroup(st));
  const remedy = ownerMismatch && modeMismatch
    ? `chown ${uid} ${quoted} && chmod go-w ${quoted}`
    : ownerMismatch
      ? `chown ${uid} ${quoted}`
      : `chmod go-w ${quoted}`;
  return `${targetPath} has mode ${octalMode} uid=${st.uid} (expected uid=${uid} without group/other write); run: ${remedy}`;
}

function checkTrustedDirectoryPath(dirPath: string, rejected?: string[] | null): boolean {
  if (!dirPath || !isAbsolute(dirPath)) return false;
  try {
    const st = statSync(dirPath);
    if (!st.isDirectory()) return false;
    if (!isTrustedStat(st)) {
      if (rejected) rejected.push(formatUntrustedReason(dirPath, st));
      return false;
    }
    const real = realpathSync(dirPath);
    const realSt = statSync(real);
    if (!realSt.isDirectory()) return false;
    if (!isTrustedStat(realSt)) {
      if (rejected && real !== dirPath) rejected.push(formatUntrustedReason(real, realSt));
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isPathExecutableCandidate(candidate: string, excludeRealpath?: string | null): boolean {
  if (!candidate || !isAbsolute(candidate)) return false;
  try {
    const st = statSync(candidate);
    if (!st.isFile() || (st.mode & 0o111) === 0 || (st.mode & 0o002) !== 0) return false;
    const realCandidate = realpathSync(candidate);
    if (excludeRealpath && realCandidate === excludeRealpath) return false;
    const realSt = statSync(realCandidate);
    return realSt.isFile() && (realSt.mode & 0o111) !== 0 && (realSt.mode & 0o002) === 0;
  } catch {
    return false;
  }
}

function isTrustedFallbackCandidate(
  candidate: string,
  prefixRoot?: string | null,
  excludeRealpath?: string | null,
  rejected?: string[] | null
): boolean {
  if (!candidate || !isAbsolute(candidate)) return false;
  try {
    lstatSync(candidate);
  } catch {
    return false;
  }
  let realCandidate: string;
  try {
    realCandidate = realpathSync(candidate);
  } catch {
    return false;
  }
  if (excludeRealpath && realCandidate === excludeRealpath) return false;

  const candidateReasons: string[] = [];
  try {
    const realSt = statSync(realCandidate);
    if (!realSt.isFile() || (realSt.mode & 0o111) === 0) return false;
    if (!isTrustedStat(realSt)) {
      candidateReasons.push(formatUntrustedReason(realCandidate, realSt));
    }
    const realBinDir = dirname(realCandidate);
    checkTrustedDirectoryPath(realBinDir, candidateReasons);
    const candidateDir = dirname(candidate);
    if (candidateDir !== realBinDir) {
      checkTrustedDirectoryPath(candidateDir, candidateReasons);
    }
    if (prefixRoot && isAbsolute(prefixRoot)) {
      try {
        const realPrefix = realpathSync(prefixRoot);
        if (realCandidate === realPrefix || realCandidate.startsWith(`${realPrefix}${sep}`)) {
          let cur = realBinDir;
          while (cur.startsWith(`${realPrefix}${sep}`) && cur !== realPrefix) {
            const parent = dirname(cur);
            if (parent === cur) break;
            cur = parent;
            checkTrustedDirectoryPath(cur, candidateReasons);
          }
        } else {
          checkTrustedDirectoryPath(prefixRoot, candidateReasons);
        }
      } catch {
        checkTrustedDirectoryPath(prefixRoot, candidateReasons);
      }
    }
  } catch {
    return false;
  }

  if (candidateReasons.length > 0) {
    if (Array.isArray(rejected)) {
      for (const reason of candidateReasons) {
        if (!rejected.includes(reason)) rejected.push(reason);
      }
    }
    return false;
  }
  return true;
}

/**
 * Resolve the `h2a` executable across narrowed session PATHs (e.g. login shells
 * or desktop launchers that read `~/.profile` with `~/.local/bin` while `h2a`
 * was installed under `~/.npm-global/bin` or `~/.local/share/h2a/upgrade/current/bin`).
 * Accepts session `PATH` directories (including `umask 002` `0775` user-group dirs)
 * and enforces owner + non-world-writable + exclusive User Private Group (or non-group-writable)
 * checks on fallback prefixes outside `PATH`.
 */
export function resolveH2aExecutable(
  env: NodeJS.ProcessEnv = process.env,
  options: { excludeRealpath?: string | null; rejected?: string[]; onlyHomeFallbacks?: boolean } = {}
): string | null {
  const rejected = Array.isArray(options.rejected) ? options.rejected : null;
  const onlyHomeFallbacks = Boolean(options.onlyHomeFallbacks);
  const rawHome = env.HOME?.trim();
  const home = rawHome && isAbsolute(rawHome) ? rawHome : null;
  const h2aPrefix = env.H2A_PREFIX?.trim();
  const npmPrefix = env.NPM_CONFIG_PREFIX?.trim();

  const candidates: Array<{ dir: string; prefixRoot?: string | null; fromPath: boolean }> = [];
  if (!onlyHomeFallbacks) {
    for (const rawDir of (env.PATH ?? "").split(":")) {
      const dir = rawDir.trim();
      if (!dir || !isAbsolute(dir)) continue;
      candidates.push({ dir, fromPath: true });
    }
    if (h2aPrefix && isAbsolute(h2aPrefix)) {
      candidates.push({ dir: join(h2aPrefix, "bin"), prefixRoot: h2aPrefix, fromPath: false });
    }
    if (npmPrefix && isAbsolute(npmPrefix)) {
      candidates.push({ dir: join(npmPrefix, "bin"), prefixRoot: npmPrefix, fromPath: false });
    }
  }
  if (home) {
    const upgradeRoot = join(home, ".local", "share", "h2a", "upgrade", "current");
    const npmGlobalRoot = join(home, ".npm-global");
    const localBinDir = join(home, ".local", "bin");
    const pnpmRoot = join(home, ".local", "share", "pnpm");
    candidates.push(
      { dir: join(upgradeRoot, "bin"), prefixRoot: upgradeRoot, fromPath: false },
      { dir: join(npmGlobalRoot, "bin"), prefixRoot: npmGlobalRoot, fromPath: false }
    );
    if (!onlyHomeFallbacks) {
      candidates.push({ dir: localBinDir, prefixRoot: localBinDir, fromPath: false });
    }
    candidates.push({ dir: pnpmRoot, prefixRoot: pnpmRoot, fromPath: false });
    if (!onlyHomeFallbacks) {
      try {
        const realHome = realpathSync(home);
        const execDir = dirname(process.execPath);
        if (realpathSync(execDir).startsWith(`${realHome}${sep}`)) {
          candidates.push({ dir: execDir, prefixRoot: execDir, fromPath: false });
        }
      } catch {
        /* ignore */
      }
    }
  }

  const seen = new Set<string>();
  for (const { dir, prefixRoot, fromPath } of candidates) {
    const key = `${fromPath ? "path" : "fallback"}:${dir}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const candidate = join(dir, "h2a");
    if (fromPath) {
      if (isPathExecutableCandidate(candidate, options.excludeRealpath)) {
        return candidate;
      }
    } else if (isTrustedFallbackCandidate(candidate, prefixRoot, options.excludeRealpath, rejected)) {
      return candidate;
    }
  }
  return null;
}

function isOwnedNonWorldWritableDir(dirPath: string): boolean {
  if (!dirPath || !isAbsolute(dirPath)) return false;
  try {
    const st = statSync(dirPath);
    if (!st.isDirectory() || (st.mode & 0o002) !== 0) return false;
    if (typeof process.getuid === "function") {
      const uid = process.getuid();
      if (st.uid !== uid && st.uid !== 0) return false;
    }
    const real = realpathSync(dirPath);
    const realSt = statSync(real);
    if (!realSt.isDirectory() || (realSt.mode & 0o002) !== 0) return false;
    if (typeof process.getuid === "function") {
      const uid = process.getuid();
      if (realSt.uid !== uid && realSt.uid !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export interface LocalBinFallbackDiagnostics {
  linked?: string | null;
  rejected?: string[];
  warning?: string;
}

/**
 * Best-effort PATH fallback link: when an executable `h2a` exists inside `$HOME`
 * (`~/.npm-global/bin/h2a`, `~/.local/share/h2a/upgrade/current/bin/h2a`, or
 * `~/.local/share/pnpm/h2a`), ensure `~/.local/bin` exists (`0o700`) and link
 * `~/.local/bin/h2a` (healing a broken symlink under `$HOME` if present).
 * Consumes `resolveH2aExecutable` with `onlyHomeFallbacks: true` (never trusts
 * `H2A_PREFIX`) and logs the created/healed link (or actionable `chmod go-w`
 * rejection diagnostics when a candidate exists but is group/other-writable)
 * to `stderr`.
 */
export function ensureLocalBinH2aFallback(
  home: string,
  _env: NodeJS.ProcessEnv = process.env,
  stderr: { write(text: string): void } = process.stderr,
  diagnostics?: LocalBinFallbackDiagnostics
): string | null {
  if (!home || !isAbsolute(home)) return null;
  let realHome: string;
  try {
    realHome = realpathSync(home);
  } catch {
    return null;
  }
  const rejected: string[] = [];
  const target = resolveH2aExecutable(
    { HOME: home, PATH: "" },
    { onlyHomeFallbacks: true, rejected }
  );
  if (!target) {
    if (rejected.length > 0) {
      const warning = `PATH fallback not linked: ${rejected.join("; ")}`;
      if (diagnostics) {
        diagnostics.linked = null;
        diagnostics.rejected = rejected;
        diagnostics.warning = warning;
      }
      try {
        stderr.write(`h2a registry bootstrap: ${warning}\n`);
      } catch {
        /* ignore stderr write failure */
      }
    }
    return null;
  }
  try {
    const realTarget = realpathSync(target);
    if (!realTarget.startsWith(`${realHome}${sep}`)) return null;
  } catch {
    return null;
  }

  const localDir = join(home, ".local");
  const localBin = join(localDir, "bin");
  try {
    if (!existsSync(localBin)) {
      mkdirSync(localBin, { recursive: true, mode: 0o700 });
    }
    if (!isOwnedNonWorldWritableDir(localBin)) return null;
  } catch {
    return null;
  }

  const linkPath = join(localBin, "h2a");
  try {
    const lst = lstatSync(linkPath);
    if (lst.isSymbolicLink() && !existsSync(linkPath)) {
      const rawTarget = readlinkSync(linkPath);
      const resolvedBroken = resolve(localBin, rawTarget);
      const relFromHome = resolvedBroken.startsWith(`${realHome}${sep}`)
        ? resolvedBroken.slice(realHome.length + 1)
        : resolvedBroken.startsWith(`${resolve(home)}${sep}`)
          ? resolvedBroken.slice(resolve(home).length + 1)
          : null;
      if (relFromHome !== null && /(^|[\\/])h2a([-_.][^\\/]*)?([\\/]|$)/i.test(relFromHome)) {
        unlinkSync(linkPath);
      } else {
        return null;
      }
    } else {
      return null;
    }
  } catch {
    /* linkPath is absent: proceed */
  }
  try {
    symlinkSync(target, linkPath);
    if (diagnostics) diagnostics.linked = linkPath;
    try {
      stderr.write(`h2a registry bootstrap: linked PATH fallback ${linkPath} -> ${target}\n`);
    } catch {
      /* ignore stderr write failure */
    }
    return linkPath;
  } catch {
    return null;
  }
}

/**
 * Resolve the host config path and installed plugin directory for a plugin-hosted
 * `registry-bridge serve` invocation so `--auto-upgrade` can idempotently
 * re-bootstrap an absent default lock or report the exact owner command.
 */
export function resolveHostPluginContext(
  host: RegistryHost,
  profile: string,
  flags: Record<string, string> = {},
  env: NodeJS.ProcessEnv = process.env
): { configPath: string | null; pluginDir: string | null; error?: string } {
  const rawHome = env.HOME?.trim() || null;
  const home = rawHome && isAbsolute(rawHome) ? rawHome : null;
  let configPath: string | null = flags["config"]?.trim() || null;
  if (configPath && !isAbsolute(configPath)) configPath = null;
  if (!configPath && home) {
    if (host === "claude") {
      configPath = resolveClaudeConfigPath(home, env);
    } else if (host === "codex") {
      const codexHome = resolveCodexConfigRoot(home, env);
      configPath = join(codexHome, "config.toml");
    }
  }

  let pluginDir: string | null = null;
  let error: string | undefined;
  const explicitPluginDir = flags["plugin-dir"]?.trim();
  if (explicitPluginDir && isAbsolute(explicitPluginDir)) {
    if (home && (host === "claude" || host === "codex")) {
      const hostRoot = host === "claude" ? resolveClaudeConfigRoot(home, env) : resolveCodexConfigRoot(home, env);
      const pluginsBase = join(hostRoot, "plugins");
      try {
        const realCandidate = realpathSync(explicitPluginDir);
        const realPluginsBase = realpathSync(pluginsBase);
        if (realCandidate.startsWith(`${realPluginsBase}${sep}`)) {
          readPluginDeclaration(host, explicitPluginDir, profile);
          pluginDir = explicitPluginDir;
        } else {
          error = `--plugin-dir (${explicitPluginDir}) is outside ${pluginsBase}`;
        }
      } catch (err) {
        error = (err as Error).message;
      }
    } else {
      error = "--plugin-dir is not inside a trusted host plugins directory";
    }
  } else if (host === "claude" && env.CLAUDE_PLUGIN_ROOT?.trim()) {
    const candidateRoot = env.CLAUDE_PLUGIN_ROOT.trim();
    if (isAbsolute(candidateRoot) && home) {
      const claudeRoot = resolveClaudeConfigRoot(home, env);
      const pluginsBase = join(claudeRoot, "plugins");
      try {
        const realCandidate = realpathSync(candidateRoot);
        const realPluginsBase = realpathSync(pluginsBase);
        if (realCandidate.startsWith(`${realPluginsBase}${sep}`)) {
          readPluginDeclaration("claude", candidateRoot, profile);
          pluginDir = candidateRoot;
        } else {
          error = `CLAUDE_PLUGIN_ROOT (${candidateRoot}) is outside ${pluginsBase}`;
        }
      } catch (err) {
        error = (err as Error).message;
      }
    } else {
      error = "CLAUDE_PLUGIN_ROOT is not a valid Claude plugins directory";
    }
  }

  if (!pluginDir && !error && home) {
    const verifyCandidateDir = (dir: string): boolean => {
      try {
        if (!statSync(dir).isDirectory()) return false;
        readPluginDeclaration(host, dir, profile);
        return true;
      } catch {
        return false;
      }
    };
    if (host === "claude") {
      const claudeRoot = resolveClaudeConfigRoot(home, env);
      const installedPath = join(claudeRoot, "plugins", "installed_plugins.json");
      let hadInstalledEntries = false;
      try {
        const installed = JSON.parse(readFileSync(installedPath, "utf8")) as Record<string, unknown>;
        const plugins = isPlainObject(installed["plugins"]) ? installed["plugins"] : {};
        const entries = plugins["h2a@sentropic"];
        if (Array.isArray(entries)) {
          const validPaths: string[] = [];
          for (const item of entries) {
            if (
              isPlainObject(item) &&
              typeof item["installPath"] === "string" &&
              isAbsolute(item["installPath"]) &&
              existsSync(item["installPath"])
            ) {
              validPaths.push(resolve(item["installPath"]));
            }
          }
          const uniquePaths = [...new Set(validPaths)];
          if (uniquePaths.length > 1) {
            return {
              configPath,
              pluginDir: null,
              error: `ambiguous plugin cache: multiple active installPath entries in ${installedPath}`
            };
          }
          if (uniquePaths.length === 1) {
            hadInstalledEntries = true;
            try {
              readPluginDeclaration("claude", uniquePaths[0] as string, profile);
              pluginDir = uniquePaths[0] as string;
            } catch (err) {
              return { configPath, pluginDir: null, error: (err as Error).message };
            }
          }
        }
      } catch {
        /* fall back to cache directory scan */
      }
      if (!pluginDir && !hadInstalledEntries) {
        const cacheBase = join(claudeRoot, "plugins", "cache", "sentropic", "h2a");
        pluginDir = findVerifiedPluginVersionDir(cacheBase, "claude", verifyCandidateDir);
      }
    } else if (host === "codex") {
      const codexHome = resolveCodexConfigRoot(home, env);
      const cacheBase = join(codexHome, "plugins", "cache", "sentropic", "h2a");
      pluginDir = findVerifiedPluginVersionDir(cacheBase, "codex", verifyCandidateDir);
    }
  }
  return { configPath, pluginDir, ...(error ? { error } : {}) };
}

function throwConfigConflictError(cfgPath: string, message: string): never {
  throw Object.assign(new RegistryError("invalid_entry", message), { conflictConfigPath: cfgPath });
}

function assertCleanHostConfigForPluginRebootstrap(host: RegistryHost, cfgPath: string, profile: string): void {
  const receiptPath = receiptPathFor(cfgPath);
  if (existsSync(receiptPath)) {
    let rawReceipt: unknown;
    try {
      rawReceipt = JSON.parse(readFileSync(receiptPath, "utf8")) as unknown;
    } catch (err) {
      throwConfigConflictError(
        cfgPath,
        `unreadable install receipt at ${receiptPath} (${(err as Error).message}); refusing auto re-bootstrap`
      );
    }
    if (!isPlainObject(rawReceipt)) {
      throwConfigConflictError(cfgPath, `malformed install receipt at ${receiptPath}; refusing auto re-bootstrap`);
    }
    const recordedMechanism = rawReceipt["mechanism"] ?? "file";
    if (recordedMechanism !== "plugin") {
      throwConfigConflictError(
        cfgPath,
        `conflicting mechanism ${JSON.stringify(recordedMechanism)} recorded for host=${host} profile=${profile} ` +
        `at ${receiptPath}; plugin re-bootstrap refused (duplicate mechanism)`
      );
    }
    if (rawReceipt["host"] !== host || (rawReceipt["profile"] ?? "default") !== profile) {
      throwConfigConflictError(
        cfgPath,
        `existing receipt at ${receiptPath} belongs to host=${String(rawReceipt["host"])} profile=${String(rawReceipt["profile"] ?? "default")}, ` +
        `not host=${host} profile=${profile}; refusing auto re-bootstrap`
      );
    }
  }

  if (!existsSync(cfgPath)) return;
  const rawConfig = readFileSync(cfgPath, "utf8");
  if (host === "claude") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawConfig) as unknown;
    } catch (err) {
      throwConfigConflictError(
        cfgPath,
        `host config at ${cfgPath} is not valid JSON (${(err as Error).message}); refusing auto re-bootstrap`
      );
    }
    if (!isPlainObject(parsed)) {
      throwConfigConflictError(cfgPath, `host config at ${cfgPath} is not a JSON object; refusing auto re-bootstrap`);
    }
    if (parsed["mcpServers"] !== undefined && !isPlainObject(parsed["mcpServers"])) {
      throwConfigConflictError(cfgPath, `host config at ${cfgPath} has invalid mcpServers; refusing auto re-bootstrap`);
    }
    const mcpServers = parsed["mcpServers"] as Record<string, unknown> | undefined;
    if (mcpServers && Object.prototype.hasOwnProperty.call(mcpServers, BRIDGE_SERVER_KEY)) {
      const existingServer = mcpServers[BRIDGE_SERVER_KEY];
      if (isLegacyDirectJson(existingServer) && legacyJsonDeviation(existingServer as Record<string, unknown>) === null) {
        throwConfigConflictError(
          cfgPath,
          `conflicting mechanism: legacy direct h2a entry in host config at ${cfgPath} (mcpServers.${BRIDGE_SERVER_KEY}); refusing plugin auto re-bootstrap`
        );
      }
      throwConfigConflictError(
        cfgPath,
        `conflicting mechanism: foreign h2a entry in host config at ${cfgPath} (mcpServers.${BRIDGE_SERVER_KEY}); refusing plugin auto re-bootstrap`
      );
    }
  } else if (host === "codex") {
    const codexServers = readCodexServers(rawConfig);
    const h2aServers = codexServers.filter((s) => isCodexH2aServerName(s.name));
    if (h2aServers.length > 0) {
      if (h2aServers.some((s) => isCodexLegacyDirectServer(s))) {
        throwConfigConflictError(
          cfgPath,
          `conflicting mechanism: legacy direct h2a entry in host config at ${cfgPath} (mcp_servers.h2a); refusing plugin auto re-bootstrap`
        );
      }
      throwConfigConflictError(
        cfgPath,
        `conflicting mechanism: foreign h2a entry in host config at ${cfgPath} (mcp_servers.h2a); refusing plugin auto re-bootstrap`
      );
    }
  }
}

/**
 * Dedicated auto re-bootstrap for `registry-bridge serve --auto-upgrade`:
 * - validates the installed plugin declaration;
 * - validates the existing receipt (if present) without ever writing or overwriting it;
 * - validates the host config (`configPath`, plus `~/.config/claude/mcp.json` on Claude)
 *   to refuse on invalid JSON/TOML or any legacy/foreign/file `h2a` server declaration;
 * - never touches `~/.local/bin/h2a`;
 * - atomically provisions ONLY `defaultPluginBridgeLockPath(host, profile)`.
 */
export function rebootstrapMissingPluginLock(options: PluginInstallOptions): {
  lockPath: string;
  lockAction: "provisioned" | "already-present";
} {
  assertRegistryHost(options.host);
  if (options.host !== "claude" && options.host !== "codex") {
    throw new RegistryError("unsupported_host", `no qualified plugin adapter for host=${options.host}; plugin mechanism exists for claude and codex`);
  }
  const profile = options.profile ?? "default";
  if (!options.pluginDir) {
    throw new RegistryError("invalid_entry", "plugin re-bootstrap needs --plugin-dir <installed package root>");
  }
  const declaration = readPluginDeclaration(options.host, options.pluginDir, profile);

  if (options.configPath) {
    assertCleanHostConfigForPluginRebootstrap(options.host, options.configPath, profile);
  }
  if (options.host === "claude") {
    try {
      const secondaryClaudeConfig = join(pluginBridgeConfigBase(), "claude", "mcp.json");
      if (!options.configPath || resolve(secondaryClaudeConfig) !== resolve(options.configPath)) {
        assertCleanHostConfigForPluginRebootstrap("claude", secondaryClaudeConfig, profile);
      }
    } catch (err) {
      if (err instanceof RegistryError) throw err;
    }
  }

  if (!options.h2aEntry || !options.trackEntry) {
    throw new RegistryError("invalid_entry", "plugin re-bootstrap needs the packed entries to provision the default lock");
  }
  const lockPath = defaultPluginBridgeLockPath(options.host, profile);
  const bridgeArgsForLock = declaration.entry.args.includes("registry-bridge")
    ? declaration.entry.args.slice(declaration.entry.args.indexOf("registry-bridge"))
    : declaration.entry.args;
  const lockAction = provisionBridgeLock({
    lockPath,
    host: options.host,
    profile,
    bridge: { command: "h2a", args: bridgeArgsForLock },
    h2aEntry: options.h2aEntry,
    trackEntry: options.trackEntry
  }).action;
  return { lockPath, lockAction };
}

interface CachedDescriptorRecord {
  readonly packageName: string;
  readonly packageVersion: string;
}

function collectTrustedPluginUpgradeMetadata(
  host: "claude" | "codex",
  profile: string,
  declaration: PluginDeclaration,
  configPath?: string
): { versions: Set<string>; cachedEntriesById: Map<string, Map<string, CachedDescriptorRecord>> } {
  const versions = new Set<string>();
  const cachedEntriesById = new Map<string, Map<string, CachedDescriptorRecord>>();
  if (isPublishedPackageVersion(declaration.pluginVersion)) {
    versions.add(declaration.pluginVersion);
  }
  const addCachedEntriesFromDir = (pluginDir: string): void => {
    const entriesPath = join(pluginDir, "registry", "entries.v1.json");
    if (!existsSync(entriesPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(entriesPath, "utf8")) as { entries?: unknown };
      if (!Array.isArray(parsed?.entries)) return;
      for (const rawEntry of parsed.entries) {
        if (!isPlainObject(rawEntry) || typeof rawEntry["id"] !== "string" || !isPlainObject(rawEntry["publisher"])) continue;
        const pub = rawEntry["publisher"];
        if (
          typeof pub["packageName"] !== "string" ||
          !isPublishedPackageVersion(pub["packageVersion"])
        ) {
          continue;
        }
        try {
          const digest = digestDescriptor(rawEntry as unknown as RegistryEntry);
          let map = cachedEntriesById.get(rawEntry["id"]);
          if (!map) {
            map = new Map<string, CachedDescriptorRecord>();
            cachedEntriesById.set(rawEntry["id"], map);
          }
          map.set(digest, {
            packageName: pub["packageName"],
            packageVersion: pub["packageVersion"]
          });
        } catch {
          /* ignore invalid cached descriptor */
        }
      }
    } catch {
      /* ignore unreadable cached entries */
    }
  };
  addCachedEntriesFromDir(dirname(dirname(declaration.manifestPath)));
  if (configPath) {
    const receipt = readInstallReceipt(configPath);
    if (
      receipt &&
      receipt["mechanism"] === "plugin" &&
      receipt["host"] === host &&
      (receipt["profile"] ?? "default") === profile &&
      isPlainObject(receipt["plugin"]) &&
      isPublishedPackageVersion(receipt["plugin"]["version"])
    ) {
      versions.add(receipt["plugin"]["version"]);
    }
  }
  const home = process.env.HOME?.trim();
  if (home && isAbsolute(home)) {
    const hostRoot = host === "claude" ? resolveClaudeConfigRoot(home) : resolveCodexConfigRoot(home);
    const cacheBase = join(hostRoot, "plugins", "cache", "sentropic", "h2a");
    try {
      for (const entry of readdirSync(cacheBase)) {
        const candidateDir = join(cacheBase, entry);
        try {
          if (!statSync(candidateDir).isDirectory()) continue;
          const sibling = readPluginDeclaration(host, candidateDir, profile);
          if (isPublishedPackageVersion(sibling.pluginVersion)) {
            versions.add(sibling.pluginVersion);
          }
          addCachedEntriesFromDir(candidateDir);
        } catch {
          /* ignore unverified cache directory */
        }
      }
    } catch {
      /* cache dir absent */
    }
  }
  return { versions, cachedEntriesById };
}

/**
 * Cryptographically verified in-place refresh of a default plugin bridge lock
 * after a global `h2a` package version upgrade (e.g. 0.98.10 -> 0.98.11) when
 * invoked via `registry-bridge serve --auto-upgrade` (explicit opt-in) or via
 * the explicit `h2a doctor --repair` convergence (both hosts).
 *
 * Delegates durable backup (`.quarantine-*`), atomic replacement, and rotation
 * journal logging (`.rotations.jsonl`) to `rotateBridgeLock` in `bridge-lock.ts`.
 */
export function refreshUpgradedPluginLock(
  options: PluginInstallOptions & { memoryEntry?: RegistryEntry }
): {
  refreshed: boolean;
  lockPath: string;
  priorVersions?: string[];
  quarantinePath?: string;
  backupPath?: string;
  journalPath?: string;
  reason?: string;
} {
  assertRegistryHost(options.host);
  if (options.host !== "claude" && options.host !== "codex") {
    return { refreshed: false, lockPath: "" };
  }
  const profile = options.profile ?? "default";
  const lockPath = defaultPluginBridgeLockPath(options.host, profile);
  if (!options.pluginDir || !options.h2aEntry || !options.trackEntry || !existsSync(lockPath)) {
    return { refreshed: false, lockPath };
  }
  const declaration = readPluginDeclaration(options.host, options.pluginDir, profile);
  if (options.configPath) {
    assertCleanHostConfigForPluginRebootstrap(options.host, options.configPath, profile);
  }
  if (options.host === "claude") {
    try {
      const secondaryClaudeConfig = join(pluginBridgeConfigBase(), "claude", "mcp.json");
      if (!options.configPath || resolve(secondaryClaudeConfig) !== resolve(options.configPath)) {
        assertCleanHostConfigForPluginRebootstrap("claude", secondaryClaudeConfig, profile);
      }
    } catch (err) {
      if (err instanceof RegistryError) throw err;
    }
  }

  const installedVersion = currentCliVersion();
  const { versions: trustedVersions, cachedEntriesById } = collectTrustedPluginUpgradeMetadata(
    options.host,
    profile,
    declaration,
    options.configPath || undefined
  );
  const matchedPriorVersions = new Set<string>();

  try {
    const result = rotateBridgeLock({
      lockPath,
      host: options.host,
      profile,
      h2aEntry: options.h2aEntry,
      trackEntry: options.trackEntry,
      ...(options.memoryEntry ? { memory: { entry: options.memoryEntry, config: {} } } : {}),
      actor: `refreshUpgradedPluginLock(${options.host})`,
      reason: "verified-plugin-upgrade",
      verifyPriorDigest: ({ id, priorDigest, packed, expectedPackageName, installedVersion: targetVersion }) => {
        const expectedPublisher = expectedPackageName;
        for (const candidateVersion of trustedVersions) {
          if (!isPublishedPackageVersion(candidateVersion) || !isStrictlyNewerSemver(targetVersion, candidateVersion)) {
            continue;
          }
          try {
            const candidateDigest = digestDescriptor({
              ...packed,
              publisher: { ...packed.publisher, packageName: expectedPublisher, packageVersion: candidateVersion }
            });
            if (priorDigest === candidateDigest) {
              matchedPriorVersions.add(candidateVersion);
              return { priorVersion: candidateVersion, reason: "trusted-plugin-version" };
            }
          } catch {
            /* ignore invalid candidate version */
          }
        }
        const cached = cachedEntriesById.get(id)?.get(priorDigest);
        if (
          cached &&
          cached.packageName === expectedPublisher &&
          isPublishedPackageVersion(cached.packageVersion) &&
          isStrictlyNewerSemver(targetVersion, cached.packageVersion)
        ) {
          matchedPriorVersions.add(cached.packageVersion);
          return { priorVersion: cached.packageVersion, reason: "cached-same-publisher-descriptor" };
        }
        if (trustedVersions.size > 0) {
          const shipped = PRIOR_SHIPPED_ENTRY_DIGESTS.get(priorDigest);
          if (
            shipped &&
            shipped.id === id &&
            shipped.packageName === expectedPublisher &&
            isPublishedPackageVersion(shipped.packageVersion) &&
            isStrictlyNewerSemver(targetVersion, shipped.packageVersion)
          ) {
            matchedPriorVersions.add(shipped.packageVersion);
            return { priorVersion: shipped.packageVersion, reason: "prior-shipped-published-release" };
          }
        }
        void installedVersion;
        return null;
      }
    });
    if (!result.rotated) {
      return { refreshed: false, lockPath };
    }
    return {
      refreshed: true,
      lockPath,
      priorVersions: [...matchedPriorVersions],
      ...(result.backupPath ? { quarantinePath: result.backupPath, backupPath: result.backupPath } : {}),
      ...(result.journalPath ? { journalPath: result.journalPath } : {})
    };
  } catch (err) {
    if (err instanceof RegistryError && err.code === "restore_failed") {
      throw err;
    }
    return {
      refreshed: false,
      lockPath,
      reason: (err as Error).message
    };
  }
}

/**
 * Plugin-mechanism install: verify the installed plugin declaration, then
 * provision the per-host/profile default lock and record the receipt
 * (mechanism, plugin identity, lock location). Verification edits neither
 * the plugin cache nor the host config: only the receipt (next to the host
 * config), the default lock, and a best-effort `~/.local/bin/h2a` PATH fallback
 * symlink are written. A file-mechanism receipt for the same host/profile
 * refuses as a duplicate mechanism, and conversely.
 */
export function verifyPluginInstall(options: PluginInstallOptions): InstallResult {
  assertRegistryHost(options.host);
  if (options.host !== "claude" && options.host !== "codex") {
    throw new RegistryError("unsupported_host", `no qualified plugin adapter for host=${options.host}; plugin mechanism exists for claude and codex`);
  }
  const profile = options.profile ?? "default";
  if (!options.pluginDir) {
    throw new RegistryError("invalid_entry", "plugin verification needs --plugin-dir <installed package root>");
  }
  const declaration = readPluginDeclaration(options.host, options.pluginDir, profile);
  const receiptPath = receiptPathFor(options.configPath);
  const existing = readInstallReceipt(options.configPath);
  if (
    existing &&
    existing["host"] === options.host &&
    (existing["profile"] ?? "default") === profile &&
    (existing["mechanism"] ?? "file") !== "plugin"
  ) {
    throw new RegistryError(
      "invalid_entry",
      `conflicting mechanism ${JSON.stringify(existing["mechanism"] ?? "file")} recorded for host=${options.host} profile=${profile} ` +
      `at ${receiptPath}; plugin install refused (duplicate mechanism)`
    );
  }
  if (!options.h2aEntry || !options.trackEntry) {
    throw new RegistryError("invalid_entry", "plugin verification needs the packed entries to provision the default lock");
  }
  const lockPath = defaultPluginBridgeLockPath(options.host, profile);
  let quarantinePath: string | undefined;
  if (existsSync(lockPath)) {
    try {
      readBridgeLock(lockPath);
    } catch (err) {
      // A lock that selects sentropic.engram.memory throws `missing_binding`
      // when read without memoryEntry; it is a valid lock, not corruption.
      if ((err as { code?: string }).code !== "missing_binding") {
        const q = quarantineBridgeLock(lockPath, {
          reason: "corrupt-lock-heal",
          forceQuarantineCorrupt: true
        });
        if (q.action === "error") {
          throw new RegistryError("restore_failed", `failed to quarantine corrupt lock at ${lockPath}: ${q.error ?? "unknown error"}`);
        }
        if (q.quarantinePath) quarantinePath = q.quarantinePath;
      }
    }
  }
  const bridgeArgsForLock = declaration.entry.args.includes("registry-bridge")
    ? declaration.entry.args.slice(declaration.entry.args.indexOf("registry-bridge"))
    : declaration.entry.args;
  const record = {
    host: options.host,
    profile,
    mechanism: "plugin",
    plugin: { name: declaration.pluginName, version: declaration.pluginVersion, manifest: declaration.manifestPath },
    bridge: declaration.entry,
    lockPath,
    action: "installed"
  };
  const home = process.env.HOME?.trim();
  const fallbackDiag: LocalBinFallbackDiagnostics = {};
  if (home) ensureLocalBinH2aFallback(home, process.env, options.stderr, fallbackDiag);
  const pathFallback =
    fallbackDiag.linked !== undefined || fallbackDiag.warning !== undefined
      ? {
          linked: fallbackDiag.linked ?? null,
          ...(fallbackDiag.warning ? { warning: fallbackDiag.warning } : {}),
          ...(fallbackDiag.rejected && fallbackDiag.rejected.length > 0 ? { rejected: fallbackDiag.rejected } : {})
        }
      : undefined;
  if (existing && deepEqualJson(existing, { format: "h2a.registry-install/v1", ...record })) {
    const lockAction = provisionBridgeLock({
      lockPath,
      host: options.host,
      profile,
      bridge: { command: "h2a", args: bridgeArgsForLock },
      h2aEntry: options.h2aEntry,
      trackEntry: options.trackEntry
    }).action;
    return {
      action: "reinstall-identical",
      receiptPath,
      lockAction,
      ...(quarantinePath ? { quarantinePath } : {}),
      ...(pathFallback ? { pathFallback } : {})
    };
  }
  let backupPath: string | undefined;
  if (existsSync(receiptPath) && (!existing || existing["host"] !== options.host || (existing["profile"] ?? "default") !== profile)) {
    const receiptBackup = `${receiptPath}.backup-${randomUUID()}`;
    writeFileSync(receiptBackup, readFileSync(receiptPath), { flag: "wx", mode: 0o600 });
    backupPath = receiptBackup;
  }
  const lockAction = provisionBridgeLock({
    lockPath,
    host: options.host,
    profile,
    bridge: { command: "h2a", args: bridgeArgsForLock },
    h2aEntry: options.h2aEntry,
    trackEntry: options.trackEntry
  }).action;
  writeReceiptRecord(receiptPath, record);
  return {
    action: "installed",
    receiptPath,
    lockAction,
    ...(backupPath ? { backupPath } : {}),
    ...(quarantinePath ? { quarantinePath } : {}),
    ...(pathFallback ? { pathFallback } : {})
  };
}
