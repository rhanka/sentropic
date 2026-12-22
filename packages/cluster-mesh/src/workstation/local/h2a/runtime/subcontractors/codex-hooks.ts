import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { scopedLaunchEnv } from "../scoped-temp.mjs";

export type CodexHook = Record<string, unknown> & {
  key: string;
  currentHash: string;
  source: string;
  sourcePath: string;
  trustStatus: string;
  enabled: boolean;
};

export interface HookAdapter {
  list(workspace: string): Promise<CodexHook[]>;
  decide(workspace: string, key: string, digest: string, enabled: boolean): Promise<void>;
}

export function isWorkspaceHook(hook: CodexHook, workspace: string): boolean {
  if (hook.source !== "project") return false;
  const path = relative(realpathSync(workspace), realpathSync(hook.sourcePath));
  return path !== "" && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

export function hookDefinition(hook: CodexHook): Record<string, unknown> {
  const { trustStatus: _trustStatus, enabled: _enabled, statusMessage: _statusMessage, displayOrder: _order, ...definition } = hook;
  return definition;
}

async function codexRpc<T>(workspace: string, run: (call: (method: string, params: unknown) => Promise<unknown>) => Promise<T>): Promise<T> {
  const client = spawn("codex", ["app-server"], {
    cwd: workspace,
    stdio: ["pipe", "pipe", "ignore"],
    env: { ...process.env, ...scopedLaunchEnv(process.env, workspace, "subcontractor-hooks") },
  });
  const lines = createInterface({ input: client.stdout, crlfDelay: Infinity });
  let sequence = 0;
  let received = 0;
  let pending: { id: number; resolve: (value: unknown) => void; reject: (error: Error) => void } | undefined;
  let failure: Error | undefined;
  function fail(error: Error) {
    failure = error;
    pending?.reject(error);
    pending = undefined;
    client.kill();
  }
  const timer = setTimeout(() => fail(new Error("Codex hook inventory request timed out")), 12_000);
  client.on("error", fail);
  client.stdin.on("error", fail);
  client.once("exit", () => fail(new Error("Codex app-server exited before the hook request finished")));
  client.stdout.on("data", (chunk: Buffer) => {
    received += chunk.length;
    if (received > 2_000_000) fail(new Error("Codex hook inventory exceeded its size limit"));
  });
  lines.on("line", line => {
    try {
      const message = JSON.parse(line);
      if (!pending || message.id !== pending.id) return;
      const request = pending;
      pending = undefined;
      if (message.error) request.reject(new Error(`Codex app-server rejected the hook request (${String(message.error.code)})`));
      else request.resolve(message.result);
    } catch {
      fail(new Error("invalid Codex app-server response"));
    }
  });
  const write = (message: unknown) => client.stdin.write(`${JSON.stringify(message)}\n`);
  const call = (method: string, params: unknown) => new Promise<unknown>((resolve, reject) => {
    if (failure) { reject(failure); return; }
    const id = ++sequence;
    pending = { id, resolve, reject };
    write({ id, method, params });
  });
  try {
    await call("initialize", { clientInfo: { name: "h2a-subcontractors", version: "1" }, capabilities: { experimentalApi: true } });
    write({ method: "initialized" });
    return await run(call);
  } finally {
    clearTimeout(timer);
    lines.close();
    client.stdin.end();
    client.kill();
  }
}

async function readHooks(call: (method: string, params: unknown) => Promise<unknown>, workspace: string): Promise<CodexHook[]> {
  const response = await call("hooks/list", { cwds: [workspace] }) as { data?: unknown[] } | undefined;
  const entry = response?.data?.[0] as { cwd?: string; errors?: unknown[]; hooks?: CodexHook[] } | undefined;
  if (response?.data?.length !== 1 || entry?.cwd !== workspace || !Array.isArray(entry.errors) || entry.errors.length || !Array.isArray(entry.hooks)) {
    throw new Error("Codex did not return a complete hook inventory for this workspace");
  }
  const keys = new Set<string>();
  for (const hook of entry.hooks) {
    if (!hook || typeof hook.key !== "string" || !hook.key || keys.has(hook.key) ||
        typeof hook.currentHash !== "string" || !hook.currentHash || typeof hook.source !== "string" ||
        typeof hook.sourcePath !== "string" || !isAbsolute(hook.sourcePath) || typeof hook.enabled !== "boolean" ||
        !["trusted", "untrusted", "modified", "managed"].includes(hook.trustStatus)) {
      throw new Error("invalid or ambiguous Codex hook inventory");
    }
    keys.add(hook.key);
  }
  return entry.hooks;
}

export const codexHookAdapter: HookAdapter = {
  list: workspace => codexRpc(workspace, call => readHooks(call, workspace)),
  decide: (workspace, key, digest, enabled) => codexRpc(workspace, async call => {
    const hook = (await readHooks(call, workspace)).find(candidate => candidate.key === key);
    if (!hook || !isWorkspaceHook(hook, workspace) || hook.currentHash !== digest) throw new Error("the reviewed hook changed");
    const state = enabled ? { enabled, trusted_hash: digest } : { enabled };
    await call("config/batchWrite", {
      edits: [{ keyPath: "hooks.state", mergeStrategy: "upsert", value: { [hook.key]: state } }],
      reloadUserConfig: true,
    });
    const confirmed = (await readHooks(call, workspace)).find(candidate => candidate.key === key);
    if (confirmed?.currentHash !== digest || confirmed.enabled !== enabled || (enabled && confirmed.trustStatus !== "trusted")) {
      throw new Error("Codex did not confirm the reviewed hook hash");
    }
  }),
};
