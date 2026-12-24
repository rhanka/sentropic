import { createHash } from 'node:crypto';
import { isAbsolute, relative } from 'node:path';
import type { SxApproval } from '../../trunk/index.js';
import { fields, string, visibleTool, type Fields } from './claude-record.js';
import { extractText } from './wire-text.js';

export type Details = Pick<SxApproval, 'toolName' | 'target' | 'detail' | 'scope' | 'argsDigest'>;

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const identifier = /^[\x21\x23-\x5b\x5d-\x7e]{1,64}$/;
const keys = new Set(['prompt', 'agent', 'tool', 'input']);
const invisible = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/gu;

function literal(value: string, keepLines = false): string {
  const escaped = value.replace(invisible, char => keepLines && char === '\n' ? char :
    char.split('').map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join(''));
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

function describe(input: Fields, cwd: string, toolName: string, json: string) {
  const questions = Array.isArray(input.questions) ? input.questions.map(fields) : [];
  const labels = questions.flatMap(q => Array.isArray(q.options) ? q.options.map(o => string(fields(o).label)) : []);
  const question = questions.map(q => string(q.question)).filter(Boolean).join(' ');
  const path = string(input.file_path) || string(input.path);
  const plan = toolName === 'ExitPlanMode' ? string(input.plan) : '';
  const target = string(input.command) || pathTarget(cwd, path) || string(input.url) ||
    labels.filter(Boolean).join(', ') || singleTarget(input, cwd, toolName);
  const detail = string(input.description) || question || string(input.question);
  return {
    target: plan.trim() ? literal(plan, true) : literal(target.trim() ? target : json),
    detail: literal(detail.trim() ? detail : toolName),
  };
}

export function unknown(reason: string): Details {
  return { toolName: 'unknown', target: 'terminal', detail: reason, scope: 'terminal', argsDigest: digest('') };
}

/** The plugin is only evidence of the arguments. Screen the whole call before
 * deriving even one label or hashing the input. Never synthesize a call id. */
export function details(value: unknown, cwd: string): { prompt: string; content: Details } | null {
  const request = fields(value);
  const prompt = string(request.prompt);
  const toolName = string(request.tool);
  const input = fields(request.input);
  if (Object.keys(request).some(key => !keys.has(key)) || request.agent !== null ||
      !/^[a-z0-9_-]{1,128}$/i.test(prompt) ||
      !identifier.test(toolName) || input !== request.input ||
      !visibleTool({ type: 'tool_use', id: 'display', name: toolName, input })) return null;
  const json = JSON.stringify(input);
  const { target, detail } = describe(input, cwd, toolName, json);
  const word = target.trimStart().split(/\s/, 1)[0]!;
  return { prompt, content: { toolName, target, detail, scope: identifier.test(word) ? word : 'once', argsDigest: digest(json) } };
}
