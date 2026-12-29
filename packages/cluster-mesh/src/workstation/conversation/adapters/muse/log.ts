// SPDX-License-Identifier: Apache-2.0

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

/** What the paged reader needs, for one conversation. */
export function museProjector(nativeId: string) {
  const own = (text: string) => decode(text).filter(entry => entry.stream === nativeId);

  function readMarker(text: string): Projection | undefined {
    return own(text).flatMap((entry): Projection[] => {
      const found = runEvent(entry);
      if (found) return [found.kind === NAMES.ended ? { state: 'idle' } : { active: found.run, state: 'busy' }];
      return entry.type === NAMES.closed ? [{ state: 'idle' }] : [];
    }).at(-1);
  }

  return { readMarker };
}
