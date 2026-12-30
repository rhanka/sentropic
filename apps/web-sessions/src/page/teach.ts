import type { Recipe } from '../sites/recipe.js';
import { isVisible } from './markdown.js';

const STEPS = ['composer', 'send', 'user', 'assistant', 'stop'] as const;
type Step = (typeof STEPS)[number];
const IDENTIFIER = /^[a-z][a-z0-9_-]{1,60}$/i;
const CONTROL = 'button,input[type="submit"],input[type="button"],div[role="button"],span[role="button"]';
const COMPOSER = 'textarea,input:not([type]),input[type="text"],input[type="search"],[contenteditable="true"],[contenteditable="plaintext-only"]';
const CONTROL_LABEL = /^(send(?: message| prompt)?|stop(?: generating| responding| streaming| writing| response)?|envoyer(?: le message)?|(?:arrêter|interrompre)(?: la réponse| la génération| la diffusion| de générer)?)$/i;

export interface TeachLabels {
  prompts: Record<Step, string>;
  pick: string;
  review: string;
  confirm: string;
  cancel: string;
}

export function teachSelector(target: Element, step: Step) {
  const turn = step === 'user' || step === 'assistant';
  const element = turn ? target.closest('[data-message-author-role],article,[role="article"]')
    ?? target.closest('[data-testid],[data-test],[data-cy]')
    ?? target.closest('div[class],section[class],li[class],p[class]') : target.closest(step === 'composer' ? COMPOSER : CONTROL);
  if (!element || !isVisible(element)) return;
  const tag = element.localName;
  for (const attribute of ['data-message-author-role', 'data-testid', 'data-test', 'data-cy', 'aria-label']) {
    const value = element.getAttribute(attribute);
    if (!value || !(attribute === 'aria-label' ? !turn && CONTROL_LABEL.test(value) : IDENTIFIER.test(value))) continue;
    if (attribute === 'data-message-author-role' && value !== step) return;
    return { element, selector: `${tag}[${attribute}="${value}"]` };
  }
  if (step === 'composer' && element.matches('[contenteditable="true"],[contenteditable="plaintext-only"]')) {
    return { element, selector: `${tag}[contenteditable="${element.getAttribute('contenteditable')}"]` };
  }
  const classes = Array.from(element.classList).filter((name) => IDENTIFIER.test(name)).slice(0, 2);
  if (classes.length) return { element, selector: `${tag}.${classes.join('.')}` };
  if (!turn && IDENTIFIER.test(element.id)) return { element, selector: `${tag}[id="${element.id}"]` };
  if (step === 'send' && element.matches('[type="submit"]')) return { element, selector: `${tag}[type="submit"]` };
  if (step === 'composer' && tag === 'textarea') return { element, selector: tag };
}

export function teachPage(document: Document, labels: TeachLabels, bound: () => boolean, signal: AbortSignal) {
  return new Promise<Recipe['selectors'] | undefined>((resolve) => {
    if (signal.aborted || !bound()) { resolve(undefined); return; }
    const host = document.createElement('div');
    Object.assign(host.style, { position: 'fixed', inset: '0', zIndex: '2147483647', pointerEvents: 'none' });
    const shadow = host.attachShadow({ mode: 'closed' });
    const shield = document.createElement('div');
    Object.assign(shield.style, { position: 'absolute', inset: '0', cursor: 'crosshair', pointerEvents: 'auto' });
    const outline = document.createElement('div');
    Object.assign(outline.style, { position: 'absolute', outline: '3px solid #52a7ff', pointerEvents: 'none' });
    const panel = document.createElement('div');
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-label', labels.review);
    Object.assign(panel.style, { position: 'absolute', bottom: '16px', right: '16px', padding: '12px',
      background: '#17243b', color: '#fff', font: '14px system-ui', pointerEvents: 'auto' });
    const prompt = document.createElement('p');
    prompt.setAttribute('aria-live', 'polite');
    const pick = document.createElement('button');
    const cancel = document.createElement('button');
    cancel.textContent = labels.cancel;
    panel.append(prompt, pick, cancel);
    shadow.append(shield, outline, panel);

    let step = 0;
    const selections: Partial<Recipe['selectors']> = {};
    const chosen: Element[] = [];
    const timer = setInterval(() => { if (!bound()) cleanup(); }, 2_000);
    function cleanup(result?: Recipe['selectors']) {
      clearInterval(timer);
      signal.removeEventListener('abort', abort);
      document.removeEventListener('keydown', escape, true);
      host.remove();
      resolve(result);
    }
    function abort() { cleanup(); }
    function escape(event: KeyboardEvent) {
      if (event.isTrusted && event.key === 'Escape' && !shield.hidden) {
        event.preventDefault();
        event.stopPropagation();
        update();
      }
    }
    function update() {
      const next = STEPS[step];
      shield.hidden = true;
      outline.hidden = true;
      panel.hidden = false;
      prompt.textContent = next ? labels.prompts[next] : labels.review;
      pick.textContent = next ? labels.pick : labels.confirm;
      pick.disabled = false;
      if (!next) cancel.focus();
    }
    function candidate(event: MouseEvent) {
      shield.style.pointerEvents = 'none';
      const under = document.elementFromPoint(event.clientX, event.clientY);
      shield.style.pointerEvents = 'auto';
      return under && teachSelector(under, STEPS[step]);
    }
    function draw(frame: HTMLElement, element?: Element) {
      const rect = element?.getBoundingClientRect();
      frame.hidden = !rect;
      if (rect) Object.assign(frame.style, { left: `${rect.x}px`, top: `${rect.y}px`,
        width: `${rect.width}px`, height: `${rect.height}px` });
    }
    shield.addEventListener('pointermove', (event) => {
      if (!event.isTrusted) return;
      if (!bound()) return cleanup();
      draw(outline, candidate(event)?.element);
    });
    shield.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      event.preventDefault();
      if (!bound()) return cleanup();
      const picked = candidate(event);
      if (!picked || Object.values(selections).includes(picked.selector)) return;
      if (STEPS[step] === 'assistant' && (picked.element.matches(selections.user!) || chosen[2].matches(picked.selector)
        || picked.element.contains(chosen[2]) || chosen[2].contains(picked.element))) return;
      selections[STEPS[step++]] = picked.selector;
      chosen.push(picked.element);
      update();
      if (step === STEPS.length) for (const element of chosen.filter(isVisible)) {
        const frame = outline.cloneNode() as HTMLElement;
        draw(frame, element);
        shadow.insertBefore(frame, panel);
      }
    });
    pick.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      if (!bound()) return cleanup();
      if (step === STEPS.length) return cleanup(selections as Recipe['selectors']);
      shield.hidden = false;
      panel.hidden = true;
    });
    cancel.addEventListener('click', (event) => { if (event.isTrusted) cleanup(); });
    signal.addEventListener('abort', abort, { once: true });
    document.addEventListener('keydown', escape, true);
    update();
    document.documentElement.append(host);
  });
}
