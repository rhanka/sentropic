// Optional metadata encoded in the visual binding's opaque shape identifier.
// The historical annotation marker and comment body remain plain text.
export type Point = [number, number];
export interface ElementRef {
  id: string; role: string; path: string; text: string;
  table?: {
    path: string; column: number; row: number; columnSpan: number; rowSpan: number;
    columnHeader: string; rowHeader: string; columnKey: string; rowKey: string;
  };
}
export interface Covered extends ElementRef {
  points: Point[]; share: number; excluded?: boolean;
}
export interface ReviewAnchor {
  kind: 'block' | 'text' | 'rect' | 'lasso';
  context: { version: string; width: number; height: number; zoom: number; theme: 'light' | 'dark' };
  elements: Covered[];
  container: { path: string; points: Point[] };
  quote?: string;
  // Fixed 96 × 56 raster, four palette indices per byte, base64. No image
  // parser, external URL or executable markup is involved in rendering it.
  image?: string;
}

export function fields(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

const bounded = (n: unknown, min: number, max: number) =>
  typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;
const integer = (n: unknown, min: number, max: number) => Number.isSafeInteger(n) && bounded(n, min, max);
const string = (s: unknown, limit: number, min = 0) =>
  typeof s === 'string' && s.length >= min && s.length <= limit && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s);

export function elementRef(value: unknown, extra: string[] = []): value is ElementRef {
  if (!fields(value, ['id', 'role', 'path', 'text'], ['table', ...extra]) ||
      !string(value.id, 160) || !string(value.role, 48, 1) || !string(value.path, 768, 1) || !string(value.text, 256)) return false;
  const t = value.table;
  if (t === undefined) return true;
  const labels = ['columnHeader', 'rowHeader', 'columnKey', 'rowKey'];
  return fields(t, ['path', 'row', 'column', 'rowSpan', 'columnSpan', ...labels]) &&
    string(t.path, 768, 1) && labels.every(k => string(t[k], 160)) &&
    integer(t.row, 0, 100000) && integer(t.column, 0, 100000) &&
    integer(t.columnSpan, 1, 1000) && integer(t.rowSpan, 1, 1000);
}

function points(p: unknown, count: number) {
  return Array.isArray(p) && p.length === count && p.every(pair =>
    Array.isArray(pair) && pair.length === 2 && pair.every(n => bounded(n, -10000, 10000)));
}

export function validAnchor(value: unknown, version: string): value is ReviewAnchor {
  if (!fields(value, ['kind', 'context', 'elements', 'container'], ['image', 'quote'])) return false;
  const { kind, context, elements, container, image, quote } = value;
  if (kind !== 'rect' && kind !== 'lasso' && kind !== 'block' && kind !== 'text') return false;
  if (!fields(context, ['version', 'width', 'height', 'zoom', 'theme']) ||
      !string(version, 128, 1) || context.version !== version || !integer(context.width, 1, 32768) ||
      !integer(context.height, 1, 32768) || !bounded(context.zoom, 0.1, 100) ||
      (context.theme !== 'dark' && context.theme !== 'light')) return false;
  if (!fields(container, ['path', 'points']) || !string(container.path, 768, 1) || !Array.isArray(container.points)) return false;
  const count = container.points.length;
  if ((kind === 'lasso' ? count < 3 || count > 40 : count !== 4) || !points(container.points, count)) return false;
  if (kind === 'text' ? !string(quote, 1024, 1) : quote !== undefined) return false;
  if (image !== undefined && (typeof image !== 'string' || !/^[a-zA-Z0-9+/]{1792}$/.test(image))) return false;
  if (!Array.isArray(elements) || !elements.length || elements.length > 32) return false;
  const paths = new Set<string>();
  for (const e of elements) {
    const ref: unknown = e;
    if (!elementRef(ref, ['points', 'share', 'excluded']) || paths.has(e.path) ||
        !points(e.points, count) || !bounded(e.share, 0, 1) ||
        (e.excluded !== undefined && typeof e.excluded !== 'boolean')) return false;
    paths.add(e.path);
  }
  return elements.some(e => !e.excluded && e.share > 0);
}

export function encodePin(anchor: ReviewAnchor) {
  return encodePinJSON(JSON.stringify(anchor));
}

export function encodePinJSON(json: string) {
  // Keep markup delimiters escaped even when the JSON is embedded as text.
  return 'pin:1:' + json.replace(/[<>&]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function readPin(text: unknown, version: string): ReviewAnchor | undefined {
  if (typeof text !== 'string' || !text.startsWith('pin:1:') || text.length > 8192 ||
      new TextEncoder().encode(text).length > 8192 || /[<>&]/.test(text)) return;
  try {
    const anchor = JSON.parse(text.slice(6));
    if (validAnchor(anchor, version)) return anchor;
  } catch { /* Invalid optional metadata never prevents opening an existing thread. */ }
}
