import { elementRef, fields, validAnchor, encodePin, type ElementRef, type ReviewAnchor } from '../../../../core/src/review/anchor.ts';
import { collectCandidates } from './match.ts';

export type Tool = ReviewAnchor['kind'];
export interface Box { left: number; top: number; width: number; height: number }
export type Item = ElementRef & { box: Box };
import { isSafeSelector, isValidStableId, tryEncodeAnchor } from '@sentropic/design-system-review-core';
export type Pick = { anchor: ReviewAnchor; box: Box; keys: string[]; choices: ElementRef[]; near?: Item[] };
type Result = { type: 'pick' } & Pick | { type: 'hover'; box: Box; item: ElementRef } |
  { type: 'invalid' | 'cancel' | 'limited' | 'pending' } | { type: 'view'; items: Item[]; limited: boolean; held?: boolean } | { type: 'ready' };
type Batch = {type:'index'; revision:number; offset:number; refs:ElementRef[]; done:boolean};

function box(value: unknown): value is Box {
  if (!fields(value, ['left','top','width','height'])) return false;
  return Object.values(value).every(n => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 1e7) &&
    Number(value.width) > 0 && Number(value.height) > 0;
}

// A frame can have a fractional size. The reader and the page then round it each in its own way, one pixel apart.
const sameSize = (inside: number, outside: number) => Math.abs(inside - outside) <= 1;

export function parseSelection(input: unknown, version: string, serial: number | null, tool: Tool,
  width: number, height: number, watch: number | null = null): Result | Batch | undefined {
  if (typeof input !== 'string' || input.length > 510000) return;
  let data: unknown;
  try { data = JSON.parse(input); } catch { return; }
  if (fields(data, ['type']) && data.type === 'ready') return { type: 'ready' };
  if (watch !== null && fields(data,['type','serial']) && data.type === 'pending' && data.serial === watch)
    return {type:'pending'};
  if (watch !== null && fields(data,['type','serial','revision','offset','refs','done']) &&
      data.type === 'index' && data.serial === watch && Number.isSafeInteger(data.revision) &&
      Number.isSafeInteger(data.offset) && typeof data.done === 'boolean' && Array.isArray(data.refs) &&
      data.refs.length <= 96 && data.refs.every(ref => elementRef(ref))) return data as Batch;
  if (watch !== null && fields(data, ['type','items','serial'], ['limited','held']) && data.type === 'view' && data.serial === watch) {
    if (data.limited === true && data.held === undefined && Array.isArray(data.items) && !data.items.length) return { type:'view', items:[], limited:true };
    // A held view only refreshes the boxes of the previous tracked set while
    // its replacement index is rebuilt. It must never settle the watch.
    if (data.held === true && data.limited === undefined && Array.isArray(data.items) && data.items.length <= 1000 &&
        data.items.every(i => box(i?.box) && elementRef(i, ['box']))) return { type: 'view', items: data.items, limited:false, held:true };
    if (data.held === undefined && data.limited === undefined && Array.isArray(data.items) && data.items.length <= 1000 &&
        data.items.every(i => box(i?.box) && elementRef(i, ['box']))) return { type: 'view', items: data.items, limited:false };
    return;
  }
  if (serial === null || input.length > 48000 || !fields(data,['type','serial'],['anchor','box','item','choices','targets','near']) ||
      data.serial !== serial) return;
  const { type, box: rect, anchor, choices, targets, item, near } = data;
  if ((type === 'invalid' || type === 'cancel' || type === 'limited') && fields(data,['type','serial'])) return { type };
  if (!box(rect) || rect.left >= width || rect.top >= height || rect.left + rect.width <= 0 || rect.top + rect.height <= 0) return;
  if (type === 'hover' && fields(data,['type','serial','item','box']) && elementRef(item)) return { type, item, box: rect };
  if (type !== 'pick' || !fields(data,['type','serial','anchor','box','choices','targets'],['near']) || !validAnchor(anchor, version) ||
      (near !== undefined && (!Array.isArray(near) || near.length>64 || !near.every(i=>box(i?.box) && elementRef(i,['box'])))) ||
      (anchor.kind !== tool && !(tool === 'block' && anchor.kind === 'text')) ||
      !sameSize(anchor.context.width,width) || !sameSize(anchor.context.height,height) ||
      new TextEncoder().encode(encodePin(anchor)).length > 8192 ||
      !Array.isArray(choices) || choices.length > 12 || !choices.every(ref => elementRef(ref))) return;
  if (!Array.isArray(targets) || targets.length !== Math.max(1,choices.length)) return;
  const keys: string[] = [];
  for (const target of targets) {
    if (!fields(target,['t','v','sel'],['aid']) || target.t !== 'element' || target.v !== version ||
        !isSafeSelector(target.sel) || (target.aid !== undefined && !isValidStableId(target.aid))) return;
    const encoded = tryEncodeAnchor({ t:'element', v:version, sel:target.sel, aid:target.aid });
    if (!encoded.ok) return;
    keys.push(encoded.sectionKey);
  }
  return { type, anchor, box: rect, choices, keys, near };
}

