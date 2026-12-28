import type { ElementRef } from '../../../../core/src/review/anchor.ts';

// Keep a superset of every possible resolveItem match, including duplicates.
// The frame only learns indices in the survey it just sent. Never send a
// stored selector, quote, comment, or thumbnail into the published page.
export function collectCandidates(saved: ElementRef[]) {
  const paths = new Set(saved.map(ref => ref.path));
  const tables = new Set<string>();
  const ids = new Set<string>();
  const text = new Set<string>();
  for (const ref of saved) {
    if (ref.table) {
      paths.add(ref.table.path);
      if (!ref.path.startsWith(':scope > ')) tables.add(ref.table.path);
    }
    if (ref.path.startsWith(':scope > ')) continue;
    if (ref.id) ids.add(ref.id);
    else if (ref.text) text.add(ref.text);
  }
  const indices: number[] = [];
  let count = 0;
  return (offset: number, refs: ElementRef[], done: boolean) => {
    if (count !== offset || offset + refs.length > 200000) {
      count = -1;
      return;
    }
    for (const ref of refs) {
      if (indices.length <= 256 && (paths.has(ref.path) ||
          (!ref.path.startsWith(':scope > ') && (ids.has(ref.id) || text.has(ref.text) ||
            (ref.table && tables.has(ref.table.path)))))) indices.push(count);
      count++;
    }
    if (!done) return;
    // Whole small pages preserve the draft's manual correction list.
    if (count <= 96) return Array.from({length:count},(_,i)=>i);
    // On overflow no candidate may win by being among the first received.
    return indices.length > 256 ? [] : indices;
  };
}
