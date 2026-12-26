import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { H2ASession } from "../session.js";
import { createLocalStore, canonicalAddress, type LocalStore } from "./local-files/index.js";
import { listPresence, localSessionOwner, hasLivePresenceOwner } from "./local-files/presence.js";
import { runScrubbedGitSync, readTrustMachineId, resolveLocalRepoBinding } from "./onboarding-core.js";
import { observeProcess } from "./handover/admission.js";
import { CHILD_MARKERS } from "./trust/role-proof.js";
import { identityKeyPaths } from "./identity/live.js";
import { ownerOperatorKeyId, verifyOperatorPossession } from "./identity/operator-grant.js";
import type { QuarantineCaller } from "./identity/quarantine-grant.js";
import { conductorFor, conductorRootForPath } from "./governance/conductor.js";
import type { H2AEnvelope } from "../types.js";
import { verifyEnvelopeSignature } from "../envelope.js";
import { activeConductorClaims, listConductorClaims } from "./governance/claims.js";
import { checkConductorClaim, handleInbox, handleSend, handleConductor, handleConductorClaim, handleConductorRelease } from "./mcp/handlers.js";
// PORT-EDGE: inject (P8)
import type { PaneSwitchPort as PaneSwitch, H2aRuntimePort } from "../inject-ports.js";
type PaneResult = { ok: true; changed: boolean } | { ok: false; status: string };
export interface SwitchDeps {
  provider?: import("./governance/claims.js").ProviderProof;
  transport?: H2ASession["providerTransport"];
  tracked?: (path: string, file: string) => boolean;
  file?: (path: string) => Buffer; inbox?: typeof handleInbox; signal?: AbortSignal;
  events?: typeof listConductorClaims; lookup?: typeof handleConductor;
  claim?: typeof handleConductorClaim; release?: typeof handleConductorRelease;
  active?: typeof activeConductorClaims; eligible?: typeof checkConductorClaim;
  // PORT-EDGE: inject (P8)
  registry?: H2aRuntimePort["readTempAuditRegistry"];
  resolveConfigPath?: (env: NodeJS.ProcessEnv) => string;
  writePortfolioPin?: (args: { configPath: string; action: "replace"; convId: string; replacement: string; switchProof: PaneSwitch }) =>
    PaneResult | Promise<PaneResult>;
  run?: (args: Record<string, unknown>) => unknown;
  store?: LocalStore; now?: () => number; presence?: typeof listPresence; owns?: (s: H2ASession) => boolean;
  alive?: (s: H2ASession) => boolean; key?: (instance: string) => string; send?: typeof handleSend;
  bind?: (path: string) => ReturnType<typeof resolveLocalRepoBinding>; elect?: typeof conductorFor;
}
type PanePlan = { sourceConvId: string; receiverConvId: string };
type PaneStatus = { status: "noop" | "updated" } | { status: "warning"; warning: string };

