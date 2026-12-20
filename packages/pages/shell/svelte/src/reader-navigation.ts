// Closed validation of the `pages.navigate.v1` message a published artifact
// posts to the reader shell (DL4a). Pure: no window, no DOM, never throws.
// DL4b owns the wiring, the confirmation UI and the site-origin prefix.
export type NavigationRequest = { artifactId: string; hash: string };
export type NavigationBinding = {
  frame: unknown | null | undefined; // contentWindow of the mounted published iframe
  targetOrigin: string | null | undefined; // exact gate.targetOrigin of the mounted release
  reading: boolean; // reader is in active reading state (consent done, frame shown)
};

export const NAVIGATE_TYPE = 'pages.navigate.v1';
export const MAX_HASH_BYTES = 2048;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const FIELDS: ReadonlySet<string> = new Set(['type', 'artifactId', 'hash']);

type IncomingMessage = { source: unknown; origin: string; data: unknown };

function boundToFrame(event: IncomingMessage, binding: NavigationBinding): boolean {
  if (binding.reading !== true) return false;
  if (binding.frame === null || binding.frame === undefined) return false;
  if (event.source !== binding.frame) return false;
  const targetOrigin = binding.targetOrigin;
  if (typeof targetOrigin !== 'string' || targetOrigin.length === 0) return false;
  return event.origin === targetOrigin;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// A field reaches a request only as an own, enumerable data property:
// inherited keys, symbols, non-enumerable props and getters are all dropped.
// `'value' in descriptor` would walk the descriptor's prototype chain, so an
// accessor installed on Object.prototype would read as data; the field is taken
// from an own `value` and an own `get`/`set` never supplies one.
function ownField(data: object, name: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(data, name);
  if (descriptor === undefined || descriptor.enumerable !== true) return;
  if (!Object.hasOwn(descriptor, 'value') || Object.hasOwn(descriptor, 'get') || Object.hasOwn(descriptor, 'set')) return;
  return descriptor.value;
}

function readFields(data: unknown): { type: unknown; artifactId: unknown; hash: unknown } | undefined {
  if (!isPlainObject(data)) return;
  const keys = Reflect.ownKeys(data);
  if (keys.length !== FIELDS.size) return;
  for (const key of keys) if (typeof key !== 'string' || !FIELDS.has(key)) return;
  return { type: ownField(data, 'type'), artifactId: ownField(data, 'artifactId'), hash: ownField(data, 'hash') };
}

function readHash(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  if (value !== '' && !value.startsWith('#')) return;
  if (value.length > MAX_HASH_BYTES) return; // every code unit encodes to >= 1 UTF-8 byte
  if (LONE_SURROGATE.test(value)) return;
  if (new TextEncoder().encode(value).length > MAX_HASH_BYTES) return;
  return CONTROL.test(value) ? undefined : value;
}

export function readNavigationRequest(event: IncomingMessage, binding: NavigationBinding): NavigationRequest | null {
  try {
    if (!boundToFrame(event, binding)) return null;
    const fields = readFields(event.data);
    if (fields === undefined || fields.type !== NAVIGATE_TYPE) return null;
    const artifactId = fields.artifactId;
    if (typeof artifactId !== 'string' || !UUID.test(artifactId)) return null;
    const hash = readHash(fields.hash);
    return hash === undefined ? null : { artifactId, hash };
  } catch {
    return null; // hostile data: throwing getters, revoked proxies, trapping reflection
  }
}

export function destinationPath(request: NavigationRequest): string {
  return `/p/${request.artifactId}${request.hash}`;
}
