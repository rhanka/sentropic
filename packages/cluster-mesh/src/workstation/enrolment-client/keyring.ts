/**
 * LH-W22 increment 6 — node keyring indexed by `keyId` (WET-2.2 clause 3).
 *
 * Layout under `<configDir>/remote/`. `configDir` is always explicit in tests
 * (a temporary dir); the default resolves to `$XDG_CONFIG_HOME/sentropic/h2a`,
 * else `~/.config/sentropic/h2a`.
 *
 *   keyring/              0700  the keyring directory
 *   keyring/node.json     0600  { version: 1, nodeId, defaultKeyId, createdAt }
 *   keyring/<keyId>.json  0600  { version: 2, keyId, algorithm, publicKeyPem,
 *                                 privateKeyPem, createdAt }
 *   node-key.json         0600  LH-01 single-key file: read once, then removed
 *
 * - `keyId` is the clause 24 fingerprint of the raw 32-byte Ed25519 public
 *   key (`XXXX-XXXX-XXXX-XXXX`), the form instances already use.
 * - The `nodeId` names the account on this workstation, not a key: it lives
 *   in `node.json` and survives a rotation (point P-27).
 * - `defaultKeyId` names the first key created. A rotation never moves it.
 * - A key file is never overwritten: it is published by an exclusive hard
 *   link, so creating a key whose file exists fails and changes nothing.
 * - Every write goes through a temporary file, under the short write lock
 *   `<configDir>/remote/.keyring-write.lock`. That lock guards one write; it
 *   is not the agent lock of increment 8.
 * - Reading never generates a key. It takes the write lock only to take over
 *   a valid LH-01 file, once; a missing keyring leaves the disk untouched.
 * - Key loss (Q-15) stays a named state: `missing` or `invalid`.
 * - Any field outside the lists above makes a file invalid: no token-shaped
 *   field may ride along.
 */

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import { syncDirectory } from "../shared/durable.js";
import { LockTimeoutError, withLockSync } from "../shared/locks.js";
import { extractRawEd25519PublicKeyBase64, formatWET2Fingerprint } from "../shared/key-fingerprint.js";
import { isWireNodeId, wireNodeId } from "../shared/wire-ids.js";

/** LH-01 single-key file, kept only to be taken over. */
export const NODE_KEY_FILE = "node-key.json";
export const NODE_KEY_DIR = "remote";
export const KEYRING_DIR = "keyring";
export const KEYRING_NODE_FILE = "node.json";
export const KEYRING_WRITE_LOCK_FILE = ".keyring-write.lock";

