import { expect, it, vi } from 'vitest';
import * as turns from '../../../chat-core/src/session-turn.js';
import * as tools from '../../../chat-core/src/session-turn-shell.js';
import { decodeCodexRuntimeEvent } from '@sentropic/llm-mesh';
import { parseClaudeCodeLine } from '@sentropic/llm-mesh/node';
import { decodeTrunkFrame, encodeTrunkFrame, isSxRecord, sxWireVectors } from '../../src/trunk/index.js';

it('takes only display fields from actual provider decoders', () => {
  const { nodeToApp } = sxWireVectors();
  const claude = parseClaudeCodeLine(JSON.stringify({
    type: 'assistant', message: { content: [
      { type: 'text', text: 'é' }, { type: 'tool_use', id: 't', name: 'read', input: {} },
    ] },
  }));
  const [delta] = decodeCodexRuntimeEvent({ type: 'response.output_text.delta', delta: '🌐' });
  const [tool] = decodeCodexRuntimeEvent({ type: 'response.output_item.done',
    item: { type: 'function_call', id: 't', call_id: 'native', name: 'read', arguments: '{}' } });
  if (claude[0].type !== 'text' || claude[1].type !== 'tool_use' || tool.type !== 'tool_call_start') {
    throw new Error('Unexpected provider dialect');
  }
  const { toolCallId, name, argumentsText } = tool.data;
  const call = claude[1].event;
  expect({ toolCallId: call.id, name: call.name, argumentsText: JSON.stringify(call.input) })
    .toEqual({ toolCallId, name, argumentsText });
  const observed = [
    { type: 'content_delta', data: { delta: claude[0].text } },
    delta, { type: tool.type, data: { toolCallId, name, argumentsText } },
  ];
  for (const [index, { type, data }] of observed.entries()) {
    const expected = nodeToApp[index + 2];
    const record = { ...expected, kind: type, payload: { ...expected.payload, data } };
    expect(isSxRecord(record)).toBe(true);
    expect(decodeTrunkFrame(encodeTrunkFrame(record))).toEqual(expected);
  }
  const start = nodeToApp[4];
  expect(isSxRecord({ ...start, payload: { ...start.payload, data: tool.data } })).toBe(false);
});

it('keeps workstation choices and form answers on the command wire without submitting or launching a tool', () => {
  const submit = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected HTTP submit'));
  const launch = vi.spyOn(turns, 'runSessionTurn').mockRejectedValue(new Error('Unexpected second turn'));
  const dispatch = vi.spyOn(tools, 'executeSessionTurnShell').mockRejectedValue(new Error('Unexpected tool'));
  try {
    const { appToNode } = sxWireVectors();
    const commands = appToNode.slice(1).map(command => decodeTrunkFrame(encodeTrunkFrame(command)));
    expect(commands.every(isSxRecord)).toBe(true);
    expect(commands.map(c => c.t)).toEqual(['sx.input', 'sx.permission', 'sx.answer', 'sx.answer']);
    // Only opaque offer references travel. The workstation alone maps them to native replies.
    expect(commands.some(c => 'decision' in c)).toBe(false);
    expect(submit).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
});
