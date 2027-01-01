import { contradicts, key, nameKey, type Cell, type Inventory, type Report, type Seat, type Tool } from './model.js';
import { SeatError } from './store.js';

export function findSeat(data: Inventory, tool: Tool, name: string): Seat {
  const row = data.seats.find((seat) => seat.tool === tool && nameKey(seat.name) === nameKey(name));
  if (!row) throw new SeatError('Account is not registered');
  return row;
}

export function distinctName(data: Inventory, tool: Tool, name: string, except?: Seat): void {
  if (data.seats.some((seat) => seat !== except && seat.tool === tool &&
      nameKey(seat.name) === nameKey(name))) throw new SeatError('Account name already exists');
}

export function clearDoubt(row: Seat): void {
  delete row.held;
  if (row.unreadableSince === undefined) delete row.unavailable;
  row.issue = row.unreadableSince === undefined ? null : 'unavailable';
}

export function saveCells(row: Seat, cells: Cell[]): void {
  const latest = cells.map(key);
  row.cells = [...row.cells.filter((cell) => !latest.includes(key(cell))), ...cells];
  row.latest = latest;
  delete row.unreadableSince;
  clearDoubt(row);
}

export function declareSeat(data: Inventory, row: Seat, now: number): void {
  const binding = data.active[row.tool];
  const previous = data.seats.find((seat) => seat.alias === binding?.alias);
  let acceptedEvent: number | undefined;
  if (previous?.issue === 'to-confirm') {
    if (previous === row && row.held?.length) {
      if (row.tool === 'codex') acceptedEvent = data.codexEvent = row.held[0].reading.measured;
      saveCells(row, row.held);
    } else clearDoubt(previous);
  }
  for (const seat of data.seats) {
    if (seat.tool === row.tool && seat.issue === 'to-confirm') clearDoubt(seat);
  }
  data.active[row.tool] = { alias: row.alias, revision: ++data.serial, since: now, acceptedEvent };
  row.started = null;
}

export function fileRefresh(data: Inventory, tool: Tool, revision: number, report: Report,
  started: number, checked: number): boolean {
  const binding = data.active[tool];
  if (!binding || binding.revision !== revision) return false;
  const row = data.seats.find((seat) => seat.alias === binding.alias);
  if (!row || 'idle' in report) return false;
  if ('cells' in report) {
    const measured = report.cells[0].reading.measured;
    if (measured < binding.since || measured > checked || (tool === 'codex' && measured <= data.codexEvent) ||
        report.cells.some((next) => row.cells.some((old) => key(old) === key(next) && old.reading.measured > next.reading.measured))) {
      report = { issue: 'unavailable' };
    } else if (row.issue !== 'to-confirm') {
      delete row.unreadableSince;
      if (report.cells.some((next) => row.cells.some((old) => key(old) === key(next) && contradicts(old.reading, next.reading)))) {
        row.held = report.cells;
        row.issue = 'to-confirm';
      } else {
        saveCells(row, report.cells);
        if (tool === 'codex') data.codexEvent = measured;
      }
    }
  }
  if ('issue' in report && row.issue !== 'to-confirm') {
    if (report.unavailable) row.unavailable = { ...report.unavailable, at: checked };
    else delete row.unavailable;
    row.unreadableSince ??= row.issue === 'unavailable' ? row.checked ?? checked : checked;
    row.issue = report.issue;
  }
  row.started = started;
  row.checked = checked;
  return true;
}
