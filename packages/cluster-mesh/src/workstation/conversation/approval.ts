import { createHash } from 'node:crypto';
import { isAbsolute, relative } from 'node:path';
import type { SxApproval } from '../../trunk/index.js';
import { fields, string, visibleTool, type Fields } from './claude-record.js';
import { extractText, wireToolName } from './wire-text.js';
import { HIDDEN, screened } from './masking.js';

export const SEND_ANSWERS = true;
export type Details = Pick<SxApproval, 'toolName' | 'target' | 'detail' | 'scope' | 'argsDigest' | 'requestId'>;
type Description = { prompt: string; id?: string; content: Details; exact?: Details; options?: number };

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const identifier = /^[\x21\x23-\x5b\x5d-\x7e]{1,64}$/;
const keys = new Set(['prompt', 'agent', 'tool', 'input', 'id']);
const invisible = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/gu;

function escapeInvisible(value: string, keepLines = false): string {
  return value.replace(invisible, char => keepLines && char === '\n' ? char :
    char.split('').map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join(''));
}

function literal(value: string, keepLines = false): string {
  const escaped = escapeInvisible(screened(value), keepLines);
  const piece = extractText(escaped, 3000);
  if (!piece.truncated) return piece.text;
  // Reserve the encoded bytes of the mark and never cut a visible escape.
  return extractText(escaped, 2997).text.replace(/\\(?:u[a-f0-9]{0,3})?$/, '') + '…';
}

function pathTarget(cwd: string, path: string): string {
  if (!isAbsolute(path)) return path;
  const local = relative(cwd, path);
  return local === '..' || local.startsWith('../') ? path : local || '.';
}

// These tools can have qualifiers (domains, flags, arguments, etc.).
// Only replace JSON when the named field is the entire input.
const singleFields = new Map([
  ['WebSearch', 'query'], ['ToolSearch', 'query'], ['Glob', 'pattern'], ['Grep', 'pattern'],
  ['Skill', 'skill'], ['NotebookEdit', 'notebook_path'], ['TaskGet', 'taskId'], ['TaskStop', 'task_id'],
  ['CronDelete', 'id'], ['EnterWorktree', 'name'],
]);

function singleTarget(input: Fields, cwd: string, toolName: string): string {
  const key = singleFields.get(toolName);
  if (!key || Object.keys(input).length !== 1) return '';
  const value = string(input[key]);
  return key === 'notebook_path' ? pathTarget(cwd, value) : value;
}

const only = (obj: Fields, ...names: string[]) => Object.keys(obj).every(key => names.includes(key));

function promptLabel(raw: unknown): string {
  const item = fields(raw);
  const tool = string(item.tool);
  return only(item, 'tool', 'prompt') && identifier.test(tool) && typeof item.prompt === 'string'
    ? tool + ' ' + JSON.stringify(item.prompt) : JSON.stringify(raw);
}

// Summarize only known fields. Put additional grants ahead of any prose,
// so a long description or plan cannot push them beyond the cut.
function qualifiers(input: Fields, tool: string): string[] {
  const extra = { ...input };
  const notes: string[] = [];
  const omit = (...names: string[]) => { for (const name of names) delete extra[name]; };
  const flag = (name: string, text: string) => {
    if (typeof input[name] !== 'boolean') return;
    if (input[name]) notes.push(text);
    omit(name);
  };
  switch (tool) {
    case 'Bash':
      omit('command', 'description');
      flag('dangerouslyDisableSandbox', 'Outside sandbox');
      flag('run_in_background', 'Run in background');
      break;
    case 'Edit':
      omit('file_path', 'old_string', 'new_string');
      flag('replace_all', 'Replace all');
      break;
    case 'Write': omit('file_path', 'content'); break;
    case 'WebFetch': omit('url', 'prompt'); break;
    case 'ExitPlanMode':
      omit('plan', 'description');
      if (Array.isArray(input.allowedPrompts)) {
        if (input.allowedPrompts.length) notes.push('Allowed prompts · ' + input.allowedPrompts.map(promptLabel).join(' · '));
        omit('allowedPrompts');
      }
      break;
    case 'AskUserQuestion':
      if (Array.isArray(input.questions) && input.questions.map(fields).every(q =>
        only(q, 'header', 'question', 'multiSelect', 'options') && Array.isArray(q.options) &&
        q.options.map(fields).every(o => only(o, 'label', 'description')))) omit('questions');
      break;
    default: return []; // The target already includes the entire input.
  }
  if (Object.keys(extra).length) notes.push(JSON.stringify(extra));
  return notes;
}

