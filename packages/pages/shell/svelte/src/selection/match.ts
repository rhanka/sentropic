import type { ElementRef } from '../../../../core/src/review/anchor.ts';
import { matcher, structuralPath } from './blocks.js';

// Keep a superset of every possible resolveItem match, including duplicates.
// The frame only learns indices in the survey it just sent. Never send a
// stored selector, quote, comment, or thumbnail into the published page.
export function collectCandidates(saved: (ElementRef & {block?: boolean})[]) {
  const paths = new Set<string>();
  function include(path: string) {
    paths.add(path);
    paths.add(structuralPath(path));
  }
  const tables = new Set<string>();
  const possible = new Map<string, ((item: ElementRef) => boolean)[]>();
  function row(ref: ElementRef) {
    return 'row:'+ref.table?.row+':'+structuralPath(ref.table?.path ?? '');
  }
  for (const ref of saved) {
    include(ref.path);
    if (ref.table) include(ref.table.path);
    if (ref.path.startsWith(':scope > ')) continue;
    // Drawings check for intervening cells. A block needs only possible
    // matches, even when its table alone exceeds the candidate limit.
    if (ref.table && !ref.block) {
      tables.add(ref.table.path);
      tables.add(structuralPath(ref.table.path));
    }
    const key = ref.role==='column' ? row(ref) : ref.id ? 'id:'+ref.id : 'text:'+ref.text;
    const group = possible.get(key) ?? [];
    const matches = matcher(ref);
    // Two matches already disprove uniqueness. Repeated labels elsewhere
    // must neither fill the budget nor appear unique after truncation.
    let found = 0;
    group.push(item => {
      if (found===2 || !matches(item)) return false;
      found++;
      return true;
    });
    possible.set(key,group);
  }
  const indices: number[] = [];
  const context: number[] = [];
  function match(key: string, ref: ElementRef) {
    let hit = false;
    possible.get(key)?.forEach(test => { if (test(ref)) hit = true; });
    return hit;
  }
  let count = 0;
  return (offset: number, refs: ElementRef[], done: boolean) => {
    if (count !== offset || offset + refs.length > 200000) {
      count = -1;
      return;
    }
    for (const ref of refs) {
      const direct = paths.has(ref.path);
      const candidate = !ref.path.startsWith(':scope > ') && (
        (ref.id && match('id:'+ref.id,ref)) || match('text:'+ref.text,ref) || (ref.table && match(row(ref),ref)));
      if (direct || candidate) {
        if (indices.length<=1000) indices.push(count);
      } else if (ref.table && tables.has(ref.table.path) && context.length<=256) context.push(count);
      count++;
    }
    if (!done) return;
    // Whole small pages preserve the draft's manual correction list.
    if (count <= 96) return Array.from({length:count},(_,i)=>i);
    // Extra cells are only for checking the space around a drawing. Keep
    // the whole set or none of it. Every actual match takes precedence.
    if (indices.length+context.length<=256) return indices.concat(context).sort((a,b)=>a-b);
    return indices.length>1000 ? [] : indices;
  };
}
