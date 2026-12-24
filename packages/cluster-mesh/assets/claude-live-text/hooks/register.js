// The engine records what we yield. Even inspecting a piece must come second.
export function register(on) {
  let generation = 0
  on('turn.step', async function* ($, e, next) {
    let see
    for await (const piece of next(e)) {
      yield piece
      try {
        if (e.agentId !== undefined) continue
        if (!see) {
          const id = ++generation
          see = follow($, e.index, () => generation === id)
        }
        see(piece)
      } catch {
        // A missed piece invalidates the prefix. Keep passing the original stream.
        see = () => {}
      }
    }
  })
}

const LIMIT = 65_536

function follow($, step, active) {
  let block = -1, attempt = 0, text = '', apart = false, busy = false, dirty = false
  let base, session, prompt, asked = false, stopped = false

  async function wanted() {
    const dir = await $.fs.stat(base, { resolve: true })
    if (dir.kind !== 'dir' || dir.isLink || dir.realPath !== base) return false
    // list describes entries themselves, even for a dangling link.
    const entries = await $.fs.list(base)
    const request = entries.find(entry => entry.name === session + '.want')
    const unsafe = entries.some(entry => (entry.name === session + '.live' || entry.name === session + '.part') &&
      (entry.isLink || entry.kind !== 'file'))
    if (unsafe || !request || request.kind !== 'file' || request.isLink || request.size !== 0) return false
    const age = await $.clock.now() - request.mtimeMs
    return age >= -1 && age <= 10_000 && active()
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
      if (asked) { stopped = true; text = '' }
      return
    }
    asked = true
    const raw = JSON.stringify({ v: 1, source: 'claude-code', session, prompt, step, attempt, block, text })
    if (!text || new TextEncoder().encode(raw).length > LIMIT) return
    const path = base + '/' + session
    // Conditional creation never writes an existing file or follows a link.
    const part = await $.fs.write(path + '.part', raw, { ifVersion: 0 })
    if (!part.isSet) return
    try {
      if (await wanted()) {
        await $.fs.rename(path + '.part', path + '.live')
        return
      }
      stopped = true
      text = ''
    } catch {}
    await $.fs.remove(path + '.part', { ifVersion: part.version })
  }

  async function flush() {
    busy = true
    dirty = false
    try { await put() } catch {}
    try {
      $.clock.after(200, () => {
        busy = false
        if (dirty && !stopped && active()) void flush()
      })
    } catch {}
  }

  return piece => {
    if (stopped) return
    if (piece.kind === 'engine') apart = true
    if (piece.kind !== 'text') return
    if (apart && piece.index <= block) attempt++
    if (apart || piece.index !== block) text = ''
    apart = false
    block = piece.index
    if (text.length + piece.text.length > LIMIT) { stopped = true; text = ''; return }
    text += piece.text
    if (busy) dirty = true
    else void flush()
  }
}