export interface NodeKeyOptions {
  readonly configDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface KeyPairPem {
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
}

export interface KeyringOptions extends NodeKeyOptions {
  /** Source of the new Ed25519 pair. Default: a fresh pair. Tests inject one. */
  readonly keyPairSource?: () => KeyPairPem;
}

export interface KeyringKey extends KeyPairPem {
  readonly keyId: string;
  readonly algorithm: "ed25519";
  readonly createdAt: string;
}

export type KeyringLoadResult =
  | { readonly state: "present"; readonly nodeId: string; readonly defaultKeyId: string; readonly createdAt: string }
  | { readonly state: "missing"; readonly requiresEnrolment: true }
  | { readonly state: "invalid"; readonly requiresEnrolment: true };

export type KeyLoadResult =
  | ({ readonly state: "present" } & KeyringKey)
  | { readonly state: "missing" }
  | { readonly state: "invalid" };

export type KeyCreateRefusal =
  | "keyring-present"
  | "keyring-missing"
  | "keyring-invalid"
  | "keyring-busy"
  | "key-exists"
  | "invalid-key-pair";

export type KeyCreateResult =
  | { readonly ok: true; readonly nodeId: string; readonly key: KeyringKey }
  | { readonly ok: false; readonly reason: KeyCreateRefusal };

export type NodePublicIdentityResult =
  | {
      readonly ok: true;
      readonly nodeId: string;
      readonly keyId: string;
      readonly fingerprint: string;
      readonly publicKeyPem: string;
    }
  | { readonly ok: false; readonly reason: "missing" | "invalid" };

const KEY_ID_RE = /^[A-Z2-7]{4}(?:-[A-Z2-7]{4}){3}$/;
const NODE_FIELDS = ["version", "nodeId", "defaultKeyId", "createdAt"];
const KEY_FIELDS = ["version", "keyId", "algorithm", "publicKeyPem", "privateKeyPem", "createdAt"];
const LEGACY_FIELDS = ["nodeId", "publicKeyPem", "privateKeyPem", "fingerprint", "createdAt", "algorithm", "version"];
const MISSING = { state: "missing", requiresEnrolment: true } as const;
const INVALID = { state: "invalid", requiresEnrolment: true } as const;

interface StoredNode {
  readonly nodeId: string;
  readonly defaultKeyId: string;
  readonly createdAt: string;
}

interface LegacyNodeKey extends KeyPairPem {
  readonly nodeId: string;
  readonly keyId: string;
  readonly createdAt: string;
}

type FileRead<T> =
  | { readonly state: "present"; readonly value: T }
  | { readonly state: "missing" }
  | { readonly state: "invalid" };

interface KeyringPaths {
  readonly remoteDir: string;
  readonly keyringDir: string;
  readonly nodeFile: string;
  readonly legacyFile: string;
  readonly writeLock: string;
}

/**
 * The ONE config-dir resolution every subsystem shares: the keyring, the runner
 * record and the control socket all address the SAME directory, or a verb typed
 * in another terminal reads a store the worker never wrote.
 *
 * A caller that hands over an `env` gets its answer FROM THAT ENV, and this is
 * the only function that may read `process.env` for it. What it will not do is
 * prefer the host environment over the one it was handed: that substitution is
 * how the CLI and the worker computed two different sockets on one machine.
 *
 * The env is used as given, faithfully. A partial env (`{ HOME }` alone) is a
 * caller asking for the home-relative answer, and answering `undefined` from it
 * is the caller's own declaration, not a second resolution.
 */
export function resolveNodeKeyDir(options: NodeKeyOptions = {}): string {
  if (options.configDir !== undefined && options.configDir !== "") return options.configDir;
  const env = options.env ?? process.env;
  const xdg = env["XDG_CONFIG_HOME"]?.trim();
  const base =
    xdg !== undefined && xdg !== ""
      ? xdg
      : options.env === undefined
        ? join(homedir(), ".config")
        : join(env["HOME"] ?? "", ".config");
  return join(base, "sentropic", "h2a");
}

function keyringPaths(options: NodeKeyOptions): KeyringPaths {
  const remoteDir = join(resolveNodeKeyDir(options), NODE_KEY_DIR);
  const keyringDir = join(remoteDir, KEYRING_DIR);
  return {
    remoteDir,
    keyringDir,
    nodeFile: join(keyringDir, KEYRING_NODE_FILE),
    legacyFile: join(remoteDir, NODE_KEY_FILE),
    writeLock: join(remoteDir, KEYRING_WRITE_LOCK_FILE)
  };
}

function keyFilePath(paths: KeyringPaths, keyId: string): string {
  return join(paths.keyringDir, `${keyId}.json`);
}

export function isKeyId(value: unknown): value is string {
  return typeof value === "string" && KEY_ID_RE.test(value);
}

/** Clause 24 fingerprint of an Ed25519 public key. Throws on any other key. */
export function keyIdOfPublicKey(publicKeyPem: string): string {
  return formatWET2Fingerprint(Buffer.from(extractRawEd25519PublicKeyBase64(publicKeyPem), "base64"));
}

/** The `keyId` when both PEMs parse as one Ed25519 pair, else null. */
function keyIdOfPair(pair: KeyPairPem): string | null {
  try {
    const keyId = keyIdOfPublicKey(pair.publicKeyPem);
    const derived = createPublicKey(createPrivateKey(pair.privateKeyPem)).export({ format: "pem", type: "spki" });
    return keyIdOfPublicKey(derived.toString()) === keyId ? keyId : null;
  } catch {
    return null;
  }
}

function newEd25519Pair(): KeyPairPem {
  const pair = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" }
  });
  return { publicKeyPem: pair.publicKey, privateKeyPem: pair.privateKey };
}

/** Parse one JSON object and fail closed on any field outside `allowed`. */
function parseFields(raw: string, allowed: readonly string[]): Record<string, unknown> | null {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return null;
  const r = obj as Record<string, unknown>;
  for (const k of Object.keys(r)) {
    if (!allowed.includes(k)) return null;
  }
  return r;
}

