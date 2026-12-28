import { claudeLabels, claudeNames, type ClaudeName, type ClaudeToken } from '../../trunk/claude-change.js';
import { detectCliQuestion } from './cli-question.js';
import { detectHostModal } from './modal-detectors.js';
import { activeRows, plainRow, type ScreenFrame } from './screen-shadow.js';

export type ModelPanel = {
  kind: 'model'; current: number; currentModel: ClaudeName | null; focus: number; names: readonly (ClaudeName | null)[];
};
export type EffortPanel = { kind: 'effort'; focus: number; levels: readonly ClaudeToken[]; ultracodeOff: boolean };
export type Panel = ModelPanel | EffortPanel | { kind: 'confirm'; target: ClaudeName } | { kind: 'composer'; text: string };

const erase = '\x1b[K';
const footer = ' · s to use this session only · enter to save · esc to cancel';
const maxLegend = '  ←/→ to adjust · enter to use this session only · esc to cancel';
export const maxWarning = 'May use excessive tokens resulting in long response times or overthinking. Use sparingly for the hardest tasks.';
const levels = Object.keys(claudeLabels) as ClaudeToken[];
const highlights = ['1;38;5;220', '1;38;5;114', '1;38;5;153', '1;38;5;189'];
const blank = (row: string) => /^ *\x1b\[K$/.test(row);
const markedEffort = /^  (?:○ Low|◐ Medium|● High|◉ xHigh|◈ Max) effort(?: \(default\))? ←\/→ to adjust$/;
const completionRow = /^ {4}\/[a-z-]+ +\S/;
const panelRow = /^ *(?:[❯›╭╰│]|─{3,}|\d+[.)] |\[[ xX]\] |\/(?:[a-z-]+)\s|(?:Select model|Switch model\?|Effort)$)/;
const joinedText = (rows: readonly string[]) => rows.map(row => row.trim()).join(' ');

export function completeClaudeFrame(frame: ScreenFrame | undefined, seq: number): frame is ScreenFrame {
  return !!frame && Number.isSafeInteger(seq) && seq > 0 && frame.seq === seq &&
    frame.coverage === 'complete' && frame.tail === '' && !frame.wrapPending;
}

