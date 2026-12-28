import assert from 'node:assert/strict';
import { test } from 'node:test';
import { submitTouch } from '../shell/svelte/src/selection/submit-touch.ts';

test('a completed tap can submit without a compatibility click, exactly once', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Element');
  class Target {
    disabled = false;
    closest() { return this.disabled ? null : this; }
    contains(node: unknown) { return node === this; }
    click() { clicks++; }
  }
  Object.defineProperty(globalThis,'Element',{value:Target,configurable:true});
  t.after(()=>{
    if (original) Object.defineProperty(globalThis,'Element',original);
    else Reflect.deleteProperty(globalThis,'Element');
  });
  let clicks = 0;
  const listeners = new Map<string, (event: object) => void>();
  const button = new Target();
  let hit: Target | null = button;
  const action = submitTouch({
    addEventListener(name:string, callback:(event:object)=>void, options:AddEventListenerOptions) {
      listeners.set(name,callback);
      options.signal?.addEventListener('abort',()=>listeners.delete(name));
    },
    contains: (element:unknown) => element === button,
    ownerDocument: { elementFromPoint: () => hit },
  } as unknown as HTMLElement);
  function touch(type:string, extra:object={}) {
    const finger = { identifier:3,clientX:42,clientY:24 };
    const event = {
      isTrusted:true, target:button, cancelable:true, defaultPrevented:false,
      preventDefault() { this.defaultPrevented = true; },
      timeStamp:type === 'touchstart' ? 0 : 68,
      touches:type === 'touchstart' ? [finger] : [],changedTouches:[finger],...extra,
    };
    listeners.get(type)?.(event);
    return event.defaultPrevented;
  }
  touch('touchstart');
  assert.ok(touch('touchend'));
  assert.ok(!touch('touchend'));
  assert.equal(clicks,1);
  for (const interruption of ['touchmove','touchcancel']) {
    touch('touchstart');
    touch(interruption);
    assert.ok(!touch('touchend'));
  }
  for (const extra of [{timeStamp:500},{isTrusted:false},{cancelable:false},{touches:[{}]},{changedTouches:[]}]) {
    touch('touchstart');
    assert.ok(!touch('touchend',extra));
  }
  touch('touchstart');
  hit = null;
  assert.ok(!touch('touchend'));
  hit = button;
  touch('touchstart');
  button.disabled = true;
  assert.ok(!touch('touchend'));
  assert.equal(clicks,1);
  action.destroy();
  assert.equal(listeners.size,0);
});
