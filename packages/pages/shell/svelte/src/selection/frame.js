import {survey} from './survey.js'
import {attach,clearTimeout,consume,detach,method,rectOf,setTimeout,stringify} from './dom.js'
import {measurement} from './measure.js'
import {brief} from './blocks.js'
import {capture} from './capture.js'
import {elementRef} from '../../../../core/src/review/anchor.ts'

// Register during parsing, ahead of the publication's capture handlers. Keep
// the page's own input untouched until the reader explicitly arms a tool.
let handlers
function route(event) {
  if (!event.isTrusted || !handlers) return
  // A page cancelling touchstart would prevent the native click on a tap.
  if (event.type === 'touchstart' || event.type === 'touchend') consume(event)
  handlers[event.type]?.(event)
}
const events = ['click','keydown','pointerdown','pointermove','pointerup','pointercancel','touchstart','touchend']
function inputs() {
  for (let i=0;i<events.length;i++) {
    const type = events[i]
    attach(window,type,route,{capture:true,passive:type.startsWith('touch')})
  }
}
// Use the browser's original accessors and port methods. An author script
// running later in the same document can replace prototype properties.
const getter = key => Function.call.bind(Object.getOwnPropertyDescriptor(MessageEvent.prototype,key).get)
const originOf = getter('origin'), sourceOf = getter('source'), dataOf = getter('data'), portsOf = getter('ports')
const {parent:hostParent,AbortController} = window
const abort = method(AbortController,'abort')
const post = Function.call.bind(MessagePort.prototype.postMessage)
const start = Function.call.bind(MessagePort.prototype.start)
const close = Function.call.bind(MessagePort.prototype.close)
const {MutationObserver,ResizeObserver,requestAnimationFrame,cancelAnimationFrame} = window
const watchSize = method(ResizeObserver,'observe'), stopSize = method(ResizeObserver,'disconnect')
const watchChanges = method(MutationObserver,'observe'), stopChanges = method(MutationObserver,'disconnect')
inputs()

