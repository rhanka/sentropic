// Vibe: the user hooks file, in TOML. There is no TOML writer here, so the own
// entries are one block of lines between two marks and the rest is never parsed.
import { join } from 'node:path';
import { AttachRefusal, folderOf, hookCommand, type AttachTarget } from './edit.js';

const [OPEN, CLOSE] = ['# >>> sentropic-memory: added by "cluster-mesh memory attach"', '# <<< sentropic-memory'];
// A pattern on a tool is a glob; `re:` makes it an expression, on the last part of the name.
const HOOKS: readonly (readonly [event: string, match?: string])[] = [
  ['session_start'], ['pre_agent'], ['post_tool', 're:ask_user_question|cron'], ['post_agent'], ['session_end'],
];
const PREFIX = 'sentropic-memory-';
const nameOf = (event: string): string => `${PREFIX}${event.replace('_', '-')}`;
const block = [OPEN, ...HOOKS.flatMap(([event, match]) => [
  '[[hooks]]', `name = "${nameOf(event)}"`, `type = "${event}"`, `command = '${hookCommand('vibe')}'`,
  ...(match === undefined ? [] : [`match = '${match}'`]), 'timeout = 5.0']), CLOSE, ''].join('\n');

export const vibeTarget: AttachTarget = {
  folder: ({ home, env }) => folderOf(env.VIBE_HOME, join(home, '.vibe')),
  file: 'hooks.toml',
  edit(before, mode) {
    const text = before ?? '';
    const [from, to] = [text.indexOf(OPEN), text.indexOf(CLOSE)];
    const end = to < 0 ? -1 : to + CLOSE.length + (text[to + CLOSE.length] === '\n' ? 1 : 0);
    if ((from < 0) !== (to < 0) || to < from || text.indexOf(OPEN, from + 1) > from) throw new AttachRefusal('attach-file-invalid');
    const others = from < 0 ? text : text.slice(0, from) + text.slice(end);
    // Own entries outside the marks: another tool rewrote the file, so nothing here can tell what is whose.
    // An inline `hooks = [...]` cannot be followed by `[[hooks]]`: the file would no longer load.
    if (others.includes(PREFIX) || /^\s*(?:hooks|"hooks")\s*=/m.test(others)) throw new AttachRefusal('attach-file-unsupported');
    const entries = HOOKS.map(([event, match]) => (match === undefined ? event : `${event} (${match})`));
    if (mode === 'detach') return from < 0 ? { text: undefined, entries: [] } : { text: others, entries };
    if (from >= 0 && text.slice(from, end) === block) return { text: undefined, entries };
    return { text: `${others}${others === '' || others.endsWith('\n') ? '' : '\n'}${block}`, entries };
  },
};
