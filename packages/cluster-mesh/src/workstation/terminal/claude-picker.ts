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
// Dark-theme foreground colors measured on Claude Code 2.1.358.
const rgbColors: Record<string, string> = {
  '114': '78;186;101', '153': '177;185;249', '220': '255;193;7', '248': '168;168;168',
};
const color = (index: string, rgb: boolean, bold = false) =>
  (bold ? '1;' : '') + (rgb ? '38;2;' + rgbColors[index] : '38;5;' + index);
const highlights = ['220', '114', '153'];
const maxIndexed = new Set(['146', '151', '182', '210', '216', '222']);
const maxRgb = new Set(['130;170;220', '145;200;130', '155;130;200', '200;130;180',
  '235;95;87', '245;139;87', '250;195;95']);
const blank = (row: string) => /^ *\x1b\[K$/.test(row);
const markedEffort = /^  (?:○ Low|◐ Medium|● High|◉ xHigh|◈ Max) effort(?: \(default\))? ←\/→ to adjust$/;
const completionRow = /^(?: {4}|  ❯ )\/[\w:-]+ {2,}(?=\S)/;
const sandboxStatus = '  ⚠ Sandbox is off, but on in the parent repository · /sandbox to turn it on';
const hyperlink = /\x1b\]8;[^\x00-\x1f\x7f]*;[^\x00-\x1f\x7f]+(?:\x07|\x1b\\)((?:[^\x1b]|\x1b\[0(?:;[0-9;]+)?m)+)\x1b\]8;;(?:\x07|\x1b\\)/g;
const panelRow = /^ *(?:[❯›╭╰│]|─{3,}|\d+[.)] |\[[ xX]\] |\/[\w:-]+\s|(?:Select model|Switch model\?|Effort)$)/;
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
  const rgb = penAt(rows[focus]!, 2).startsWith('38;2;');
  const blue = color('153', rgb);
  const green = color('114', rgb);
  const gray = color('248', rgb);
  const names: (ClaudeName | null)[] = [];
  let current = -1;
  let currentModel: ClaudeName | null = null;
  let focused = -1;
  let detailColumn = -1;
  for (let i = first; i < end; i++) {
    const row = rows[i]!;
    const text = plainRow(row);
    // Claude soft-wraps descriptions into continuation rows at the description column.
    if (detailColumn >= 0 && text.search(/\S/) === detailColumn && penAt(row, detailColumn) === gray) {
      if (!row.endsWith(erase) || /(?:…|\.\.\.)$/.test(text)) return null;
      continue;
    }
    const isFocus = text[2] === '❯';
    if (!row.endsWith(erase) || /(?:…|\.\.\.)$/.test(text) || isFocus !== (i === focus) || isFocus && penAt(row, 2) !== blue) return null;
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
    const enabled = pen === '' || pen === blue || pen === green;
    if (enabled && !Array.from(label).every((_, index) => penAt(row, column + index) === pen) ||
        !enabled && pen !== '2' && pen !== gray) return null;
    const name = label === defaultLabel ? null : named(label) ?? leadingName(detail, label);
    names.push(enabled ? name : null);
    if (marked) {
      if (current !== -1 || !enabled || pen !== green || penAt(row, column + cell.length - 1) !== green) return null;
      current = names.length - 1;
      currentModel = label === defaultLabel ? leadingName(detail.replace(/^Use the default model \(currently /, '')) : name;
    } else if (pen === green || isFocus && enabled && pen !== blue) return null;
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
  const rgb = penAt(labels, columns[focus === 0 ? 1 : 0]!).startsWith('38;2;');
  for (const [i, column] of columns.entries()) {
    const pens = Array.from(levels[i]!, (_, offset) => penAt(labels, column + offset));
    if (!pens.every(pen => {
      if (i !== focus) return pen === color('248', rgb);
      if (i === 4) return pen.startsWith(rgb ? '1;38;2;' : '1;38;5;') &&
        (rgb ? maxRgb : maxIndexed).has(pen.slice(7));
      if (i === 3) return rgb ? pen === '1;38;2;175;135;255' || pen === '1;38;2;208;180;255'
        : pen === '1;38;5;147' || pen === '1;38;5;189';
      return pen === color(highlights[i]!, rgb, true);
    })) return null;
  }
  return { kind: 'effort', focus, levels, ultracodeOff: ruler[4] === 'off' };
}

const animationPen = '\x1b\\[0;1;38;[25];[0-9;]+m';
const effortAnimations = [['high', 'xhigh', 'max'], ['xhigh', 'max', 'tab to toggle']].map(([before, word, after]) => {
  const [first, ...rest] = word!;
  const letters = first + rest.map(letter => '(?:' + animationPen + ')?' + letter).join('');
  return new RegExp('(' + before + '\\x1b\\[0m +)' + animationPen + letters +
    '(?=\\x1b\\[0m +\\x1b\\[0;38;[25];[0-9;]+m' + after + ')');
});

// The caller has parsed the focused slider. Preserve every cell and mode
// except the foreground animation on the selected word.
export function withoutEffortAnimation(frame: ScreenFrame, focus: 3 | 4): ScreenFrame {
  const labelsRow = /^ *low +medium +high +xhigh +max +tab to toggle$/;
  const rows = activeRows(frame);
  const i = rows.map(row => labelsRow.test(plainRow(row))).lastIndexOf(true);
  const copy = [...rows];
  if (i >= 0) copy[i] = copy[i]!.replace(effortAnimations[focus - 3]!, focus === 4 ? '$1max' : '$1xhigh');
  return frame.alternate ? { ...frame, seq: 0, alternate: copy } : { ...frame, seq: 0, normal: copy };
}

export function parsePanel(frame: ScreenFrame): Panel | null {
  if (!completeClaudeFrame(frame, frame.seq) || frame.cols < 80 ||
      frame.scrollRegion || frame.origin) return null;
  const rows = activeRows(frame);
  const plain = rows.map(plainRow);
  if (rows.length !== frame.rows) return null;
  const { x, y } = frame.cursor;
  const wrapped = frame.alternate ? frame.alternateWrapped : frame.normalWrapped;
  const cleanRow = (row: string) => !row.replace(/\x1b\[0(?:;[0-9;]+)?m|\x1b\[K$/g, '').includes('\x1b');
  const block = (start: number, end: number) => start >= 0 && end < rows.length &&
    !wrapped?.slice(start, end + 1).some(Boolean) &&
    rows.slice(start, end + 1).every(cleanRow);
  const divider = (index: number) => /^─+$/.test(plain[index] ?? '') && plain[index]!.length === frame.cols;
  const at = (n: number) => rows[n] ?? '';
  const bottom = frame.alternate ? rows.length - 1 : rows.map(row => !blank(row)).lastIndexOf(true);
  const legend = at(bottom);
  const warningBefore = (end: number) => [1, 2].find(count =>
    joinedText(plain.slice(end - count, end)) === maxWarning) ?? 0;
  if (legend.endsWith(erase) && plain[bottom] === '  ↑/↓ to navigate' + footer) {
    const warning = warningBefore(bottom - 1);
    const effort = bottom - 2 - warning;
    const last = effort - 2;
    const title = plain.lastIndexOf('  Select model', last - 1);
    const first = title + 3;
    if (title < 1 || !frame.alternate && !divider(title - 1) || !block(title - 1, bottom) || x !== 2 || y < first || y > last ||
        plain[title + 1] !== '  Your pick is the default for new sessions. For other models, use --model.' ||
        ![title + 2, last + 1, bottom - 1].every(i => blank(at(i))) ||
        !markedEffort.test(plain[effort] ?? '') || (warning > 0) !== (plain[effort]?.startsWith('  ◈ Max') ?? false)) return null;
    return modelPanel(rows, first, last + 1, y);
  }
  const max = plain[bottom] === maxLegend;
  if (legend.endsWith(erase) && (max || plain[bottom] === '  ←/→ to adjust' + footer)) {
    const warning = max ? warningBefore(bottom - 1) : 0;
    const start = bottom - 8 - warning;
    const cursorRow = frame.alternate ? bottom : Math.min(bottom + 1, frame.rows - 1);
    if (max && !warning || !frame.alternate && !divider(start) || !block(start, bottom) || x !== 0 || y !== cursorRow) return null;
    return effortPanel(rows, bottom, warning);
  }
  if (plain[bottom] === '  enter to confirm · esc to cancel') {
    const title = plain.lastIndexOf('  Switch model?', y - 1);
    const rgb = penAt(at(y), 2).startsWith('38;2;');
    const blue = color('153', rgb);
    const gray = color('248', rgb);
    const styled = (row: number, text: string, column: number, pen: string) =>
      plain[row] === text && penAt(at(row), column) === pen;
    if (!block(title - 1, bottom) || !frame.alternate && !divider(title - 1) ||
        x !== 2 || y !== bottom - 3 || y - title < 5 || y - title > 6 ||
        !styled(title, '  Switch model?', 2, color('220', rgb, true)) ||
        !styled(title + 1, '  Your next response will be slower and use more tokens', 2, gray) ||
        ![title + 2, y - 1, bottom - 1].every(i => blank(at(i))) ||
        !styled(y + 1, '    2. No, go back', 4, gray) ||
        penAt(legend, 2) !== gray || penAt(at(y), 2) !== blue) return null;
    const warning = plain.slice(title + 3, y - 1);
    const target = claudeNames.find(name => {
      const prefix = 'This conversation is cached for the current model. Switching to ';
      const row = warning.findIndex(line => line.includes(name));
      const column = warning[row]?.indexOf(name) ?? -1;
      return joinedText(warning) === prefix + name + ' means the full history gets re-read.' &&
        column >= 0 && Array.from(name).every((_, i) => penAt(at(title + 3 + row), column + i) === '1') &&
        styled(y, '  ❯ 1. Yes, switch to ' + name, 7, blue);
    });
    return target ? { kind: 'confirm', target } : null;
  }

  if (!divider(y - 1) || !divider(y + 1) || !block(y - 1, y + 1)) return null;
  const lower = plain.slice(y + 2, bottom + 1);
  const lowerText = lower.join('\n');
  if (detectCliQuestion(lowerText, 'claude') || detectHostModal(lowerText, 'claude')) return null;
  const hasStatusSpace = lower.every(row => !panelRow.test(row));
  const editor = at(y);
  if (x === 2 && /^❯ \x1b\[0;2mTry "[^"\x1b]+"\x1b\[0m\x1b\[K$/.test(editor)) {
    if (!hasStatusSpace) return null;
    return { kind: 'composer', text: '' };
  }
  const input = /^❯ (?:(\x1b\[0;(?:38;5;153|38;2;177;185;249)m)?(\/[a-z]*))?(?:\x1b\[0;7m \x1b\[0m *|\x1b\[0m)?\x1b\[K$/.exec(editor);
  const text = input?.[2] ?? '';
  if (!input || x !== 2 + text.length || text && !['/model', '/effort'].some(command => command.startsWith(text))) return null;
  const complete = text === '/model' || text === '/effort';
  if ((!text || frame.alternate) && !hasStatusSpace || complete && !input[1]) return null;

  const start = y + 2 + Number(lower[0] === sandboxStatus);
  if (text && !frame.alternate) {
    // Hyperlinks belong only to trailing status rows, outside the completion block.
    let end = bottom;
    while (end >= start && !panelRow.test(plain[end]!) && cleanRow(at(end).replace(hyperlink, '$1')) &&
        at(end).replace(hyperlink, '$1') !== at(end)) end--;
    if (!block(y + 1, Math.max(y + 1, end))) return null;
    if (!hasStatusSpace) {
      const selected = completionRow.exec(plain[start] ?? '');
      if (!selected || !plain[start]!.startsWith('  ❯')) return null;
      const blue = color('153', input[1] ? input[1].includes('38;2;') : penAt(at(start), 2).startsWith('38;2;'));
      if (penAt(at(start), 2) !== blue) return null;
      let detailColumn = selected[0].length;
      for (const row of plain.slice(start + 1, end + 1)) {
        const entry = row.startsWith('    /') && completionRow.exec(row);
        if (entry) detailColumn = entry[0].length;
        else if (panelRow.test(row) && (row.search(/\S/) !== detailColumn || !/^ {8,}(?:\d+[.)] |\/)/.test(row))) return null;
      }
    }
  }
  if (complete) {
    const completions = frame.alternate ? rows.slice(y - 6, y - 1) : rows.slice(start, bottom + 1);
    const selected = completions.filter(row => plainRow(row).startsWith('  ❯'));
    if (!frame.alternate && selected[0] !== at(start) || frame.alternate && !block(y - 6, y - 2)) return null;
    const detail = selected[0] && plainRow(selected[0]).replace(/ +/g, ' ');
    if (selected.length !== 1 || penAt(selected[0]!, 2) !== color('153', input[1]!.includes('38;2;')) ||
        (text === '/model' ? !/^ ❯ \/model Switch model \(currently [^)]+\)$/.test(detail ?? '') :
          detail !== " ❯ /effort Set the model's effort level")) return null;
  }
  return { kind: 'composer', text };
}
