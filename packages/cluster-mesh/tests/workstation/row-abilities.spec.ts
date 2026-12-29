import { expect, it } from 'vitest';
import { rowAbilities, type RowAbilities, type RowFacts } from '../../src/workstation/local/h2a/runtime/remote-agent/row-abilities.js';

const claude: RowFacts = { shared: true, running: true, tool: 'claude', agreed: true, proven: true, answers: true };
const none = { canSend: false, canAnswer: false, canRead: false };
const typed = { ...none, canSend: true };

it.each<[string, Partial<RowFacts>, RowAbilities]>([
  ['Claude with its plugin', {}, { canSend: true, canAnswer: true, canRead: true }],
  ['Claude without its plugin', { answers: false }, { canSend: true, canAnswer: false, canRead: true }],
  ['Codex', { tool: 'codex' }, { canSend: true, canAnswer: false, canRead: true }],
  ['Muse', { tool: 'muse', answers: false }, { canSend: true, canAnswer: false, canRead: true }],
  ['another conversation in the terminal', { proven: false }, typed],
  ['a proof not made yet', { proven: undefined }, { canSend: true }],
  ['a terminal shared without its conversation', { agreed: false }, typed],
  ['a terminal shared without its conversation, never proven', { agreed: false, proven: undefined }, typed],
  ['an unknown tool', { tool: null, agreed: false, answers: false }, typed],
  ['a finished session', { running: false }, none],
  ['a finished session, never proven', { running: false, proven: undefined }, none],
  ['a session that is not shared', { shared: false }, none],
])('%s', (_label, change, expected) => {
  expect(rowAbilities({ ...claude, ...change })).toEqual(expected);
});
