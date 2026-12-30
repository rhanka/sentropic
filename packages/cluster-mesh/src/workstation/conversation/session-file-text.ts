import { join, resolve } from 'node:path';
import {
  SESSION_FILE_MAX_COUNT, SESSION_FILE_TEXT_BYTES, SESSION_FILE_TYPES, sessionFileId, sessionFileName,
  type SessionFileRefusal, type SessionFileType,
} from '../../trunk/session-files.js';
import { TRUNK_TERM_IN_MAX_RAW_BYTES } from '../../trunk/wire.js';
import type { Cli } from './adapters/contract.js';

const prefix = '(attached: ';
const pasteStart = '\x1b[200~';
const pasteEnd = '\x1b[201~';
const tools: Partial<Record<Cli, { at: string; types: readonly SessionFileType[] }>> = {
  claude: { at: '@', types: SESSION_FILE_TYPES },
  codex: { at: '', types: SESSION_FILE_TYPES },
};

export function sessionAttachmentRoot(runtime?: string): string | undefined {
  if (runtime && /^\/[a-zA-Z0-9_./-]+$/.test(runtime) && resolve(runtime) === runtime) {
    return join(runtime, 'sentropic-remote', 'files');
  }
}

export function sessionAttachmentTypes(tool?: Cli | null): readonly SessionFileType[] | undefined {
  return tool ? tools[tool]?.types : undefined;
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

/** Strip only a complete attachment suffix under this workstation's runtime directory. */
export function visibleAttachmentText(text: string, runtime = process.env.XDG_RUNTIME_DIR): string {
  const root = sessionAttachmentRoot(runtime);
  const at = text.lastIndexOf(prefix);
  if (!root || at < 0 || (at !== 0 && text[at - 1] !== ' ') || !text.endsWith(' )')) return text;
  const names = text.slice(at + prefix.length, -2).split(' ');
  if (names.length > SESSION_FILE_MAX_COUNT) return text;
  for (let i = 0; i < names.length; i++) {
    const path = names[i]!.replace(/^@/, '');
    if (!path.startsWith(root + '/')) return text;
    const [share, id, name, ...rest] = path.slice(root.length + 1).split('/');
    if (rest.length || !share || !/^[a-f0-9]{16}$/.test(share) || !sessionFileId(id) || !sessionFileName(name)) return text;
    names[i] = name;
  }
  const prompt = text.slice(0, at).replace(/\x1b\[(?:200|201)~/g, '');
  return prompt + prefix + names.join(' ') + ' )';
}
