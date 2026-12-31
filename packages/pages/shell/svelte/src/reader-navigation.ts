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

export const OPEN_LINK_TYPE = 'pages.open-link.v1';
export const MAX_LINK_LENGTH = 8192;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

type IncomingMessage = { source: unknown; origin: string; data: unknown };

export function boundToFrame(event: IncomingMessage, binding: NavigationBinding): boolean {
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

export function readFields<Name extends string>(data: unknown, names: readonly Name[]): Record<Name, unknown> | undefined {
  if (!isPlainObject(data)) return;
  const keys = Reflect.ownKeys(data);
  if (keys.length !== names.length) return;
  for (const key of keys) if (!(names as readonly unknown[]).includes(key)) return;
  return Object.fromEntries(names.map((name) => [name, ownField(data, name)])) as Record<Name, unknown>;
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
    const fields = readFields(event.data, ['type', 'artifactId', 'hash']);
    if (fields === undefined || fields.type !== NAVIGATE_TYPE) return null;
    const artifactId = fields.artifactId;
    if (typeof artifactId !== 'string' || !UUID.test(artifactId)) return null;
    const hash = readHash(fields.hash);
    return hash === undefined ? null : { artifactId, hash };
  } catch {
    return null; // hostile data: throwing getters, revoked proxies, trapping reflection
  }
}

/**
 * The address of a `pages.open-link.v1` request: an http(s) address of another site, without a name or a password,
 * written as the browser reads it. null for anything else. The page can forge the request, so this is only an address
 * the reader MAY open: the caller also needs a proof of a click inside the frame, spent once.
 */
export function readLinkRequest(event: IncomingMessage, binding: NavigationBinding, siteHost: string): string | null {
  try {
    if (!boundToFrame(event, binding)) return null;
    return readLinkUrl(event.data, siteHost);
  } catch {
    return null;
  }
}

/**
 * The address of an outside-link request in its closed shape, by whichever transport it arrived:
 * a window `pages.open-link.v1` post, or the {u} message the injected frame script sends over the
 * private channel for a click it proved itself. The caller still needs that transport's own proof
 * or pairing before opening anything.
 */
export function readLinkUrl(data: unknown, siteHost: string): string | null {
  try {
    const fields = readFields(data, ['type', 'url']) ?? readFields(data, ['u']);
    if (fields === undefined) return null;
    const typed = fields as { type?: unknown; url?: unknown; u?: unknown };
    if ('u' in typed) {
      if (typeof typed.u !== 'string' || typed.u.length > MAX_LINK_LENGTH) return null;
      return checkedLink(typed.u, siteHost);
    }
    if (typed.type !== OPEN_LINK_TYPE || typeof typed.url !== 'string' || typed.url.length > MAX_LINK_LENGTH) return null;
    return checkedLink(typed.url, siteHost);
  } catch {
    return null; // hostile data: throwing getters, revoked proxies, trapping reflection
  }
}

function checkedLink(value: string, siteHost: string): string | null {
  const url = new URL(value);
  if (url.href !== value || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null;
  // The site and the published pages: their links keep to pages.navigate.v1.
  if (url.username || url.password || ('.' + url.hostname.replace(/\.$/, '')).endsWith('.' + siteHost)) return null;
  return url.href;
}

export function destinationPath(request: NavigationRequest): string {
  return `/p/${request.artifactId}${request.hash}`;
}
