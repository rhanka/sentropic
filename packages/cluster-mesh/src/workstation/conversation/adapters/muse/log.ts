// SPDX-License-Identifier: Apache-2.0

import { screened } from '../../masking.js';
import { wireToolName } from '../../wire-text.js';
import type { Item } from '../contract.js';
import { digest } from '../codex/rollout.js';

/** Every record name of the Muse 1.5.5 log, as seen on throwaway sessions. */
const NAMES = {
  metadata: 'runtime.session.metadata',
  accepted: 'runtime.user_intent.accepted',
  materialized: 'runtime.user_intent.materialized',
  newTurn: 'top_level_turn_started',
  event: 'runtime.session',
  run: 'run',
  started: 'started',
  text: 'assistant_message_committed',
  tools: 'assistant_tool_calls_committed',
  ended: 'terminal',
  completed: 'completed',
  closed: 'session.end',
} as const;
const KINDS = [NAMES.started, NAMES.text, NAMES.tools, NAMES.ended] as const;

type Fields = Record<string, unknown>;
type Projection = { active?: string; state: 'busy' | 'idle' | 'unknown' };
type Entry = { type: string; stream: unknown; payload: Fields; id: string };

function object(value: unknown): Fields | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;
}

/** One line is one record, or a frame that keeps several records. A marker stands for omitted ones. */
function decode(text: string): Entry[] {
  const line = object(JSON.parse(text));
  if (!line) throw new Error('Malformed Muse record');
  const parts: (Fields | undefined)[] = 'retained_frame' in line && Array.isArray(line.children)
    ? line.children.map(child => object(child)?.record_json)
      .flatMap(json => typeof json === 'string' ? [object(JSON.parse(json))] : [])
    : [line];
  return parts.flatMap((part, index) => {
    if (part && 'retained_marker' in part) return [];
    const payload = object(part?.payload);
    if (part?.schema_version !== 1 || typeof part.payload_type !== 'string' || !payload) {
      throw new Error('Malformed Muse record');
    }
    return [{ type: part.payload_type, stream: object(part.stream)?.id, payload, id: digest(`${index}:${text}`) }];
  });
}

export const namesConversation = (line: string) => line.includes(NAMES.metadata);

/** The record that names a main conversation. A side conversation or a sub-agent is refused. */
export function isMain(line: string, nativeId: string, cwd: string): boolean {
  const entry = decode(line).find(({ type }) => type === NAMES.metadata);
  const record = object(entry?.payload.record);
  if (!entry || !record || entry.stream !== nativeId || record.workspace_root !== cwd) return false;
  return !Object.entries({ ...entry.payload, ...record }).some(([key, value]) => value != null && value !== false &&
    /^(side_?of|(parent|root|sub_?agent|agent)(_?(session|run|agent))?_?id|is_?sub_?agent)$/i.test(key));
}

function safeText(raw: string): string {
  // Screen the whole text before bounding its size. Remove standalone local paths.
  return screened(raw).replace(/(^|[\s"'\x60=(])(?:file:\/\/|~)?\/(?!\/)[^\s"'\x60<>]+/gm, '$1[hidden path]')
    .slice(0, 24_000);
}

/** What the person typed, without the context that Muse adds for its model. */
function typed(payload: Fields): string {
  const blocks = Array.isArray(payload.refill_blocks) ? payload.refill_blocks.map(object) : [];
  return blocks.filter(block => block?.kind === 'text' && typeof block.text === 'string')
    .map(block => block?.text as string).join('');
}

/** The event of a turn and its run. A reminder or a sub-agent writes in its own stream. */
function runEvent(entry: Entry) {
  if (entry.type !== NAMES.event || entry.payload.kind !== NAMES.run) return;
  const event = object(entry.payload.event);
  const run = entry.payload.run_id;
  const kind = KINDS.find(name => name === event?.kind);
  if (!event || !kind) return;
  if (typeof run !== 'string' || !run) throw new Error('Missing Muse run');
  return { event, kind, run };
}

/** The two functions that the paged reader needs, for one conversation. */
export function museProjector(nativeId: string) {
  const own = (text: string) => decode(text).filter(entry => entry.stream === nativeId);

  function readMarker(text: string): Projection | undefined {
    return own(text).flatMap((entry): Projection[] => {
      const found = runEvent(entry);
      if (found) return [found.kind === NAMES.ended ? { state: 'idle' } : { active: found.run, state: 'busy' }];
      return entry.type === NAMES.closed ? [{ state: 'idle' }] : [];
    }).at(-1);
  }

  function project(lines: { start: number; text: string }[], seed: Projection, sourceKey: string) {
    let view: Projection = { ...seed };
    const items: Item[] = [];
    const accepted = new Map<unknown, string>();
    const prompts = new Map<unknown, string>();
    const hash = (...parts: string[]) => digest(JSON.stringify([sourceKey, ...parts]));
    const say = (kind: 'user' | 'text', key: string, turn: string, text: unknown) => {
      if (typeof text === 'string' && text.trim()) items.push({ kind, key, turn, text: safeText(text) });
    };
    const end = (run: string, reason: 'stop' | 'unknown') => {
      items.push({ kind: 'end', key: hash(run, 'end'), turn: hash(run), reason });
      view = { state: 'idle' };
    };
    for (const entry of lines.flatMap(line => own(line.text))) {
      const key = hash(entry.id);
      const found = runEvent(entry);
      if (!found) {
        const { payload } = entry;
        const outcome = object(payload.outcome);
        if (entry.type === NAMES.accepted) accepted.set(payload.intent_id, typed(payload));
        else if (entry.type === NAMES.materialized && outcome) {
          const text = accepted.get(payload.intent_id);
          if (outcome.kind === NAMES.newTurn) prompts.set(outcome.run_id, text ?? '');
          // A text sent during a turn joins that turn.
          else if (view.active && outcome.run_id === view.active) say('user', key, hash(view.active), text);
        } else if (entry.type === NAMES.closed && view.active) end(view.active, 'unknown');
        continue;
      }
      const { event, kind, run } = found;
      const turn = hash(run);
      if (kind === NAMES.ended) {
        // Another run does not end this turn.
        if (!view.active || view.active === run) end(run, event.terminal === NAMES.completed ? 'stop' : 'unknown');
        continue;
      }
      if (view.active && view.active !== run) end(view.active, 'unknown');
      view = { active: run, state: 'busy' };
      if (kind === NAMES.started) say('user', key, turn, prompts.get(run) || event.prompt);
      else if (kind === NAMES.text) say('text', key, turn, event.text);
      else for (const [index, value] of (Array.isArray(event.tool_calls) ? event.tool_calls : []).entries()) {
        // The name only: no input and no output leaves the workstation.
        const name = object(value)?.name;
        const call = hash(entry.id, String(index));
        items.push({ kind: 'call', key: call, turn, call, name: wireToolName(typeof name === 'string' ? name : 'tool'), args: '' },
          { kind: 'result', key: hash(call, 'result'), turn, call, output: '', error: false });
      }
    }
    return { items, state: view.state, partial: false };
  }

  return { project, readMarker };
}
