// SPDX-License-Identifier: Apache-2.0

import { send } from '../common/send.mjs';

async function tui(api) {
  let pending = false;
  let closed = false;
  const publish = async () => {
    if (closed || pending) return;
    pending = true;
    try {
      const route = api.route.current;
      const id = route.name === 'session' ? route.params.sessionID : undefined;
      const session = id && api.state.session.get(id);
      const witness = session && session.id === id && !session.parentID
        ? { session: id, directory: session.directory }
        : { session: null };
      await send('opencode', witness);
    } catch {
      await send('opencode', { session: null });
    } finally {
      pending = false;
    }
  };
  const timer = setInterval(() => { void publish(); }, 250);
  timer.unref?.();
  api.lifecycle.onDispose(() => {
    closed = true;
    clearInterval(timer);
    void send('opencode', { session: null });
  });
  void publish();
}

export default { id: 'sentropic-remote-capture', tui };