function parseNodeFile(raw: string): StoredNode | null {
  const r = parseFields(raw, NODE_FIELDS);
  if (r === null || r["version"] !== 1) return null;
  const nodeId = r["nodeId"];
  const defaultKeyId = r["defaultKeyId"];
  const createdAt = r["createdAt"];
  if (typeof nodeId !== "string" || !isWireNodeId(nodeId)) return null;
  if (!isKeyId(defaultKeyId) || typeof createdAt !== "string") return null;
  return { nodeId, defaultKeyId, createdAt };
}

function parseKeyFile(raw: string, keyId: string): KeyringKey | null {
  const r = parseFields(raw, KEY_FIELDS);
  if (r === null || r["version"] !== 2 || r["algorithm"] !== "ed25519" || r["keyId"] !== keyId) return null;
  const publicKeyPem = r["publicKeyPem"];
  const privateKeyPem = r["privateKeyPem"];
  const createdAt = r["createdAt"];
  if (typeof publicKeyPem !== "string" || typeof privateKeyPem !== "string" || typeof createdAt !== "string") return null;
  // Both PEMs must parse as one pair, and the file must sit under its own keyId.
  if (keyIdOfPair({ publicKeyPem, privateKeyPem }) !== keyId) return null;
  return { keyId, algorithm: "ed25519", publicKeyPem, privateKeyPem, createdAt };
}

/** LH-01 format: its fingerprint is the SHA-256 hex of the DER/SPKI bytes. */
function parseLegacyFile(raw: string): LegacyNodeKey | null {
  const r = parseFields(raw, LEGACY_FIELDS);
  if (r === null) return null;
  const publicKeyPem = r["publicKeyPem"];
  const privateKeyPem = r["privateKeyPem"];
  const createdAt = r["createdAt"];
  if (typeof r["nodeId"] !== "string" || typeof r["fingerprint"] !== "string") return null;
  if (typeof publicKeyPem !== "string" || typeof privateKeyPem !== "string" || typeof createdAt !== "string") return null;
  const nodeId = wireNodeId(r["nodeId"]);
  const keyId = keyIdOfPair({ publicKeyPem, privateKeyPem });
  if (nodeId === null || keyId === null) return null;
  const der = createPublicKey(publicKeyPem).export({ format: "der", type: "spki" });
  if (createHash("sha256").update(der).digest("hex") !== r["fingerprint"]) return null;
  return { nodeId, keyId, publicKeyPem, privateKeyPem, createdAt };
}

function readFileState<T>(file: string, parse: (raw: string) => T | null): FileRead<T> {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { state: "missing" } : { state: "invalid" };
  }
  const value = parse(raw);
  return value === null ? { state: "invalid" } : { state: "present", value };
}

function serialize(value: object): string {
  return JSON.stringify(value, null, 2) + "\n";
}

function ensureKeyringDir(paths: KeyringPaths): void {
  mkdirSync(paths.keyringDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(paths.keyringDir, 0o700);
  } catch {
    // mode already requested at creation.
  }
}

/**
 * Write `body` to a new 0600 file through a temporary file. Never replaces a
 * file: returns false, with nothing changed, when `file` already exists.
 * Callers hold the write lock.
 */
function publishNewFile(file: string, body: string): boolean {
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmp, file); // atomic, and never replaces a file
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST" || existsSync(file)) return false;
      renameSync(tmp, file); // no hard link on this filesystem
    }
    syncDirectory(dirname(file));
    return true;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Take over a valid LH-01 key file: write the key, write `node.json`, then
 * remove the old file. A step already done is skipped, so an interrupted
 * takeover finishes on the next load without duplicating the key. An invalid
 * or conflicting old file is left as it is: nothing is taken over, nothing is
 * erased, and the caller reports `invalid`. So does a takeover that cannot be
 * written.
 */
function takeOverLegacyKey(paths: KeyringPaths): boolean {
  // Decided before the lock: a corrupt old file creates nothing on disk.
  if (readFileState(paths.legacyFile, parseLegacyFile).state === "invalid") return false;
  try {
    return withLockSync(paths.writeLock, () => {
      const legacy = readFileState(paths.legacyFile, parseLegacyFile);
      if (legacy.state === "missing") return true; // a concurrent load finished it
      if (legacy.state === "invalid") return false;
      const { nodeId, keyId, publicKeyPem, privateKeyPem, createdAt } = legacy.value;
      const node = readFileState(paths.nodeFile, parseNodeFile);
      if (node.state === "invalid") return false;
      if (node.state === "present" && node.value.nodeId !== nodeId) return false;
      const keyFile = keyFilePath(paths, keyId);
      const key = readFileState(keyFile, (raw) => parseKeyFile(raw, keyId));
      if (key.state === "invalid") return false;
      ensureKeyringDir(paths);
      const keyBody = serialize({ version: 2, keyId, algorithm: "ed25519", publicKeyPem, privateKeyPem, createdAt });
      if (key.state === "missing" && !publishNewFile(keyFile, keyBody)) return false;
      const nodeBody = serialize({ version: 1, nodeId, defaultKeyId: keyId, createdAt });
      if (node.state === "missing" && !publishNewFile(paths.nodeFile, nodeBody)) return false;
      // The old file goes last: until here the key is still readable from it.
      rmSync(paths.legacyFile, { force: true });
      syncDirectory(paths.remoteDir);
      return true;
    });
  } catch {
    return false;
  }
}

