/** The list of swarm is a file of another repository: never through a link, and with one copy of its first content. */
import { constants, copyFileSync, lstatSync, readFileSync } from 'node:fs';
import { exportPortfolios } from './export.js';
import type { PortfolioRecord } from './record.js';
import { PortfolioError, replaceFile } from './store.js';
import { parseSwarmList } from './swarm-list.js';

const COPY_SUFFIX = '.before-cluster-mesh';

export interface ListWrite {
  readonly changed: boolean;
  readonly notes: readonly string[];
}

export function writeSwarmList(path: string, record: PortfolioRecord, home: string): ListWrite {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || file.nlink !== 1) throw new PortfolioError(`Not a plain file, or a link: ${path}. Nothing was written.`);
  const raw = readFileSync(path, 'utf8');
  const list = parseSwarmList(raw);
  if (!list) throw new PortfolioError(`Not a list of portfolios: ${path}. Nothing was written.`);
  const { list: next, notes } = exportPortfolios(list, record, home);
  if (JSON.stringify(next) === JSON.stringify(list)) return { changed: false, notes };
  try {
    copyFileSync(path, `${path}${COPY_SUFFIX}`, constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  replaceFile(path, `${JSON.stringify(next, null, 2)}\n`, file.mode & 0o777, () => {
    const now = lstatSync(path);
    if (now.ino !== file.ino || !now.isFile() || readFileSync(path, 'utf8') !== raw) {
      throw new PortfolioError(`Another program changed ${path}. Nothing was written: run the command again.`);
    }
  });
  return { changed: true, notes };
}
