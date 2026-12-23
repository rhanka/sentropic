// Muse: the user settings. Its user-level `hooks.json` is not read.
import { join } from 'node:path';
import { editHookGroups, folderOf, hookCommand, type AttachTarget } from './edit.js';

const handler = { type: 'command', command: hookCommand('muse'), timeout: 5 };

export const museTarget: AttachTarget = {
  folder: ({ home, env }) => join(folderOf(env.XDG_CONFIG_HOME, join(home, '.config')), 'muse'),
  file: 'settings.json',
  edit: (text, mode) => editHookGroups('muse', text, mode, [
    { event: 'SessionStart', handler },
    { event: 'UserPromptSubmit', handler }, // a matcher on this event stops it
    { event: 'PostToolUse', matcher: 'request_user_input|cron_create', handler },
    { event: 'Stop', handler },
    { event: 'SessionEnd', handler },
  ]),
};
