import type { SessionFilesOption, SessionFileType } from '#cluster-mesh/trunk';
import { requestOptions, sessionPath, type Fields } from './reader.ts';

export interface FileOffer extends SessionFilesOption { revision: number }
export interface FileLabel { id: string; fileName: string; previewUrl?: string }
export interface DraftFile extends FileLabel {
  file: File;
  type: SessionFileType;
  digest?: string;
  kept?: { epoch: number; file: string; name: string };
}

const extensions = new Map<SessionFileType, readonly string[]>([
  ['image', ['image/*', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.heic', '.heif', '.avif', '.bmp']],
  ['pdf', ['.pdf']],
  ['text', ['.txt', '.md', '.csv', '.json', '.log']],
  ['office', ['.docx', '.xlsx', '.pptx']],
]);
const imageLimit = 1536 * 1024;
const imageSide = 2000;
export const FILE_TEXT_BYTES = 3400;
export const fileAccept = (offer: FileOffer) => offer.types.flatMap(type => extensions.get(type) ?? []).join(',');

export const fileReasons = [
  'file-type', 'file-unreadable', 'file-large', 'file-many', 'file-text', 'file-full', 'file-gone',
  'file-cut', 'not-controller', 'excluded', 'channel-not-ready',
] as const;
export type FileReason = typeof fileReasons[number];
export function fileReason(value: unknown): value is FileReason {
  return fileReasons.some(reason => reason === value);
}

/** The same file would be refused again: it leaves the draft. */
export const finalRefusal = (reason: FileReason) => ['file-type', 'file-unreadable', 'file-large'].includes(reason);

export function fileOffer({ revision, files }: Fields): FileOffer | undefined {
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 ||
      !files || typeof files !== 'object') return;
  const value = files as SessionFilesOption;
  if (value.maxFiles !== 4 || value.maxBytes !== 10 * 1024 * 1024 ||
      !Array.isArray(value.types) || !value.types.length || value.types.some(type => !extensions.has(type))) return;
  return { revision, types: value.types, maxFiles: value.maxFiles, maxBytes: value.maxBytes };
}

function classify(file: File): SessionFileType | undefined {
  if (/\.svgz?$/i.test(file.name) || file.type === 'image/svg+xml') return;
  if (file.type.startsWith('image/')) return 'image';
  const suffix = '.' + file.name.split('.').at(-1)?.toLowerCase();
  for (const [type, formats] of extensions) if (formats.includes(suffix)) return type;
}

async function redraw(source: File, doc: Document): Promise<{ file: File; previewUrl: string } | FileReason> {
  const url = URL.createObjectURL(source);
  try {
    const image = doc.createElement('img');
    image.src = url;
    await image.decode();
    if (!image.naturalWidth || !image.naturalHeight) return 'file-unreadable';
    const canvas = doc.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) return 'file-unreadable';
    const draw = (scale: number) => {
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
    };
    const long = Math.max(image.naturalWidth, image.naturalHeight);
    const scale = Math.min(1, imageSide / long);
    const encode = (mime: string, quality?: number) =>
      new Promise<Blob | null>(resolve => canvas.toBlob(resolve, mime, quality));
    draw(scale);
    let blob = await encode(source.type === 'image/png' || /\.png$/i.test(source.name) ? 'image/png' : 'image/jpeg', .88);
    for (const factor of [1, .8, .64, .5, .35]) {
      if (blob && blob.size <= imageLimit) break;
      draw(scale * factor);
      blob = await encode('image/jpeg', .76);
    }
    if (!blob) return 'file-unreadable';
    if (blob.size > imageLimit) return 'file-large';
    const name = source.name.replace(/\.[^.]*$/, '') + (blob.type === 'image/png' ? '.png' : '.jpg');
    draw(Math.min(1, 160 / long));
    return { file: new File([blob], name, { type: blob.type }), previewUrl: canvas.toDataURL(blob.type, .8) };
  } catch {
    return 'file-unreadable';
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function prepareFile(source: File, offer: FileOffer, doc: Document): Promise<DraftFile | FileReason> {
  const type = classify(source);
  if (!type || !offer.types.includes(type)) return 'file-type';
  if (type !== 'image' && source.size > offer.maxBytes) return 'file-large';
  const prepared = type === 'image' ? await redraw(source, doc) : { file: source };
  if (typeof prepared === 'string') return prepared;
  return { ...prepared, id: crypto.randomUUID(), fileName: prepared.file.name, type };
}

export async function uploadFile(fetcher: typeof fetch, sid: string, view: string, epoch: number,
  offer: FileOffer, entry: DraftFile, signal: AbortSignal): Promise<NonNullable<DraftFile['kept']> | FileReason> {
  if (!offer.types.includes(entry.type)) return 'file-type';
  if (entry.kept?.epoch === epoch) return entry.kept;
  const { file, id } = entry;
  try {
    if (!entry.digest) {
      const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      entry.digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
    }
    const options = requestOptions(view);
    const response = await fetcher(sessionPath(sid) + '/files', {
      ...options, method: 'POST', body: file, signal,
      // Fetch supplies Content-Length for a File body.
      headers: { ...options.headers, 'Content-Type': 'application/octet-stream', 'Idempotency-Key': id,
        'X-Remote-Epoch': String(epoch), 'X-Remote-Revision': String(offer.revision),
        'X-Remote-File-Name': encodeURIComponent(file.name), 'X-Remote-File-Sha256': entry.digest },
    });
    const reply = await response.json();
    if (response.status === 201 && typeof reply?.file === 'string' && typeof reply?.name === 'string' &&
        /^[A-Za-z0-9_-]{22}$/.test(reply.file) && /^[a-z0-9_-][a-z0-9._-]{0,63}$/.test(reply.name)) {
      return entry.kept = { epoch, file: reply.file, name: reply.name };
    }
    return fileReason(reply?.reason) ? reply.reason : response.status === 403 ? 'not-controller' : 'file-cut';
  } catch {
    return 'file-cut';
  }
}