function describe(input: Fields, cwd: string, toolName: string, json: string) {
  const questions = Array.isArray(input.questions) ? input.questions.map(fields) : [];
  const labels = questions.flatMap(q => Array.isArray(q.options) ? q.options.map(o => string(fields(o).label)) : []);
  const question = questions.map(q => string(q.question)).filter(Boolean).join(' ');
  const plan = toolName === 'ExitPlanMode' ? string(input.plan) : '';
  let target = singleTarget(input, cwd, toolName);
  if (toolName === 'Bash') target = string(input.command);
  if (toolName === 'Edit' || toolName === 'Write') target = pathTarget(cwd, string(input.file_path));
  if (toolName === 'WebFetch') target = string(input.url);
  if (toolName === 'AskUserQuestion') target = labels.filter(Boolean).join(', ');
  const detail = string(input.description) || question || string(input.question);
  const summary = detail.trim() ? detail : toolName;
  return {
    target: plan.trim() ? literal(plan, true) : literal(target.trim() ? target : json),
    detail: literal([...qualifiers(input, toolName), summary].join(' · ')),
    summary: literal(summary),
  };
}

export function unknown(reason: string): Details {
  return { toolName: 'unknown', target: 'terminal', detail: reason, scope: 'terminal', argsDigest: digest('') };
}

/** The plugin is only evidence of the arguments. Screen the whole call before
 * deriving even one label or hashing the input. Never synthesize a call id. */
export function details(value: unknown, cwd: string): Description | null {
  const request = fields(value);
  const prompt = string(request.prompt);
  const toolName = string(request.tool);
  const input = fields(request.input);
  if (Object.keys(request).some(key => !keys.has(key)) || request.agent !== null ||
      !/^[a-z0-9_-]{1,128}$/i.test(prompt) ||
      !identifier.test(toolName) || input !== request.input ||
      !visibleTool({ type: 'tool_use', id: 'display', name: toolName, input })) return null;
  const raw = JSON.stringify(input);
  const json = screened(raw);
  const name = wireToolName(toolName);
  if (!json.startsWith('{')) return { prompt, content: {
    toolName: name, target: HIDDEN, detail: HIDDEN, scope: 'once', argsDigest: digest(HIDDEN),
  } };
  const safe = json === raw ? input : fields(JSON.parse(json));
  const { target, detail, summary } = describe(safe, cwd, name, json);
  const word = target.trimStart().split(/\s/, 1)[0]!;
  const content = { toolName: name, target, detail, scope: identifier.test(word) ? word : 'once', argsDigest: digest(json) };
  const id = string(request.id);
  // Confirmation must never act on an edited command.
  if (raw !== json || name !== toolName) return { prompt, content, id };
  const options = allowedInput(toolName, input);
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id) || options === null) {
    return { prompt, content, id };
  }
  // The page parses the full JSON before marking invisible characters. Only the notice may be shortened.
  return { prompt, content, id, options, exact: { ...content, requestId: id, target: escapeInvisible(json), detail: summary } };
}

const nonblank = (value: unknown) => !!string(value).trim();
const flag = (value: unknown) => value === undefined || typeof value === 'boolean';
const natural = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;

// Zero denotes a permission, positive counts a single choice. Unknown or
// ambiguous arguments retain only the screened terminal notice.
function allowedInput(tool: string, data: Fields): number | null {
  switch (tool) {
    case 'Bash':
      return only(data, 'command', 'description', 'timeout', 'run_in_background', 'dangerouslyDisableSandbox') &&
        nonblank(data.command) && (data.description === undefined || typeof data.description === 'string') &&
        (data.timeout === undefined || natural(data.timeout)) && flag(data.run_in_background) &&
        flag(data.dangerouslyDisableSandbox) ? 0 : null;
    case 'Edit':
      return only(data, 'file_path', 'old_string', 'new_string', 'replace_all') && nonblank(data.file_path) &&
        typeof data.old_string === 'string' && typeof data.new_string === 'string' && flag(data.replace_all) ? 0 : null;
    case 'Write':
      return only(data, 'file_path', 'content') && nonblank(data.file_path) && typeof data.content === 'string' ? 0 : null;
    case 'WebFetch':
      return only(data, 'url', 'prompt', 'offset') && nonblank(data.url) && nonblank(data.prompt) &&
        (data.offset === undefined || natural(data.offset)) ? 0 : null;
    case 'AskUserQuestion': {
      if (!only(data, 'questions') || !Array.isArray(data.questions) || data.questions.length !== 1) return null;
      const q = fields(data.questions[0]);
      if (!only(q, 'header', 'question', 'multiSelect', 'options') || q.multiSelect !== false ||
          !nonblank(q.question) || !nonblank(q.header) || !Array.isArray(q.options) ||
          !q.options.length || q.options.length > 64) return null;
      const labels = new Set<string>();
      for (const option of q.options.map(fields)) {
        if (!only(option, 'label', 'description') || !nonblank(option.label) ||
            typeof option.description !== 'string') return null;
        labels.add(string(option.label).trim());
      }
      return labels.size === q.options.length ? labels.size : null;
    }
    default: return null;
  }
}
