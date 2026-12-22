// Claude Code: the user settings. A session reads them when it starts.
import { join } from 'node:path';
import { editHookGroups, folderOf, hookCommand, type AttachTarget } from './edit.js';

const handler = { type: 'command', command: hookCommand('claude'), timeout: 5 };

export const claudeTarget: AttachTarget = {
  folder: ({ home, env }) => folderOf(env.CLAUDE_CONFIG_DIR, join(home, '.claude')),
  file: 'settings.json',
  edit: (text, mode) => editHookGroups('claude', text, mode, [
    { event: 'SessionStart', handler },
    { event: 'UserPromptSubmit', handler },
    // The two last tools give no text to record: they tell which prompts are scheduled.
    { event: 'PostToolUse', matcher: 'AskUserQuestion|CronCreate|ScheduleWakeup', handler },
    { event: 'Stop', handler },
    { event: 'SessionEnd', handler },
  ]),
};