async function updatePane(d: SwitchDeps, env: NodeJS.ProcessEnv, released: Record<string, string>,
  participantPlan: () => PanePlan | undefined, switchProof: PaneSwitch): Promise<PaneStatus> {
  try {
    const current = participantPlan();
    if (!current || switchProof.reverseOf === "" || current.sourceConvId !== released.sourceConvId || current.receiverConvId !== released.receiverConvId) {
      return { status: "warning", warning: "Verify both conversation IDs and the pane layout before adjusting pins." };
    }
    const { sourceConvId: convId, receiverConvId: replacement } = current;
    if (convId === replacement) return { status: "noop" };
    // PORT-EDGE: inject (P8)
    const { loadH2aRuntime } = await import("../inject-ports.js");
    const resolve = d.resolveConfigPath ?? (await loadH2aRuntime()).resolveConfigPath!;
    const configPath = resolve(env);
    const write = d.writePortfolioPin ?? (await loadH2aRuntime()).writePortfolioPin!;
    const result = await write({ configPath, action: "replace", convId, replacement, switchProof });
    if (result.ok) return { status: result.changed ? "updated" : "noop" };
    if (result.status === "not-found") return { status: "noop" };
  } catch {
    // Layout errors cannot change a confirmed election.
  }
  return { status: "warning", warning: "Check the layout for conflicting pins and verify config access." };
}
const full = /^[\w.-]+:[^~:\s/]+:[a-f0-9]{12}$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
function decode(raw: Record<string, unknown> | string[]) {
  const args: Record<string, unknown> = Array.isArray(raw) ? { agent: raw[0] } : raw;
  if (Array.isArray(raw)) for (let i = 1; i < raw.length; i += 2) {
    const key = raw[i].slice(2);
    if (!raw[i].startsWith("--") || key in args) return;
    args[key] = raw[i+1];
  }
  if (Object.keys(args).some(k => /\s/.test(k)) || !Object.values(args).every(v => typeof v === "string" && v)) return;
  const a = args as Record<string,string>, form = Object.keys(a).sort().join(" ");
  if (!full.test(a.agent) || (a.handover && !uuid.test(a.handover))) return;
  if (/^agent (handover )?to$/.test(form) && full.test(a.to) && a.to !== a.agent) return a;
  if (/^agent cli effort (handover )?model$/.test(form) && a.cli === "muse" && a.model === "muse-ember-1.1" && a.effort === "xhigh") return a;
  if (/^agent (claim|ready|release)$/.test(form) && /^env:send:[a-f0-9-]{36}$/.test(a.claim || a.ready || a.release)) return a;
}
function requireProof(value: unknown, reason: string): asserts value { if (!value) throw new Error(reason); }
function readPrivate(path: string, file: string, tracked?: SwitchDeps["tracked"]) {
  const st = lstatSync(file), dir = lstatSync(join(file, ".."));
  requireProof(st.isFile() && st.size <= 16384 && realpathSync(file) === file && st.nlink === 1 &&
    [st, dir].every(s => s.uid === process.getuid?.() && !(s.mode & 0o077)), "Expected a private, confined regular file");
  const git = tracked ? undefined : runScrubbedGitSync(path, ["ls-files", "--", file]);
  requireProof(tracked ? !tracked(path,file) : git?.status === 0 && !git.stdout, "Handover must be untracked");
  return readFileSync(file);
}
function inspect(bytes: Buffer, expected: Record<string,string>, now: number) {
  const text = new TextDecoder("utf8", { fatal: true }).decode(bytes), lines = text.replace(/\n$/, "").split("\n");
  const fields = "format handover_id role_id source_instance source_run source_claim_ref target_profile target_model scope created_at cutoff_at revision previous_handover coverage".split(" ");
  const meta = Object.fromEntries(fields.map((k,i) => {
    const line = lines[i+1], value = line?.slice(k.length + 2);
    requireProof(line?.startsWith(k + ": ") && value?.trim() && (!Object.hasOwn(expected,k) || expected[k] === value), "Invalid handover " + k);
    return [k,value];
  }));
  const headings = "Mandate|Owner decisions|Current state|Active lanes|Dependencies|Open decisions and blockers|Next actions|Operating loop|Ownership and recovery|Evidence|Coverage and omissions".split("|");
  const sections = lines.filter(l => l.startsWith("## ")), budgets = [3,6,6,12,8,6,5,5,5,32,5];
  const entries = text.split(/^## .+$/m).slice(1).map(section => section.trim().split("\n").filter(l => l.trim()));
  requireProof(entries.every((rows,i) => rows.length && rows.length <= budgets[i] && rows.every(l => Buffer.byteLength(l) <= 320)), "Invalid section size");
  requireProof(bytes.length <= 16384 && lines.length <= 120 && !text.includes("\r") && lines[0] === "---" && lines[15] === "---" &&
    sections.length === 11 && headings.every((h,i) => sections[i] === "## " + (i+1) + ". " + h) &&
    Date.parse(meta.cutoff_at) <= Date.parse(meta.created_at) && Date.parse(meta.created_at) <= now && /^[1-9]\d*$/.test(meta.revision) &&
    (meta.revision === "1" ? meta.previous_handover === "NONE" : uuid.test(meta.previous_handover) && meta.previous_handover !== meta.handover_id), "Invalid v1 handover");
  return { digest: createHash("sha256").update(bytes).digest("hex"), cutoff: meta.cutoff_at, run: meta.source_run };
}
export async function switchAgent(raw: Parameters<typeof decode>[0], root: string, d: SwitchDeps = {}, env: NodeJS.ProcessEnv = process.env,
  caller?: () => QuarantineCaller | undefined) {
  const a = caller && Array.isArray(raw) ? undefined : decode(raw);
  if (!a) return { error: "Invalid agent switch form", exit: 1 };
  const transfer = a.release || a.claim, evidence: string[] = [];
  let recovery = { id: "", source: "", target: "", run: "" };
  try {
    const store = d.store ?? createLocalStore({ root, initialize: false, disableConsentHistoryMaintenance: true }), now = (d.now ?? Date.now)();
    const sessions = (d.presence ?? listPresence)(root, { sweep: false, now }), rows = store.listInstances();
    function party(instance: string) {
      const matches = sessions.filter(s => canonicalAddress(s.instance) === canonicalAddress(instance)), s = matches[0];
      requireProof(full.test(instance) && matches.length === 1 && s.instance === instance && s.state === "live" && s.mirroredAt === undefined &&
        now - Date.parse(s.heartbeatAt) <= 90_000 && Date.parse(s.heartbeatAt) <= now && rows.some(r => r.instance === instance) &&
        (d.alive?.(s) ?? (hasLivePresenceOwner(s) && s.pid && s.startTime !== undefined && observeProcess(s.pid).startTime === s.startTime)), "Unverified local session");
      return s;
    }
    const own = caller ? [] : sessions.filter(d.owns ?? localSessionOwner(env)), auth = caller?.();
    const actor = auth?.signer.instance ?? (own.length === 1 ? own[0].instance : "");
    const self = party(actor);
    function inbox(instance: string) {
      const read = (d.inbox ?? handleInbox)(store, { action: "read", instance });
      requireProof("envelopes" in read && Array.isArray(read.envelopes), "Inbox unavailable");
      return read.envelopes as H2AEnvelope<{text:string}>[];
    }
    function signed(e: ReturnType<typeof inbox>[number], by: string, to: string) {
      return e.actor.instance === by && e.target?.instance === to &&
        store.listInstanceKeys(by).some(key => verifyEnvelopeSignature(e, key, { by }));
    }
    function receive(to: string, ref: string, phase: string) {
      const matches = inbox(to).filter(e => e.id === ref), e = matches[0];
      requireProof(matches.length === 1 && signed(e, e.actor.instance, to) && Date.parse(e.createdAt) <= now &&
        now - Date.parse(e.createdAt) < 120000, "Missing, expired or invalid reply. Reconcile before continuing");
      const body = JSON.parse(e.body.text) as Record<string,string>;
      const reverse = phase === "READY" || phase === "CLAIMED";
      requireProof(body.phase === phase && uuid.test(body.id) && (reverse ? body.target : body.source) === e.actor.instance &&
        (reverse ? body.source : body.target) === to, "Wrong switch participants");
      return body;
    }
    const prior = transfer ? receive(actor, transfer, a.release ? "READY" : "RELEASED") : a.ready ? receive(actor, a.ready, "OFFER") : undefined;
    if (prior) recovery = { id: prior.id, source: prior.source, target: prior.target, run: prior.run };
    const source = party(prior?.source ?? a.agent), to = prior?.target ?? a.to, target = to ? party(to) : undefined;
    requireProof((caller ? auth?.sessionId === self.sessionId : !env.H2A_INSTANCE || env.H2A_INSTANCE === actor) &&
      env.H2A_SESSION_CLASS !== "background" && !CHILD_MARKERS.some(k => env[k]?.trim()), "Ineligible caller");
    const signer = auth?.signer ?? { instance: actor, privateKeyPem: d.key?.(actor) ?? readFileSync(identityKeyPaths(root, actor).privateKeyPath, "utf8") };
    const actorKeys = store.listInstanceKeys(actor);
    verifyOperatorPossession(a, signer, ownerOperatorKeyId(signer.privateKeyPem), actorKeys);
    const path = source.workspace?.path, binding = path && (d.bind ? d.bind(path) : resolveLocalRepoBinding(path, readTrustMachineId() ?? "", env));
    requireProof(binding && !binding.isLinkedWorktree && path === binding.repoMainRoot && binding.workspaceId === source.workspace?.id, "Expected main clone");
    const { workspaceId, gitCommonDir, localCloneKey } = binding;
    requireProof(!sessions.some(s => s.mirroredAt === undefined && s.workspace && canonicalAddress(s.workspace.id) === workspaceId &&
      s.workspace.path !== path && conductorRootForPath(workspaceId, s.workspace.path) !== path), "Ambiguous clone");
    requireProof(target ? (target.workspace?.id === workspaceId && target.workspace.path === path &&
      ((source.host === "claude" && target.host === "muse") || (source.host === "muse" && target.host === "claude"))) : source.host === "claude", "Unexpected receiver");
    const elected = (d.elect ?? conductorFor)({ root, workspaceId, gitCommonDir, now });
    requireProof(transfer || (elected.conductor === source.instance && elected.claimedBy === source.instance), "No incumbent proof");
    const control = (who = actor) => rows.some(r => r.instance === who && r.roles.length === 1 && r.roles[0] === "CONTROL" && r.scopes.includes(workspaceId)) ||
      store.listOrgMembership().some(g => g.instance === who && g.role === "CONTROL" && g.scope === workspaceId);
    requireProof(actor === a.agent || (!a.handover && !prior && control()), "Unauthorized turn");
    const aliases = [workspaceId, binding.legacyWorkspaceId].map(canonicalAddress);
    const history = () => (d.events ?? listConductorClaims)(root).filter(e => aliases.includes(canonicalAddress(e.workspaceId)) && e.gitCommonDir === gitCommonDir);
    const matches = (instance: string, ref: string) => (e: ReturnType<typeof history>[number]) =>
      e.instance === instance && e.at === ref && (!e.gitCommonDir || e.gitCommonDir === gitCommonDir);
    let reverseOf = "";
    if (target?.host === "claude") {
      const last = history().reverse().find(e => e.type === "release" && e.instance !== source.instance);
      const releases = last && matches(target.instance, last.at)(last) && inbox(source.instance).filter(e => {
        try {
          const b = JSON.parse(e.body.text);
          if (b.phase !== "RELEASED" || b.releasedAt !== last.at || b.localCloneKey !== localCloneKey || !signed(e, target.instance, source.instance)) return false;
          if (b.source === target.instance && b.target === source.instance && b.workspaceId === workspaceId &&
              b.sourceSession === target.sessionId && b.targetSession === source.sessionId && uuid.test(b.id)) reverseOf = b.id;
          return true;
        } catch { return false; }
      });
      requireProof(releases && releases.length, "Unknown returning Claude");
      if (releases.length !== 1) reverseOf = "";
    }
    const id = prior?.id ?? a.handover ?? randomUUID(), file = join(path, ".h2a", "handovers", id, "handover.md");
    const result = { id, phase: "PREPARE", holder: source.instance, source: source.instance, target: to ?? a.cli, run: null,
      evidence, next: a.agent + " accept or decline, pause and prepare " + file };
    async function send(to: string, data: object) {
      const args = { to, message: JSON.stringify(data), backend: "local" };
      const deliver = () => (d.send ?? handleSend)(store, signer, args);
      const sent = store.acquireMutationLocksForToolAsync ? await store.acquireMutationLocksForToolAsync("h2a_send", args, deliver,
        { signerInstance: actor, signal: d.signal }) : await deliver();
      requireProof("envelope" in sent && sent.envelope, "Delivery uncertain");
      result.evidence.push((sent.envelope as H2AEnvelope).id);
    }
    if (!a.handover && !prior) {
      if (actor !== a.agent) await send(a.agent, { ...a, id, phase: "REQUEST", workspaceId, localCloneKey, session: source.sessionId, initiator: self.sessionId });
      return result;
    }
    const active = () => (d.active ?? activeConductorClaims)(root, workspaceId, [binding.legacyWorkspaceId], { gitCommonDir });
    const standing = active();
    requireProof(transfer || (standing.length === 1 && standing[0].instance === source.instance), "Expected sole incumbent");
    const claim = transfer ? prior!.claim : standing[0].at, name = "switch-" + id;
    requireProof(Date.parse(claim) <= now, "Invalid claim timestamp");
    // PORT-EDGE: inject (P8)
    const { InjectionNotRegisteredError, loadH2aRuntime } = await import("../inject-ports.js");
    const runtime = await loadH2aRuntime();
    if (!d.registry && (typeof runtime.readTempAuditRegistry !== "function" || typeof runtime.resolveRegistryPath !== "function")) {
      throw new InjectionNotRegisteredError("registerH2aRuntimeLoader", "readTempAuditRegistry/resolveRegistryPath");
    }
    const registry = d.registry ? d.registry() : runtime.readTempAuditRegistry!(runtime.resolveRegistryPath!(env));
    requireProof(registry.state === "ok" && !registry.unreadable?.length, "Registry uncertain");
    const terminal = (s: H2ASession) => s.launchContext?.nativePty?.session ?? s.launchContext?.tmux?.session;
    const receivers = target && registry.entries.filter((r: any) => !r.endedAt && r.tmuxSession && r.tmuxSession === terminal(target));
    const receiver = receivers?.[0], model = target?.host === "claude" ? receiver?.model ?? "unknown" : "muse-ember-1.1";
    requireProof(model && (!target || (receivers?.length === 1 && receiver && receiver.kind.startsWith("local-") && receiver.sessionClass === "human" &&
      receiver.cwd === path && receiver.tool === target.host && (target.host !== "muse" || (receiver.model === model && receiver.effort === "xhigh")))), "Verify attached model, effort and terminal");
    const facts = inspect(d.file ? d.file(file) : readPrivate(path, file, d.tracked), { format: "sentropic.conductor-handover/v1", handover_id: id,
      scope: workspaceId, source_instance: source.instance, source_claim_ref: claim, target_profile: target?.host ?? "muse", target_model: model }, now);
    requireProof(Date.parse(facts.cutoff) >= Date.parse(claim), "Cutoff predates the incumbent");
    result.evidence.push(facts.digest, claim);
    if (!target) {
      const owner = terminal(source);
      requireProof(owner, "Missing launch owner");
      const run = d.run ?? (await import("./mcp/server.js")).createMcpServer({ root, store, workspaceRoot: path, focusEnv: env,
        delegationContext: () => ({ origin: "mcp:h2a_run", delegatorInstance: actor, delegatorTmuxSession: owner }) }).callTool.bind(null, "h2a_run");
      const known = registry.entries.some((r: any) => r.id === name) || (!d.file && existsSync(join(path, ".h2a", "runs", name)));
      let outcome = await run(known ? { name } : { name, workspace: path, profile: a.cli, model, effort: a.effort, gateway: "off",
        background: true, headless: false, h2aSidecar: true, prompt: `Read ${file}, verify SHA-256 ${facts.digest}. Report discrepancies to ${actor} and wait read-only.` }) as Record<string,unknown>;
      if (!known && outcome.state === "launching") outcome = await run({ name }) as typeof outcome;
      const fresh = (d.elect ?? conductorFor)({ root, workspaceId, gitCommonDir });
      requireProof(fresh.conductor === actor && fresh.claimedBy === actor, "Incumbent changed during launch. Freeze and reconcile");
      requireProof(outcome.state !== "launching" || outcome.launchId === name, "Unexpected launch name");
      if (outcome.state === "launching") return { ...result, phase: "LAUNCHING", run: outcome, next: actor + " inspect h2a_run by name on this server: " + name };
      const session = outcome.session as Record<string,unknown> | undefined;
      requireProof(!outcome.error && outcome.state === "started" && session?.id === name && session.profile === "muse" && session.workspace === path &&
        session.model === model && (!session.effectiveModel || session.effectiveModel === "unknown" || session.effectiveModel === model) &&
        session.mode === "interactive" && session.background === true, "Inspect launch by name on this server. Do not retry blindly");
      return { ...result, phase: "ATTACH_REQUIRED", run: outcome, next:
        `Verify pane, activity and actual model. Checkpoint and stop ${name}. After verified exit and complete conversation record use h2a resume ${name} --attach ` +
        `or reconstruct with h2a run muse ${path} --name switch-live-${id} --model ${model} --effort xhigh --h2a --no-gw` };
    }
    const requests = inbox(source.instance).filter(e => {
      try {
        const req = JSON.parse(e.body.text);
        return req.phase === "REQUEST" && req.id === id && req.agent === source.instance && req.session === source.sessionId &&
          req.workspaceId === workspaceId && req.localCloneKey === localCloneKey && (!req.to || req.to === target.instance) &&
          control(e.actor.instance) && signed(e, e.actor.instance, source.instance);
      } catch { return false; }
    });
    requireProof(requests.length <= 1, "Ambiguous initiator");
    const initiator = requests[0]?.actor.instance ?? source.instance, request = requests[0]?.id ?? "";
    const record = { ...facts, id, initiator, request, model, receiverRun: receiver!.id, source: source.instance, target: target.instance, sourceSession: source.sessionId,
      targetSession: target.sessionId, workspaceId, localCloneKey, claim };
    const phase = prior ? "READY" : "OFFER", recipient = prior ? source.instance : target.instance;
    const consistent = (body: Record<string,string>) => Object.entries(record).every(([k,v]) => body[k] === v);
    if (prior) requireProof(env.H2A_SESSION_CLASS === "human" && consistent(prior), "Changed handover or unattached caller");
    if (transfer && prior) {
      const from = source.instance, dest = target.instance, args = { instance: actor, workspacePath: path };
      const ready = a.release ? prior : receive(from, prior.previous, "READY");
      const offer = receive(dest, ready.previous, "OFFER");
      requireProof(consistent(ready) && consistent(offer) && (!request || offer.previous === request) && actor === (a.release ? from : dest), "Broken handover chain");
      evidence.push(ready.previous, a.release || prior.previous);
      function readElection() {
        const claims = active(), clone = (d.elect ?? conductorFor)({ root, workspaceId, gitCommonDir });
        const workspace = (d.lookup ?? handleConductor)(root, { workspacePath: args.workspacePath });
        const holder = claims[0]?.instance ?? null;
        requireProof(!("error" in workspace) && Array.isArray(workspace.candidates), "Unknown workspace candidates");
        requireProof(claims.length <= 1 && !("error" in workspace) && clone.conductor === holder && clone.claimedBy === holder &&
          workspace.conductor === holder && workspace.claimedBy === holder, "Conflicting election");
        evidence.push(JSON.stringify({ holder, at: claims[0]?.at, workspaceId, gitCommonDir }));
        return { holder, at: claims[0]?.at, candidates: [...clone.candidates, ...workspace.candidates] };
      }
      const event = (index: number, type: "release" | "claim", who: string, stamp?: string) => {
        const item = history().at(index);
        requireProof(item?.type === type && matches(who, stamp ?? item.at)(item) && Number.isFinite(Date.parse(item.at)), "Claim log changed");
        return item.at;
      };
      const fresh = (d.presence ?? listPresence)(root, { sweep: false });
      for (const p of [source,target]) {
        const same = fresh.filter(s => canonicalAddress(s.instance) === canonicalAddress(p.instance));
        requireProof(same.length === 1 && same[0].sessionId === p.sessionId && same[0].workspace?.path === path &&
          same[0].state === "live" && same[0].mirroredAt === undefined && (d.alive ?? hasLivePresenceOwner)(same[0]), "Participant changed");
      }
      requireProof(!caller || caller()?.sessionId === self.sessionId, "Signer session changed");
      const state = readElection();
      const writeProof = { env, provider: d.provider, transport: d.transport, identity: { state: "identity_ready", instance: actor, sessionId: self.sessionId },
        transfer: { id, actorKeys, ref: a.release ? claim : prior.releasedAt, receiver: dest, participants: [source, target] } };
      requireProof(d.transport !== "central", "attachment-provider-unverified");
      const outcome = (phase: string, holder: string | null, next: string) => ({ ...result, run: facts.run, phase, holder, next });
      // Bind the signed run references to the participants' own live terminals.
      // Keep these optional observations out of the role's consistency checks.
      const participantPlan = (): PanePlan | undefined => {
        const conversation = (session: H2ASession, run: string) => {
          const owner = terminal(session);
          if (!owner || !fresh.some(s => s.instance === session.instance && terminal(s) === owner)) return;
          const attached = registry.entries.filter((r: any) => !r.endedAt && r.tmuxSession === owner);
          const row = attached[0];
          if (attached.length !== 1 || row.id !== run || row.cwd !== path || row.tool !== session.host ||
            !row.kind.startsWith("local-") || row.sessionClass !== "human") return;
          const id = row.convId;
          if (runtime.isExactConversationId(id, row.label) && !/\s/.test(id) && id !== session.sessionId &&
            id !== session.instance && (id !== run || uuid.test(id))) return id;
        };
        const sourceConvId = conversation(source, facts.run), receiverConvId = conversation(target, record.receiverRun);
        if (sourceConvId && receiverConvId) return { sourceConvId, receiverConvId };
      };
      if (a.release && state.holder === from) {
        requireProof(state.at === claim && !state.candidates.some(c => c.roles.includes("CONDUCTOR")), "Rival or role fallback");
        event(-1, "claim", actor, claim);
        const plan = participantPlan();
        const write = (d.release ?? handleConductorRelease)(root, args, writeProof);
        const after = readElection(), releasedAt = event(-1, "release", from);
        requireProof(!("error" in write) && write.conductor === null && write.claimedBy === null && after.holder === null && event(-2, "claim", from, claim) <= releasedAt, "Release uncertain");
        await send(dest, { ...record, ...plan, phase: "RELEASED", previous: a.release, releasedAt });
        return outcome("RELEASED", null, dest + " verify vacancy and self-claim. Both stay parked");
      }
      if (a.claim && state.holder === null) {
        event(-2, "claim", from, claim);
        const releasedAt = event(-1, "release", from, prior.releasedAt);
        requireProof(releasedAt >= claim && prior.releasedAt === releasedAt, "Missing release proof");
        const write = (d.claim ?? handleConductorClaim)(root, args, writeProof);
        const after = readElection(), claimedAt = event(-1, "claim", dest);
        requireProof(!("error" in write) && write.conductor === dest && write.claimedBy === dest && after.holder === dest && after.at === claimedAt &&
          event(-2, "release", from, releasedAt) <= claimedAt, "Claim uncertain");
        await send(from, { ...record, phase: "CLAIMED", previous: a.claim, claimedAt });
        return outcome("CLAIMED", dest, from + " repeat --release with the same READY ID to verify and acknowledge. Wait for ACK before work");
      }
      requireProof(state.holder === dest && state.at, "Unexpected holder");
      const claimedAt = event(-1, "claim", dest, state.at), releasedAt = event(-2, "release", from);
      event(-3, "claim", from, claim);
      function reply(by: string, to: string, phase: string, previous: string) {
        const entries = inbox(to).flatMap(e => {
          if (e.actor.instance !== by || !e.body?.text) return [];
          try {
            const body = JSON.parse(e.body.text) as Record<string,string>;
            return body.phase === phase && body.id === id && body.previous === previous ? [{ e, body }] : [];
          } catch { return []; }
        });
        if (!entries.length) return;
        const { e, body } = entries[0];
        requireProof(entries.length === 1 && signed(e,by,to) && now - Date.parse(e.createdAt) < 120000 && Date.parse(e.createdAt) <= now &&
          (phase === "CONFIRMED" || consistent(body)), "Invalid or conflicting reply");
        evidence.push(e.id);
        return { ref: e.id, body };
      }
      const released = reply(from,dest,"RELEASED",a.release || prior.previous);
      requireProof(released?.body.releasedAt === releasedAt && (!a.claim || released.ref === a.claim), "Reconcile lost RELEASED");
      const claimed = reply(dest,from,"CLAIMED",released.ref);
      requireProof(claimed?.body.claimedAt === claimedAt, "Reconcile lost CLAIMED");
      const ack = reply(from,dest,"ACK",claimed.ref);
      if (!ack && a.release) await send(dest, { ...record, phase: "ACK", previous: claimed.ref });
      const confirm = dest + " verify a live result, decide once and send CONFIRMED to " + [...new Set([from, initiator])].join(" and ");
      if (!ack) return outcome(a.release ? "ACK" : "CLAIMED", dest, a.release ? confirm : from + " acknowledge before work");
      const confirmation = reply(dest,from,"CONFIRMED",ack.ref);
      if (!confirmation) return outcome("ACK", dest, confirm);
      const proof = confirmation.body;
      requireProof(proof.address === dest && [proof.evidence,proof.decision,proof.go].every(s => typeof s === "string" && s.trim()), "Incomplete live result");
      if (initiator !== from) {
        const copy = reply(dest,initiator,"CONFIRMED",ack.ref);
        if (!copy) return outcome("ACK", dest, confirm);
        requireProof(Object.entries(proof).every(([k,v]) => copy.body[k] === v), "Confirmation mismatch");
      }
      evidence.push(proof.evidence, proof.decision, proof.go);
      const parked = registry.entries.filter((r: any) => !r.endedAt && r.cwd === path && r.tool === source.host && r.kind.startsWith("local-") &&
        r.tmuxSession && r.tmuxSession === terminal(source) && r.sessionClass === "human");
      const slug = parked.length === 1 && /^[\w-]+$/.test(parked[0].id) && !parked[0].role ? parked[0].id : undefined;
      const stop = slug && registry.entries.filter((r: any) => r.id === slug).length === 1 ?
        " Operator must verify local host, exact slug and no other duties before h2a stop " + slug + " --reason agent-switch. Verify exit, companion, pane and holder." : "";
      const pane = await updatePane(d, env, released.body, participantPlan, {
        id, scope: workspaceId, localCloneKey, cwd: binding.repoMainRoot, claim, claimedAt,
        sourceRun: facts.run, receiverRun: record.receiverRun, ...(target.host === "claude" && { reverseOf }),
      });
      return { ...outcome("CONFIRMED", dest, "STOP_PENDING until checkpoint, assent and end of handback window." + stop), pane };
    }
    if (prior) {
      const gate = (d.eligible ?? checkConductorClaim)(root, { instance: actor, workspacePath: path },
        { identity: { state: "identity_ready", instance: actor, sessionId: self.sessionId }, env });
      requireProof(!("error" in gate), "Claim eligibility refused");
      result.evidence.push(a.ready);
    }
    const message = { ...record, phase, previous: a.ready || request || undefined };
    const duplicate = inbox(recipient).find(e => {
      if (!e.body?.text || e.actor.instance !== actor) return false;
      let sent;
      try { sent = JSON.parse(e.body.text); } catch { return false; }
      if (sent?.id !== id || sent?.phase !== phase) return false;
      requireProof(signed(e, actor, recipient) && e.body.text === JSON.stringify(message) && now - Date.parse(e.createdAt) < 120000, "Reconcile and publish a linked revision");
      return true;
    });
    if (duplicate) result.evidence.push(duplicate.id); else await send(recipient, message);
    return { ...result, phase, run: facts.run, next: recipient + (prior ? " review reconstruction before release" : " verify file and lanes, report decisions, blockers, discrepancies and first safe action before READY") };
  } catch (e) {
    if (transfer) return { ...recovery, evidence, phase: "RECOVERY_REQUIRED", holder: null, error: (e as Error).message, exit: 2,
      next: "Freeze both. Inspect events, sessions and election. Never clear a claim or race a holder" };
    return { error: (e as Error).message, exit: (e as NodeJS.ErrnoException).code?.startsWith("E") ? 3 : 2 };
  }
}
