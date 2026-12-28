// The same minimum visible time as the workstation answer contract. A press
// cannot start on an older card or follow a moving button into view.
const CALM_MS = 700;

export function guardAnswers(root: HTMLElement, disabled = false) {
  const win = root.ownerDocument.defaultView!;
  const since = new Map<Element, number>();
  let press: { target: Element; start: number } | undefined;
  const observer = win.IntersectionObserver && new win.IntersectionObserver(entries => {
    for (const { target, isIntersecting, time } of entries) {
      if (isIntersecting) {
        if (!since.has(target)) since.set(target, time);
      } else since.delete(target);
    }
  });
  const observed = new Set<Element>();
  function observe() {
    for (const button of observed) {
      if (root.contains(button)) continue;
      observer?.unobserve?.(button);
      since.delete(button);
      observed.delete(button);
    }
    for (const button of root.querySelectorAll('button')) {
      if (observed.has(button)) continue;
      observer?.observe(button);
      observed.add(button);
    }
  }
  const mutations = new win.MutationObserver(observe);
  mutations.observe(root, { childList: true, subtree: true });
  observe();

  function begin(event: KeyboardEvent | PointerEvent) {
    const target = (event.target as Element).closest('button');
    press = target ? { target, start: 'repeat' in event && event.repeat ? -Infinity : event.timeStamp } : undefined;
  }
  function click(event: MouseEvent) {
    const button = (event.target as Element).closest('button');
    if (!button) return;
    // Assistive technologies can send a click without a preceding key or pointer.
    const start = press?.target === button ? press.start : event.detail ? -Infinity : event.timeStamp;
    press = undefined;
    // A controlled card locks on click, before the session sees the intent.
    // Ignore events behind a drawer before the card can enter that state.
    if (root.closest('[hidden], [inert]') || start - (since.get(button) ?? Infinity) < CALM_MS) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }
  root.addEventListener('pointerdown', begin, true);
  root.addEventListener('keydown', begin, true);
  root.addEventListener('click', click, true);
  return { update(next: boolean) {
    if (disabled && !next) {
      press = undefined;
      for (const button of since.keys()) since.set(button, win.performance.now());
    }
    disabled = next;
  }, destroy() {
    mutations.disconnect();
    observer?.disconnect();
    root.removeEventListener('pointerdown', begin, true);
    root.removeEventListener('keydown', begin, true);
    root.removeEventListener('click', click, true);
  } };
}
