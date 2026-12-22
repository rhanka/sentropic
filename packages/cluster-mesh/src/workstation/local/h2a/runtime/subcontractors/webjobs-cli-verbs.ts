/**
 * The argument surface of `h2a subcontractor webjob`: the closed flag table, the
 * shape checks and the mutation each verb builds (QA-4 inc 6, r4 §2.2/§3.2).
 *
 * Kept apart from `webjobs-cli.ts` so the door that verifies a request against
 * the ENROLLED key stays readable on its own: that door is where the review
 * found the forgery P0, and it must not be buried in flag plumbing.
 */
import { parseArgs } from "node:util";

// PORT-EDGE: inject (P8)
import {
  deriveWebjobSigner,
  V2_KEYS,
  foldWebjobs,
  projectWebLanes,
  type ExternalJobRecordPort as ExternalJobRecord,
  type ProcessIdentityPort as ProcessIdentity,
  type WebjobCodePort as WebjobCode,
  type WebjobMutationPort as WebjobMutation,
} from "../../inject-ports.js";

import { createLocalStore } from "../local-files/store.js";

export const VERBS = ["enqueue", "start", "heartbeat", "end", "list"] as const;
export type Verb = (typeof VERBS)[number];
const FLAGS = { key: { type: "string" }, queue: { type: "string" }, model: { type: "string" },
  label: { type: "string" }, order: { type: "string" }, pid: { type: "string" }, seq: { type: "string" },
  source: { type: "string" }, "conductor-uuid": { type: "string" }, "exit-code": { type: "string" },
  outcome: { type: "string" }, active: { type: "boolean" }, slot: { type: "string" }, account: { type: "string" }, "hold-reason": { type: "string" },
  /* Consumed by the outer CLI (`resolveRoot` / caller identity), accepted and never re-read. */
  root: { type: "string" }, as: { type: "string" } } as const;
/* The flags the signature covers, in the order the envelope carries them. */
const ARG_NAMES = ["key", "queue", "model", "label", "order", "pid", "seq", "source", "conductor-uuid",
  "exit-code", "outcome", "active", "slot", "account", "hold-reason"];
/* Schema v2 keys (H1b), each on the one verb whose line may carry it, read from the schema's own V2_KEYS.
   P13-4 (P14): computed inside `parseVerb` from the live table — an
   import-time snapshot froze empty when this module evaluated before
   `registerWebjobs`, silently accepting every flag on every verb. */
function v2FlagVerb(): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(V2_KEYS)
    .flatMap(([verb, keys]) => keys.map(name => [name.replace(/[A-Z]/gu, upper => `-${upper.toLowerCase()}`), verb])));
}

/** A refusal: the exit code, plus a static reason the caller may see. */
export class Refusal extends Error {
  constructor(readonly code: WebjobCode, reason: string) { super(reason); }
}

const num = (raw: unknown): number | undefined => {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^[0-9]{1,9}$/u.test(raw)) throw new Refusal(64, "a numeric flag is malformed");
  return Number(raw);
};
const text = (raw: unknown): string | undefined => {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") throw new Refusal(64, "a flag value is malformed");
  return raw;
};
const need = (raw: unknown, name: string): string => {
  const value = text(raw);
  if (value === undefined) throw new Refusal(64, `${name} is required`);
  return value;
};

/** Parse exactly the flags one verb accepts; anything else is a `64`, never echoed. */
export function parseVerb(argv: readonly string[]): { verb: Verb; values: Record<string, unknown> } {
  const verb = argv[0] as Verb;
  if (!VERBS.includes(verb)) throw new Refusal(64, "unknown sub-verb");
  let parsed: { values: Record<string, unknown>; positionals: readonly string[] };
  try {
    parsed = parseArgs({ args: argv.slice(1), options: FLAGS, strict: true, allowPositionals: false });
  } catch (error) {
    /* `parseArgs` quotes the offending flag in its message: rethrow as a static code. */
    throw new Refusal(64, (error as Error).name === "TypeError" ? "unknown flag" : "malformed flag value");
  }
  if (parsed.positionals.length > 0) throw new Refusal(64, "unexpected positional argument");
  if (Object.entries(v2FlagVerb()).some(([flag, on]) => parsed.values[flag] !== undefined && on !== verb)) throw new Refusal(64, "a flag is not accepted on this verb");
  return { verb, values: parsed.values };
}

/** `--order` is a decimal ticket and stays a string, so JCS stays exact (QA-3). */
export const primitiveArgs = (values: Record<string, unknown>) => {
  const out: Record<string, unknown> = {};
  for (const name of ARG_NAMES) if (values[name] !== undefined) out[name] = values[name];
  return out;
};

/** The grant scope a registration records: self-report, or a proxy's target. */
const scopeFor = (agentUuid: string, conductorUuid: string) =>
  conductorUuid === agentUuid ? "webjob.report" as const : `webjob.report:${conductorUuid}` as const;

