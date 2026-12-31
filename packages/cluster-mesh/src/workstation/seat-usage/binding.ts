import { contradicts, key, nameKey, type Binding, type Cell, type Inventory, type Report, type Seat, type Tool } from './model.js';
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

export function saveCells(data: Inventory, row: Seat, cells: Cell[], binding?: Binding): boolean {
  if (!binding?.confirmed && (row.issue === 'to-confirm' || cells.some((next) => {
    const previous = row.cells.find((cell) => key(cell) === key(next));
    return previous && contradicts(previous.reading, next.reading);
  }))) {
    row.issue = 'to-confirm';
    return false;
  }
  const latest = cells.map(key);
  row.cells = [...row.cells.filter((cell) => !latest.includes(key(cell))), ...cells];
  row.latest = latest;
  row.issue = null;
  if (binding) binding.confirmed = false;
  return true;
}

export function fileRefresh(data: Inventory, tool: Tool, revision: number, report: Report,
  started: number, checked: number): boolean {
  if ('idle' in report) return false;
  const binding = data.active[tool];
  if (!binding || binding.revision !== revision) return false;
  const row = data.seats.find((seat) => seat.alias === binding.alias);
  if (!row || (row.started !== null && started <= row.started)) return false;
  if ('cells' in report) {
    const measured = report.cells[0].reading.measured;
    if (measured < binding.since || measured > checked || (tool === 'codex' && measured <= data.codexEvent)) return false;
    if (saveCells(data, row, report.cells, binding) && tool === 'codex') data.codexEvent = measured;
  } else if (row.issue !== 'to-confirm') {
    row.issue = report.issue;
  }
  row.started = started;
  row.checked = checked;
  return true;
}
