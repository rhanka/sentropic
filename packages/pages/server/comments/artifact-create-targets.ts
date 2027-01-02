import { parse, type DefaultTreeAdapterTypes as Html } from 'parse5';
import { elementRef, type ElementRef } from '../../core/src/review/anchor.ts';

export type CommentTarget = Pick<ElementRef, 'id' | 'role' | 'text'>;
export const commentIdPattern = '^[A-Za-z_][A-Za-z0-9_.:-]{0,159}$';

type Node = Html.ChildNode;
type Element = Html.Element;
const isElement = (node: Node): node is Element => 'tagName' in node;
const attr = (node: Element, name: string) => node.attrs.find((a) => a.name === name && !a.namespace)?.value;
const inline = new Set('a abbr b bdi bdo cite code del em i ins kbd mark q s samp small span strong sub sup time u var wbr'.split(' '));
const roles = new Map(Object.entries({
  p: 'paragraph', li: 'listitem', ul: 'list', ol: 'list', a: 'link', figcaption: 'caption',
  article: 'card', section: 'section', aside: 'aside', header: 'header', button: 'button',
  figure: 'figure', blockquote: 'quote', pre: 'code',
}));
const collapsed = (text: string) => text.replace(/\s+/g, ' ').trim();

// Match the part of the reader's role and innerText contract that can be
// established from HTML alone. Reject anything that needs script or layout.
function label(node: Element, depth = 0): string | undefined {
  if (depth > 64) return;
  let text = '';
  for (const child of node.childNodes) {
    if (child.nodeName === '#text' && 'value' in child) text += child.value;
    if (!isElement(child)) continue;
    if (attr(child, 'hidden') !== undefined) continue;
    if (child.tagName === 'br') { text += ' '; continue; }
    if (!inline.has(child.tagName) || attr(child, 'style') !== undefined) return;
    const part = label(child, depth + 1);
    if (part === undefined) return;
    text += part;
  }
  return text;
}

function reference(node: Element, body: Element, id: string): ElementRef | undefined {
  const supplied = attr(node, 'role');
  const role = supplied && !['none', 'presentation', 'main', 'document'].includes(supplied) ? supplied
    : /^h[1-6]$/.test(node.tagName) ? 'heading' : roles.get(node.tagName)
    ?? (node.tagName === 'div' && node.childNodes.some((child) => 'value' in child && /\S/.test(child.value)) ? 'group' : undefined);
  if (!role || role === 'column') return;
  let ancestor: Html.ParentNode | null = node;
  while (ancestor && ancestor !== body) {
    if (!('tagName' in ancestor) || ancestor.namespaceURI !== 'http://www.w3.org/1999/xhtml' ||
      /^(button|details|dialog|iframe|img|noscript|select|table|template|video)$/.test(ancestor.tagName) && ancestor !== node ||
      /^(details|dialog|iframe|img|noscript|select|table|td|th|template|tr|video)$/.test(ancestor.tagName) ||
      attr(ancestor, 'hidden') !== undefined || attr(ancestor, 'style') !== undefined || ancestor.tagName.includes('-')) return;
    ancestor = ancestor.parentNode;
  }
  if (ancestor !== body || node === body || attr(body, 'hidden') !== undefined || attr(body, 'style') !== undefined) return;
  const raw = label(node);
  if (raw === undefined) return;
  const text = (collapsed(raw) || collapsed(attr(node, 'alt') || attr(node, 'aria-label') || '')).slice(0, 256);
  if (!text || !collapsed(raw)) return;
  const path = '#' + id.replace(/[.:-]/g, '\\$&');
  const ref = { id, role, path, text };
  return elementRef(ref) ? ref : undefined;
}

export function findCommentTargets(html: string, targets: readonly CommentTarget[]) {
  const doc = parse(html);
  const root = doc.childNodes.find((node): node is Element => isElement(node) && node.tagName === 'html');
  const body = root?.childNodes.find((node): node is Element => isElement(node) && node.tagName === 'body');
  const ids = new Map(targets.map(({ id }) => [id, [] as Element[]]));
  const work: Node[] = [...doc.childNodes];
  let dynamic = !!root && (attr(root, 'hidden') !== undefined || attr(root, 'style') !== undefined);
  while (work.length) {
    const node = work.pop()!;
    if (!isElement(node)) continue;
    const id = attr(node, 'id');
    if (id) ids.get(id)?.push(node);
    if (node.tagName === 'style' || (node.tagName === 'link' && /(?:^|\s)stylesheet(?:\s|$)/i.test(attr(node, 'rel') ?? '')) ||
      (node.tagName === 'script' && !['application/json', 'application/ld+json'].includes(attr(node, 'type') ?? '')) ||
      node.attrs.some(({ name }) => /^on/i.test(name)) ||
      (node.tagName === 'meta' && /^(refresh|content-type)$/i.test(attr(node, 'http-equiv') ?? ''))) dynamic = true;
    for (const child of node.childNodes) work.push(child);
  }
  return targets.map((target) => {
    const matches = ids.get(target.id)!;
    if (matches.length > 1) return 'target_ambiguous' as const;
    if (!matches.length) return 'target_not_found' as const;
    const ref = body && !dynamic ? reference(matches[0], body, target.id) : undefined;
    if (!ref) return 'target_unverifiable' as const;
    return ref.role === target.role && ref.text === target.text ? ref : 'target_not_found' as const;
  });
}