/** Read the keyring. Never generates; takes over an LH-01 file when present. */
export function loadKeyring(options: NodeKeyOptions = {}): KeyringLoadResult {
  const paths = keyringPaths(options);
  if (existsSync(paths.legacyFile) && !takeOverLegacyKey(paths)) return INVALID;
  const node = readFileState(paths.nodeFile, parseNodeFile);
  if (node.state === "missing") return MISSING;
  if (node.state === "invalid") return INVALID;
  return { state: "present", ...node.value };
}

function parseSpkiPublicKey(
  publicKeyPem: unknown
): { readonly publicKeyPem: string; readonly keyId: string; readonly der: Buffer } | null {
  if (typeof publicKeyPem !== "string" || /private/i.test(publicKeyPem)) {
    return null;
  }
  const trimmed = publicKeyPem.trim();
  if (!trimmed.startsWith("-----BEGIN PUBLIC KEY-----") || !trimmed.endsWith("-----END PUBLIC KEY-----")) {
    return null;
  }
  try {
    const keyObj = createPublicKey(trimmed);
    const der = keyObj.export({ format: "der", type: "spki" });
    const canonical = keyObj.export({ format: "pem", type: "spki" }).toString();
    return { publicKeyPem: canonical, keyId: keyIdOfPublicKey(canonical), der };
  } catch {
    return null;
  }
}

function parsePublicKeyOnly(raw: string, keyId: string): string | null {
  const r = parseFields(raw, KEY_FIELDS);
  const spki = r && r["version"] === 2 && r["algorithm"] === "ed25519" && r["keyId"] === keyId &&
    typeof r["createdAt"] === "string" ? parseSpkiPublicKey(r["publicKeyPem"]) : null;
  return spki !== null && spki.keyId === keyId ? spki.publicKeyPem : null;
}

function parsePublicLegacyOnly(
  raw: string
): Extract<NodePublicIdentityResult, { readonly ok: true }> | null {
  const r = parseFields(raw, LEGACY_FIELDS);
  const nodeId = r && typeof r["nodeId"] === "string" ? wireNodeId(r["nodeId"]) : null;
  const spki = nodeId && r && typeof r["fingerprint"] === "string" &&
    typeof r["createdAt"] === "string" ? parseSpkiPublicKey(r["publicKeyPem"]) : null;
  if (nodeId === null || spki === null || createHash("sha256").update(spki.der).digest("hex") !== r!["fingerprint"]) {
    return null;
  }
  return { ok: true, nodeId, keyId: spki.keyId, fingerprint: spki.keyId, publicKeyPem: spki.publicKeyPem };
}

/** Read the public node identity without creating, migrating, or touching private keys. */
export function readPublicNodeIdentity(options: NodeKeyOptions = {}): NodePublicIdentityResult {
  const paths = keyringPaths(options);
  const legacy = existsSync(paths.legacyFile) ? readFileState(paths.legacyFile, parsePublicLegacyOnly) : null;
  if (legacy !== null && legacy.state !== "present") {
    return { ok: false, reason: "invalid" };
  }
  const node = readFileState(paths.nodeFile, parseNodeFile);
  if (legacy !== null) {
    if (node.state === "missing") {
      return legacy.value;
    }
    if (node.state !== "present" || node.value.nodeId !== legacy.value.nodeId) {
      return { ok: false, reason: "invalid" };
    }
  }
  if (node.state !== "present") {
    return { ok: false, reason: node.state };
  }
  const key = readFileState(
    keyFilePath(paths, node.value.defaultKeyId),
    (raw) => parsePublicKeyOnly(raw, node.value.defaultKeyId)
  );
  if (key.state !== "present") {
    return { ok: false, reason: "invalid" };
  }
  const keyId = node.value.defaultKeyId;
  return { ok: true, nodeId: node.value.nodeId, keyId, fingerprint: keyId, publicKeyPem: key.value };
}

