// The cancel button sits outside the composer form in both Pages dialogs.
export function cycle(event: KeyboardEvent & { currentTarget: HTMLElement }) {
  if (event.key !== 'Tab') return;
  const stops = [...event.currentTarget.querySelectorAll<HTMLElement>('button:enabled,textarea:enabled,input:enabled,summary')]
    .filter(el => el.tabIndex >= 0 && el.getClientRects().length);
  const first = stops[0], last = stops.at(-1);
  if (event.target !== (event.shiftKey ? first : last)) return;
  event.preventDefault();
  (event.shiftKey ? last : first)?.focus();
}