// A fresh port is transferred to the exact mounted window and origin only
// after the DS handshake. No frame message can submit, edit or close a thread.
export function selectionPort(frame: HTMLIFrameElement, targetOrigin: string, version: string,
  receive: (message: Result) => void) {
  const target = frame.contentWindow;
  const { port1, port2 } = new MessageChannel();
  let ready = false, closed = false, counter = 0;
  let serial: number | null = null, watch: number | null = null;
  let beforeDraft: {width:number;height:number} | undefined;
  let tool: Tool = 'block';
  let revision = 0, saved: ElementRef[] = [], sentWatch: string | undefined;
  let collect: ReturnType<typeof collectCandidates> | undefined;
  let probe: { serial: number; finish: (alive: boolean) => void } | undefined;
  port1.onmessage = event => {
    if (!event.isTrusted || closed || event.ports.length || frame.contentWindow !== target || !frame.isConnected) return;
    if (probe && event.data === JSON.stringify({type:'alive',serial:probe.serial})) {
      probe.finish(true);
      return;
    }
    const width = frame.clientWidth, height = frame.clientHeight;
    let result = parseSelection(event.data, version, serial, tool, width, height, watch);
    // Opening the sheet changes the frame height. A second block pick
    // already in flight can still reference the preceding, checked viewport.
    if (!result && beforeDraft && width === beforeDraft.width && height !== beforeDraft.height) {
      const queued = parseSelection(event.data,version,serial,tool,width,beforeDraft.height);
      if (queued?.type === 'pick') result = queued;
    }
    if (!result || (result.type === 'ready') === ready) return;
    if (result.type === 'pending') collect = undefined;
    if (result.type === 'index') {
      if (result.offset === 0 && result.revision > revision) {
        revision = result.revision;
        collect = collectCandidates(saved);
      }
      if (revision !== result.revision || !collect) return;
      const indices = collect(result.offset,result.refs,result.done);
      if (indices) {
        collect = undefined;
        port1.postMessage({type:'track',serial:watch,revision,indices});
      }
      return;
    }
    if (result.type === 'ready') ready = true;
    if (result.type === 'pick' && tool === 'block') beforeDraft ??= {width,height};
    // Keep accepting subsequent block choices until the editor takes over.
    if (result.type === 'cancel' || (result.type === 'pick' && tool !== 'block')) stop();
    receive(result);
  };
  target?.postMessage('pages.selection.v1', targetOrigin, [port2]);
  function stop() {
    if (serial === null) return;
    beforeDraft = undefined;
    serial = null;
    port1.postMessage({ type: 'stop' });
  }
  return {
    // A true navigation cannot answer on the preceding document's private
    // channel. Never transfer a second port on the strength of this probe.
    retained(node: HTMLIFrameElement) {
      if (closed || !ready || node !== frame || frame.contentWindow !== target) return false;
      probe?.finish(false);
      return new Promise<boolean>(resolve => {
        const serial = ++counter;
        const timer = setTimeout(() => finish(false), 100);
        function finish(alive: boolean) {
          clearTimeout(timer);
          probe = undefined;
          resolve(alive);
        }
        probe = {serial,finish};
        port1.postMessage({type:'probe',serial});
      });
    },
    arm(kind: Tool, locale: string) {
      if (!ready || closed) return;
      tool = kind;
      beforeDraft = undefined;
      serial = ++counter;
      port1.postMessage({ type: 'arm', kind, serial, locale, version, theme: document.documentElement.dataset.colorMode ?? 'light' });
    },
    stop,
    watch(enabled: boolean, refs: ElementRef[] = []) {
      saved = refs;
      // A refetch that only rebuilt the same anchor list (an edit, a reply
      // or a resolve) must not restart the frame index: the tracked set it
      // already holds is still the answer for these refs.
      const key = JSON.stringify([enabled,refs]);
      if (key === sentWatch && (enabled ? watch !== null : watch === null)) return;
      sentWatch = key;
      collect = undefined;
      watch = enabled ? ++counter : null;
      port1.postMessage({type:'watch',enabled,serial:watch});
    },
    reveal(index: number, fraction?: number) { port1.postMessage({type:'reveal',index,fraction,serial:watch,revision}); },
    revealPage() { port1.postMessage({type:'revealPage'}); },
    close() {
      probe?.finish(false);
      closed = true;
      port1.postMessage({type:'close'});
      port1.close();
    },
  };
}
export type SelectionPort = ReturnType<typeof selectionPort>;
