import type { ModelRow } from '../types.js';
import { claude } from './claude.js';
import { codex } from './codex.js';
import type { Program } from './turn.js';

const programs: readonly Program[] = [claude, codex];
export const programOf = (id: string, provider?: string) =>
  programs.find(program => program.provider === provider || program.owns(id));

export function localRows(env: NodeJS.ProcessEnv, folder: string): ModelRow[] {
  return programs.flatMap(program => {
    const found = program.installed(env, folder);
    return found ? program.rows.map(row => ({
      ...row, provider: program.provider, state: found.state, note: found.note, local: true,
    })) : [];
  });
}

export function engineFor(row: ModelRow, env: NodeJS.ProcessEnv, folder: string) {
  const program = programOf(row.id, row.provider);
  if (!program) return;
  if (row.provider !== program.provider || !program.rows.some(({ id }) => id === row.id))
    throw new Error('Choose an exact model of the installed program.');
  const engine = program.installed(env, folder);
  if (!engine) throw new Error('The selected program is not installed.');
  if (engine.state !== 'ready') throw new Error(engine.note);
  return engine.run;
}
