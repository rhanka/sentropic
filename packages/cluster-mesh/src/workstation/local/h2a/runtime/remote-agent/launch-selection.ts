// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Binding } from "../../../../conversation/adapters/contract.js";
import { fields, recordSourceKey, within } from "../../../../conversation/adapters/gemini/record-input.js";
import type { RecordOwner } from "../../../../conversation/adapters/gemini/record-owner.js";
import { createMuseHookSpool, screenMuseText } from "../../../../conversation/adapters/muse/hooks.js";
import { SESSION_ID } from "../../../../conversation/adapters/opencode/messages.js";
import { identifyFile } from "../../../../conversation/transcript-file.js";
import type { CaptureTool, MainCaptureSession } from "./launch-context.js";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const routeTtl = 1000;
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
    transcript = undefined;
  }

  async function current(signal: AbortSignal, observation?: { selected: MainCaptureSession | null }) {
    const before = active;
    if (!before || signal.aborted) return null;
    const selected = observation ? observation.selected : await input.observe(signal);
    const file = before.owner && await identifyFile(before.owner.path);
    if (active !== before || signal.aborted) return null;
    if (!selected || selected.id !== before.binding.nativeId || selected.cwd !== before.binding.cwd ||
        selected.originAgentSessionId !== before.originAgentSessionId ||
        (before.owner && (!file || !transcript || file.path !== transcript.path || file.ino !== transcript.ino ||
          file.dev !== transcript.dev || selected.transcript?.directory !== transcript.directory ||
          selected.transcript?.path !== transcript.path || selected.transcript?.ino !== transcript.ino ||
          selected.transcript?.dev !== transcript.dev)) ||
        (input.tool === "opencode" && performance.now() >= expires)) {
      clear();
      return null;
    }
    return before;
  }

  async function authorized(signal: AbortSignal) {
    const before = await current(signal);
    if (!before) return null;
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

  async function accept(raw: unknown, signal: AbortSignal) {
    const event = fields(raw);
    if (!event || signal.aborted) return;
    if (input.tool === "opencode" && event.session === null) {
      clear();
      return;
    }
    const selected = await input.observe(signal);
    if (!selected || selected.cwd !== input.binding.cwd || !await match(input.tool, selected, event)) return;
    if (signal.aborted) return;
    const prior = await current(signal, { selected });
    if (signal.aborted) return;
    if (input.tool === "muse" && event.capture_gap === true) {
      if (!prior) return;
      const access = await authorized(signal);
      if (!access || access.before !== prior || access.signal.aborted || signal.aborted) return;
      prompt = undefined;
      await publish(access, [{ hook_event_name: "CaptureGap" }], signal);
      return;
    }
    if (prior?.binding.nativeId !== selected.id) {
      clear();
      const instance = randomUUID();
      const file = selected.transcript;
      transcript = file;
      const fileKey = file && `${file.dev}:${file.ino}`;
      const sourceKey = file && (input.tool === "gemini" || input.tool === "agy")
        ? recordSourceKey(input.binding.root.sid, instance, fileKey!, file.path)
        : instance;
      const binding = { ...input.binding, nativeId: selected.id, sourceKey };
      active = { binding, bootId: input.bootId, originAgentSessionId: selected.originAgentSessionId,
        ...(file && (input.tool === "gemini" || input.tool === "agy")
        ? { owner: { binding, directory: file.directory, path: file.path, fileKey, instance, hook: event } } : {}) };
    }
    if (input.tool === "opencode") expires = performance.now() + routeTtl;
    if (input.tool !== "muse") return;
    const access = await authorized(signal);
    if (!access) { prompt = undefined; return; }
    if (access.signal.aborted || signal.aborted) return;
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

  async function publish(access: NonNullable<Awaited<ReturnType<typeof authorized>>>,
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
  return { clear, current, accept, authorized, spool: () => spool };
}
