// Any other CLI: its own plugin says the moment and gives the start folder.
// OpenCode uses it, and a CLI that joins later needs nothing else here.
import type { HookMessageV1 } from '../wire.js';
import { textOf, type HookAdapter } from './adapter.js';

const MOMENTS: readonly unknown[] = ['start', 'compacted', 'owner-text', 'owner-answer', 'final-answer', 'end'] satisfies readonly HookMessageV1['moment'][];

export const genericAdapter: HookAdapter = {
  read({ payload: { moment, sessionId, startFolder, text, opens } }) {
    if (!MOMENTS.includes(moment) || typeof sessionId !== 'string' || typeof startFolder !== 'string') return undefined;
    return { sessionId, startFolder, steps: [{ moment: moment as HookMessageV1['moment'], ...(textOf(text) === undefined ? {} : { text: text as string }) },
      // The first message of a session, for a CLI that has no event before it.
      ...(opens === true && moment === 'owner-text' ? [{ moment: 'start' as const }] : [])] };
  },
  render: (output) => JSON.stringify(output),
};
