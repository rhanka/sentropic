import type { Delivery, Refusal, SendRequest } from '../../../../packages/llm-mesh/src/sessions/index.js';
import { canPress, observeUntil, visibleControls } from './stop.js';

const sending = new WeakSet<Document>();
const normalize = (text: string) => text.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');
const plain = (box: HTMLElement): box is HTMLInputElement | HTMLTextAreaElement =>
  box.matches('textarea,input:not([type]),input[type="text"],input[type="search"]');
const read = (box: HTMLElement) => normalize(plain(box) ? box.value
  : !box.textContent ? '' : box.innerText ?? box.textContent);
const hasAttachment = (box: HTMLElement) => !plain(box)
  && box.querySelector('[contenteditable="false"],img,video,audio,canvas,svg,iframe,object,input,[role="img"]') !== null;

const hasDraft = (box: HTMLElement) => plain(box) ? read(box) !== '' : !!box.textContent
  || box.querySelector(':not(div,p,br,span),[contenteditable="false"],[role="img"],[aria-label]') !== null;

export function matchesChatGPTText(actual: string, expected: string) {
  if (normalize(actual) === normalize(expected)) return true;
  const alnum = (value: string) => value.replace(/[^\p{L}\p{N}]/gu, '');
  const seen = alnum(actual);
  const wanted = alnum(expected);
  return !!wanted && seen.length >= wanted.length * 0.97 && seen.length <= wanted.length * 1.03
    && seen.slice(0, 300) === wanted.slice(0, 300) && seen.slice(-300) === wanted.slice(-300);
}

function setValue(box: HTMLElement, text: string) {
  if (plain(box)) {
    const view = box.ownerDocument.defaultView!;
    const prototype = box.tagName === 'TEXTAREA' ? view.HTMLTextAreaElement.prototype : view.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(box, text);
  } else box.replaceChildren(text);
  box.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: text ? 'insertText' : 'deleteContent' }));
}

function insert(box: HTMLElement, text: string) {
  if (plain(box)) return setValue(box, text);
  const document = box.ownerDocument;
  box.focus({ preventScroll: true });
  const range = document.createRange();
  range.selectNodeContents(box);
  range.collapse(false);
  const selection = document.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  try { document.execCommand('insertText', false, text); } catch { /* Some sites accept paste only. */ }
  if (read(box)) return;
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', text);
  box.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true, composed: true }));
}

export async function sendInPage(options: {
  document: Document; composer: string; send: string;
  request: Pick<SendRequest, 'inputId' | 'text'>; signal: AbortSignal;
  compare?: (actual: string, expected: string) => boolean;
  check: () => Refusal | undefined; pressing: () => Promise<boolean>;
  seen: () => { turnKey?: string } | undefined; traceMs?: number;
}): Promise<Delivery> {
  const { document, request: { inputId, text }, signal } = options;
  const refusal = (reason: Refusal): Delivery => ({ inputId, disposition: 'refused', reason });
  const uncertain: Delivery = { inputId, disposition: 'uncertain' };
  const check = () => signal.aborted ? 'stopped' : options.check();
  if (sending.has(document)) return refusal('busy');
  sending.add(document);
  let box: HTMLElement | undefined;
  let ownText: string | undefined;
  let mayBePressing = false;
  let clicked = false;

  try {
    const initial = check();
    if (initial) return refusal(initial);
    const boxes = visibleControls(document, options.composer);
    if (boxes.length > 1 || visibleControls(document, options.send).length > 1) return refusal('ambiguous');
    box = boxes[0];
    if (!box || !visibleControls(document, options.send).length || (!plain(box) && !box.isContentEditable)
      || box.matches(':disabled,[readonly],[aria-disabled="true"],[aria-readonly="true"]')) return refusal('site_changed');
    if (hasDraft(box)) return refusal('draft_present');
    try { insert(box, text); } finally { ownText = read(box); }
    const moved = check();
    if (moved) return refusal(moved);
    const matches = !plain(box) && options.compare ? options.compare(ownText, text) : ownText === normalize(text);
    if (!text.trim() || !matches) return refusal('site_changed');

    const controls = visibleControls(document, options.send);
    if (controls.length > 1) return refusal('ambiguous');
    const button = controls[0];
    if (!button || !canPress(button)) return refusal('site_changed');
    mayBePressing = true;
    if (!await options.pressing() || check() || read(box) !== ownText || hasAttachment(box)
      || !visibleControls(document, options.composer).includes(box)
      || visibleControls(document, options.send).length !== 1
      || visibleControls(document, options.send)[0] !== button || !canPress(button)) return uncertain;

    clicked = true;
    button.click();
    const trace = await observeUntil(document, options.seen, options.traceMs ?? 45_000, signal);
    return trace ? { inputId, disposition: 'applied', ...trace } : uncertain;
  } catch {
    return mayBePressing ? uncertain : refusal('site_changed');
  } finally {
    try { if (!clicked && box?.isConnected && ownText && read(box) === ownText && !hasAttachment(box)) setValue(box, ''); }
    finally { sending.delete(document); }
  }
}
