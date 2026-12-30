import { join, resolve } from 'node:path';
import { SESSION_FILE_TEXT_BYTES, type SessionFileRefusal, type SessionFileType } from '../../trunk/session-files.js';
import { TRUNK_TERM_IN_MAX_RAW_BYTES } from '../../trunk/wire.js';
import type { Cli } from './adapters/contract.js';

const prefix = '(attached: ';
const pasteStart = '\x1b[200~';
const pasteEnd = '\x1b[201~';
// Provisional until live qualification. An empty list disables the offer for that tool.
const tools: Partial<Record<Cli, { at: string; types: readonly SessionFileType[] }>> = {
  claude: { at: '@', types: ['image', 'pdf', 'text', 'office'] },
  codex: { at: '', types: ['image', 'pdf', 'text', 'office'] },
};

export function sessionAttachmentRoot(runtime?: string): string | undefined {
  if (runtime && /^\/[a-zA-Z0-9_./-]+$/.test(runtime) && resolve(runtime) === runtime) {
    return join(runtime, 'sentropic-remote', 'files');
  }
}

export function sessionAttachmentTypes(tool?: Cli | null): readonly SessionFileType[] | undefined {
  const types = tool ? tools[tool]?.types : undefined;
  return types?.length ? types : undefined;
}

export function attachmentLine(text: string, paths: readonly string[], tool: Cli):
  { line: string } | { reason: SessionFileRefusal | 'text-not-plain' } {
  const format = tools[tool];
  if (!format) return { reason: 'file-type' };
  const wrapped = text.startsWith(pasteStart) && text.endsWith(pasteEnd);
  const plain = wrapped ? text.slice(pasteStart.length, -pasteEnd.length) : text;
  if (Buffer.byteLength(plain) > SESSION_FILE_TEXT_BYTES) return { reason: 'file-text' };
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(plain.replace(/[\t\n]/g, ''))) return { reason: 'text-not-plain' };
  const words = !plain.trim() ? '' : tool === 'claude' && /[\n\t]/.test(plain) ? pasteStart + plain + pasteEnd : plain;
  const line = (words ? words + ' ' : '') + prefix + paths.map(path => format.at + path).join(' ') + ' )';
  return Buffer.byteLength(line) < TRUNK_TERM_IN_MAX_RAW_BYTES - 3 ? { line } : { reason: 'file-text' };
}

/** Keep attachment names in user turns even if the tool edits their surrounding text. */
export function visibleAttachmentText(text: string, runtime = process.env.XDG_RUNTIME_DIR): string {
  const root = sessionAttachmentRoot(runtime);
  if (!root || !text.includes(root + '/')) return text;
  const reference = new RegExp(
    `@?${root.replaceAll('.', '\\.')}/[a-f0-9]{16}/[A-Za-z0-9_-]{22}/([a-z0-9_-][a-z0-9._-]{0,63})(?![a-z0-9._/-])`,
    'g',
  );
  const safe = text.replace(reference, '$1');
  return safe === text ? text : safe.replace(/\x1b\[(?:200|201)~/g, '');
}
