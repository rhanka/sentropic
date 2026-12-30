import { createPublicKey, sign } from "node:crypto";
import { request as httpsRequest } from "node:https";
export const PAGES_ARTIFACT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const FOLLOW_QUESTION_TIMEOUT_MS = 10_000;
export const FOLLOW_MAX_BODY_BYTES = 1024;
export const FOLLOW_INSTANCE_ID = /^[a-z0-9._-]{1,32}:[a-z0-9._-]{1,128}:[0-9a-f]{12}$/;
const KEY_FORM = /^[A-Za-z0-9_-]{43}$/;
const TIME_FORM = /^[1-9][0-9]{12}$/;
const SIGNATURE_FORM = /^[A-Za-z0-9_-]{86}$/;
export type FollowAnswer =
  | { readonly kind: "ok"; readonly state: "on" | "stopped"; readonly waiting: number; readonly latest: number; readonly stored: number }
  | { readonly kind: "invalid_request" | "bad_time" | "bad_signature" | "unknown" | "wrong_site" | "passing" | "aborted" };
export interface FollowHttpResponse { readonly status: number; readonly body: string }
export type FollowRequest = (input: {
  readonly url: string; readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs: number; readonly signal?: AbortSignal;
}) => Promise<FollowHttpResponse>;
export function followPublicKey(privateKeyPem: string): string {
  const { x } = createPublicKey(privateKeyPem).export({ format: "jwk" });
  if (typeof x !== "string" || !KEY_FORM.test(x) || Buffer.from(x, "base64url").toString("base64url") !== x) {
    throw new Error("pages follow: the session key has no Ed25519 public half");
  }
  return x;
}
export function followSignedText(input: {
  readonly origin: string; readonly artifactId: string; readonly instance: string;
  readonly key: string; readonly time: string; readonly stored: string;
}): string {
  return ["pages-follow-v1", "GET", input.origin, input.artifactId, input.instance, input.key, input.time, input.stored].join("\n");
}
export function signFollowText(text: string, privateKeyPem: string): string {
  const signature = sign(null, Buffer.from(text, "utf8"), privateKeyPem).toString("base64url");
  if (!SIGNATURE_FORM.test(signature) || Buffer.from(signature, "base64url").toString("base64url") !== signature) {
    throw new Error("pages follow: the question signature is not canonical");
  }
  return signature;
}
function whole(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}
/** `0`, or the only other form a time may take when it is sent back: 13 digits. */
function timeOrZero(value: unknown): value is number {
  return whole(value) && (value === 0 || TIME_FORM.test(String(value)));
}
function codeOf(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === "object" && parsed !== null && "code" in parsed
      && typeof (parsed as { code: unknown }).code === "string" ? (parsed as { code: string }).code : undefined;
  } catch { return undefined; }
}
/** Sort one answer by the contract table. A 200 of another form, or above 1 KB, is a passing failure. */
export function classifyFollowAnswer(status: number, body: string): FollowAnswer {
  if (status === 200) {
    if (Buffer.byteLength(body, "utf8") > FOLLOW_MAX_BODY_BYTES) return { kind: "passing" };
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { return { kind: "passing" }; }
    if (typeof parsed !== "object" || parsed === null) return { kind: "passing" };
    const { state, waiting, latest, stored } = parsed as Record<string, unknown>;
    if ((state !== "on" && state !== "stopped") || !whole(waiting) || !timeOrZero(latest) || !timeOrZero(stored)
      || (latest === 0) !== (waiting === 0) || (state === "stopped" && (waiting !== 0 || latest !== 0))) {
      return { kind: "passing" };
    }
    return { kind: "ok", state, waiting, latest, stored };
  }
  if (status === 400) return { kind: "invalid_request" };
  if (status === 403) {
    const code = codeOf(body);
    if (code === "bad_time" || code === "bad_signature") return { kind: code };
    return { kind: "wrong_site" };
  }
  if (status === 404) return { kind: codeOf(body) === "follow_unknown" ? "unknown" : "wrong_site" };
  if (status === 408 || status === 425 || status === 429 || (status >= 500 && status < 600)) return { kind: "passing" };
  return { kind: "wrong_site" };
}
function httpsFollowRequest(input: Parameters<FollowRequest>[0]): Promise<FollowHttpResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (value: FollowHttpResponse) => { if (!settled) { settled = true; cleanup(); resolve(value); } };
    const fail = (error: Error) => { if (!settled) { settled = true; cleanup(); reject(error); } };
    const onAbort = () => req.destroy(new Error("pages follow: stopped"));
    const cleanup = () => { clearTimeout(timer); input.signal?.removeEventListener("abort", onAbort); };
    const req = httpsRequest(input.url, { method: "GET", headers: input.headers }, (res) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > FOLLOW_MAX_BODY_BYTES) { done({ status: res.statusCode ?? 0, body: "" }); req.destroy(); return; }
        chunks.push(chunk);
      });
      res.on("end", () => done({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", fail);
    });
    const timer = setTimeout(() => req.destroy(new Error("pages follow: question timed out")), input.timeoutMs);
    req.on("error", fail);
    if (input.signal?.aborted) onAbort();
    else input.signal?.addEventListener("abort", onAbort, { once: true });
    req.end();
  });
}
/** Ask once; programmer errors throw, every network outcome is sorted into a FollowAnswer. */
export async function askFollow(input: {
  readonly origin: string; readonly artifactId: string; readonly instance: string;
  readonly privateKeyPem: string; readonly stored: number;
  readonly now?: () => number; readonly signal?: AbortSignal;
  readonly timeoutMs?: number; readonly request?: FollowRequest;
}): Promise<FollowAnswer> {
  const url = new URL(input.origin);
  if (url.protocol !== "https:" || url.origin !== input.origin) throw new Error("pages follow: site must be an https origin");
  if (!PAGES_ARTIFACT_ID.test(input.artifactId)) throw new Error("pages follow: page is not an artifact identifier");
  if (!FOLLOW_INSTANCE_ID.test(input.instance)) throw new Error("pages follow: instance is not a full instance identifier");
  if (!whole(input.stored) || !(input.stored === 0 || TIME_FORM.test(String(input.stored)))) {
    throw new Error("pages follow: stored must be 0 or a time received from Pages");
  }
  if (input.signal?.aborted) return { kind: "aborted" };
  const key = followPublicKey(input.privateKeyPem);
  const time = String((input.now ?? Date.now)());
  if (!TIME_FORM.test(time)) throw new Error("pages follow: the workstation clock is not a valid time");
  const signature = signFollowText(followSignedText({
    origin: input.origin, artifactId: input.artifactId, instance: input.instance,
    key, time, stored: String(input.stored)
  }), input.privateKeyPem);
  try {
    const response = await (input.request ?? httpsFollowRequest)({
      url: `${input.origin}/api/follow/${input.artifactId}`,
      headers: {
        "x-pages-follow-instance": input.instance,
        "x-pages-follow-key": key,
        "x-pages-follow-time": time,
        "x-pages-follow-stored": String(input.stored),
        "x-pages-follow-signature": signature,
        "user-agent": "sentropic-pages-follow",
        connection: "close"
      },
      timeoutMs: input.timeoutMs ?? FOLLOW_QUESTION_TIMEOUT_MS,
      signal: input.signal
    });
    return classifyFollowAnswer(response.status, response.body);
  } catch {
    return { kind: input.signal?.aborted ? "aborted" : "passing" };
  }
}
