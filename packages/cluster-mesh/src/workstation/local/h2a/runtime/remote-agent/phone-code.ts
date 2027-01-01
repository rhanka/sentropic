import { createHash, randomUUID } from "node:crypto";
import { generateConsentConfirmationCode } from "../../../../consent/tty-prompt.js";
import { PHONE_CODE_FILE, remoteStateFile, type RemoteEnvironment } from "../../../remote-setting.js";
import { replaceDurably } from "../identity/durable.js";

export const PHONE_CODE_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * One use, 14 days. Only its digest is kept, in the private state folder of `sentropic-remote`;
 * the code itself is shown once to the owner. A new code replaces the former one.
 */
export function issuePhoneCode(env: RemoteEnvironment, now = Date.now()): { readonly code: string; readonly expiresAt: string } {
  const code = generateConsentConfirmationCode(10);
  const expiresAt = new Date(now + PHONE_CODE_LIFETIME_MS).toISOString();
  const file = remoteStateFile(env, PHONE_CODE_FILE);
  const digest = createHash("sha256").update(code).digest("hex");
  replaceDurably(`${file}.${randomUUID()}`, file, `${JSON.stringify({ version: 1, digest, expiresAt })}\n`);
  return { code, expiresAt };
}
