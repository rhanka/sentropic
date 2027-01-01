/**
 * What an authorized phone may ask this workstation: list, share and withdraw. The site only relays.
 * Every decision is taken here, and checked again at the last moment, under the locks.
 * Lock order: `remote.json.lock`, then `.exclusions.lock`. Nothing is awaited inside either.
 */
import { randomBytes } from "node:crypto";
import { isPhoneReply, isPhoneRequest, PHONE_MAX_BYTES, type PhoneArgs, type PhoneCode, type PhoneOp, type PhoneReply } from "../../../../../trunk/index.js";
import { withLockSync } from "../../../../shared/locks.js";
import { readRemoteSetting, remoteStateFile } from "../../../remote-setting.js";
import { verifyPhoneKey, verifyPhoneOrder } from "./phone-auth.js";
import { matchPhoneCode, phoneCodeDigest, phoneFingerprint, readPhoneKey, redeemPhoneCode, savePhoneKey, type PhoneKey } from "./phone-code.js";
import { type Revoked, type ShareAllOptions } from "./share-all.js";

export const PHONE_NUMBER_LIFETIME_MS = 120_000;
export const PHONE_CALL_BUDGET_MS = 20_000;
const LIVE_NUMBERS = 8;

export interface PhoneOptions extends ShareAllOptions {
  /** The public origin of the paired site and the scope of the pairing. Never taken from a request. */
  readonly origin: string;
  readonly scope: string;
  readonly revoked: Revoked;
  /** This worker still owns its slot and serves. */
  readonly serving: () => boolean;
  /** Close what a withdrawn session still has open on the link. */
  readonly revokeSession: (sid: string) => unknown;
  /** Elapsed time that counts sleep; null when unreadable. */
  readonly bootNowMs: () => number | null;
  readonly clock: { setTimeout(run: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
}
/** One call on one link, as the trunk client sees it now. */
export interface PhoneLink {
  readonly conn: object;
  /** Why this link may not serve a phone, or nothing. */
  refusal(): PhoneCode | undefined;
  /** A refusal needs no `current`; anything else is sent only while `current` holds. */
  send(body: PhoneReply, current?: () => boolean): boolean;
}
export type PhoneDesk = (link: PhoneLink, body: unknown) => Promise<void>;
/** `check` throws once this call may no longer act. `done` sends its answer. `publish` marks a visible write. */
interface Call { check(): void; done(reply: PhoneReply, key?: PhoneKey): void; publish(): void }
type Use = (args: never, call: Call, live: () => void) => Promise<void>;

class Refusal extends Error { constructor(readonly code: PhoneCode) { super(code); } }
const refuse = (code: PhoneCode): never => { throw new Refusal(code); };
const random = (size: number) => randomBytes(size).toString("base64url");
/** The record of this answer, with the longest sequence number. */
const fits = (body: PhoneReply) => Buffer.byteLength(JSON.stringify({ body, ch: 0, q: "-".repeat(36), s: Number.MAX_SAFE_INTEGER,
  t: "x-phone-result", v: 1 })) <= PHONE_MAX_BYTES;

/** One per worker. Its numbers outlive a link and die with the worker, whose choice and scope never change. */
export function createPhoneDesk(options: PhoneOptions): PhoneDesk {
  const { env, origin, scope } = options;
  const numbers = new Map<string, { readonly op: PhoneOp; readonly at: number; readonly use: Use }>();
  const busy = new WeakSet<object>();
  const pairing = () => readRemoteSetting(env)?.pairing ?? refuse("blocked");
  const savedKey = () => readPhoneKey(env, pairing());
  const locked = <T>(run: () => T) => withLockSync(`${remoteStateFile(env)}.lock`, run);

  function now(): number {
    const at = options.bootNowMs() ?? NaN;
    for (const [nonce, number] of numbers) if (!(at >= number.at && at - number.at < PHONE_NUMBER_LIFETIME_MS)) numbers.delete(nonce);
    return at >= 0 ? at : refuse("unavailable");
  }
  function issue(nonce: string, op: PhoneOp, use: Use): void {
    const at = now();
    if (numbers.size >= LIVE_NUMBERS) refuse("busy");
    numbers.set(nonce, { op, at, use });
  }
  /** One use. `live` throws once the number has expired or served. */
  function spend(op: PhoneOp, args: { readonly nonce: string }, call: Call): Promise<void> {
    const find = () => { now(); const number = numbers.get(args.nonce); return number?.op === op ? number : refuse("expired"); };
    const number = find();
    return number.use(args as never, call, () => { if (find() !== number) refuse("expired"); });
  }
  function begin({ code }: PhoneArgs<"begin">, { done }: Call): void {
    const digest = phoneCodeDigest(code), match = locked(() => matchPhoneCode(env, digest)) ?? refuse("code");
    const nonce = random(32), user = random(16), prior = savedKey()?.id;
    issue(nonce, "allow", async (args: PhoneArgs<"allow">, { check, done, publish }, live) => {
      const made = await verifyPhoneKey(origin, args);
      if (!made || made.id === prior) return refuse("proof");
      const key: PhoneKey = { version: 1, scope, pairing: pairing(), user, ...made };
      locked(() => {
        check();
        live();
        if (savedKey()?.id !== prior) refuse("expired");
        if (matchPhoneCode(env, digest) !== match) refuse("code");
        redeemPhoneCode(env, key, () => { publish(); numbers.clear(); });
      });
      done({ op: "allow", value: { fingerprint: phoneFingerprint(key) } });
    });
    done({ op: "begin", value: { nonce, user } });
  }

  return async (link, body) => {
    const op = (body as { op?: PhoneOp } | null | undefined)?.op as PhoneOp;
    if (!isPhoneReply({ op, code: "bad" })) return; // Not a call this version knows: the site hears nothing.
    if (!isPhoneRequest(body) || busy.has(link.conn)) return void link.send({ op, code: isPhoneRequest(body) ? "busy" : "bad" });
    let over = false, published = false;
    const blocked = () => link.refusal() ?? (options.serving() ? undefined : "blocked");
    const fail = (code: PhoneCode) => { if (!over) link.send({ op, code }); over = true; };
    const call: Call = {
      check() { const code = over ? "unavailable" : blocked(); if (code) refuse(code); },
      publish() { published = true; },
      done(reply, key) {
        call.check();
        if (!isPhoneReply(reply) || !fits(reply)) refuse("unavailable");
        over = link.send(reply, () => !blocked() && (!key || savedKey()?.id === key.id));
        if (!over) refuse("blocked");
      }
    };
    busy.add(link.conn);
    const timer = options.clock.setTimeout(() => fail("unavailable"), PHONE_CALL_BUDGET_MS);
    try {
      call.check();
      if (body.op === "check") {
        const key = savedKey();
        call.done({ op: "check", value: key ? { allowed: true, fingerprint: phoneFingerprint(key) } : { allowed: false } });
      } else if (body.op === "begin") begin(body.args, call);
      else if (body.op === "allow") await spend(body.op, body.args, call);
      else refuse("unavailable");
    } catch (error) {
      if ("nonce" in body.args) numbers.delete(body.args.nonce);
      fail(published ? "uncertain" : error instanceof Refusal ? error.code : "unavailable");
    } finally { options.clock.clearTimeout(timer); busy.delete(link.conn); }
  };
}
