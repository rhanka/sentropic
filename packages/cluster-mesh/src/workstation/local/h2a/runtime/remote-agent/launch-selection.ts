// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Binding } from "../../../../conversation/adapters/contract.js";
import { fields, recordSourceKey, within } from "../../../../conversation/adapters/gemini/record-input.js";
import type { RecordOwner } from "../../../../conversation/adapters/gemini/record-owner.js";
import { createMuseHookSpool, screenMuseText } from "../../../../conversation/adapters/muse/hooks.js";
import { SESSION_ID } from "../../../../conversation/adapters/opencode/messages.js";
import { fileKey, identifyFile } from "../../../../conversation/transcript-file.js";
import type { CaptureTool, MainCaptureSession } from "./launch-context.js";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const routeTtl = 1000;
export interface SelectionMetadata {
  bootId: string;
  binding: Binding;
  owner?: RecordOwner;
  originAgentSessionId?: string;
}

export type Grant = { before: SelectionMetadata; revision: string; signal: AbortSignal };

async function match(tool: CaptureTool, selected: MainCaptureSession, event: Record<string, unknown>) {
  const { id, cwd, transcript } = selected;
  if (tool === "opencode") return SESSION_ID.test(id) && event.session === id && event.directory === cwd;
  if (tool === "muse") return /^[a-z\d][a-z\d_-]{7,127}$/i.test(id) && event.session_id === id &&
    event.cwd === cwd && !event.agent_id && !event.agent_type &&
    (event.hook_event_name === "UserPromptSubmit" || event.hook_event_name === "Stop");
  if (!transcript || !within(transcript.directory, transcript.path) || event.cwd !== cwd) return false;
  const file = await identifyFile(transcript.path);
  if (!file || file.dev !== transcript.dev || file.ino !== transcript.ino) return false;
  const pin = { directory: transcript.directory, path: file.path, fileKey: fileKey(file) };
  if (tool === "gemini") {
    const { hook_event_name, session_id, transcript_path } = event;
    if (!uuid.test(id) || session_id !== id || transcript_path !== file.path || !file.path.endsWith(".jsonl") ||
        typeof hook_event_name !== "string" || !["SessionStart", "BeforeAgent", "AfterAgent"].includes(hook_event_name)) return false;
    return { ...pin, hook: { cwd, hook_event_name, session_id, transcript_path } };
  }
  const { hookEventName, conversationId, rootConversationId, transcriptPath, workspacePaths } = event;
  const workspace = Array.isArray(workspacePaths) && workspacePaths.find(path =>
    typeof path === "string" && (path === cwd || within(path, cwd)));
  if (!workspace || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || conversationId !== id || rootConversationId !== id ||
      transcriptPath !== file.path || file.path !== join(pin.directory, "brain", id, ".system_generated/logs/transcript.jsonl") ||
      typeof hookEventName !== "string" || !["SessionStart", "PreInvocation", "PostInvocation", "Stop"].includes(hookEventName)) return false;
  return { ...pin, hook: { cwd, hookEventName, conversationId, rootConversationId, transcriptPath, workspacePaths: [workspace] } };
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
  let expires = 0;
  let spool: ReturnType<typeof createMuseHookSpool> | undefined;
  let revision: string | null = null;
  let sequence = 0;
  let turn = 0;
  let prompt: string | undefined;

  function resetGrant() {
    selectedLifetime.abort();
    selectedLifetime = new AbortController();
    spool?.close();
    spool = undefined;
    prompt = undefined;
    revision = null;
    turn = sequence = 0;
  }

  function clear() {
    resetGrant();
    active = undefined;
  }

  async function current(signal: AbortSignal, observation?: { selected: MainCaptureSession | null }) {
    const before = active;
    if (!before || signal.aborted) return null;
    const selected = observation ? observation.selected : await input.observe(signal);
    const file = before.owner && await identifyFile(before.owner.path);
    if (active !== before || signal.aborted) return null;
    if (!selected || selected.id !== before.binding.nativeId || selected.cwd !== before.binding.cwd ||
        selected.originAgentSessionId !== before.originAgentSessionId ||
        (before.owner && (!file || fileKey(file) !== before.owner.fileKey ||
          selected.transcript?.directory !== before.owner.directory || selected.transcript.path !== file.path ||
          selected.transcript.ino !== file.ino || selected.transcript.dev !== file.dev)) ||
        (input.tool === "opencode" && performance.now() >= expires)) {
      clear();
      return null;
    }
    return before;
  }

  async function authorized(signal: AbortSignal) {
    const before = await current(signal);
    return before && checkGrant(before, signal);
  }

  async function checkGrant(before: SelectionMetadata, signal: AbortSignal): Promise<Grant | null> {
    if (signal.aborted || active !== before) return null;
    const grant = selectedLifetime;
    const next = await input.authorize(before.binding, signal);
    if (active !== before || signal.aborted || (grant !== selectedLifetime && next !== revision)) return null;
    if (next !== revision) {
      if (!next) { clear(); return null; }
      resetGrant();
      revision = next;
    }
    return next ? { before, revision: next, signal: selectedLifetime.signal } : null;
  }

  // No process inspection here. The authenticated producer and independently
  // observed selection must still match before any content can be used.
  async function admit(signal: AbortSignal) {
    return active ? checkGrant(active, signal) : null;
  }

  async function accept(raw: unknown, signal: AbortSignal, admission?: Grant | null) {
    const event = fields(raw);
    if (!event || signal.aborted) return;
    if (input.tool === "opencode" && event.session === null) {
      clear();
      return;
    }
    const selected = await input.observe(signal);
    if (!selected || selected.cwd !== input.binding.cwd) return;
    const matched = await match(input.tool, selected, event);
    if (!matched || signal.aborted) return;
    const prior = await current(signal, { selected });
    if (signal.aborted) return;
    if (admission && prior !== admission.before) return;
    if (input.tool === "muse" && event.capture_gap === true && !prior) return;
    if (prior?.binding.nativeId !== selected.id) {
      clear();
      const instance = randomUUID();
      const sourceKey = matched === true ? instance :
        recordSourceKey(input.binding.root.sid, instance, matched.fileKey, matched.path);
      const binding = { ...input.binding, nativeId: selected.id, sourceKey };
      active = { binding, bootId: input.bootId, originAgentSessionId: selected.originAgentSessionId,
        ...(matched === true ? {} : { owner: { ...matched, binding, instance } }) };
    }
    if (input.tool === "opencode") expires = performance.now() + routeTtl;
    if (input.tool !== "muse" || !admission) return;
    const access = await authorized(signal);
    if (!access || access.before !== admission.before || access.revision !== admission.revision ||
        access.signal !== admission.signal || access.signal.aborted || signal.aborted) return;
    if (event.capture_gap === true) {
      prompt = undefined;
      await publish(access, [{ hook_event_name: "CaptureGap" }], signal);
      return;
    }
    if (event.hook_event_name === "UserPromptSubmit") {
      prompt = typeof event.prompt === "string" ? screenMuseText(event.prompt) : undefined;
      return;
    }
    const user = prompt;
    prompt = undefined;
    if (user === undefined || typeof event.last_assistant_message !== "string") return;
    await publish(access, [
      { hook_event_name: "UserPromptSubmit", prompt: user },
      { hook_event_name: "Stop", last_assistant_message: event.last_assistant_message },
    ], signal);
  }

  async function publish(access: Grant,
    events: Record<string, unknown>[], signal: AbortSignal) {
    const { binding } = access.before;
    if (access.signal.aborted) return;
    spool ??= createMuseHookSpool({ binding, verify: async check => {
      const current = await authorized(check);
      return current?.signal === access.signal && !access.signal.aborted;
    } });
    const pending = spool;
    const frames = events.map((event, index) => ({
      sequence: sequence + index + 1, turn: turn + 1,
      payload: { ...event, session_id: binding.nativeId, cwd: binding.cwd },
    }));
    await pending.publishBatch(frames, signal);
    if (spool !== pending) return;
    sequence += frames.length;
    turn++;
  }
  return { clear, current, admit, accept, authorized, spool: () => spool };
}
