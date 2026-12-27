const SEND_ANSWERS = true
const answerable = ['Bash', 'Edit', 'Write', 'WebFetch', 'AskUserQuestion']

// The engine records what we yield. Even inspecting a piece must come second.
export function register(on) {
  let current
  let submitted
  let workspace
  const pane = { chain: Promise.resolve(), facts: {} }
  on('session.start', ($, e, next) => {
    const result = next(e)
    submitted = undefined
    updatePane($, pane, 'start', e)
    workspace = undefined
    if (SEND_ANSWERS) void Promise.resolve().then(() => {
      reset()
      if (e.isInteractive && e.surface === 'terminal') workspace = e.cwd
    }).catch(() => {})
    return result
  })
  on('classic.Stop', ($, e, next) => {
    const result = next(e)
    updatePane($, pane, 'stop', e)
    return result
  })
  on('classic.Interrupt', ($, e, next) => {
    const result = next(e)
    updatePane($, pane, 'interrupt', e)
    return result
  })
  on('classic.StopFailure', ($, e, next) => {
    const result = next(e)
    updatePane($, pane, 'failure', e)
    return result
  })
  on('classic.UserPromptSubmit', ($, e, next) => {
    const result = next(e)
    // turn.step has an index and agentId, but no classic hook envelope.
    // Freeze the main prompt evidence before an asynchronous step can flush.
    submitted = Promise.resolve().then(() => e.agent_id == null ? {
      session: e.session_id, path: e.transcript_path, prompt: e.prompt_id,
    } : undefined).catch(() => undefined)
    if (pane.active || pane.path) updatePane($, pane, 'prompt', e)
    return result
  })
  on('classic.PostCompact', ($, e, next) => {
    const result = next(e)
    updatePane($, pane, 'compact', e)
    return result
  })
  on('session.measure', ($, e, next) => {
    const result = next(e)
    updatePane($, pane, 'measure', e)
    return result
  })
  on('session.end', async ($, e, next) => {
    const result = next(e)
    submitted = undefined
    workspace = undefined
    if (SEND_ANSWERS) await Promise.resolve().then(reset)
    await updatePane($, pane, 'end', e)
    return result
  })
  on('turn.step', async function* ($, e, next) {
    const origin = submitted
    let observer, finished
    try {
      for await (const piece of next(e)) {
        yield piece
        try {
          if (pane.active && e.agentId === undefined && ['text', 'thinking', 'tool'].includes(piece.kind)) {
            updatePane($, pane, 'piece')
          }
          if (observer === null || e.agentId !== undefined) continue
          if (!observer) {
            reset()
            current?.stop()
            current = observer = follow($, e.index, next.signal, origin)
          }
          await observer.see(piece)
        } catch {
          // A missed piece invalidates the prefix. Keep passing the original stream.
          observer?.stop()
          if (current === observer) current = undefined
          observer = null
        }
      }
      // Claude records the sentence only after the answer. Keep this step
      // available to the wait even if its final write has already settled.
      finished = observer?.done()
    } finally {
      if (!observer && current) {
        // Even an empty or interrupted main step supersedes its predecessor.
        try { if (e.agentId === undefined) reset() } catch {}
      } else if (!finished) {
        observer?.stop()
        if (current === observer) current = undefined
      }
    }
  })

  let wait, pending = [], epoch = 0
  function discard(requests) {
    const file = requests[0]?.file
    for (const request of requests.splice(0)) request.remote?.cancel()
    void file?.clear().catch(() => {})
  }

  function reset() {
    const old = wait
    epoch++
    discard(old?.requests ?? pending)
    wait = undefined
    pending = []
    if (current?.done()) {
      current.stop()
      current = undefined
    }
    if (!old) return
    try { old.timer?.cancel() } catch {}
  }

  // Claude checks literal names and inline handlers before loading the module.
  // Dispatch first. Only a terminal request with no earlier decision can wait.
  on('classic.PermissionRequest', ($, e, next) => {
    const result = next(e)
    const terminal = SEND_ANSWERS && workspace
    let dispatched
    const observed = Promise.resolve().then(async () => {
      dispatched = epoch
      const at = time($)
      const file = publication($, '.ask', () => {
        const requests = wait?.requests ?? pending
        if (requests[0]?.file === file) discard(requests)
      })
      const grant = await file.admit()
      if (dispatched !== epoch) return
      // The request can arrive on either side of the state change.
      // Two entries prove ambiguity for the rest of this wait.
      const requests = wait?.requests ?? pending
      if (!grant) return discard(requests)
      if (requests.length && requests[0].grant !== grant) discard(requests)
      if (requests.length >= 2) return
      const agent = e.agent_id ?? null
      // Read the original hook input only inside a granted offer or publication.
      const ask = { prompt: e.prompt_id, agent, tool: e.tool_name,
        get input() { return agent === null ? e.tool_input : {} } }
      const entry = { session: e.session_id, ask, at, file, grant,
        proof: producer($, { session: e.session_id, path: e.transcript_path }) }
      if (requests.length) requests[0].remote?.cancel()
      else if (terminal && agent === null && !e.mcp_server && answerable.includes(ask.tool)) {
        entry.remote = response($, entry, terminal, result, next.signal)
      }
      requests.push(entry)
      if (wait) refresh(wait)
      return entry
    }).catch(() => { if (dispatched === epoch) reset() })
    return terminal ? observed.then(entry => entry?.remote?.result ?? result).catch(() => result) : result
  })
  on('session.state', ($, e, next) => {
    const result = next(e)
    void Promise.resolve().then(() => {
      if (e.status !== 'waiting' || !['permission prompt', 'input needed'].includes(e.waitingFor)) return reset()
      if (wait) return
      wait = {
        since: time($), requests: pending,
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
    const { file } = requests[0]
    const active = () => wait === item && requests[0] === item.requests[0] && requests.length === item.requests.length
    if (!await file.admit() || !active()) return
    if (requests.length > 1) await file.clear()
    const first = await requests[0].at
    if (!first || first < since - 1000 || !active()) return
    // Only our file waits for the sentence. The terminal already has the event.
    if (requests.length === 1 && requests[0].ask.agent === null) {
      const sentence = current
      if (await sentence?.again(requests[0], active) === false) {
        // The replay checks the text lease again, even for a text-only
        // reader. The notice below still requires its own explicit request.
        if (!active()) return file.clear()
        await sentence.again(requests[0], active)
      }
    }
    const proofs = await Promise.all(requests.map(r => r.proof))
    const proof = proofs[0]
    if (!proof || proofs.some(p => !p || p.pid !== proof.pid || p.procStart !== proof.procStart ||
        p.transcriptPath !== proof.transcriptPath || p.fileKey !== proof.fileKey)) {
      for (const request of requests) request.remote?.cancel()
      return file.clear()
    }
    const remote = requests.length === 1 && requests[0].remote
    const path = remote && await file.answerPath(requests[0].session)
    // A later reader may still see the notice. Never hold an unshared prompt for it.
    if (remote && !path) remote.cancel()
    const id = path && await remote.offer(path)
    const at = await item.now()
    if (!at || !active()) return
    const wrote = await file.put(session => {
      if (requests.some(r => r.session !== session)) return
      return { ...proof, since, at, asks: requests.map(r => id ? { id, ...r.ask } : r.ask) }
    }, active)
    if (!wrote) await file.clear()
    else if (id && active()) remote.listen(path, active, file)
  }
}

const LIMIT = 65_536

// The mod's fs.stat version changes on append and cannot identify an inode.
// Use the same Linux process ticks and bigint stat as the reader, once per
// step or request. The probe takes arguments, never opens transcript content
// and runs with a fixed system PATH and no inherited Node options.
async function producer($, origin) {
  try {
    const { session, path } = await origin
    if (typeof path !== 'string' || !path.startsWith('/') || path.length > 4096 ||
        !path.endsWith('/' + session + '.jsonl') || session !== await $.session.id()) return
    const pid = Number((await $.process.hookEnv()).CLAUDE_PID)
    if (!Number.isSafeInteger(pid) || pid < 2) return
    const probe = `
      const fs = require('node:fs')
      const [, pid, path] = process.argv
      const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8')
      const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
      const file = fs.lstatSync(path, { bigint: true })
      if (file.isFile() && file.nlink === 1n && file.uid === BigInt(process.getuid()) && fs.realpathSync(path) === path)
        console.log([start, file.dev, file.ino, file.birthtimeNs].join(':'))
    `
    const result = await $.process.run(['/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin',
      'node', '--input-type=commonjs', '-e', probe, '--', String(pid), path],
      { sandbox: true, timeoutMs: 500 })
    if (result.exitCode !== 0 || result.stderr) return
    const match = /^(\d+):(\d+:\d+:\d+)$/.exec(result.stdout.trim())
    if (match) return { pid, procStart: match[1], transcriptPath: path, fileKey: match[2] }
  } catch { /* Keep the native stream and permission path available. */ }
}

// Only a positive reply from inside an enabled sandbox proves the directory
// is closed. A failed process can also exit nonzero, so do not infer from that.
async function privateForSession($, workspace, base, prompt) {
  const info = await $.session.info()
  if (info.promptId !== prompt || info.state?.status !== 'waiting' ||
      !['permission prompt', 'input needed'].includes(info.state.waitingFor) ||
      !(await $.session.surfaces()).includes('terminal')) return false
  const { value } = await $.state.get({ plugin: 'engine', key: 'rules' })
  if (!Array.isArray(value?.directories)) return false
  const folder = await $.fs.stat(base, { resolve: true })
  if (folder.kind !== 'dir' || folder.isLink || folder.realPath !== base) return false
  for (const path of [workspace, await $.session.cwd(), ...value.directories.map(d => d.path)]) {
    if (!path?.startsWith('/')) return false
    const dir = await $.fs.stat(path, { resolve: true })
    if (dir.kind !== 'dir' || !dir.realPath?.startsWith('/') || dir.realPath === '/' ||
        folder.realPath === dir.realPath || folder.realPath.startsWith(dir.realPath + '/')) return false
  }
  const sandbox = await $.settings.read({ key: 'sandbox' })
  if (sandbox === undefined || sandbox?.enabled === false) return true
  if (sandbox?.enabled !== true) return false
  const check = 'test -d "$1" && if test -w "$1"; then echo yes; else echo no; fi'
  const probe = await $.process.run(['/bin/sh', '-c', check, 'check', base], { sandbox: true, timeoutMs: 500 })
  return probe.exitCode === 0 && !probe.stderr && probe.stdout.trim() === 'no'
}

function decisionFor(ask, file, id, digest) {
  if (file.v !== 1 || file.id !== id || file.digest !== digest ||
      Object.keys(file).some(k => !['v', 'id', 'digest', 'decision', 'answers'].includes(k))) return
  if (file.decision === 'deny' && !('answers' in file)) return { behavior: 'deny', interrupt: true }
  if (file.decision !== 'allow') return
  if (ask.tool !== 'AskUserQuestion') return 'answers' in file ? undefined : { behavior: 'allow' }
  const questions = ask.input.questions
  if (!Array.isArray(questions) || questions.length !== 1 || questions[0].multiSelect !== false ||
      !Array.isArray(file.answers) || file.answers.length !== 1) return
  const { question, options } = questions[0]
  const answer = file.answers[0]
  if (Object.keys(answer).length !== 1 || !Array.isArray(answer.options) || answer.options.length !== 1) return
  const index = answer.options[0]
  if (!Number.isSafeInteger(index) || index < 0 || index >= options.length || index >= 64) return
  return { behavior: 'allow', updatedInput: { ...ask.input, answers: { [question]: options[index].label } } }
}

// One closure per dispatch, even for identical consecutive inputs.
function response($, entry, workspace, prior, signal) {
  const { ask, session } = entry
  let finish, timer, id, digest, stopped = false, listening = false
  const done = new Promise(resolve => { finish = resolve })
  const cancel = decision => {
    if (stopped) return
    stopped = true
    finish(decision ? { decision } : {})
    try { timer?.cancel() } catch {}
    signal?.removeEventListener('abort', abort)
  }
  const abort = () => cancel()
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  const ready = prior.then(r => r && !Object.keys(r).length).catch(() => false)
  const result = ready.then(ok => ok ? done : prior)
  async function offer(path) {
    if (stopped || signal?.aborted || !await ready) return
    try {
      if (!id) {
        if (!await privateForSession($, workspace, path.slice(0, -session.length - 1), ask.prompt)) return cancel()
        const bytes = new TextEncoder().encode(JSON.stringify(ask.input))
        const hash = await crypto.subtle.digest('SHA-256', bytes)
        digest = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
        id = crypto.randomUUID()
      }
      if (!stopped) return id
    } catch { cancel() }
  }
  function listen(path, active, file) {
    if (listening || stopped) return
    listening = true
    const name = path + '.' + id
    async function poll() {
      if (stopped || !active()) return cancel()
      try {
        const info = await $.fs.stat(name + '.answer')
        if (info.kind !== 'file' || info.isLink || info.size > 8192 ||
            !Number.isInteger(info.version) || info.version <= 0) return cancel()
        const raw = await $.fs.read(name + '.answer')
        const decision = decisionFor(ask, JSON.parse(raw), id, digest)
        if (!decision || !await privateForSession($, workspace, path.slice(0, -session.length - 1), ask.prompt) ||
            await file.answerPath(session) !== path) return cancel()
        // A take-back and a new send can cross the sandbox probe. A stopped
        // workstation might also leave a file past its two-second deadline.
        const age = await $.clock.now() - info.mtimeMs
        if (!(age >= -1 && age < 2000)) return cancel()
        const current = await $.fs.stat(name + '.answer')
        if (current.version !== info.version || current.isLink || !active() || stopped) return cancel()
        await $.fs.rename(name + '.answer', name + '.taken')
        return cancel(decision)
      } catch { /* Missing, or the workstation took it back. */ }
      if (!stopped && !(timer = schedule($, 100, poll))) cancel()
    }
    void poll()
  }
  return { result, offer, listen, cancel }
}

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
  let base, session, version, grant, retired = false

  async function marker() {
    if (!base) {
      const root = await $.env.get('XDG_CONFIG_HOME') || (await $.env.get('HOME')) + '/.config'
      session = await $.session.id()
      if (!root.startsWith('/') || typeof session !== 'string' || !/^[a-z0-9][a-z0-9-]{7,63}$/i.test(session)) return
      base = root.replace(/\/+$/, '') + '/sentropic/live-text'
    }
    const dir = await $.fs.stat(base, { resolve: true })
    if (dir.kind !== 'dir' || dir.isLink || dir.realPath !== base) return false
    // list describes entries themselves, even for a dangling link.
    const entries = await $.fs.list(base)
    const request = entries.find(entry => entry.name === session + '.want')
    if (!request || request.kind !== 'file' || request.isLink) return false
    if (request.size !== 64 && request.size !== 65) return false
    const raw = await $.fs.read(base + '/' + request.name)
    if (raw.length !== request.size || !/^[a-f0-9]{64}\??$/.test(raw)) return false
    const age = await $.clock.now() - request.mtimeMs
    if (!(age >= -1 && age <= 10_000)) return false
    return { digest: raw.slice(0, 64), notices: raw.endsWith('?'), entries }
  }

  function matches(request) {
    if (!retired && request && request.digest !== grant) {
      retired = true
      displaced()
    }
    return !retired
  }

  async function admit() {
    const request = await marker().catch(() => false)
    // An absent marker can be a reconnect. Only a positive lookup can bind
    // the first piece or request, and a different digest retires that work.
    if (request) grant ??= request.digest
    if (matches(request)) return grant
  }

  async function wanted(expected, forAnswer = false) {
    if (!grant || retired) return false
    const request = await marker()
    if (!matches(request) || !request || (suffix === '.ask' && !request.notices)) return false
    const { entries } = request
    if (forAnswer && entries.some(entry => entry.name === 'answers.off')) return false
    const unsafe = entries.some(entry => (entry.name === session + suffix || entry.name === session + '.part') &&
      (entry.isLink || entry.kind !== 'file'))
    if (unsafe) return false
    if (suffix !== '.live' || !entries.some(entry => entry.name === session + suffix)) return { version: 0 }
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
    // Compare a destination only within this flush, before replacing it.
    const request = await wanted()
    if (!request || !active()) return false
    if (unchanged && request.version) return true
    const fields = await value(session)
    if (!fields || !active()) return
    const raw = JSON.stringify({ v: 1, source: 'claude-code', session, grant, ...fields })
    if (new TextEncoder().encode(raw).length > LIMIT) return false
    const path = base + '/' + session
    // Conditional creation never writes an existing file or follows a link.
    let temp = path + '.part'
    let part = await $.fs.write(temp, raw, { ifVersion: 0 })
    if (!part.isSet && await wanted(request.version) && active()) {
      // A failed flush can leave a part, indistinguishable from a busy writer's.
      temp = path + '.' + crypto.randomUUID() + '.part'
      part = await $.fs.write(temp, raw, { ifVersion: 0 })
    }
    if (!part.isSet || !Number.isInteger(part.version) || part.version <= 0) return false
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
        if (suffix === '.live' && !fields.end && keep && active()) return true
        // Keep a removal token for a finished sentence too. A rename changes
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
  async function answerPath(expected) {
    try {
      if (await wanted(undefined, true) && session === expected) return base + '/' + session
    } catch { /* Without a verified reader only the terminal can answer. */ }
  }
  return { admit, put, clear, answerPath }
}

function follow($, step, signal, origin) {
  // Keep bounded references to the immutable engine pieces for a late reader.
  // Only inspect their text inside a grant-pinned publication.
  const pieces = []
  let proof, grant
  let block = -1, attempt = 0, text = '', apart = false, busy = false, dirty = false
  let prompt, timer, writing, stopped = false, end = false
  const live = publication($, '.live', stop)

  function stop() {
    stopped = true
    busy = dirty = false
    text = ''
    pieces.length = 0
    void live.clear().catch(() => {})
    try { timer?.cancel() } catch {}
    timer = undefined
    try { signal?.removeEventListener('abort', stop) } catch {}
  }
  if (signal?.aborted) stop()
  else signal?.addEventListener('abort', stop, { once: true })

  function flush(unchanged = false, replay) {
    writing = writeText(unchanged, replay)
    return writing
  }

  async function writeText(unchanged, replay) {
    busy = true
    dirty = false
    let published
    try {
      prompt ??= (await $.session.info()).promptId
      if (typeof prompt !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(prompt)) return stop()
      const evidence = await proof
      const submitted = await origin
      published = await live.put(session => {
        if (!evidence || submitted.session !== session || (submitted.prompt && submitted.prompt !== prompt)) return
        if (replay && (replay.session !== session || replay.prompt !== prompt)) return
        try {
          for (const piece of pieces) {
            const part = piece.text
            if (typeof part !== 'string' || text.length + part.length > LIMIT) return stop()
            text += part
          }
          pieces.length = 0
        } catch { return stop() }
        return { ...evidence, prompt, step, attempt, block, text, ...(end && { end }) }
      }, () => !stopped && (!replay || (end && replay.active())), unchanged)
      if (replay && published === false) await live.clear()
    } catch { published = false }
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
      return published
    }
    timer = schedule($, 200, ready)
    if (!timer) busy = dirty = false
  }

  async function see(piece) {
    if (stopped) return
    if (piece.kind === 'engine') apart = true
    if ((text || pieces.length) && !end && (piece.kind === 'tool' || (piece.kind === 'stop' && piece.stopReason))) {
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
    if (!grant) {
      grant = await live.admit()
      if (!grant || stopped) return stop()
    }
    // A poll may have missed every sample of the preceding text block.
    // Its continuation is safe to screen only in the joined transcript.
    if (!apart && !end && (text || pieces.length) && piece.index !== block) return stop()
    end = false
    if (apart && piece.index <= block) attempt++
    if (apart || piece.index !== block) {
      text = ''
      pieces.length = 0
    }
    apart = false
    block = piece.index
    proof ??= producer($, origin)
    if (pieces.length >= 4096) return stop()
    pieces.push(piece)
    if (busy) dirty = true
    else void flush()
  }
  const done = () => end && !stopped
  async function again(request, active) {
    if (!done() || request.grant !== grant) return
    // An existing file can still be an earlier prefix if the final rename
    // failed. Only a successful final write permits the unchanged fast path.
    const published = await writing
    if (done() && active()) return flush(published, { session: request.session, prompt: request.ask.prompt, active })
  }
  return { see, stop, done, again }
}

// Serialize the tiny snapshots independently of turn delivery. No live-text lease needed.
function updatePane($, pane, kind, event) {
  if (kind === 'piece' && pane.queued) return
  if (kind === 'piece') pane.queued = true
  pane.chain = pane.chain.then(async () => {
    if (kind === 'piece') pane.queued = false
    if (event?.agent_id != null) return
    if (kind === 'end') {
      pane.active = event.reason === 'clear'
      const { path, version, facts } = pane
      pane.path = pane.version = undefined
      pane.facts = {}
      pane.crons = undefined
      if (version && event.sessionId === facts.id) await $.fs.remove(path + '.json', { ifVersion: version })
      return
    }
    pane.active = true
    const f = pane.facts
    const now = await $.clock.now()
    if (kind === 'piece' && now >= f.piece && now - f.piece < 60000) return
    if (!pane.path) {
      const root = await $.env.get('XDG_CONFIG_HOME') || (await $.env.get('HOME')) + '/.config'
      const id = await $.session.id()
      const pid = Number((await $.process.hookEnv()).CLAUDE_PID)
      if (!root.startsWith('/') || root.split('/').includes('..') || !/^[a-z0-9][a-z0-9-]{7,63}$/i.test(id) ||
          !Number.isSafeInteger(pid) || pid < 2) return
      f.id = id
      f.pid = pid
      pane.path = root.replace(/\/+$/, '') + '/sentropic/pane/' + id
    }
    if (event?.session_id && event.session_id !== f.id) return
    if (kind === 'measure') {
      if (!f.stop) return
      // The status line uses the compaction window, not the model capacity.
      let percent
      try { percent = (await $.session.usage({ breakdown: 'summary' })).context.breakdown.percentage } catch {}
      f.context = Number.isInteger(percent) && percent >= 0 && percent <= 100 ? percent : undefined
      f.quota = []
      for (const { kind, percentUsed, resetsAt } of event.rateLimits ?? []) {
        const reset = typeof resetsAt === 'string' ? Date.parse(resetsAt) : 0
        if (['five_hour', 'seven_day', 'spend_limit'].includes(kind) && Number.isFinite(percentUsed) &&
            percentUsed >= 0 && percentUsed <= 100 && reset > now && !f.quota.some(w => w.kind === kind)) {
          f.quota.push({ kind, used: percentUsed, reset })
        }
      }
    } else if (kind === 'prompt') {
      delete f.tasks
      delete f.crons
    } else if (kind === 'compact') {
      return // Keep the last session measurements until the next answer.
    } else if (kind !== 'start') {
      f[kind] = now
      if (kind === 'interrupt') f.crons = pane.crons
      if (kind === 'stop') {
        f.tasks = Array.isArray(event.background_tasks) ? event.background_tasks.length : undefined
        f.crons = Array.isArray(event.session_crons) ? event.session_crons.length : undefined
        pane.crons = f.crons
      }
    }
    const raw = JSON.stringify(f)
    if (raw.length >= 500) return
    const temp = pane.path + '.part'
    const file = pane.path + '.json'
    let part = await $.fs.write(temp, raw, { ifVersion: 0 })
    if (!part.isSet) {
      const old = await $.fs.stat(temp)
      if (old.isLink || old.kind !== 'file' || now - old.mtimeMs < 60000) return
      await $.fs.remove(temp, { ifVersion: old.version })
      part = await $.fs.write(temp, raw, { ifVersion: 0 })
    }
    if (!part.isSet) return
    try {
      await $.fs.rename(temp, file)
      pane.version = (await $.fs.stat(file)).version
    } finally {
      await $.fs.remove(temp, { ifVersion: part.version })
    }
  }).catch(() => {})
  return pane.chain
}
