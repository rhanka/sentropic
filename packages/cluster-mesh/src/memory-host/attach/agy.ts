// agy: the user hooks file, where one name holds all the entries of one tool.
import { join } from 'node:path';
import { hookCommand, readJsonFile, writeJsonFile, type AttachTarget } from './edit.js';

const NAME = 'sentropic-memory';
const handler = { type: 'command', command: hookCommand('agy'), timeout: 5 };
const wanted = { SessionStart: [handler], PreInvocation: [handler], Stop: [handler] };

export const agyTarget: AttachTarget = {
  folder: ({ home }) => join(home, '.gemini', 'config'),
  file: 'hooks.json',
  edit(text, mode) {
    const { [NAME]: present, ...others } = readJsonFile(text);
    const entries = Object.keys(wanted).map((event) => `${NAME}: ${event}`);
    if (mode === 'detach') return present === undefined ? { text: undefined, entries: [] } : { text: writeJsonFile(text, others), entries };
    if (JSON.stringify(present) === JSON.stringify(wanted)) return { text: undefined, entries };
    return { text: writeJsonFile(text, { ...others, [NAME]: wanted }), entries };
  },
};