// The parent transfers a private, document-scoped port only after the pinned
// agent binds. The document never receives comments, old page text or images.
attach(window,'message', function bind(event) {
  if (!event.isTrusted || sourceOf(event) !== hostParent || hostParent === window || dataOf(event) !== 'pages.selection.v1' ||
      portsOf(event).length !== 1 || originOf(event) !== pagesParentOrigin) return
  consume(event)
  detach(window,'message',bind,true)
  const port = portsOf(event)[0]
  let controller, serial, scheduled = 0, watching = false, nodes = []
  let cancel, index, tracked, revision = 0, held = false
  const send = data => post(port,stringify(data))
  function invalidate() {
    cancel?.()
    cancel = index = undefined
    // Keep the previous tracked nodes: while the replacement index is
    // rebuilt, a scroll or resize can still refresh their boxes (sent as
    // held views, see refresh) so retained pins follow the page instead
    // of staying at stale places. Disconnected nodes drop out of that
    // refresh, and the track answer replaces the whole set.
    if (!tracked?.length) tracked = undefined
    held = !!(tracked?.length)
    nodes = []
    revision++
    if (watching) send({type:'pending',serial})
  }
  function scan() {
    if (!watching || !document.body) return
    let offset = 0
    const batch = (refs,done=false) => {
      send({type:'index',serial,revision,offset,refs,done})
      offset += refs.length
    }
    cancel = survey(document.body,batch,(view,items) => {
      if (!view) {
        tracked = undefined
        send({type:'view',serial,items:[],limited:true})
        return
      }
      index = view
      batch(items,true)
    })
  }
  function refresh() {
    scheduled = 0
    if (!watching || !tracked) return
    nodes = []
    const items = []
    let length = 0
    for (let i=0;i<tracked.length;i++) {
      const item = tracked[i]
      if (!item.node.isConnected) continue
      const {left,top,width,height} = rectOf(item.node)
      if (width===0 || height===0) continue
      // A deferred descriptor gains its id, label and headers only on track.
      const ref = brief(item)
      if (!elementRef(ref)) continue
      const entry = {...ref,box:{left,top,width,height}}
      length += stringify(entry).length+1
      const dimensions = [left,top,width,height]
      for (let j=0;j<4;j++) if (length > 500000 || !(Math.abs(dimensions[j])<=1e7)) {
        nodes = []
        send({type:'view',serial,items:[],limited:true})
        return
      }
      nodes[nodes.length] = item.node
      items[items.length] = entry
    }
    send(held ? {type:'view',serial,items,held:true} : {type:'view',serial,items})
  }
  function queue() {
    if (!scheduled && tracked) scheduled = requestAnimationFrame(refresh)
  }
  const resize = new ResizeObserver(queue)
  let mutationTimer, root, body, armed
  function observe() {
    root = document.documentElement
    body = document.body
    stopSize(resize)
    if (root) watchSize(resize,root)
    if (body) watchSize(resize,body)
    // document.open() clears window listeners but keeps this document,
    // the mutation observer and the already authenticated port.
    inputs()
    attach(window,'resize',queue)
    attach(window,'scroll',queue,true)
  }
  function arm(data) {
    if (controller) abort(controller)
    armed = data
    if (!data) return
    controller = new AbortController()
    handlers = Object.create(null)
    attach(controller.signal,'abort',()=>{handlers=undefined},{once:true})
    capture(data, message=>send({...message,serial:data.serial}),controller.signal,
      (type,fn)=>{handlers[type]=fn},()=>index)
  }
  const mutations = new MutationObserver(records => {
    if (root !== document.documentElement || body !== document.body) {
      clearTimeout(mutationTimer)
      mutationTimer = undefined
      invalidate()
      observe()
      if (body && armed) arm(armed)
      scan()
      return
    }
    // Animation-driven attribute updates must not schedule a walk per frame.
    if (!watching || mutationTimer) return
    for (let i=0;i<records.length;i++) {
      const r = records[i]
      if (body?.contains(r.target) || document.head?.contains(r.target) || (r.target===root && r.type==='attributes')) {
        invalidate()
        queue()
        mutationTimer = setTimeout(() => {
          mutationTimer = undefined
          scan()
        },150)
        break
      }
    }
  })
  observe()
  watchChanges(mutations,document,{subtree:true,childList:true,characterData:true,attributes:true})
  attach(port,'message',event => {
    if (!event.isTrusted || portsOf(event).length) return
    const data = dataOf(event)
    if (data.type === 'probe') {
      send({type:'alive',serial:data.serial})
    } else if (data.type === 'watch') {
      clearTimeout(mutationTimer)
      mutationTimer = undefined
      serial = data.serial
      watching = data.enabled
      if (!watching) tracked = undefined
      invalidate()
      scan()
    } else if (data.type === 'track' && index && data.serial === serial && data.revision === revision) {
      const items = []
      // A deferred label can itself span a very large subtree. Keep the
      // same slice and cancellation rules until all candidates are ready.
      cancel = survey(document.body,null,view => {
        tracked = view ? items : []
        held = false
        queue()
      },function* (view) {
        view.positions = index.positions
        view.tables = index.tables
        for (let i=0;i<data.indices.length;i++) {
          const item = index.items[data.indices[i]]
          if (!item) throw new RangeError()
          const measured = item.box ? item : yield* measurement(view,item.node,true,false)
          if (measured) items[items.length] = measured
          yield
        }
      })
    } else if (data.type === 'revealPage') {
      document.body?.scrollIntoView({block:'center',behavior:'instant'})
    } else if (data.type === 'reveal' && data.serial === serial && data.revision === revision) {
      const node = nodes[data.index]
      node?.scrollIntoView({block:'center',behavior:'instant'})
      if (node && data.fraction !== undefined) {
        const box = rectOf(node)
        scrollBy({top:box.top+box.height*data.fraction-innerHeight/2,behavior:'instant'})
      }
    } else if (data.type === 'stop' || data.type === 'arm') {
      arm(data.type === 'arm' ? data : undefined)
    } else if (data.type === 'close') {
      if (controller) abort(controller)
      stopSize(resize)
      watching = false
      tracked = undefined
      invalidate()
      clearTimeout(mutationTimer)
      cancelAnimationFrame(scheduled)
      stopChanges(mutations)
      detach(window,'scroll',queue,true)
      detach(window,'resize',queue)
      close(port)
    }
  })
  start(port)
  send({type:'ready'})
},true)
