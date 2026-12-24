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
      if (observer?.finishPending()) observer = undefined // let the last publication finish
    } finally {
      observer?.stop()
      if (current === observer) current = undefined
    }
  })

  let wait, pending = []
  function reset() {
    const old = wait
    wait = undefined
    pending = []
    if (!old) return
    try { old.timer?.cancel() } catch {}
    void old.file.clear().catch(() => {})
  }

  // Claude checks literal names and inline handlers before loading the module.
  // Return the original dispatch before touching the event or the host.
  on('classic.PermissionRequest', ($, e, next) => {
    const result = next(e)
    void Promise.resolve().then(() => {
      // The request can arrive on either side of the state change.
      // Two entries prove ambiguity for the rest of this wait.
      const requests = wait?.requests ?? pending
      if (requests.length >= 2) return
      const agent = e.agent_id ?? null
      const ask = { prompt: e.prompt_id, agent, tool: e.tool_name, input: agent === null ? e.tool_input : {} }
      requests.push({ session: e.session_id, ask, at: time($) })
      if (wait) refresh(wait)
    }).catch(reset)
    return result
  })
  on('session.state', ($, e, next) => {
    const result = next(e)
    void Promise.resolve().then(() => {
      if (e.status !== 'waiting' || !['permission prompt', 'input needed'].includes(e.waitingFor)) return reset()
      if (wait) return
      wait = {
        file: publication($, '.ask'), since: time($), requests: pending,
        now: () => time($), later: run => schedule($, 1000, run),
      }
      pending = []
      refresh(wait)
    }).catch(reset)
    return result
  })

  function refresh(item) {
    if (item.busy) { item.dirty = true; return }
    try { item.timer?.cancel() } catch {}
    item.busy = true
    void publish(item).catch(() => {}).then(() => {
      item.busy = false
      if (wait !== item) return
      if (item.dirty) { item.dirty = false; return refresh(item) }
      item.timer = item.later(() => { if (wait === item) refresh(item) })
    })
  }

  async function publish(item) {
    const since = await item.since
    if (!since || !item.requests.length) return
    const requests = item.requests.slice()
    const active = () => wait === item && requests.length === item.requests.length
    if (requests.length > 1) await item.file.clear()
    // Only our file waits for the sentence. The terminal already has the event.
    await current?.finalWrite()
    const first = await requests[0].at
    if (!first || first < since - 1000 || !active()) return
    const at = await item.now()
    if (!at || !active()) return
    const wrote = await item.file.put(session => {
      if (requests.some(r => r.session !== session)) return
      return { since, at, asks: requests.map(r => r.ask) }
    }, active)
    if (!wrote) await item.file.clear()
  }
}

const LIMIT = 65_536

async function time($) {
  try { return await $.clock.now() } catch { return null }
}

function schedule($, ms, run) {
  // A transient timer failure must not stop a long wait or a growing answer.
  for (let i = 0; i < 2; i++) {
    try { return $.clock.after(ms, run) } catch {}
  }
}

