import { parse, type DefaultTreeAdapterTypes as Html } from 'parse5';
import { elementRef, type ElementRef } from '../../core/src/review/anchor.ts';

export type CommentTarget = Pick<ElementRef, 'id' | 'role' | 'text'>;
export const commentIdPattern = '^[^\\s\\u0000-\\u001f\\u007f]{1,160}$';
// Roles emitted by the reader for semantic elements, plus explicit ARIA roles.
// The synthetic column role needs table metadata that this tool does not take.
export const declaredRoles = new Set(`alert alertdialog application article aside banner blockquote button caption card
  cell checkbox code columnheader combobox complementary contentinfo definition deletion dialog directory emphasis feed
  figure form generic graphics-document graphics-object graphics-symbol grid gridcell group header heading img input
  insertion link list listbox listitem log marquee math menu menubar menuitem menuitemcheckbox menuitemradio meter
  navigation note option paragraph progressbar quote radio radiogroup region row rowgroup rowheader scrollbar search
  searchbox section separator slider spinbutton status strong subscript superscript switch tab table tablist tabpanel
  term textbox time timer toolbar tooltip tree treegrid treeitem video`.split(/\s+/));

type Node = Html.ChildNode;
type Element = Html.Element;
const isElement = (node: Node): node is Element => 'tagName' in node;
const attr = (node: Element, name: string) => node.attrs.find((a) => a.name === name && !a.namespace)?.value;
const opaque = new Set('details dialog iframe img noscript select table td th template tr video'.split(' '));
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
    if (attr(child, 'style') !== undefined) return;
    if (child.tagName === 'br') { text += ' '; continue; }
    if (!inline.has(child.tagName)) return;
    const part = label(child, depth + 1);
    if (part === undefined) return;
    text += part;
  }
  return text;
}

function selectorFor(id: string) {
  // Escape the same leading digits and punctuation as CSS.escape in the reader.
  const escaped = id.replace(/^[0-9]|(?<=^-)\d|[^a-zA-Z0-9_\u0080-\uffff-]|^-(?=$)/g,
    (char) => /\d/.test(char) ? '\\' + char.charCodeAt(0).toString(16) + ' ' : '\\' + char);
  return '#' + escaped;
}

export function targetReference({ id, role, text }: CommentTarget): ElementRef | undefined {
  const ref = { id, role, path: selectorFor(id), text };
  return elementRef(ref) ? ref : undefined;
}

function reference(node: Element, body: Element, id: string): ElementRef | undefined {
  const supplied = attr(node, 'role');
  const role = supplied && !['none', 'presentation', 'main', 'document'].includes(supplied) ? supplied
    : /^h[1-6]$/.test(node.tagName) ? 'heading' : roles.get(node.tagName)
    ?? (node.tagName === 'div' && node.childNodes.some((child) => 'value' in child && /\S/.test(child.value)) ? 'group' : undefined);
  if (!role || role === 'column' || opaque.has(node.tagName)) return;
  let ancestor: Html.ParentNode | null = node;
  while (ancestor && ancestor !== body) {
    if (!('tagName' in ancestor) || ancestor.namespaceURI !== 'http://www.w3.org/1999/xhtml' ||
      opaque.has(ancestor.tagName) || attr(ancestor, 'hidden') !== undefined ||
      attr(ancestor, 'style') !== undefined || ancestor.tagName.includes('-')) return;
    const ancestorRole = attr(ancestor, 'role');
    if (ancestor !== node && (ancestor.tagName === 'button' || ancestorRole === 'img' || ancestorRole === 'button')) return;
    ancestor = ancestor.parentNode;
  }
  if (ancestor !== body || node === body || attr(body, 'hidden') !== undefined || attr(body, 'style') !== undefined) return;
  const raw = label(node);
  const text = raw === undefined ? '' : collapsed(raw).slice(0, 256);
  if (!text) return;
  return targetReference({ id, role, text });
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
      (node.tagName === 'template' && attr(node, 'shadowrootmode') !== undefined) ||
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
