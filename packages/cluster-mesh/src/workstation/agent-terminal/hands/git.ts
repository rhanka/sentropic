// SPDX-License-Identifier: Apache-2.0
import type { Hand } from '../types.js';
import type { ClosedEnd, ClosedSpace } from './closed-space.js';
import { Refusal, locate, type Folder } from './folder.js';
import { gitPlaces } from './git-data.js';
import { defineHand, result, type Args } from './hand.js';
import { secretRule } from './secrets.js';
import { makeVisible } from './text.js';

const GIT = '/usr/bin/git', GIT_MS = 30_000, MAX_PATH_BYTES = 100_000;

/** Settings of a repository can start programs. These are neutralised here, the rest is held by the closed space. */
const SAFE = ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat',
  '-c', 'log.showSignature=false', '-c', 'gpg.program=/bin/false', '-c', 'color.ui=false', '-c', 'submodule.recurse=false'];
const PLAIN = ['--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=all'];
const REVISION = /^[A-Za-z0-9_@][A-Za-z0-9_./@{}^~-]{0,199}$/;

/** The name itself, never a pattern. */
const exactly = (path: string): string => `:(top,literal)${path}`, without = (path: string): string => `:(top,exclude,literal)${path}`;

/** A place in the history: names, `HEAD~2`, or two of them with `..`. Never an option. */
function revision(args: Args): string[] {
  if (args['revision'] === undefined) return [];
  const asked = String(args['revision']);
  if (!REVISION.test(asked)) throw new Refusal('the revision is not in an accepted form');
  return [asked];
}

export function createGitHand(folder: Folder, closedSpace: ClosedSpace): Hand {
  const paths = (args: Args): string[] => ((args['paths'] ?? []) as string[]).map((path) => locate(folder, path, true).rel || '.');
  return defineHand({
    name: 'git', verb: 'git', asks: 'nothing',
    description: 'Reads git: `status`, `diff` (working tree; `staged` for the index; `revision` for a commit or `a..b`) or `log`. It changes nothing. Secret files are left out.',
    properties: {
      form: { type: 'string', enum: ['status', 'diff', 'log'] }, staged: { type: 'boolean' }, revision: { type: 'string' },
      paths: { type: 'array', items: { type: 'string' } }, count: { type: 'integer', minimum: 1, maximum: 200, description: 'Commits of a log, 20 by default.' },
    },
    required: ['form'],
    async preview(args) {
      const target = [String(args['form']), ...(args['staged'] === true ? ['staged'] : []), ...revision(args), ...paths(args)].join(' ');
      if (!gitPlaces(folder)) throw new Refusal('this folder has no git data that can be read');
      const missing = await closedSpace.missing();
      if (missing) throw new Refusal(`git is refused: ${missing}`);
      return { target: makeVisible(target) };
    },
    async run(args, _verdict, signal) {
      const git = async (argv: readonly string[]): Promise<ClosedEnd> => {
        const end = await closedSpace.run({ argv: [GIT, ...SAFE, ...argv], network: false, gitWrite: false, readOnly: true, timeoutMs: GIT_MS, signal });
        signal.throwIfAborted();
        if (!end.entered) throw new Refusal('git is refused: the closed space did not start');
        if (end.how !== 'ended' || end.code !== 0) throw new Refusal(`git failed: ${end.output.trim().slice(0, 500) || end.how}`);
        if (end.dropped > 0) throw new Refusal('git wrote too much: give `paths`');
        return end;
      };
      const hides = (end: ClosedEnd, path: string): boolean => secretRule(path) !== null || end.covered.some((place) => path === place || path.startsWith(`${place}/`));
      const asked = paths(args).map((path) => (path === '.' ? '.' : exactly(path))), at = revision(args);
      if (args['form'] === 'status') {
        const end = await git(['status', '--porcelain=v1', '-z', '--branch', '--no-renames', '--ignore-submodules=all', '--', ...asked]);
        const all = names(end), shown = all.filter((line) => line.startsWith('## ') || !hides(end, line.slice(3).replace(/\/$/, '')));
        return result('ok', [...shown.map(makeVisible), ...leftOut(all.length - shown.length)].join('\n'));
      }
      if (args['form'] === 'log') {
        return result('ok', (await git(['log', `--max-count=${Number(args['count'] ?? 20)}`, '--no-color', '--no-show-signature', '--date=iso-strict',
          '--format=%h %ad %an%n    %s', ...at, '--', ...asked])).output.trim() || 'No commit.');
      }
      const base = ['diff', '--no-renames', ...PLAIN, ...(args['staged'] === true ? ['--cached'] : []), ...at];
      const list = await git([...base, '--name-only', '-z', '--', ...asked]), all = names(list), open = all.filter((name) => !hides(list, name));
      const note = leftOut(all.length - open.length), specs = [...open.map(exactly), ...all.filter((name) => hides(list, name)).map(without)];
      if (open.length === 0) return result('ok', ['No difference.', ...note].join('\n'));
      if (Buffer.byteLength(specs.join('\0')) > MAX_PATH_BYTES) throw new Refusal(`${open.length} files differ: give \`paths\``);
      return result('ok', [(await git([...base, '--', ...specs])).output, ...note].join('\n'));
    },
  });
}

const names = (end: ClosedEnd): string[] => end.raw().toString('utf8').split('\0').filter(Boolean);

const leftOut = (count: number): string[] => (count > 0 ? [`${count} files left out: secret files and places that the closed space covers.`] : []);