export function loadKey(keyId: string, options: NodeKeyOptions = {}): KeyLoadResult {
  if (!isKeyId(keyId)) return { state: "missing" };
  const read = readFileState(keyFilePath(keyringPaths(options), keyId), (raw) => parseKeyFile(raw, keyId));
  return read.state === "present" ? { state: "present", ...read.value } : read;
}

/** The `keyId` of every key file in the keyring, sorted. */
export function listKeyIds(options: NodeKeyOptions = {}): string[] {
  let names: string[];
  try {
    names = readdirSync(keyringPaths(options).keyringDir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".json") && isKeyId(name.slice(0, -5)))
    .map((name) => name.slice(0, -5))
    .sort();
}

function createKey(options: KeyringOptions, rotation: boolean): KeyCreateResult {
  const paths = keyringPaths(options);
  const pair = (options.keyPairSource ?? newEd25519Pair)();
  const keyId = keyIdOfPair(pair);
  if (keyId === null) return { ok: false, reason: "invalid-key-pair" };
  mkdirSync(paths.remoteDir, { recursive: true, mode: 0o700 });
  try {
    return withLockSync(paths.writeLock, (): KeyCreateResult => {
      // Decided again under the lock: a concurrent writer may have won.
      const node = readFileState(paths.nodeFile, parseNodeFile);
      if (node.state === "invalid") return { ok: false, reason: "keyring-invalid" };
      if (rotation && node.state === "missing") return { ok: false, reason: "keyring-missing" };
      if (!rotation && node.state === "present") return { ok: false, reason: "keyring-present" };
      ensureKeyringDir(paths);
      const key: KeyringKey = {
        keyId,
        algorithm: "ed25519",
        publicKeyPem: pair.publicKeyPem,
        privateKeyPem: pair.privateKeyPem,
        createdAt: new Date().toISOString()
      };
      if (!publishNewFile(keyFilePath(paths, keyId), serialize({ version: 2, ...key }))) {
        return { ok: false, reason: "key-exists" };
      }
      if (node.state === "present") return { ok: true, nodeId: node.value.nodeId, key };
      // The first key created is the default key.
      const nodeId = randomBytes(16).toString("hex");
      const nodeBody = serialize({ version: 1, nodeId, defaultKeyId: keyId, createdAt: key.createdAt });
      if (!publishNewFile(paths.nodeFile, nodeBody)) return { ok: false, reason: "keyring-present" };
      return { ok: true, nodeId, key };
    });
  } catch (err) {
    if (err instanceof LockTimeoutError) return { ok: false, reason: "keyring-busy" };
    throw err;
  }
}

/** Create `node.json` and the default key. Refused unless the keyring is empty. */
export function generateDefaultKey(options: KeyringOptions = {}): KeyCreateResult {
  const ring = loadKeyring(options);
  if (ring.state === "present") return { ok: false, reason: "keyring-present" };
  if (ring.state === "invalid") return { ok: false, reason: "keyring-invalid" };
  return createKey(options, false);
}

/**
 * Create one more key under a new `keyId`. No existing key file is touched,
 * the `nodeId` is kept and `defaultKeyId` does not move.
 */
export function rotateKey(options: KeyringOptions = {}): KeyCreateResult {
  const ring = loadKeyring(options);
  if (ring.state === "missing") return { ok: false, reason: "keyring-missing" };
  if (ring.state === "invalid") return { ok: false, reason: "keyring-invalid" };
  return createKey(options, true);
}

/**
 * Remove the node identity: the default key file, `node.json` and any LH-01
 * file. No other key is touched. Returns true when a file was removed.
 * Increment 7 bounds this by the live records that reference the key.
 */
export function deleteDefaultKey(options: NodeKeyOptions = {}): boolean {
  const paths = keyringPaths(options);
  if (!existsSync(paths.remoteDir)) return false;
  return withLockSync(paths.writeLock, () => {
    const node = readFileState(paths.nodeFile, parseNodeFile);
    const files = node.state === "present" ? [keyFilePath(paths, node.value.defaultKeyId)] : [];
    files.push(paths.nodeFile, paths.legacyFile);
    let removed = false;
    for (const file of files) {
      if (!existsSync(file)) continue;
      rmSync(file, { force: true });
      removed = true;
    }
    return removed;
  });
}
