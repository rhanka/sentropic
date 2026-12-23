// codex: the user hooks file. The owner trusts the new entries once, in `/hooks`.
import { join } from 'node:path';
import { editHookGroups, folderOf, hookCommand, type AttachTarget } from './edit.js';

const handler = { type: 'command', command: hookCommand('codex'), timeout: 5 };

export const codexTarget: AttachTarget = {
  folder: ({ home, env }) => folderOf(env.CODEX_HOME, join(home, '.codex')),
  file: 'hooks.json',
  edit: (text, mode) => editHookGroups('codex', text, mode, [
    // A larger block is replaced by a file name above 2,500 tokens, the default.
    { event: 'SessionStart', handler: { ...handler, additionalContextLimit: 4_000 } },
    { event: 'UserPromptSubmit', handler },
    { event: 'PostToolUse', matcher: '^request_user_input$', handler },
    { event: 'Stop', handler },
    { event: 'SessionEnd', handler: { ...handler, timeout: 3 } }, // codex allows no more here
  ]),
};
