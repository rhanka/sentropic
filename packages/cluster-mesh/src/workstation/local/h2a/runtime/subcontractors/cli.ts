import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
// PORT-EDGE: inject (P8)
import type { TrustCliDeps } from "@sentropic/h2a-runtime/conductor-trust";
import { identityKeyPaths } from "../identity/live.js";
import { ensureDurableDirectory } from "../identity/durable.js";
import { appendOperatorAudit, readOperatorJournal } from "../identity/operator-grant.js";
import { withLockSync } from "../local-files/locks.js";
import { createLocalStore } from "../local-files/store.js";
import { listPresence, localSessionOwner } from "../local-files/presence.js";
import { findGrant, isGrantableCapability, readGrants, roleFor, subcontractorPaths, writeHarnessGrant } from "./grants.js";
import { runSubcontractorOperation, validateReserve, type HarnessAudit } from "./service.js";
import { procIdentityOf, runWebjobCli } from "./webjobs-cli.js";
// PORT-EDGE: inject (P8)
import { isProcessAlive } from "@sentropic/h2a-runtime/subcontractors/webjobs-proc";

/** The kernel boot id: a web-job's process identity is meaningless without it. */
const readBootId = (): string | undefined => {
  try { return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { return undefined; }
};

export const SUBCONTRACTOR_USAGE = `Usage: h2a subcontractor <action> [options]
  trust --profile <cli> --workspace <path>
  hooks.list|approve|refuse|activate --profile codex --workspace <path> [--key <key> --digest <digest>]
  seat.read|request|release|apply [--profile <cli> --name <name> --units <n>] [--lease <id>]
  launch --lease <id> --workspace <path> --prompt-file <file>
  audit|audit.workstation [--limit <n>] [--before <cursor>]
  webjob enqueue|start|heartbeat|end|list [--key <key> --queue <id> --model <id> --label <l> --order <t> --pid <n>]
  For session acts use --reason <text> [--as <own instance>] [--root <path>].
  Owner terminal only:
    grant --as <instance> --capability <id> --expires <iso-time> --owner-key <pem>
    revoke --grant-id <id> --owner-key <pem>
    reserve --reserve-file <json> --owner-key <pem>
`;

interface Streams {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
}

export async function runSubcontractorCli(argv: readonly string[], root: string, streams: Streams,
  deps: TrustCliDeps = {}): Promise<number> {
  try {
    if (!argv.length || argv[0] === "--help" || argv[0] === "-h") { streams.stdout.write(SUBCONTRACTOR_USAGE); return 0; }
    const action = argv[0]!;
    /* The web-job logger is its own seam: it answers with reporting exit codes, not JSON envelopes. */
    if (action === "webjob") {
      const env = deps.env ?? process.env;
      const ownsSession = localSessionOwner(env);
      const bootId = readBootId();
      return await runWebjobCli({ argv: argv.slice(1), root, streams, deps: { env, nowMs: Date.now(),
        bootId, isAlive: isProcessAlive, procIdentity: pid => procIdentityOf(bootId, pid), resolveSigner: () => {
          try {
            const own = listPresence(root, { sweep: false }).filter(ownsSession);
            const session = own.length === 1 ? own[0] : undefined;
            if (!session || (env.H2A_INSTANCE?.trim() && session.instance !== env.H2A_INSTANCE.trim())) return undefined;
            return { instance: session.instance,
              privateKeyPem: readFileSync(identityKeyPaths(root, session.instance).privateKeyPath, "utf8") };
          } catch { return undefined; }
        } } });
    }
    const { values } = parseArgs({ args: argv.slice(1), options: {
      as: { type: "string" }, root: { type: "string" }, reason: { type: "string" }, profile: { type: "string" },
      workspace: { type: "string" }, key: { type: "string" }, digest: { type: "string" }, name: { type: "string" },
      lease: { type: "string" }, units: { type: "string" }, "prompt-file": { type: "string" }, limit: { type: "string" },
      before: { type: "string" }, "owner-key": { type: "string" }, capability: { type: "string" }, expires: { type: "string" },
      "grant-id": { type: "string" }, "reserve-file": { type: "string" },
    } });
    const env = deps.env ?? process.env;
    // PORT-EDGE: inject (P8)
    const trust = await import("@sentropic/h2a-runtime/conductor-trust");
    const store = createLocalStore({ root, initialize: false });
    if (["grant", "revoke", "reserve"].includes(action)) {
      const paths = subcontractorPaths(store);
      ensureDurableDirectory(paths.dir);
      const output = withLockSync(paths.lock, () => {
        const at = new Date().toISOString();
        const base: HarnessAudit = { id: randomUUID(), at, action: `owner.${action}`, target: paths.root, channel: "cli",
          actor: { instance: null, conductorName: null, scope: null }, phase: "denied", before: null, after: null };
        try {
          trust.assertOwnerTerminalAccess(deps);
          base.actor.instance = "owner-terminal";
          if (!values["owner-key"]) throw new Error("--owner-key is required");
          const ownerKey = readFileSync(values["owner-key"], "utf8");
          const events = readGrants(paths);
          let input: Parameters<typeof writeHarnessGrant>[4];
          let before: unknown = null;
          if (action === "grant") {
            if (!values.as || !values.expires || !isGrantableCapability(values.capability)) {
              throw new Error("grant requires --as, an exercisable --capability and --expires");
            }
            const identity = trust.resolveConductorTrustContextSync(env, values.as, Date.now(), paths.root, deps.machineId, false);
            if (roleFor(values.capability) === "CONDUCTOR") base.workspaceScope = identity.workspaceId;
            input = { identity, capability: values.capability, expiresAt: values.expires };
          } else if (action === "revoke") {
            if (!values["grant-id"]) throw new Error("--grant-id is required");
            input = { revoke: values["grant-id"] };
            const grant = findGrant(events, input.revoke);
            if (grant?.holder.role === "CONDUCTOR") base.workspaceScope = grant.holder.scope;
            before = grant ?? null;
          } else {
            if (!values["reserve-file"]) throw new Error("--reserve-file is required");
            input = { reserve: validateReserve(JSON.parse(readFileSync(values["reserve-file"], "utf8")), readOperatorJournal<HarnessAudit>(paths.audit), events) };
            before = [...events].reverse().find(event => event.kind === "RESERVE") ?? null;
          }
          appendOperatorAudit(paths.audit, { ...base, phase: "admitted", before });
          const next = writeHarnessGrant(store, paths, ownerKey, at, input);
          appendOperatorAudit(paths.audit, { ...base, phase: "applied", before, after: next });
          return next;
        } catch (error) {
          appendOperatorAudit(paths.audit, { ...base, phase: "denied", reason: (error as Error).message });
          throw error;
        }
      });
      streams.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
      return 0;
    }
    const ownsSession = localSessionOwner(env);
    const caller = () => {
      try {
        const sessions = listPresence(root, { sweep: false }).filter(ownsSession);
        const own = sessions.length === 1 ? sessions[0] : undefined;
        if (!own || (values.as !== undefined && own.instance !== values.as) ||
            (env.H2A_INSTANCE?.trim() && own.instance !== env.H2A_INSTANCE.trim())) return undefined;
        return { sessionId: own.sessionId, signer: { instance: own.instance,
          privateKeyPem: readFileSync(identityKeyPaths(root, own.instance).privateKeyPath, "utf8") } };
      } catch { return undefined; }
    };
    const input = Object.fromEntries(Object.entries({ action, workspace: values.workspace, profile: values.profile,
      name: values.name, reason: values.reason, key: values.key, digest: values.digest, lease: values.lease,
      before: values.before, units: values.units === undefined ? undefined : Number(values.units),
      limit: values.limit === undefined ? undefined : Number(values.limit),
    }).filter(([, value]) => value !== undefined));
    const promptFile = values["prompt-file"];
    const readPrompt = promptFile === undefined ? undefined : () => {
      try { return readFileSync(promptFile, "utf8"); }
      catch { throw new Error("could not read the instruction file"); }
    };
    const result = await runSubcontractorOperation({ store, channel: "cli", trustDeps: deps, caller, readPrompt }, input);
    streams.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result && "error" in result ? 1 : 0;
  } catch (error) {
    streams.stderr.write(`h2a subcontractor: ${(error as Error).message}\n`);
    return 1;
  }
}
