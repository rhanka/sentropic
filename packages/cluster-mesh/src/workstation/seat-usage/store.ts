import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { assertPrivateDirectory, ensurePrivateDirectory, LocalPathError } from '../local/paths.js';
import { syncDirectory } from '../shared/durable.js';
import { withLock } from '../shared/locks.js';
import { day, isTool, isUnavailableReason, key, nameKey, percent, periods, pools, safeName, timestamp, toolCommand, tools, type Inventory, type Source, type Tool } from './model.js';

const limit = 512 * 1024;
export class SeatError extends Error {}
const invalid = () => new SeatError('Invalid account monitor store');
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT' ||
  (error instanceof LocalPathError && error.code === 'local-path-missing');
const count = (value: number) => Number.isSafeInteger(value) && value > 0;
const sources: Record<Tool, readonly Source[]> = { agy: ['usage', 'owner'], claude: ['usage', 'owner'],
  codex: ['rollout', 'owner'], muse: ['usage', 'owner'], vibe: ['owner'] };
const blank = (): Inventory => ({ v: 1, serial: 0, seats: [], active: {}, codexEvent: 0, mcp: false });

function decode(raw: string): Inventory {
  try {
    const data = JSON.parse(raw) as Inventory;
    if (data.v !== 1 || (data.serial !== 0 && !count(data.serial)) || !Array.isArray(data.seats) ||
        !timestamp(data.codexEvent) || typeof data.mcp !== 'boolean' || !data.active || Array.isArray(data.active) ||
        typeof data.active !== 'object') throw invalid();
    const names = new Set<string>();
    const aliases = new Set<number>();
    for (const row of data.seats) {
      if (!isTool(row.tool) || !safeName(row.name) || typeof row.share !== 'boolean' ||
          !count(row.alias) || row.alias > data.serial || aliases.has(row.alias) ||
          (row.checked !== null && !timestamp(row.checked)) ||
          (row.started !== null && !timestamp(row.started)) ||
          (row.unreadableSince !== undefined && !timestamp(row.unreadableSince)) ||
          (row.unavailable !== undefined && (!isUnavailableReason(row.unavailable?.reason) ||
            (row.unavailable.at !== undefined && (!timestamp(row.unavailable.at) ||
              (row.unavailable.command !== toolCommand(row.tool) &&
                !(row.tool === 'claude' && row.unavailable.command === 'claude --help')))))) ||
          (row.held !== undefined && (row.issue !== 'to-confirm' || !Array.isArray(row.held) || !row.held.length)) ||
          ![null, 'unavailable', 'billing-denied', 'login-required', 'to-confirm'].includes(row.issue) ||
          !Array.isArray(row.cells) || !Array.isArray(row.latest)) throw invalid();
      const name = `${row.tool}/${nameKey(row.name)}`;
      if (names.has(name)) throw invalid();
      names.add(name);
      aliases.add(row.alias);
      const keys = new Set<string>();
      for (const cell of [...row.cells, ...(row.held ?? [])]) {
        const reading = cell.reading;
        if (row.tool === 'muse' && reading.source === 'usage' && reading.hint) reading.reset = null;
        if (!pools(row.tool).includes(cell.pool) || !periods[row.tool].includes(cell.period) ||
            !percent(reading.usedPct) || !timestamp(reading.measured) ||
            (reading.reset !== null && (!timestamp(reading.reset) || reading.reset <= reading.measured)) ||
            !timestamp(reading.rounding) || reading.rounding > day ||
            (reading.hint !== null && (typeof reading.hint !== 'string' ||
              !/^(?:\d{1,3}[dhm](?: \d{1,3}[dhm]){0,2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}(?:,? \d{4})?(?: (?:at )?\d{1,2}:\d{2}(?: ?[AP]M)?(?: (?:[A-Za-z]{2,5}|[+-]\d{2}:?\d{2}|[A-Za-z_]{2,18}(?:\/[A-Za-z0-9_+-]{2,20}){1,2}))?)?)$/.test(reading.hint))) ||
            !sources[row.tool].includes(reading.source)) throw invalid();
      }
      row.cells.forEach((cell) => keys.add(key(cell)));
      if (keys.size !== row.cells.length ||
          (row.held && new Set(row.held.map(key)).size !== row.held.length)) throw invalid();
      if (new Set(row.latest).size !== row.latest.length || row.latest.some((id: string) => !keys.has(id))) throw invalid();
    }
    if (Object.keys(data.active).some((tool) => !isTool(tool))) throw invalid();
    for (const tool of tools) {
      const binding = data.active[tool];
      if (binding === undefined) continue;
      if (!binding || !timestamp(binding.since) || !count(binding.revision) || binding.revision > data.serial ||
          (binding.acceptedEvent !== undefined && (tool !== 'codex' || !timestamp(binding.acceptedEvent))) ||
          !data.seats.some((row) => row.tool === tool && row.alias === binding.alias)) throw invalid();
    }
    return data;
  } catch {
    throw invalid();
  }
}

export function readStore(dir: string, uid: number): Inventory {
  try {
    assertPrivateDirectory(dir, uid);
    const parent = lstatSync(dirname(dir));
    if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o002) !== 0) throw invalid();
    const fd = openSync(join(dir, 'seat-usage.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o600 || stat.size > limit) throw invalid();
      const buffer = Buffer.alloc(stat.size + 1);
      const size = readSync(fd, buffer, 0, buffer.length, 0);
      if (size !== stat.size) throw invalid();
      return decode(buffer.subarray(0, size).toString('utf8'));
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (absent(error)) return blank();
    throw invalid();
  }
}

export async function updateStore(dir: string, uid: number, change: (data: Inventory) => boolean): Promise<void> {
  ensurePrivateDirectory(dir, uid);
  const file = join(dir, 'seat-usage.json');
  await withLock(`${file}.lock`, () => {
    const data = readStore(dir, uid);
    if (!change(data)) return;
    const raw = JSON.stringify(data);
    if (Buffer.byteLength(raw) > limit) throw new SeatError('Account monitor store is full');
    decode(raw);
    const temp = `${file}.${randomUUID()}.tmp`;
    const fd = openSync(temp, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, raw);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, file);
      syncDirectory(dir);
    } finally {
      try { unlinkSync(temp); } catch (error) { if (!absent(error)) throw error; }
    }
  });
}
