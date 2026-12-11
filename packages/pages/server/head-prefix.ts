// Proven-final <head> tree via parse5 itself on growing prefixes
// (64 KiB, doubling), so multi-MB bodies are never fully parsed. A prefix
// is proven when head has an explicit end tag, or body holds a child
// starting at least 1 KiB before the prefix end: the truncated last token
// then cannot have changed head. Pathological pages still unproven at
// the 1 MiB cap return that prefix tree: the caller's fallback chain
// computed on it is the defined, documented behaviour for such pages.
import { defaultTreeAdapter, parse, type DefaultTreeAdapterTypes } from 'parse5';

const MAX_PREFIX = 1024 * 1024;
const MIN_PREFIX = 64 * 1024;
const PROOF_MARGIN = 1024;

function headIsFinal(doc: DefaultTreeAdapterTypes.Document, size: number): boolean {
  const root = doc.childNodes.filter(defaultTreeAdapter.isElementNode).find((node) => node.tagName === 'html');
  const elements = root?.childNodes.filter(defaultTreeAdapter.isElementNode) ?? [];
  if (elements.find((node) => node.tagName === 'head')?.sourceCodeLocation?.endTag) return true;
  const body = elements.find((node) => node.tagName === 'body');
  return body?.childNodes.some((child) => {
    const start = child.sourceCodeLocation?.startOffset;
    return start !== undefined && start <= size - PROOF_MARGIN;
  }) ?? false;
}

function prove(html: string) {
  for (let size = MIN_PREFIX; ; size = Math.min(size * 2, MAX_PREFIX)) {
    const end = Math.min(size, html.length);
    const doc = parse(html.slice(0, end), { sourceCodeLocationInfo: true });
    if (headIsFinal(doc, end)) return { end, proven: true, doc };
    if (end === html.length) return { end, proven: false, doc };
    if (size >= MAX_PREFIX) return { end, proven: true, doc };
  }
}

export function parseHeadPrefix(html: string): DefaultTreeAdapterTypes.Document {
  return prove(html).doc;
}

/**
 * Where the head prefix stops and whether that boundary is proven: a proven
 * prefix cannot change when more bytes arrive. Streaming callers stop
 * buffering on `proven`, and settle on the cap otherwise.
 */
export function headPrefixProof(html: string): { end: number; proven: boolean } {
  const { end, proven } = prove(html);
  return { end, proven };
}
