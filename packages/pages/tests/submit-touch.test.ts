import assert from 'node:assert/strict';
import { test } from 'node:test';
import { submitTouch } from '../shell/svelte/src/selection/submit-touch.ts';

// closest() really matches the selector (tag, classes, :enabled,
// descendant combinators), so a selector matching nothing here fails.
class FakeElement {
  disabled = false;
  clicks = 0;
  readonly tagName: string;
  readonly classes: readonly string[];
  readonly parent: FakeElement | null;
  constructor(tagName: string, classes: readonly string[] = [], parent: FakeElement | null = null) {
    this.tagName = tagName; this.classes = classes; this.parent = parent;
  }
  matchesCompound(compound: string): boolean {
    const enabled = compound.endsWith(':enabled');
    const parts = (enabled ? compound.slice(0, -':enabled'.length) : compound).split('.');
    const tag = parts[0] ? parts[0].toLowerCase() : null;
    return (!tag || this.tagName === tag) && parts.slice(1).every((name) => this.classes.includes(name)) &&
      (!enabled || !this.disabled);
  }
  closest(selector: string): FakeElement | null {
    let current: FakeElement | null = this;
    let result: FakeElement | null = null;
    const compounds = selector.trim().split(/\s+/);
    for (let index = compounds.length - 1; index >= 0; index--) {
      let matched: FakeElement | null = null;
      for (let node: FakeElement | null = current; node; node = node.parent) {
        if (node.matchesCompound(compounds[index])) { matched = node; break; }
      }
      if (!matched) return null;
      if (index === compounds.length - 1) result = matched;
      current = matched.parent;
    }
    return result;
  }
  contains(node: unknown): boolean {
    for (let current = node as FakeElement | null; current; current = current.parent) {
      if (current === this) return true;
    }
    return false;
  }
  click() { this.clicks++; }
}

function composer(wrapperClass: string, withSendWrapper = true) {
  const root = new FakeElement('div', ['reader-review']);
  const wrapper = new FakeElement('div', [wrapperClass], root);
  const sendWrap = withSendWrapper ? new FakeElement('div', ['st-review-composer__send'], wrapper) : wrapper;
  const button = new FakeElement('button', [], sendWrap);
  return { root, button, icon: new FakeElement('svg', [], button) };
}

test('a completed tap can submit without a compatibility click, exactly once', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Element');
  Object.defineProperty(globalThis, 'Element', { value: FakeElement, configurable: true });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'Element', original);
    else Reflect.deleteProperty(globalThis, 'Element');
  });
  function harness(root: FakeElement, button: FakeElement, target: FakeElement) {
    const listeners = new Map<string, (event: object) => void>();
    let hit: FakeElement | null = button;
    const action = submitTouch({
      addEventListener(name: string, callback: (event: object) => void, options: AddEventListenerOptions) {
        listeners.set(name, callback);
        options.signal?.addEventListener('abort', () => listeners.delete(name));
      },
      contains: (element: unknown) => root.contains(element),
      ownerDocument: { elementFromPoint: () => hit },
    } as unknown as HTMLElement);
    function touch(type: string, extra: object = {}) {
      const finger = { identifier: 3, clientX: 42, clientY: 24 };
      const event = {
        isTrusted: true, target, cancelable: true, defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        timeStamp: type === 'touchstart' ? 0 : 68,
        touches: type === 'touchstart' ? [finger] : [], changedTouches: [finger], ...extra,
      };
      listeners.get(type)?.(event);
      return event.defaultPrevented;
    }
    return { touch, action, listeners, setHit: (value: FakeElement | null) => { hit = value; } };
  }
  // The reply composer (.reply, not .review-entry) must be recovered too;
  // the old fake hid exactly this case by ignoring the selector.
  const reply = composer('reply');
  const run = harness(reply.root, reply.button, reply.icon);
  run.touch('touchstart');
  assert.ok(run.touch('touchend'), 'reply tap is claimed on touchend');
  assert.ok(!run.touch('touchend'), 'a second release does not send again');
  assert.equal(reply.button.clicks, 1);
  for (const interruption of ['touchmove', 'touchcancel']) {
    run.touch('touchstart'); run.touch(interruption);
    assert.ok(!run.touch('touchend'));
  }
  for (const extra of [{ timeStamp: 500 }, { isTrusted: false }, { cancelable: false }, { touches: [{}] }, { changedTouches: [] }]) {
    run.touch('touchstart');
    assert.ok(!run.touch('touchend', extra));
  }
  run.touch('touchstart'); run.setHit(null);
  assert.ok(!run.touch('touchend'));
  run.setHit(reply.button);
  run.touch('touchstart'); reply.button.disabled = true;
  assert.ok(!run.touch('touchend'));
  assert.equal(reply.button.clicks, 1);
  run.action.destroy();
  assert.equal(run.listeners.size, 0);
  // New-thread drafts still work; a button outside the send wrapper never fires.
  for (const [wrapper, withSend, expected] of [['review-entry', true, 1], ['reply', false, 0]] as const) {
    const scene = composer(wrapper, withSend);
    const sceneRun = harness(scene.root, scene.button, scene.icon);
    sceneRun.touch('touchstart');
    assert.equal(sceneRun.touch('touchend'), expected === 1);
    assert.equal(scene.button.clicks, expected);
    sceneRun.action.destroy();
  }
});
