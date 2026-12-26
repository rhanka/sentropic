import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Binding } from "../../../../conversation/adapters/contract.js";
import { screened } from "../../../../conversation/masking.js";
import { digest, fields, within } from "../../../../conversation/adapters/gemini/record-input.js";
import type { RecordOwner } from "../../../../conversation/adapters/gemini/record-owner.js";
import { createMuseHookSpool } from "../../../../conversation/adapters/muse/hooks.js";
import { SESSION_ID } from "../../../../conversation/adapters/opencode/messages.js";
import { identifyFile } from "../../../../conversation/transcript-file.js";
import type { CaptureTool, MainCaptureSession } from "./launch-context.js";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const hookTtl = 30_000;
export interface SelectionMetadata {
  bootId: string;
  binding: Binding;
  owner?: RecordOwner;
  originAgentSessionId?: string;
}

async function match(tool: CaptureTool, selected: MainCaptureSession, event: Record<string, unknown>) {
  const { id, cwd, transcript } = selected;
  if (tool === "opencode") return SESSION_ID.test(id) && event.session === id && event.directory === cwd;
  if (tool === "muse") return /^[a-z\d][a-z\d_-]{7,127}$/i.test(id) && event.session_id === id &&
    event.cwd === cwd && !event.agent_id && !event.agent_type &&
    (event.hook_event_name === "UserPromptSubmit" || event.hook_event_name === "Stop");
  if (!transcript || !within(transcript.directory, transcript.path) || event.cwd !== cwd) return false;
  const file = await identifyFile(transcript.path);
  if (!file || file.dev !== transcript.dev || file.ino !== transcript.ino) return false;
  if (tool === "gemini") return uuid.test(id) && event.session_id === id && event.transcript_path === file.path &&
    file.path.endsWith(".jsonl") && ["SessionStart", "BeforeAgent", "AfterAgent"].includes(String(event.hook_event_name));
  return /^[a-zA-Z0-9_-]{1,128}$/.test(id) && event.conversationId === id && event.rootConversationId === id &&
    event.transcriptPath === file.path && file.path === join(transcript.directory, "brain", id, ".system_generated/logs/transcript.jsonl") &&
    ["SessionStart", "PreInvocation", "PostInvocation", "Stop"].includes(String(event.hookEventName)) &&
    Array.isArray(event.workspacePaths) && event.workspacePaths.some(path => typeof path === "string" &&
      (path === cwd || within(path, cwd)));
}

export function launchSelection(input: {
  tool: CaptureTool;
  bootId: string;
  binding: Omit<Binding, "nativeId" | "sourceKey">;
  observe(signal: AbortSignal): Promise<MainCaptureSession | null>;
  authorize(binding: Binding, signal: AbortSignal): Promise<string | null>;
}) {
  let active: SelectionMetadata | undefined;
  let selectedLifetime = new AbortController();
  let transcript: MainCaptureSession["transcript"];
  let witness: Record<string, unknown> | undefined;
  let expires = 0;
  let spool: ReturnType<typeof createMuseHookSpool> | undefined;
  let revision: string | null = null;
  let sequence = 0;
  let turn = 0;
  let prompt: string | undefined;

  function clear() {
    selectedLifetime.abort();
    active = witness = undefined;
    transcript = undefined;
    spool?.close();
    spool = undefined;
    prompt = undefined;
    revision = null;
    turn = sequence = 0;
  }

  async function current(signal: AbortSignal) {
    const before = active;
    if (!before || !witness) return null;
    const selected = performance.now() < expires ? await input.observe(signal) : null;
    const event = witness;
    if (active !== before) return null;
    if (!selected || selected.id !== before.binding.nativeId || selected.cwd !== before.binding.cwd ||
        selected.originAgentSessionId !== before.originAgentSessionId ||
        (before.owner && (selected.transcript?.path !== transcript?.path ||
          selected.transcript?.ino !== transcript?.ino || selected.transcript?.dev !== transcript?.dev)) ||
        !event || !await match(input.tool, selected, event) || performance.now() >= expires) {
      if (active === before) clear();
      return null;
    }
    if (active !== before || signal.aborted) return null;
    return before;
  }

  async function authorized(signal: AbortSignal) {
    const before = await current(signal);
    if (!before) return null;
    const next = await input.authorize(before.binding, signal);
    if (active !== before || signal.aborted) return null;
    if (revision !== null && next !== revision) { clear(); return null; }
    revision = next;
    return next ? { before, revision: next, signal: selectedLifetime.signal } : null;
  }

  async function accept(raw: unknown, signal: AbortSignal) {
    const event = fields(raw);
    const selected = await input.observe(signal);
    if (!event || !selected || selected.cwd !== input.binding.cwd || !await match(input.tool, selected, event)) {
      clear();
      return;
    }
    if (signal.aborted) return;
    const prior = await current(signal);
    if (signal.aborted) return;
    if (prior?.binding.nativeId !== selected.id) {
      clear();
      const instance = randomUUID();
      const file = selected.transcript;
      transcript = file;
      const fileKey = file && `${file.dev}:${file.ino}`;
      const sourceKey = file && (input.tool === "gemini" || input.tool === "agy")
        ? digest(JSON.stringify([input.binding.root.sid, input.binding.root.identity, instance, fileKey, file.path]))
        : instance;
      const binding = { ...input.binding, nativeId: selected.id, sourceKey };
      selectedLifetime = new AbortController();
      active = { binding, bootId: input.bootId, originAgentSessionId: selected.originAgentSessionId,
        ...(file && (input.tool === "gemini" || input.tool === "agy")
        ? { owner: { binding, directory: file.directory, path: file.path, fileKey, instance, hook: event } } : {}) };
    }
    // Muse payloads never enter the metadata cache.
    witness = input.tool === "muse"
      ? { session_id: event.session_id, cwd: event.cwd, hook_event_name: event.hook_event_name } : event;
    expires = performance.now() + (input.tool === "opencode" ? 1000 : hookTtl);
    if (input.tool !== "muse") return;
    const access = await authorized(signal);
    if (!access) { prompt = undefined; return; }
    const { binding } = access.before;
    if (event.hook_event_name === "UserPromptSubmit") {
      prompt = typeof event.prompt === "string" && Buffer.byteLength(event.prompt) <= 12 * 1024
        ? screened(event.prompt) : undefined;
      return;
    }
    const user = prompt;
    prompt = undefined;
    if (user === undefined || typeof event.last_assistant_message !== "string") return;
    spool ??= createMuseHookSpool({ binding, verify: async check => (await authorized(check))?.before.binding === binding });
    const payload = { session_id: binding.nativeId, cwd: binding.cwd };
    const pending = spool;
    const frames = [
      { ...payload, hook_event_name: "UserPromptSubmit", prompt: user },
      { ...payload, hook_event_name: "Stop", last_assistant_message: event.last_assistant_message },
    ];
    await pending.publishBatch(frames.map((payload, index) => ({ sequence: sequence + index + 1, turn: turn + 1, payload })), signal);
    if (spool !== pending) return;
    sequence += frames.length;
    turn++;
  }
  return { clear, current, accept, authorized, spool: () => spool };
}