// The shadow serializes absolute SGR styles. Retrieve the style at a text column
// so adjacent runs can merge or split independently of the row's structure.
function penAt(row: string, column: number): string {
  let at = 0;
  let pen = '';
  for (const span of row.matchAll(/\x1b\[0(?:;([0-9;]+))?m|(\x1b\[K)|([^\x1b]+)/g)) {
    if (span[3]) {
      at += span[3].length;
      if (at > column) return pen;
    } else pen = span[1] ?? '';
  }
  return '';
}

const defaultLabel = 'Default (recommended)';
const named = (label: string) => claudeNames.find(name => name === label) ?? null;
function leadingName(detail: string, family?: string) {
  return claudeNames.find(name => (!family || name.split(' ')[0] === family) &&
    (detail === name || detail.startsWith(name + ' · ') || detail.startsWith(name + ')'))) ?? null;
}

function modelPanel(rows: readonly string[], first: number, end: number, focus: number): ModelPanel | null {
  const names: (ClaudeName | null)[] = [];
  let current = -1;
  let currentModel: ClaudeName | null = null;
  let focused = -1;
  let detailColumn = -1;
  for (let i = first; i < end; i++) {
    const row = rows[i]!;
    const text = plainRow(row);
    // Claude soft-wraps descriptions into continuation rows at the description column.
    if (detailColumn >= 0 && text.search(/\S/) === detailColumn && penAt(row, detailColumn) === '38;5;248') {
      if (!row.endsWith(erase) || /(?:…|\.\.\.)$/.test(text)) return null;
      continue;
    }
    const isFocus = text[2] === '❯';
    if (!row.endsWith(erase) || /(?:…|\.\.\.)$/.test(text) || isFocus !== (i === focus) || isFocus && penAt(row, 2) !== '38;5;153') return null;
    if (/^(?:    |  ❯ )▸ +More models$/.test(text)) {
      if (i === first || i !== end - 1) return null;
      names.push(null);
      continue;
    }
    const match = /^(?:    |  ❯ )(\d+)\. +(\S.*?)(?: {2,}(.*))?$/.exec(text);
    if (!match || match[1] !== String(names.length + 1)) return null;
    if (isFocus) focused = names.length;
    const [, , cell = '', detail = ''] = match;
    detailColumn = detail ? text.length - detail.length : -1;
    const marked = cell.endsWith(' ✔');
    const label = marked ? cell.slice(0, -2) : cell;
    if ((i === first) !== (label === defaultLabel) || label.includes('✔')) return null;
    const column = text.indexOf(cell, 4 + match[1].length + 1);
    const pen = penAt(row, column);
    const enabled = (pen === '' || pen === '38;5;153' || pen === '38;5;114') &&
      Array.from(label).every((_, index) => penAt(row, column + index) === pen);
    const name = label === defaultLabel ? null : named(label) ?? leadingName(detail, label);
    names.push(enabled ? name : null);
    if (marked) {
      if (current !== -1 || !enabled || pen !== '38;5;114' || penAt(row, column + cell.length - 1) !== '38;5;114') return null;
      current = names.length - 1;
      currentModel = label === defaultLabel ? leadingName(detail.replace(/^Use the default model \(currently /, '')) : name;
    } else if (pen === '38;5;114' || isFocus && enabled && pen !== '38;5;153') return null;
  }
  const targets = names.filter(Boolean);
  return current < 0 || focused < 0 || new Set(targets).size !== targets.length ? null :
    { kind: 'model', current, currentModel, focus: focused, names };
}

function effortPanel(rows: readonly string[], bottom: number, warningRows: number): EffortPanel | null {
  const labelsAt = bottom - 3 - warningRows;
  if (plainRow(rows[labelsAt - 4]!) !== '  Effort' ||
      !rows.slice(labelsAt - 4, bottom).every(row => row.endsWith(erase)) ||
      ![labelsAt - 3, labelsAt + 1, bottom - 1].every(i => blank(rows[i]!))) return null;
  const labels = rows[labelsAt]!;
  const text = plainRow(labels);
  if (!/^ *low +medium +high +xhigh +max +tab to toggle$/.test(text)) return null;
  const columns = Array.from(text.matchAll(/\b(?:low|medium|high|xhigh|max)\b/g), match => match.index!);
  const captions = plainRow(rows[labelsAt - 2]!);
  const heading = /^( *)Faster +Smarter$/.exec(captions);
  const ruler = /^( *)(─+)▲(─*) +Ultracode(?: +(.*))?$/.exec(plainRow(rows[labelsAt - 1]!));
  const maxEnd = columns[levels.length - 1]! + 'max'.length;
  if (!ruler || !heading || heading[1]!.length !== columns[0] || ruler[1]!.length !== columns[0] ||
      captions.length !== maxEnd || ruler[1]!.length + ruler[2]!.length + 1 + ruler[3]!.length !== maxEnd ||
      ruler[0].indexOf('Ultracode') !== text.indexOf('tab to toggle')) return null;
  const pointer = columns[0]! + ruler[2]!.length;
  // Claude places the pointer within the selected word, at these offsets.
  const pointerOffsets = [1, 2, 1, 2, 1];
  const focus = columns.findIndex((start, index) => start + pointerOffsets[index]! === pointer);
  if (focus < 0 || (warningRows > 0) !== (focus === levels.length - 1)) return null;
  for (const [i, column] of columns.entries()) {
    const pens = Array.from(levels[i]!, (_, offset) => penAt(labels, column + offset));
    const expected = i === focus ? highlights[i] : '38;5;248';
    if (!pens.every((pen, offset) => i === focus && i === 4 ? /^1;38;5;\d+$/.test(pen) :
      i === focus && i === 3 ? pen === '1;38;5;147' || offset !== 1 && pen === expected : pen === expected)) return null;
  }
  return { kind: 'effort', focus, levels, ultracodeOff: ruler[4] === 'off' };
}

