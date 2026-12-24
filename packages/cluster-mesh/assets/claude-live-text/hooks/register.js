// The engine records what we yield. Even inspecting a piece must come second.
export function register(on) {
  let current
  on('turn.step', async function* ($, e, next) {
    let observer
    try {
      for await (const piece of next(e)) {
        yield piece
        try {
          if (observer === null || e.agentId !== undefined) continue
          if (!observer) {
            current?.stop()
            current = observer = follow($, e.index, next.signal)
          }
          observer.see(piece)
        } catch {
          // A missed piece invalidates the prefix. Keep passing the original stream.
          observer?.stop()
          if (current === observer) current = undefined
          observer = null
        }
      }
    } finally {
      observer?.stop()
      if (current === observer) current = undefined
    }
  })
}

const LIMIT = 65_536

function follow($, step, signal) {
  let block = -1, attempt = 0, text = '', apart = false, busy = false, dirty = false
  let base, session, prompt, timer, asked = false, stopped = false

  function stop() {
    stopped = true
    busy = dirty = false
    text = ''
    try { timer?.cancel() } catch {}
    timer = undefined
    try { signal?.removeEventListener('abort', stop) } catch {}
  }
  if (signal?.aborted) stop()
  else signal?.addEventListener('abort', stop, { once: true })

  async function wanted() {
    if (stopped) return false
    const dir = await $.fs.stat(base, { resolve: true })
    if (dir.kind !== 'dir' || dir.isLink || dir.realPath !== base) return false
    // list describes entries themselves, even for a dangling link.
    const entries = await $.fs.list(base)
    const request = entries.find(entry => entry.name === session + '.want')
    const unsafe = entries.some(entry => (entry.name === session + '.live' || entry.name === session + '.part') &&
      (entry.isLink || entry.kind !== 'file'))
    if (unsafe || !request || request.kind !== 'file' || request.isLink || request.size !== 0) return false
    const age = await $.clock.now() - request.mtimeMs
    return age >= -1 && age <= 10_000 && !stopped
  }

  async function put() {
    if (!base) {
      const root = await $.env.get('XDG_CONFIG_HOME') || (await $.env.get('HOME')) + '/.config'
      session = await $.session.id()
      prompt = (await $.session.info()).promptId
      if (!root.startsWith('/') || typeof session !== 'string' || !/^[a-z0-9][a-z0-9-]{7,63}$/i.test(session) ||
          typeof prompt !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(prompt)) return
      base = root.replace(/\/+$/, '') + '/sentropic/live-text'
    }
    if (!await wanted()) {
      if (asked) stop()
      return
    }
    asked = true
    const raw = JSON.stringify({ v: 1, source: 'claude-code', session, prompt, step, attempt, block, text })
    if (!text || new TextEncoder().encode(raw).length > LIMIT) return
    const path = base + '/' + session
    // Conditional creation never writes an existing file or follows a link.
    let temp = path + '.part'
    let part = await $.fs.write(temp, raw, { ifVersion: 0 })
    if (!part.isSet && await wanted() && !stopped) {
      // A failed flush can leave a part, indistinguishable from a busy writer's.
      temp = path + '.' + crypto.randomUUID() + '.part'
      part = await $.fs.write(temp, raw, { ifVersion: 0 })
    }
    if (!part.isSet) return
    try {
      if (await wanted() && !stopped) {
        await $.fs.rename(temp, path + '.live')
        temp = path + '.live'
        // Withdrawal can remove the old live file during the rename.
        if (await wanted() && !stopped) return
      }
      stop()
    } catch {}
    await $.fs.remove(temp, { ifVersion: part.version })
  }

  async function flush() {
    busy = true
    dirty = false
    try { await put() } catch {}
    if (stopped) return
    function ready() {
      timer = undefined
      busy = false
      if (dirty && !stopped) void flush()
    }
    // Retry a failed timer once at the same cadence. If timers stay
    // unavailable, let the next piece try again.
    for (let i = 0; i < 2; i++) {
      try {
        timer = $.clock.after(200, ready)
        return
      } catch {}
    }
    busy = dirty = false
  }

  function see(piece) {
    if (stopped) return
    if (piece.kind === 'engine') apart = true
    if (piece.kind !== 'text') return
    if (apart && piece.index <= block) attempt++
    if (apart || piece.index !== block) text = ''
    apart = false
    block = piece.index
    if (text.length + piece.text.length > LIMIT) return stop()
    text += piece.text
    if (busy) dirty = true
    else void flush()
  }
  return { see, stop }
}