/** Build the mutation one verb performs, from flags already shape-checked. */
export function mutationFor(verb: Verb, values: Record<string, unknown>,
  identity: { agentUuid: string; keyId: string }, proc: ProcessIdentity): WebjobMutation {
  const base = { key: need(values.key, "--key"), reporterUuid: identity.agentUuid, proc };
  const source = text(values.source);
  if (verb === "enqueue") {
    /* r4 §2.2(2): `enqueue` is web-queue, `init-start` is llm-mesh, and the pair is bijective. */
    if (source === "llm-mesh") throw new Refusal(64, "--source llm-mesh is forbidden on enqueue");
    const conductorUuid = text(values["conductor-uuid"]) ?? identity.agentUuid;
    return { ...base, kind: "enqueue", source: "web-queue", queue: need(values.queue, "--queue") as WebjobMutation["queue"],
      model: need(values.model, "--model") as WebjobMutation["model"], label: need(values.label, "--label") as WebjobMutation["label"],
      order: need(values.order, "--order"), conductorUuid, slot: num(values.slot), account: text(values.account) as WebjobMutation["account"], reporterKeyId: identity.keyId,
      authScope: scopeFor(identity.agentUuid, conductorUuid) };
  }
  if (verb === "start") {
    if (source === undefined) return { ...base, kind: "start" };
    if (source !== "llm-mesh") throw new Refusal(64, "an atomic start is llm-mesh only");
    if (values.queue !== undefined) throw new Refusal(64, "--queue is forbidden on an atomic start");
    const conductorUuid = text(values["conductor-uuid"]) ?? identity.agentUuid;
    return { ...base, kind: "init-start", source: "llm-mesh", model: need(values.model, "--model") as WebjobMutation["model"],
      label: need(values.label, "--label") as WebjobMutation["label"], order: text(values.order), conductorUuid,
      reporterKeyId: identity.keyId, authScope: scopeFor(identity.agentUuid, conductorUuid) };
  }
  if (verb === "heartbeat") {
    const seq = num(values.seq);
    if (seq === undefined) throw new Refusal(64, "--seq is required");
    return { ...base, kind: "heartbeat", seq };
  }
  /* r4 §2.2(3): the outcome is DERIVED from the exit code, so a supplied one is a conflict. */
  const exitCode = num(values["exit-code"]);
  if (text(values.outcome) !== undefined) throw new Refusal(64, "an outcome is derived from the exit code");
  return { ...base, kind: "end", ...(exitCode === undefined ? {} : { exitCode }), holdReason: text(values["hold-reason"]) as WebjobMutation["holdReason"] };
}

/** `ExternalJobListResponseV1`: `conductorName` is resolved at read time from enrolment. */
/** The read seam of `list`: what the fold needs, so this module owns no door state. */
export interface ListBodyDeps { root: string; nowMs: number; bootId: string | undefined;
  isAlive?: (proc: ProcessIdentity) => boolean }

export function listBody(deps: ListBodyDeps, values: Record<string, unknown>) {
  const folded = foldWebjobs(deps.root, { nowMs: deps.nowMs, bootId: deps.bootId,
    ...(deps.isAlive === undefined ? {} : { isAlive: deps.isAlive }) });
  const store = createLocalStore({ root: deps.root, initialize: false });
  const names = new Map<string, string>();
  for (const registered of store.listInstances()) {
    for (const pem of store.listInstanceKeys(registered.instance)) {
      names.set(deriveWebjobSigner(pem).agentUuid, registered.instance);
    }
  }
  const row = (record: ExternalJobRecord) => ({ jobId: record.jobId, source: record.source,
    conductorUuid: record.conductorUuid, conductorName: names.get(record.conductorUuid) ?? null,
    reporterUuid: record.reporterUuid, queue: record.queue ?? null, model: record.model, label: record.label,
    order: record.order ?? null, state: record.state, staleReason: record.staleReason ?? null,
    exitCode: record.exitCode ?? null, enqueuedAt: record.enqueuedAt, startedAt: record.startedAt ?? null,
    endedAt: record.endedAt ?? null, effectiveEndAt: record.effectiveEndAt ?? null, durationMs: record.durationMs,
    slot: record.slot ?? null, account: record.account ?? null, holdReason: record.holdReason ?? null });
  /* `--conductor-uuid` and `--active` are query filters, never an isolation boundary (r2 §0). */
  const conductorUuid = values["conductor-uuid"];
  const jobs = [...folded.records.values()]
    .filter(record => (values.active !== true || record.state === "queued" || record.state === "running") &&
      (conductorUuid === undefined || record.conductorUuid === conductorUuid)).map(row);
  /* Web lanes H2: lanes and usage cover the whole ledger, like the pane, whatever the filters. */
  return { ok: true, v: 1, generatedAt: new Date(deps.nowMs).toISOString(), jobs, ...projectWebLanes(folded, deps.nowMs) };
}
