// The reply-layout composer uses an icon button activated by click.
// Some touch sequences deliver a complete tap without the compatibility
// click. Handle a stationary, single-finger tap at release exactly once.
// Keyboard, assistive technology and mouse continue to use native click.
export function submitTouch(node: HTMLElement) {
  const controller = new AbortController();
  const { signal } = controller;
  let press: { button:HTMLButtonElement; start:Touch; time:number } | undefined;
  const cancel = () => { press = undefined; };
  node.addEventListener('touchstart',event=>{
    cancel();
    if (!event.isTrusted || event.touches.length !== 1 || !(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>('.review-entry .st-review-composer__send button:enabled');
    if (button) press = {button,start:event.touches[0],time:event.timeStamp};
  },{passive:true,signal});
  node.addEventListener('touchcancel',cancel,{signal});
  node.addEventListener('touchmove',cancel,{passive:true,signal});
  node.addEventListener('touchend',event=>{
    const current = press;
    cancel();
    if (!current || !event.isTrusted || event.defaultPrevented || !event.cancelable ||
        event.touches.length || event.changedTouches.length !== 1) return;
    const {button,start,time} = current;
    const end = event.changedTouches[0];
    if (end.identifier !== start.identifier || event.timeStamp-time >= 500 || button.disabled ||
        !node.contains(button) || !button.contains(node.ownerDocument.elementFromPoint(end.clientX,end.clientY))) return;
    event.preventDefault();
    if (event.defaultPrevented) button.click();
  },{passive:false,signal});
  return { destroy:()=>controller.abort() };
}