// Both publications belong to the same lease and use the same exclusive parts.
function publication($, suffix, displaced) {
  let base, session, version

  async function wanted(expected) {
    const dir = await $.fs.stat(base, { resolve: true })
    if (dir.kind !== 'dir' || dir.isLink || dir.realPath !== base) return false
    // list describes entries themselves, even for a dangling link.
    const entries = await $.fs.list(base)
    const request = entries.find(entry => entry.name === session + '.want')
    const unsafe = entries.some(entry => (entry.name === session + suffix || entry.name === session + '.part') &&
      (entry.isLink || entry.kind !== 'file'))
    if (unsafe || !request || request.kind !== 'file' || request.isLink) return false
    // Empty requests cover text only. Check the explicit opt-in again
    // before every rename, including a retry through a different part.
    if (request.size === 0) {
      if (suffix === '.ask') return false
    } else if (request.size !== 1 || await $.fs.read(base + '/' + request.name) !== '?') return false
    const age = await $.clock.now() - request.mtimeMs
    if (!(age >= -1 && age <= 10_000)) return false
    if (!displaced || !entries.some(entry => entry.name === session + suffix)) return { version: 0 }
    const target = await $.fs.stat(base + '/' + session + suffix)
    if (target.kind !== 'file' || target.isLink || !Number.isInteger(target.version) || target.version <= 0) return false
    // Another writer published during our flush. Retire this observer so a
    // pending piece cannot overwrite the successor on the next timer either.
    if (expected !== undefined && expected !== target.version) {
      displaced()
      return false
    }
    return target
  }

  async function clear() {
    if (version === undefined) return
    await $.fs.remove(base + '/' + session + suffix, { ifVersion: version })
    version = undefined
  }

  async function put(value, active, unchanged = false) {
    if (!base) {
      const root = await $.env.get('XDG_CONFIG_HOME') || (await $.env.get('HOME')) + '/.config'
      session = await $.session.id()
      if (!root.startsWith('/') || typeof session !== 'string' || !/^[a-z0-9][a-z0-9-]{7,63}$/i.test(session)) return
      base = root.replace(/\/+$/, '') + '/sentropic/live-text'
    }
    // Compare a destination only within this flush, before replacing it.
    const request = await wanted()
    if (!request || !active()) return false
    if (unchanged && request.version) return true
    const fields = value(session)
    if (!fields) return
    const raw = JSON.stringify({ v: 1, source: 'claude-code', session, ...fields })
    if (new TextEncoder().encode(raw).length > LIMIT) return
    const path = base + '/' + session
    // Conditional creation never writes an existing file or follows a link.
    let temp = path + '.part'
    let part = await $.fs.write(temp, raw, { ifVersion: 0 })
    if (!part.isSet && await wanted(request.version) && active()) {
      // A failed flush can leave a part, indistinguishable from a busy writer's.
      temp = path + '.' + crypto.randomUUID() + '.part'
      part = await $.fs.write(temp, raw, { ifVersion: 0 })
    }
    if (!part.isSet || !Number.isInteger(part.version) || part.version <= 0) return
    let renamed = false
    try {
      // Detach may have removed the part and a new writer reused its name.
      const current = await $.fs.stat(temp)
      if (current.kind === 'file' && !current.isLink && current.version === part.version &&
          await wanted(request.version) && active()) {
        await $.fs.rename(temp, path + suffix)
        renamed = true
        version = undefined
        const keep = await wanted().catch(() => false)
        if (suffix === '.live' && keep && active()) return true
        // Only withdrawals and .ask need a removal token. A rename changes
        // the version, and another writer may already have replaced the file.
        const target = await $.fs.stat(path + suffix)
        if (target.kind !== 'file' || target.isLink || !Number.isInteger(target.version) || target.version <= 0 ||
            target.size !== current.size || await $.fs.read(path + suffix) !== raw) return false
        version = target.version
        if (keep && active()) return true
      }
    } catch {}
    if (renamed) await clear()
    else await $.fs.remove(temp, { ifVersion: part.version })
    return false
  }
  return { put, clear }
}

function follow($, step, signal) {
  let block = -1, attempt = 0, text = '', apart = false, busy = false, dirty = false
  let prompt, timer, writing, stopped = false, end = false, finishing = false
  const live = publication($, '.live', stop)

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

  function flush(unchanged = false) {
    writing = writeText(unchanged)
    return writing
  }

  async function writeText(unchanged) {
    busy = true
    dirty = false
    let published
    try {
      prompt ??= (await $.session.info()).promptId
      if (typeof prompt !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(prompt)) return stop()
      published = await live.put(() => ({ prompt, step, attempt, block, text, ...(end && { end }) }),
        () => !stopped, unchanged)
    } catch {}
    if (stopped) return
    function ready() {
      timer = undefined
      busy = false
      // Detach removes the request and the published prefix. Check again even
      // between pieces, without rewriting an unchanged file on every tick.
      if (!stopped) return flush(published && !dirty)
    }
    if (end) {
      if (dirty) return ready()
      busy = false
      if (finishing) stop()
      return
    }
    timer = schedule($, 200, ready)
    if (!timer) busy = dirty = false
  }

  function see(piece) {
    if (stopped) return
    if (piece.kind === 'engine') apart = true
    if (text && !end && (piece.kind === 'tool' || (piece.kind === 'stop' && piece.stopReason))) {
      end = true
      if (busy && !timer) dirty = true
      else {
        try { timer?.cancel() } catch {}
        timer = undefined
        void flush()
      }
      return
    }
    if (piece.kind !== 'text') return
    end = false
    if (apart && piece.index <= block) attempt++
    if (apart || piece.index !== block) text = ''
    apart = false
    block = piece.index
    if (text.length + piece.text.length > LIMIT) return stop()
    text += piece.text
    if (busy) dirty = true
    else void flush()
  }
  function finishPending() {
    finishing = end && busy && !stopped
    return finishing
  }
  return { see, stop, finishPending, finalWrite: () => end && busy ? writing : undefined }
}
