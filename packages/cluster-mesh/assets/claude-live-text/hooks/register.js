const SEND_ANSWERS = true
const answerable = ['Bash', 'Edit', 'Write', 'WebFetch', 'AskUserQuestion']

// The engine records what we yield. Even inspecting a piece must come second.
export function register(on, clock = Date.now) {
  // The only synchronous work before native delivery is local bookkeeping.
  // A clock sampled through an async host call could already belong to a new grant.
  let sequence = 0
  function arrive() {
    const order = ++sequence
    let at
    try { at = clock() } catch {}
    return { order, at: Number.isSafeInteger(at) && at > 0 ? at : 0 }
  }
  let current
  let submitted
  let workspace
  // A cleared or resumed conversation keeps the terminal and gets no new start.
  // Its questions still need the folder where that terminal began.
  let folder
  let session
  const pane = { chain: Promise.resolve(), facts: {} }
  on('session.start', ($, e, next) => {
    const stamp = arrive()
    const result = next(e)
    session = stamp
    submitted = undefined
    updatePane($, pane, 'start', stamp, e)
    workspace = folder = undefined
    reset()
    current?.stop()
    current = undefined
    if (SEND_ANSWERS) void Promise.resolve().then(() => {
      if (session === stamp && e.isInteractive && e.surface === 'terminal') workspace = folder = e.cwd
    }).catch(() => {})
    return result
  })
  on('classic.Stop', ($, e, next) => {
    const stamp = arrive()
    const result = next(e)
    updatePane($, pane, 'stop', stamp, e)
    return result
  })
  on('classic.Interrupt', ($, e, next) => {
    const stamp = arrive()
    const result = next(e)
    updatePane($, pane, 'interrupt', stamp, e)
    return result
  })
  on('classic.StopFailure', ($, e, next) => {
    const stamp = arrive()
    const result = next(e)
    updatePane($, pane, 'failure', stamp, e)
    return result
  })
  on('classic.UserPromptSubmit', ($, e, next) => {
    const stamp = arrive()
    const result = next(e)
    // turn.step has an index and agentId, but no classic hook envelope.
    // Freeze the main prompt evidence before an asynchronous step can flush.
    submitted = Promise.resolve().then(() => e.agent_id == null ? {
      session: e.session_id, path: e.transcript_path, prompt: e.prompt_id,
    } : undefined).catch(() => undefined)
    if (pane.active || pane.path) updatePane($, pane, 'prompt', stamp, e)
    return result
  })
  on('classic.PostCompact', ($, e, next) => {
    const stamp = arrive()
    const result = next(e)
    updatePane($, pane, 'compact', stamp, e)
    return result
  })
  on('session.measure', ($, e, next) => {
    const stamp = arrive()
    const result = next(e)
    updatePane($, pane, 'measure', stamp, e)
    return result
  })
  on('session.end', ($, e, next) => {
    const stamp = arrive()
    const result = next(e)
    session = stamp
    submitted = undefined
    workspace = undefined
    reset()
    current?.stop()
    current = undefined
    void Promise.resolve().then(() => {
      if (session === stamp && !['clear', 'resume'].includes(e.reason)) folder = undefined
    }).catch(() => { folder = undefined })
    updatePane($, pane, 'end', stamp, e)
    return result
  })
  on('turn.step', async function* ($, e, next) {
    const owner = session
    const origin = submitted
    let observer, finished
    try {
      for await (const piece of next(e)) {
        const stamp = arrive()
        yield piece
        if (owner !== session) continue
        try {
          if (pane.active && e.agentId === undefined && ['text', 'thinking', 'tool'].includes(piece.kind)) {
            updatePane($, pane, 'piece', stamp)
          }
          if (observer === null || e.agentId !== undefined) continue
          if (!observer) {
            reset()
            current?.stop()
            current = observer = follow($, e.index, next.signal, origin)
          }
          observer.see(piece, stamp)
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
      if (owner === session && !observer && current) {
        // Even an empty or interrupted main step supersedes its predecessor.
        try { if (e.agentId === undefined) reset() } catch {}
      } else if (!finished) {
        observer?.stop()
        if (current === observer) current = undefined
      }
    }
  })

  // Membership is determined by dispatch order, never by the order of I/O.
  // State fields must wait until dispatch returns. Save the counter at that
  // boundary so a queued reset cannot swallow the next synchronous dispatch.
  let dispatched = 0, first = 1, requests = [], wait, outstanding

  function retire(batch) {
    if (!batch || requests !== batch) return
    requests = null
    for (const entry of batch) {
      entry.remote?.cancel()
      if (entry.remote === outstanding) outstanding = undefined
    }
    void batch[0]?.file.clear().catch(() => {})
  }

  function reset(through = dispatched) {
    retire(requests)
    first = through + 1
    requests = []
    try { wait?.timer?.cancel() } catch {}
    wait = undefined
    if (current?.done()) {
      current.stop()
      current = undefined
    }
  }

  // Claude checks literal names and inline handlers before loading the module.
  on('classic.PermissionRequest', ($, e, next) => {
    const entry = { stamp: arrive(), number: ++dispatched }
    const result = next(e)
    // Even an ungranted or stalled second dispatch invalidates the first.
    outstanding?.cancel()
    outstanding = undefined
    const terminal = SEND_ANSWERS && folder

    // Only an eligible request can hold the native reply for a remote decision.
    const eligibility = terminal && Promise.resolve().then(() => {
      if (requests && entry.number === first && entry.number === dispatched &&
          e.agent_id == null && !e.mcp_server && answerable.includes(e.tool_name)) {
        // The page is often opened because a question waits.
        entry.open = e.tool_name === 'AskUserQuestion'
        if (!workspace && !entry.open) return
        outstanding = entry.remote = response($, entry, terminal, result, next.signal, () => {
          if (wait && requests?.[0] === entry) refresh(wait)
        })
        // Claude shows its own question beside this hook. If it does not, let go.
        const shown = () => { if (!wait) entry.remote.cancel() }
        if (entry.open && !schedule($, 1000, shown)) entry.remote.cancel()
      }
    }).catch(() => { /* Leave the native result available if eligibility could not be established. */ })

    void Promise.resolve().then(async () => {
      const batch = requests
      const index = entry.number - first
      if (!batch || index < 0 || index >= 2) return
      if (index !== 0) void batch[0]?.file.clear().catch(() => {})
      batch.push(entry)
      // A publication learns one agreement, at its arrival. Only a question that
      // is still open gets another one, for the reader who is present by then.
      entry.admit = async stamp => {
        const file = entry.file = publication($, '.ask', stamp, () =>
          entry.open ? void file.clear().catch(() => {}) : retire(batch))
        entry.grant = undefined
        const grant = await file.binding
        if (requests !== batch || entry.file !== file || (!grant && entry.open)) return
        if (!grant || batch.some(other => other.grant && other.grant !== grant)) return retire(batch)
        const agent = e.agent_id ?? null
        const tool = e.tool_name
        // The input getter runs only for a grant-checked notice or answer offer.
        entry.ask = { prompt: e.prompt_id, agent, tool,
          get input() { return agent === null ? e.tool_input : {} } }
        entry.session = e.session_id
        entry.proof = producer($, { session: entry.session, path: e.transcript_path })
        entry.grant = grant
      }
      try {
        await entry.admit(entry.stamp)
        if (wait && entry.grant) refresh(wait)
      } catch { retire(batch) }
    }).catch(() => entry.remote?.cancel())
    return eligibility ? eligibility.then(() => entry.remote?.result ?? result) : result
  })
  on('session.state', ($, e, next) => {
    const stamp = arrive()
    const owner = session
    const through = dispatched
    const result = next(e)
    void Promise.resolve().then(() => {
      if (session !== owner) return
      if (e.status !== 'waiting' || !['permission prompt', 'input needed'].includes(e.waitingFor)) return reset(through)
      if (wait) return
      wait = { since: stamp.at, now: () => time($), later: run => schedule($, 1000, run) }
      refresh(wait)
    }).catch(() => reset(through))
    return result
  })

  function refresh(item) {
    if (item.busy) { item.dirty = true; return }
    try { item.timer?.cancel() } catch {}
    item.busy = true
    void publish(item).catch(() => {}).then(() => {
      item.busy = false
      if (wait !== item || !requests) return
      if (item.dirty) { item.dirty = false; return refresh(item) }
      item.timer = item.later(() => { if (wait === item) refresh(item) })
    })
  }

  async function publish(item) {
    const { since } = item
    const batch = requests
    const through = dispatched
    const count = through - first + 1
    if (!batch?.length || batch.length !== Math.min(2, count)) return
    const [request] = batch
    const active = () => wait === item && batch === requests && dispatched === through
    // Each look admits the reader of that moment. A former agreement stays closed.
    if (count === 1 && request.open && !(request.grant && await request.file.check())) {
      if (!active()) return
      await request.admit(arrive())
    }
    if (!active() || batch.some(r => !r.grant)) return
    const { file } = request
    if (!since || request.stamp.at < since - 1000) return retire(batch)
    if (!await file.check() || !active()) return
    // Only our file waits for the sentence. The terminal already has the event.
    if (count === 1 && request.ask.agent === null) {
      const sentence = current
      if (await sentence?.again(request, active) === false) {
        if (!active()) return
        await sentence.again(request, active)
      }
    }
    const proofs = await Promise.all(batch.map(r => r.proof))
    if (!active()) return
    const proof = proofs[0]
    // A busy workstation can miss the half second of a probe. The question is still open: look again, twice.
    if (!proof && request.open && (request.missed = (request.missed ?? 0) + 1) < 3) {
      request.grant = undefined
      return
    }
    if (!proof || proofs.some(p => !p || p.pid !== proof.pid || p.procStart !== proof.procStart ||
        p.transcriptPath !== proof.transcriptPath || p.fileKey !== proof.fileKey)) return retire(batch)
    const remote = count === 1 && request.remote
    const path = remote && await file.answerPath(request.session)
    // A later reader may still see the notice. Only a question is held for one.
    if (remote && !path && (path === false || !request.open)) remote.cancel()
    const id = path && await remote.offer(path, active, file)
    // The same reader would refuse an id added to a card already shown without it.
    if (remote && request.open && !id && remote.rest()) return file.clear()
    const at = await item.now()
    const publishable = () => active() && !(id && request.holdFailed)
    if (!at || !publishable()) return
    const wrote = await file.put(session => {
      if (batch.some(r => r.session !== session)) return
      return { ...proof, since, at, asks: batch.map(r => id ? { id, ...r.ask } : r.ask) }
    }, publishable)
    if (!wrote) await file.clear()
    else if (id && publishable()) remote.listen(path, publishable, file)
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

const only = (obj, names) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.keys(obj).every(key => names.includes(key))
const nonblank = value => typeof value === 'string' && !!value.trim()

function questionAnswers(input, answers) {
  if (!only(input, ['questions']) || !Array.isArray(input.questions) ||
      !input.questions.length || input.questions.length > 4) return
  if (answers !== undefined && (!Array.isArray(answers) || answers.length !== input.questions.length)) return
  const texts = new Set()
  const entries = []
  for (const [i, q] of input.questions.entries()) {
    if (!only(q, ['header', 'question', 'multiSelect', 'options']) ||
        !nonblank(q.header) || !nonblank(q.question) ||
        (q.multiSelect !== undefined && typeof q.multiSelect !== 'boolean') ||
        !Array.isArray(q.options) || !q.options.length || q.options.length > 64) return
    const text = q.question.trim()
    if (texts.has(text)) return
    texts.add(text)
    const labels = new Set()
    for (const option of q.options) {
      if (!only(option, ['label', 'description']) || !nonblank(option.label) ||
          typeof option.description !== 'string') return
      const label = option.label.trim()
      if (labels.has(label) || (q.multiSelect && label.includes(','))) return
      labels.add(label)
    }
    if (answers === undefined) continue
    const answer = answers[i]
    if (!only(answer, ['options', 'words']) || !Array.isArray(answer.options)) return
    const { options, words } = answer
    if (words !== undefined) {
      if (options.length || !nonblank(words) || /[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]/u.test(words)) return
      entries.push([q.question, words])
    } else {
      if (!options.length || options.length > (q.multiSelect ? 16 : 1) ||
          new Set(options).size !== options.length ||
          !options.every(index => Number.isSafeInteger(index) && index >= 0 && index < q.options.length)) return
      entries.push([q.question, options.map(index => q.options[index].label).join(', ')])
    }
  }
  return Object.fromEntries(entries)
}

function decisionFor(ask, file, id, digest) {
  if (!only(file, ['v', 'id', 'digest', 'decision', 'answers', 'expiresAtMs']) ||
      file.v !== 2 || file.id !== id || file.digest !== digest ||
      !Number.isSafeInteger(file.expiresAtMs) || file.expiresAtMs <= 0) return
  const question = ask.tool === 'AskUserQuestion'
  const answers = question && questionAnswers(ask.input, file.answers)
  if (question && !answers) return
  if (file.decision === 'deny' && !('answers' in file)) return { behavior: 'deny', interrupt: true }
  if (file.decision !== 'allow') return
  if (!question) return 'answers' in file ? undefined : { behavior: 'allow' }
  if ('answers' in file) return { behavior: 'allow', updatedInput: { ...ask.input, answers } }
}

// Claude goes on without a hook that spent ten seconds of its own time. Waiting
// for a call to the host is not its own time, except for the clock. A silent
// child keeps one such call open for as long as the question, and ends with it.
async function hold($, done) {
  let child, over = false
  void done.then(() => { over = true; return child?.return() }).catch(() => {})
  while (!over) {
    child = $.process.spawn({ argv: ['/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'sleep', '3600'] })
    let step
    do step = await child.next(); while (!step.done)
    if (step.value?.code !== 0) return
  }
}

// One closure per dispatch, even for identical consecutive inputs.
function response($, entry, workspace, prior, signal, refreshNotice) {
  let finish, timer, offered, watching, stopped = false
  const done = new Promise(resolve => { finish = resolve })
  const cancel = decision => {
    if (stopped) return
    stopped = true
    finish(decision ? { decision } : {})
    try { timer?.cancel() } catch {}
    try { signal?.removeEventListener('abort', abort) } catch {}
  }
  const abort = () => cancel()
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  const ready = Promise.resolve(prior).then(r => r && !Object.keys(r).length).catch(() => false)
  const result = ready.then(ok => ok ? done : prior)
  function holdFailed() {
    if (stopped) return
    entry.holdFailed = true
    cancel()
    void offered?.file.clear().catch(() => {})
    refreshNotice()
  }
  if (entry.open) void ready.then(ok => {
    if (ok && !stopped) return hold($, done).then(holdFailed, holdFailed)
  })
  // Nobody reads. The id stays with its agreement, and the watch stops until then.
  function rest() {
    watching = undefined
    try { timer?.cancel() } catch {}
    return !stopped
  }
  async function offer(path, active, file) {
    if (stopped || signal?.aborted || !await ready || !active()) return
    const { ask, session } = entry
    try {
      // An id belongs to one agreement. The next one never inherits it.
      if (offered?.file !== file) {
        if (!await privateForSession($, workspace, path.slice(0, -session.length - 1), ask.prompt)) return cancel()
        const here = await file.answerPath(session)
        if (entry.open && here === undefined) return
        if (here !== path || stopped || !active()) return cancel()
        const bytes = new TextEncoder().encode(JSON.stringify(ask.input))
        const hash = await crypto.subtle.digest('SHA-256', bytes)
        const digest = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
        offered = { file, digest, id: crypto.randomUUID() }
      }
      if (!stopped) return offered.id
    } catch { cancel() }
  }
  function listen(path, active, file) {
    if (stopped || watching?.offered === offered) return
    const watch = watching = { offered }
    const { id, digest } = offered
    const { ask, session } = entry
    const name = path + '.' + id
    async function poll() {
      if (stopped || !active()) return cancel()
      if (watching !== watch) return
      try {
        const info = await $.fs.stat(name + '.answer')
        if (info.kind !== 'file' || info.isLink || info.size > 8192 ||
            !Number.isInteger(info.version) || info.version <= 0) return cancel()
        const raw = await $.fs.read(name + '.answer')
        if (!await privateForSession($, workspace, path.slice(0, -session.length - 1), ask.prompt)) return cancel()
        const here = await file.answerPath(session)
        // The reader left with its answer. The question waits for the next one.
        if (entry.open && here === undefined) return rest()
        if (here !== path) return cancel()
        const answer = JSON.parse(raw)
        const decision = decisionFor(ask, answer, id, digest)
        if (!decision) return cancel()
        // A take-back and a new send can cross the sandbox probe. A stopped
        // workstation might also leave a file past its two-second deadline.
        const current = await $.fs.stat(name + '.answer')
        if (current.version !== info.version || current.isLink) return cancel()
        const now = await $.clock.now()
        const age = now - info.mtimeMs
        if (stopped || !active() || !(age >= -1 && age < 2000 && now < answer.expiresAtMs)) return cancel()
        await $.fs.rename(name + '.answer', name + '.taking')
        const takenAt = await time($)
        if (stopped || !active() || takenAt === null ||
            !(takenAt >= now && takenAt - info.mtimeMs < 2000 && takenAt < answer.expiresAtMs)) return cancel()
        cancel(decision)
        // Confirm only after the decision has been resolved. If this write
        // fails, the workstation can report an uncertain handoff.
        void $.fs.rename(name + '.taking', name + '.taken').catch(() => {})
      } catch { /* Missing, or the workstation took it back. */ }
      if (!stopped && !(timer = schedule($, 100, poll))) cancel()
    }
    void poll()
  }
  return { result, offer, listen, rest, cancel }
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
function publication($, suffix, arrival, displaced) {
  let base, session, version, installing, grant, retired = false

  async function marker(stamp) {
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
    const lease = entries.find(entry => entry.name === session + '.lease')
    if (lease && (lease.kind !== 'file' || lease.isLink || lease.size !== 0)) return false
    // A directory entry cannot identify bytes read by name. Bracket the
    // read with the mod's opaque version and require the same regular file.
    // On first admission its last write must strictly predate arrival. An
    // equal clock tick cannot distinguish first consent from a replacement.
    const path = base + '/' + request.name
    const matches = stat => stat.kind === 'file' && !stat.isLink &&
      stat.size === request.size && stat.mtimeMs === request.mtimeMs
    const before = await $.fs.stat(path)
    if (!matches(before) || !Number.isSafeInteger(before.version) || before.version <= 0) return false
    const raw = await $.fs.read(path)
    if (raw.length !== request.size || !/^[a-f0-9]{64}\??$/.test(raw)) return false
    const now = await $.clock.now()
    const after = await $.fs.stat(path)
    if (!matches(after) || after.version !== before.version) return false
    const age = now - (lease ?? request).mtimeMs
    if (!(age >= -1 && age <= 10_000)) return false
    if (stamp && !(Math.ceil(request.mtimeMs) < stamp.at && stamp.at <= now)) return false
    return { digest: raw.slice(0, 64), notices: raw.endsWith('?'), entries }
  }

  function matches(request) {
    if (!retired && request && request.digest !== grant) {
      retired = true
      displaced()
    }
    return !retired
  }

  // One attempt per publication. A retry, refresh or replay can only
  // verify a grant, never learn one on behalf of an earlier event.
  async function bind() {
    if (!arrival.at) return
    const request = await marker(arrival).catch(() => false)
    if (!request) return
    grant = request.digest
    return grant
  }

  async function check() {
    return !!grant && matches(await marker().catch(() => false))
  }

  async function wanted(expected, forAnswer = false) {
    if (!grant || retired) return false
    const request = await marker()
    if (!matches(request) || !request || (suffix === '.ask' && !request.notices)) return false
    const { entries } = request
    if (forAnswer && entries.some(entry => entry.name === 'answers.off')) return null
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

  // The destination's version changes on rename. A cancellation must be
  // able to identify our offer even while the writer awaits that rename.
  async function removalToken(candidate) {
    if (!candidate) return version
    const { path, size, raw } = candidate
    const target = await $.fs.stat(path)
    if (target.kind === 'file' && !target.isLink && Number.isInteger(target.version) && target.version > 0 &&
        target.size === size && await $.fs.read(path) === raw) return target.version
  }

  async function clear() {
    if (!installing && version === undefined) return
    const previous = version
    const token = await removalToken(installing) ?? previous
    if (token === undefined) return
    await $.fs.remove(base + '/' + session + suffix, { ifVersion: token })
    if (version === token) version = undefined
  }

  async function put(value, active, unchanged = false) {
    // Compare a destination only within this flush, before replacing it.
    const request = await wanted()
    if (!request || !active()) return false
    if (unchanged && request.version) return true
    const fields = value(session)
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
        const candidate = { path: path + suffix, size: current.size, raw }
        if (fields.asks?.[0]?.id) installing = candidate
        await $.fs.rename(temp, candidate.path)
        renamed = true
        version = undefined
        const keep = active() && await wanted().catch(() => false)
        if (suffix === '.live' && !fields.end && keep && active()) return true
        version = await removalToken(candidate)
        if (!version) return false
        if (keep && active()) return true
      }
    } catch {} finally { installing = undefined }
    if (renamed) await clear()
    else await $.fs.remove(temp, { ifVersion: part.version })
    return false
  }
  // False when answers are stopped here, undefined when nobody reads.
  async function answerPath(expected) {
    try {
      const reader = await wanted(undefined, true)
      if (reader === null) return false
      if (reader && session === expected) return base + '/' + session
    } catch { /* Without a verified reader only the terminal can answer. */ }
  }
  return { binding: bind(), check, put, clear, answerPath }
}

function follow($, step, signal, origin) {
  // Keep bounded references to the immutable engine pieces for a late reader.
  // Only inspect their text inside a grant-pinned publication.
  const pieces = []
  let live, proof, grant, latest
  let block = -1, attempt = 0, text = '', apart = false, busy = false, dirty = false
  let prompt, timer, writing, stopped = false, end = false

  function stop() {
    stopped = true
    busy = dirty = false
    text = ''
    pieces.length = 0
    void live?.clear().catch(() => {})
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
      if (!grant) {
        grant = await live.binding
        if (!grant || stopped) return stop()
        proof = producer($, origin)
      }
      prompt ??= (await $.session.info()).promptId
      if (typeof prompt !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(prompt)) return stop()
      const evidence = await proof
      const submitted = await origin
      // Never drain pieces that arrived during this grant check. They
      // belong to the next flush, including any intervening block change.
      const through = latest
      published = await live.put(session => {
        if (latest !== through) { dirty = true; return }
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

  // The stream never joins a capture promise. Keep a bounded, ordered
  // batch of opaque pieces behind the first arrival's single admission.
  function see(piece, stamp) {
    if (stopped) return
    if (!stamp.at || (latest && (stamp.order <= latest.order || stamp.at < latest.at))) return stop()
    latest = stamp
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
    live ??= publication($, '.live', stamp, stop)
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
    if (pieces.length >= 4096) return stop()
    pieces.push(piece)
    if (busy) dirty = true
    else void flush()
  }
  const done = () => end && !stopped
  async function again(request, active) {
    if (!done()) return
    // An existing file can still be an earlier prefix if the final rename
    // failed. Only a successful final write permits the unchanged fast path.
    const published = await writing
    if (done() && request.grant === grant && active()) {
      return flush(published, { session: request.session, prompt: request.ask.prompt, active })
    }
  }
  return { see, stop, done, again }
}

// Serialize the tiny snapshots independently of turn delivery. No live-text lease needed.
function updatePane($, pane, kind, stamp, event) {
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
    const now = stamp.at
    if (!now) return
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
}
