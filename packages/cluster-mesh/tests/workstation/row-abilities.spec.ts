import { expect, it } from 'vitest';
import { rowAbilities, type RowAbilities, type RowFacts } from '../../src/workstation/local/h2a/runtime/remote-agent/row-abilities.js';

const claude: RowFacts = { shared: true, running: true, tool: 'claude', agreed: true, proven: true, answers: true };
const none = { canSend: false, canAnswer: false, canRead: false };

it.each<[string, Partial<RowFacts>, RowAbilities]>([
  ['Claude with its plugin', {}, { canSend: true, canAnswer: true, canRead: true }],
  ['Claude without its plugin', { answers: false }, { canSend: true, canAnswer: false, canRead: true }],
  ['Claude before its first proof', { proven: undefined }, { canSend: true }],
  ['Claude after a failed check', { proven: false }, { canAnswer: false, canRead: false }],
  ['Claude in a state that passes', { running: undefined }, {}],
  ['Codex', { tool: 'codex' }, { canSend: true, canAnswer: false, canRead: true }],
  ['Vibe', { tool: 'vibe' }, { canSend: true, canAnswer: false, canRead: true }],
  ['Muse', { tool: 'muse', answers: false }, { canSend: true, canAnswer: false, canRead: true }],
  ['Antigravity', { tool: 'agy' }, { canSend: false, canAnswer: false, canRead: true }],
  ['Codex before its first proof', { tool: 'codex', proven: undefined }, { canSend: false }],
  ['Codex with another conversation', { tool: 'codex', proven: false }, none],
  ['Codex in a state that passes', { tool: 'codex', running: undefined }, { canSend: false }],
  ['a terminal shared without its conversation', { agreed: false }, none],
  ['a terminal shared without its conversation, never proven', { agreed: false, proven: undefined }, none],
  ['an unknown tool', { tool: null, agreed: false, answers: false }, none],
  ['a finished session', { running: false }, none],
  ['a finished session, never proven', { running: false, proven: undefined }, none],
  ['a session that is not shared', { shared: false }, none],
])('%s', (_label, change, expected) => {
  expect(rowAbilities({ ...claude, ...change })).toEqual(expected);
});
