import { extname } from 'node:path';
import type { SessionFileType } from '../../../../../trunk/session-files.js';

export const attachmentInstructions = ['claude.md', 'claude.local.md', 'agents.md'] as const;
const textExtensions = new Set(['txt', 'md', 'csv', 'json', 'log']);
const imageExtensions = new Set(['png', 'jpg', 'jpeg']);
const officeEntries = new Map([
  ['word/document.xml', 'docx'], ['xl/workbook.xml', 'xlsx'], ['ppt/presentation.xml', 'pptx'],
]);
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const utf8 = new TextDecoder('utf-8', { fatal: true });
const pixels = (width: number, height: number) => width > 0 && height > 0 && width <= 4000 && height <= 4000;
const jpegFrames = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpegDimensions(bytes: Buffer): boolean {
  for (let at = 2; at < bytes.length;) {
    if (bytes[at++] !== 0xff) return false;
    while (bytes[at] === 0xff) at++;
    const marker = bytes[at++]!;
    if (marker === 0xda || marker === 0xd9 || at + 2 > bytes.length) return false;
    const size = bytes.readUInt16BE(at);
    if (size < 2 || at + size > bytes.length) return false;
    if (jpegFrames.has(marker)) return size >= 8 && pixels(bytes.readUInt16BE(at + 5), bytes.readUInt16BE(at + 3));
    at += size;
  }
  return false;
}

/** Read the ZIP's central directory. No member is opened or decompressed. */
function officeExtension(bytes: Buffer): string | undefined {
  for (let end = bytes.length - 22; end >= Math.max(0, bytes.length - 65557); end--) {
    if (bytes.readUInt32LE(end) !== 0x06054b50 || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length) continue;
    const entries = bytes.readUInt16LE(end + 10);
    let at = bytes.readUInt32LE(end + 16);
    if (bytes.readUInt32LE(end + 4) !== 0 || bytes.readUInt16LE(end + 8) !== entries ||
        at + bytes.readUInt32LE(end + 12) !== end) return;
    const names = new Set<string>();
    for (let i = 0; i < entries; i++) {
      if (at + 46 > end || bytes.readUInt32LE(at) !== 0x02014b50) return;
      const length = bytes.readUInt16LE(at + 28);
      const next = at + 46 + length + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
      if (!length || next > end || bytes.readUInt16LE(at + 34) !== 0 ||
          bytes.readUInt32LE(at + 42) >= end) return;
      const name = bytes.toString('utf8', at + 46, at + 46 + length);
      if (names.has(name) || /^[\/\\]|[\\\x00]|^[a-z]:/i.test(name) || name.split('/').includes('..')) return;
      names.add(name);
      at = next;
    }
    if (at !== end || !names.has('[Content_Types].xml')) return;
    const formats = [...officeEntries].filter(([name]) => names.has(name));
    if (formats.length === 1) return formats[0]![1];
    return;
  }
}

function markupDocument(text: string): boolean {
  let start = text.trimStart();
  while (start.startsWith('<!--') || start.startsWith('<?xml')) {
    const endMarker = start.startsWith('<!--') ? '-->' : '?>';
    const end = start.indexOf(endMarker, 4);
    if (end === -1) return true;
    start = start.slice(end + endMarker.length).trimStart();
  }
  return /^<(?:!doctype\s+html|html\b|svg\b|script\b|iframe\b)/i.test(start);
}

export function identifyAttachment(bytes: Buffer, name: string): { type: SessionFileType; extension: string } | undefined {
  const leaf = name.split(/[\/\\]/).at(-1) ?? '';
  const claimed = extname(leaf).slice(1).toLowerCase();
  let format: { type: SessionFileType; extension: string } | undefined;
  if (bytes.subarray(0, 8).equals(png)) {
    if (bytes.length >= 33 && bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR' &&
        pixels(bytes.readUInt32BE(16), bytes.readUInt32BE(20))) format = { type: 'image', extension: 'png' };
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    if (jpegDimensions(bytes)) format = { type: 'image', extension: 'jpg' };
  } else if (/^%PDF-[12]\.\d(?:\r|\n)/.test(bytes.toString('ascii', 0, 12))) {
    format = { type: 'pdf', extension: 'pdf' };
  } else if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50) {
    const extension = officeExtension(bytes);
    if (extension) format = { type: 'office', extension };
  } else if (textExtensions.has(claimed)) {
    try {
      const content = utf8.decode(bytes);
      if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(content) && !markupDocument(content)) {
        format = { type: 'text', extension: claimed };
      }
    } catch { /* Malformed UTF-8. */ }
  }
  if (!format || /^(?:html?|xhtml|svgz?)$/.test(claimed)) return;
  const known = textExtensions.has(claimed) || imageExtensions.has(claimed) ||
    claimed === 'pdf' || [...officeEntries.values()].includes(claimed);
  if (!known || (claimed === 'jpeg' ? 'jpg' : claimed) === format.extension) return format;
}

export function cleanAttachmentName(original: string, extension: string): string {
  const leaf = original.split(/[\/\\]/).at(-1) ?? '';
  const stem = leaf.slice(0, leaf.length - extname(leaf).length).toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_').replace(/^\.+/, '');
  const suffix = '.' + extension;
  const name = (stem.slice(0, 64 - suffix.length) || 'file') + suffix;
  return attachmentInstructions.some(instruction => instruction === name) ? 'file-' + name : name;
}
