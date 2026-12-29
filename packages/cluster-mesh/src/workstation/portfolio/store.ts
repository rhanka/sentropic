/** The file of the private record: strict read, and one lock, one revision and one rename for each write. */
import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { withLockSync } from '../local/h2a/runtime/local-files/locks.js';
import { resolveExclusionsDir, type ExclusionsLocationOptions } from '../local/h2a/runtime/remote-agent/exclusions.js';
import { checkPortfolioRecord, parsePortfolioRecord, PORTFOLIO_RECORD_MAX_BYTES, type PortfolioRecord } from './record.js';

export type PortfolioLocation = ExclusionsLocationOptions;

/** A refusal with a message for the person at the terminal. */
export class PortfolioError extends Error {}

export type PortfolioRead =
  | { readonly state: 'absent' | 'unreadable'; readonly record: null }
  | { readonly state: 'ok'; readonly record: PortfolioRecord };

export const portfolioRecordPath = (options: PortfolioLocation = {}): string =>
  join(resolveExclusionsDir(options), 'portfolios.json');

/** Never throws. A link, a folder or a file above the limit is unreadable. */
export function readPortfolio(options: PortfolioLocation = {}): PortfolioRead {
  let fd: number | undefined;
  try {
    fd = openSync(portfolioRecordPath(options), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = fstatSync(fd);
    const record = file.isFile() && file.size <= PORTFOLIO_RECORD_MAX_BYTES ? parsePortfolioRecord(readFileSync(fd, 'utf8')) : null;
    return record ? { state: 'ok', record } : { state: 'unreadable', record: null };
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unreadable', record: null };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** For the list of sessions: the record, or null when it is missing or unreadable. */
export const readPortfolioRecord = (options: PortfolioLocation = {}): PortfolioRecord | null => readPortfolio(options).record;

/** Temporary file beside the target, then rename: a reader sees the old or the new content. */
export function replaceFile(path: string, body: string, mode: number, before: () => void = () => {}): void {
  const temporary = join(dirname(path), `.tmp-${process.pid}-${randomUUID()}.json`);
  try {
    writeFileSync(temporary, body, { mode, flag: 'wx' });
    chmodSync(temporary, mode);
    before();
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * Saves `next`, made from the revision that it carries, and returns it with the following revision.
 * Refused when another writer came first, or when the present record is unreadable.
 */
export function writePortfolioRecord(next: PortfolioRecord, options: PortfolioLocation = {}): PortfolioRecord {
  const saved = checkPortfolioRecord({ ...next, revision: next.revision + 1 });
  const body = `${JSON.stringify(saved, null, 2)}\n`;
  if (!saved || Buffer.byteLength(body, 'utf8') > PORTFOLIO_RECORD_MAX_BYTES) {
    throw new PortfolioError('The new record is not valid or is too large. Nothing was written.');
  }
  const path = portfolioRecordPath(options);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  return withLockSync(join(dirname(path), '.portfolios.lock'), () => {
    const current = readPortfolio(options);
    if (current.state === 'unreadable') throw new PortfolioError(`The record is unreadable: ${path}. Nothing was written.`);
    if ((current.record?.revision ?? 0) !== next.revision) {
      throw new PortfolioError('Another command changed the record. Nothing was written: run the command again.');
    }
    replaceFile(path, body, 0o600);
    return saved;
  });
}
