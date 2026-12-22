// OpenCode: a plugin file of its own, because OpenCode has no command hooks.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AttachRefusal, folderOf, type AttachTarget } from './edit.js';

const PLUGIN = new URL('../../../assets/memory-host/opencode-plugin.js', import.meta.url);
const OWN = '// sentropic-memory:';

export const opencodeTarget: AttachTarget = {
  folder: ({ home, env }) => join(folderOf(env.XDG_CONFIG_HOME, join(home, '.config')), 'opencode'),
  file: 'plugins/sentropic-memory.js',
  edit(text, mode) {
    if (text !== undefined && !text.startsWith(OWN)) throw new AttachRefusal('attach-file-unsupported');
    if (mode === 'detach') return { text: text === undefined ? undefined : null, entries: ['plugin'] };
    const plugin = readFileSync(PLUGIN, 'utf8');
    return { text: text === plugin ? undefined : plugin, entries: ['plugin'] };
  },
};
