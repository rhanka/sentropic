import { createPublicKey } from "node:crypto";
import type { PhoneArgs } from "../../../../../trunk/index.js";
import type { PhoneKey } from "./phone-code.js";

/** Loaded at the first ceremony: a worker without a phone never needs it. */
const library = () => Promise.all([import("@simplewebauthn/server"), import("@simplewebauthn/server/helpers")]);
const raw = (value: string) => new Uint8Array(Buffer.from(value, "base64url"));
const bytes = (value: Uint8Array | undefined) => Buffer.from(value ?? []).toString("base64url");

/** What the library leaves open: the page itself asked, in a top window, and the flags agree with each other. */
function expected(origin: string, client: string, flags: number) {
  const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw(client))) as Record<string, unknown>;
  if ((data.crossOrigin !== undefined && data.crossOrigin !== false) || data.topOrigin !== undefined) throw new Error("cross-origin");
  // User present (1), user verified (4). Backed up (16) needs backup eligible (8).
  if ((flags & 5) !== 5 || (flags & 24) === 16) throw new Error("flags");
  return { expectedOrigin: origin, expectedRPID: new URL(origin).hostname, requireUserVerification: true };
}

/** The new key, or undefined for any doubt about the ceremony. */
export async function verifyPhoneKey(origin: string, { nonce, id, client, attestation }: PhoneArgs<"allow">):
  Promise<Pick<PhoneKey, "id" | "publicKey" | "be" | "counter"> | undefined> {
  const [server, helpers] = await library();
  try {
    const parsed = helpers.parseAuthenticatorData(helpers.decodeAttestationObject(raw(attestation)).get("authData"));
    const { verified, registrationInfo: info } = await server.verifyRegistrationResponse({
      ...expected(origin, client, parsed.flags.flagsInt), expectedChallenge: nonce, requireUserPresence: true, supportedAlgorithmIDs: [-7],
      response: { id, rawId: id, type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: client, attestationObject: attestation } } });
    if (!verified || info?.fmt !== "none" || info.credential.id !== id || bytes(parsed.credentialID) !== id) return;
    const { publicKey, counter } = info.credential;
    const cose = helpers.decodeCredentialPublicKey(publicKey) as unknown as Map<number, unknown>;
    const point = [cose.get(-2), cose.get(-3)].map(part => part instanceof Uint8Array && part.length === 32 ? bytes(part) : "");
    if (cose.get(1) !== 2 || cose.get(3) !== -7 || cose.get(-1) !== 1) return;
    createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: point[0], y: point[1] } }); // Throws off the curve.
    return { id, publicKey: bytes(publicKey), be: parsed.flags.be, counter };
  } catch { return; }
}

/** The counter to keep after this signature, or undefined. A synced key has no usable counter: its number alone stops a replay. */
export async function verifyPhoneOrder(key: PhoneKey, origin: string, challenge: string,
  { id, client, auth, signature, user }: PhoneArgs<"share">): Promise<number | undefined> {
  const [server] = await library();
  try {
    const flags = raw(auth)[32]!;
    if (id !== key.id || (user !== null && user !== key.user) || ((flags & 8) !== 0) !== key.be) return;
    const { verified, authenticationInfo: info } = await server.verifyAuthenticationResponse({
      ...expected(origin, client, flags), expectedChallenge: challenge,
      credential: { id, publicKey: raw(key.publicKey), counter: key.be ? 0 : key.counter },
      response: { id, rawId: id, type: "public-key", clientExtensionResults: {},
        response: { clientDataJSON: client, authenticatorData: auth, signature, ...(user !== null && { userHandle: user }) } } });
    if (!verified || info.credentialID !== id || (!key.be && key.counter > 0 && info.newCounter <= key.counter)) return;
    return key.be ? key.counter : info.newCounter;
  } catch { return; }
}
