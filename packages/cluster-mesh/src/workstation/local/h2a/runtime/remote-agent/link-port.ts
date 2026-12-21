import { isRemoteControlEnabled, isRemoteControlKilledByEnv, REMOTE_CONTROL_DISABLED_REASON } from "./flag.js";
import { readRemoteControlKillFlag } from "./service.js";
export const PANE_LINK_VERSION = "pane-link/1" as const;
export const PANE_LINK_PUBLISH_MAX_BYTES = 64 * 1024; // a snapshot, or one batch of turns, as JSON text
export const PANE_LINK_TEXT_MAX_BYTES = 8 * 1024; // a screen tail, or the text of a `send` or `answer` intent
const MAX_FIELD_BYTES = 256, MAX_TURNS = 256, MAX_INTENTS = 64, MAX_WAIT_MS = 60_000;
export const PANE_LINK_KEYS = ["Enter", "Esc", "Ctrl-C", "Up", "Down", "Left", "Right", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;
export type PaneLinkTurn = Readonly<{ turnId: string; sequence: number; role: string; text?: string; tool?: unknown }>;
/** `remainingMs` is site-relative. Executors must atomically deduplicate effects by `intentId` across claims and retries. */
export type PaneLinkIntent = Readonly<{ intentId: string; sessionRef: string; remainingMs: number }>
  & Readonly<{ kind: "send"; text: string } | { kind: "key"; key: (typeof PANE_LINK_KEYS)[number] } | { kind: "stop" } | { kind: "answer"; decisionRef: string; text: string }>;
export type PaneLinkSettlement = Readonly<{ outcome: "done" } | { outcome: "refused" | "expired"; reason: string }>;
export type PaneLinkFrame = Readonly<{ v: typeof PANE_LINK_VERSION }> & Readonly<
  | { type: "snapshot"; snapshot: unknown }
  | { type: "turns"; sessionRef: string; afterSequence: number; turns: readonly PaneLinkTurn[] }
  | { type: "screen"; sessionRef: string; text: string }
  | { type: "claim"; cursor: string | null; waitMs: number }
  | ({ type: "settle"; intentId: string } & PaneLinkSettlement)>;
export type LinkRefusal = Readonly<{ ok: false; reason: string }>;
export type LinkAck = Readonly<{ ok: true }> | LinkRefusal;
export type LinkClaim = Readonly<{ ok: true; cursor: string | null; intents: readonly PaneLinkIntent[] }> | LinkRefusal;
/** After async preparation, check `beforeExchange` immediately before I/O.
 * Cap the decompressed body at `maxResponseBytes` while reading, before decoding or buffering more. */
export type LinkTransport = Readonly<{ exchange(frame: PaneLinkFrame, options: Readonly<{ maxResponseBytes: number; beforeExchange: LinkGate }>): Promise<string | LinkRefusal>; close(): Promise<void> }>;
export type LinkGate = () => string | undefined; // the refusal reason, or `undefined` when the link may be used
export interface LinkPort {
  publishSnapshot(snapshot: unknown): Promise<LinkAck>;
  publishTurns(sessionRef: string, afterSequence: number, turns: readonly PaneLinkTurn[]): Promise<LinkAck>;
  publishScreen(sessionRef: string, text: string): Promise<LinkAck>;
  claimIntents(cursor: string | null, waitMs: number): Promise<LinkClaim>;
  settleIntent(intentId: string, settlement: PaneLinkSettlement): Promise<LinkAck>;
  close(): Promise<void>;
}
export function remoteLinkGate(root: string, env: Readonly<Record<string, string | undefined>> = process.env): LinkGate {
  return () => (isRemoteControlKilledByEnv(env) || readRemoteControlKillFlag(root).kill ? "killed" : !isRemoteControlEnabled(env) ? REMOTE_CONTROL_DISABLED_REASON : undefined);
}
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const fits = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max && Buffer.byteLength(value, "utf8") <= max;
const isId = (value: unknown): value is string => fits(value, MAX_FIELD_BYTES) && value !== "";
const isText = (value: unknown): value is string => fits(value, PANE_LINK_TEXT_MAX_BYTES);
const isSequence = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const refusal = (reason: string): LinkRefusal => ({ ok: false, reason });
/** Count JSON bytes as they are emitted, and pass only the resulting bounded JSON value to the adapter. */
function boundedJson(input: unknown): string | undefined {
  let remaining = PANE_LINK_PUBLISH_MAX_BYTES;
  const chunks: string[] = [];
  const write = (part: string) => {
    remaining -= Buffer.byteLength(part, "utf8");
    if (remaining < 0) throw new RangeError("publish limit");
    chunks.push(part);
  };
  const atom = (value: unknown) => {
    if (typeof value !== "string") return write(JSON.stringify(value));
    write('"');
    for (const [part] of value.matchAll(/.{1,1024}/gsu)) write(JSON.stringify(part).slice(1, -1));
    write('"');
  };
  const visit = (value: unknown, key: string, prefix: () => void, arrayItem = false): boolean => {
    const toJSON = (value as { toJSON?: unknown } | null | undefined)?.toJSON;
    if (typeof toJSON === "function") value = toJSON.call(value, key);
    const omitted = value === undefined || typeof value === "function" || typeof value === "symbol";
    if (omitted && !arrayItem) return false;
    prefix();
    if (value === null || typeof value !== "object") { atom(omitted ? null : value); return true; }
    const array = Array.isArray(value) ? value : undefined;
    write(array ? "[" : "{");
    let first = true;
    const child = (item: unknown, name: string) => visit(item, name, () => {
      if (!first) write(",");
      first = false;
      if (!array) { atom(name); write(":"); }
    }, array !== undefined);
    if (array) for (let i = 0, length = array.length; i < length; i++) child(array[i], String(i));
    else for (const name in value) if (Object.hasOwn(value, name)) child((value as Record<string, unknown>)[name], name);
    write(array ? "]" : "}");
    return true;
  };
  try { return visit(input, "", () => {}) ? chunks.join("") : undefined; } catch { return undefined; }
}

export function readPaneLinkIntent(value: unknown): PaneLinkIntent | undefined {
  if (!isRecord(value) || !isId(value.intentId) || !isId(value.sessionRef) || typeof value.remainingMs !== "number" || !(value.remainingMs > 0 && value.remainingMs <= 60_000)) return undefined;
  const base = { intentId: value.intentId, sessionRef: value.sessionRef, remainingMs: value.remainingMs };
  const key = PANE_LINK_KEYS.find((candidate) => candidate === value.key);
  if (value.kind === "send" && isText(value.text) && value.text !== "") return { ...base, kind: "send", text: value.text };
  if (value.kind === "key" && key !== undefined) return { ...base, kind: "key", key };
  if (value.kind === "stop") return { ...base, kind: "stop" };
  if (value.kind === "answer" && isId(value.decisionRef) && isText(value.text)) return { ...base, kind: "answer", decisionRef: value.decisionRef, text: value.text };
  return undefined;
}

export function createLinkPort(transport: LinkTransport, gate: LinkGate): LinkPort {
  const v = PANE_LINK_VERSION;
  const send = async (frame: PaneLinkFrame, invalid?: string): Promise<(Record<string, unknown> & { ok: true }) | LinkRefusal> => {
    await Promise.resolve();
    const refused = gate() ?? invalid;
    if (refused !== undefined) return refusal(refused);
    try {
      const body = await transport.exchange(frame, { maxResponseBytes: PANE_LINK_PUBLISH_MAX_BYTES, beforeExchange: gate });
      if (typeof body !== "string") return refusal(isId(body?.reason) ? body.reason : "link-refused");
      if (!fits(body, PANE_LINK_PUBLISH_MAX_BYTES)) return refusal("link-response-too-large");
      const reply: unknown = JSON.parse(body);
      if (isRecord(reply) && reply.ok === true) return reply as Record<string, unknown> & { ok: true };
      return refusal(isRecord(reply) && isId(reply.reason) ? reply.reason : "link-refused");
    } catch { return refusal("link-unavailable"); }
  };
  const ack = (frame: PaneLinkFrame, invalid?: string): Promise<LinkAck> => send(frame, invalid).then((reply) => (reply.ok ? { ok: true } : reply));
  const settleIntent: LinkPort["settleIntent"] = (intentId, settlement) => {
    const { outcome } = settlement;
    const result = outcome === "done" ? { outcome } : { outcome, reason: settlement.reason };
    const valid = isId(intentId) && (result.outcome === "done" || ((outcome === "refused" || outcome === "expired") && isId(result.reason)));
    return ack({ v, type: "settle", intentId, ...result }, valid ? undefined : "invalid-settle");
  };
  return {
    publishSnapshot: (snapshot) => {
      const json = boundedJson(snapshot);
      return ack({ v, type: "snapshot", snapshot: json === undefined ? null : JSON.parse(json) }, json === undefined ? "snapshot-too-large" : undefined);
    },
    publishTurns: (sessionRef, afterSequence, turns) => {
      const json = Array.isArray(turns) && turns.length <= MAX_TURNS ? boundedJson(turns) : undefined;
      const batch = json === undefined ? [] : JSON.parse(json);
      const valid = isId(sessionRef) && isSequence(afterSequence) && Array.isArray(batch) && batch.length <= MAX_TURNS &&
        batch.every((turn: unknown) => isRecord(turn) && isId(turn.turnId) && isSequence(turn.sequence) && isId(turn.role) && (turn.text === undefined || typeof turn.text === "string"));
      return ack({ v, type: "turns", sessionRef, afterSequence, turns: batch }, json === undefined ? "turns-too-large" : valid ? undefined : "invalid-turns");
    },
    publishScreen: (sessionRef, text) => ack({ v, type: "screen", sessionRef, text }, !isId(sessionRef) ? "invalid-screen" : isText(text) ? undefined : "screen-too-large"),
    claimIntents: async (cursor, waitMs) => {
      const valid = (cursor === null || isId(cursor)) && isSequence(waitMs) && waitMs <= MAX_WAIT_MS;
      const reply = await send({ v, type: "claim", cursor, waitMs }, valid ? undefined : "invalid-claim");
      if (!reply.ok) return reply;
      const stopped = gate();
      if (stopped !== undefined) return refusal(stopped);
      const { cursor: next = cursor, intents: raws } = reply;
      if ((next !== null && !isId(next)) || !Array.isArray(raws) || raws.length > MAX_INTENTS) return refusal("invalid-claim");
      const ids = raws.flatMap((raw: unknown) => isRecord(raw) && typeof raw.intentId === "string" ? [raw.intentId] : []);
      if (new Set(ids).size !== ids.length) return refusal("duplicate-intent");
      const intents: PaneLinkIntent[] = [];
      for (const raw of raws) {
        const intent = readPaneLinkIntent(raw);
        if (intent !== undefined) intents.push(intent);
        else if (isRecord(raw) && isId(raw.intentId)) await settleIntent(raw.intentId, { outcome: "refused", reason: "malformed-intent" });
      }
      const disabled = gate();
      return disabled === undefined ? { ok: true, cursor: next, intents } : refusal(disabled);
    },
    settleIntent,
    close: () => transport.close()
  };
}
