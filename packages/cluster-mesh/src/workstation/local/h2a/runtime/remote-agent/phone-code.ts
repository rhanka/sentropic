import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { lstatSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { isPhoneBytes } from "../../../../../trunk/index.js";
import { generateConsentConfirmationCode } from "../../../../consent/tty-prompt.js";
import { PHONE_CODE_FILE, privateJson, readRemoteSetting, remoteStateFile, type RemoteEnvironment } from "../../../remote-setting.js";
import { LocalRefusal } from "../../../server.js";
import { replaceDurably, syncDirectory } from "../identity/durable.js";

export const PHONE_CODE_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000;
export const PHONE_KEY_FILE = "phone-key.json";

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const present = (file: string) => lstatSync(file, { throwIfNoEntry: false }) !== undefined;
function save(file: string, value: object, onRenamed?: () => void): void {
  replaceDurably(`${file}.${randomUUID()}`, file, `${JSON.stringify(value)}\n`, onRenamed);
}

/**
 * One use, 14 days. Only its digest is kept, in the private state folder of `sentropic-remote`;
 * the code itself is shown once to the owner. A new code replaces the former one.
 */
export function issuePhoneCode(env: RemoteEnvironment, now = Date.now()): { readonly code: string; readonly expiresAt: string } {
  const code = generateConsentConfirmationCode(10);
  const expiresAt = new Date(now + PHONE_CODE_LIFETIME_MS).toISOString();
  save(remoteStateFile(env, PHONE_CODE_FILE), { version: 1, digest: sha256(code), expiresAt });
  return { code, expiresAt };
}

/** The saved code as `digest expiry` when `digest` names it before its end. A damaged file throws. */
export function matchPhoneCode(env: RemoteEnvironment, digest: string, now = Date.now()): string | undefined {
  const file = remoteStateFile(env, PHONE_CODE_FILE);
  if (!present(file)) return;
  const saved = privateJson(file), { expiresAt } = saved;
  if (Object.keys(saved).length !== 3 || saved.version !== 1 || typeof saved.digest !== "string" || !/^[0-9a-f]{64}$/.test(saved.digest) ||
      typeof expiresAt !== "string" || new Date(expiresAt).toISOString() !== expiresAt) throw new LocalRefusal("remote-file-unsafe");
  return timingSafeEqual(Buffer.from(saved.digest), Buffer.from(digest)) && now < Date.parse(expiresAt) ? `${digest} ${expiresAt}` : undefined;
}
export const phoneCodeDigest = (code: string): string => sha256(code);

/** The only key that lists and shares from a phone, for one pairing. It opens nothing by itself. */
export interface PhoneKey {
  readonly version: 1; readonly scope: string; readonly pairing: string; readonly id: string; readonly user: string;
  /** The verified COSE bytes, in base64url. */
  readonly publicKey: string;
  readonly be: boolean; readonly counter: number;
}

/** Takes no lock: the file changes by rename only. The key of another pairing counts as none. A damaged file throws. */
export function readPhoneKey(env: RemoteEnvironment, pairing: string): PhoneKey | undefined {
  const file = remoteStateFile(env, PHONE_KEY_FILE);
  if (!present(file)) return;
  const key = privateJson(file) as unknown as PhoneKey;
  if (Object.keys(key).length !== 8 || key.version !== 1 ||
      ![key.scope, key.pairing].every(value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value)) ||
      typeof key.be !== "boolean" || !isPhoneBytes(key.id, 1, 1023) || !isPhoneBytes(key.user, 16) ||
      !isPhoneBytes(key.publicKey, 1, 1024) || !Number.isInteger(key.counter) || key.counter < 0 || key.counter > 0xffffffff) {
    throw new LocalRefusal("remote-file-unsafe");
  }
  return key.pairing === pairing ? key : undefined;
}

/** Under `remote.json.lock`. */
export function savePhoneKey(env: RemoteEnvironment, key: PhoneKey, onRenamed?: () => void): void {
  save(remoteStateFile(env, PHONE_KEY_FILE), key, onRenamed);
}

/** Under `remote.json.lock`. The code is gone from the disk before the key replaces the former one. */
export function redeemPhoneCode(env: RemoteEnvironment, key: PhoneKey, onRenamed: () => void): void {
  const file = remoteStateFile(env, PHONE_CODE_FILE);
  unlinkSync(file);
  syncDirectory(dirname(file));
  savePhoneKey(env, key, onRenamed);
}

export const phoneFingerprint = (key: PhoneKey): string => sha256(Buffer.from(key.publicKey, "base64url")).slice(0, 16);

/** For `status`: the key of the chosen pairing, or nothing. */
export function savedPhoneFingerprint(env: RemoteEnvironment): string | undefined {
  try {
    const key = readPhoneKey(env, readRemoteSetting(env)?.pairing ?? "");
    return key && phoneFingerprint(key);
  } catch { return; }
}
