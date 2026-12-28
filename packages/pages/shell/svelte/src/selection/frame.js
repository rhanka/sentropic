import {survey} from './survey.js'
import {method,rectOf} from './dom.js'
import {createView,measure} from './measure.js'
import {brief, capture} from './capture.js'
import {elementRef} from '../../../../core/src/review/anchor.ts'

// Register during parsing, ahead of the publication's capture handlers. Keep
// the page's own input untouched until the reader explicitly arms a tool.
let handlers
function route(event) {
  if (!event.isTrusted || !handlers) return
  // A page cancelling touchstart would prevent the native click on a tap.
  if (event.type === 'touchstart' || event.type === 'touchend') event.stopImmediatePropagation()
  handlers[event.type]?.(event)
}
function inputs() {
  for (const type of ['click','keydown','pointerdown','pointermove','pointerup','pointercancel','touchstart','touchend']) {
    attach(window,type,route,{capture:true,passive:type.startsWith('touch')})
  }
}
// Use the browser's original accessors and port methods. An author script
// running later in the same document can replace prototype properties.
const getter = key => Function.call.bind(Object.getOwnPropertyDescriptor(MessageEvent.prototype,key).get)
const originOf = getter('origin'), sourceOf = getter('source'), dataOf = getter('data'), portsOf = getter('ports')
const consume = Function.call.bind(Event.prototype.stopImmediatePropagation)
const attach = Function.call.bind(EventTarget.prototype.addEventListener)
const post = Function.call.bind(MessagePort.prototype.postMessage)
const start = Function.call.bind(MessagePort.prototype.start)
const close = Function.call.bind(MessagePort.prototype.close)
const stringify = JSON.stringify
const {MutationObserver,ResizeObserver,requestAnimationFrame,cancelAnimationFrame,setTimeout,clearTimeout} = window
const watchSize = method(ResizeObserver,'observe'), stopSize = method(ResizeObserver,'disconnect')
const watchChanges = method(MutationObserver,'observe'), stopChanges = method(MutationObserver,'disconnect')
inputs()

// The parent transfers a private, document-scoped port only after the pinned
// agent binds. The document never receives comments, old page text or images.
window.addEventListener('message', function bind(event) {
  if (!event.isTrusted || sourceOf(event) !== parent || parent === window || dataOf(event) !== 'pages.selection.v1' ||
      portsOf(event).length !== 1 || originOf(event) !== pagesParentOrigin) return
  consume(event)
  window.removeEventListener('message',bind,true)
  const port = portsOf(event)[0]
  let controller, serial, scheduled = 0, watching = false, nodes = []
  let cancel, index, tracked, revision = 0
  const send = data => post(port,stringify(data))
  function invalidate() {
    cancel?.()
    cancel = index = tracked = undefined
    nodes = []
    revision++
    if (watching) send({type:'pending',serial})
  }
  function scan() {
    if (!watching || !document.body) return
    let offset = 0
    const batch = (items,done=false) => {
      const refs = items.map(brief)
      if (!refs.every(ref=>elementRef(ref))) throw new RangeError('Invalid descriptor')
      send({type:'index',serial,revision,offset,refs,done})
      offset += refs.length
    }
    cancel = survey(document.body,batch,(view,items) => {
      if (!view) {
        send({type:'view',serial,items:[]})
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
    for (const item of tracked) {
      if (!item.node.isConnected) continue
      const {left,top,width,height} = rectOf(item.node)
      if (width===0 || height===0) continue
      const entry = {...brief(item),box:{left,top,width,height}}
      length += stringify(entry).length+1
      if (length > 500000 ||
          [left,top,width,height].some(n=>!Number.isFinite(n) || Math.abs(n)>1e7)) {
        nodes = []
        send({type:'view',serial,items:[]})
        return
      }
      nodes.push(item.node)
      items.push(entry)
    }
    send({type:'view',serial,items})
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
    controller?.abort()
    armed = data
    if (!data) return
    controller = new AbortController()
    handlers = Object.create(null)
    controller.signal.addEventListener('abort',()=>{handlers=undefined},{once:true})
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
    if (!watching || mutationTimer || !records.some(r=>body?.contains(r.target) ||
        document.head?.contains(r.target) || (r.target===root && r.type==='attributes'))) return
    invalidate()
    mutationTimer = setTimeout(() => {
      mutationTimer = undefined
      scan()
    },150)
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
      invalidate()
      scan()
    } else if (data.type === 'track' && index && data.serial === serial && data.revision === revision) {
      const view = createView(document.body)
      view.positions = index.positions
      tracked = []
      for (const i of data.indices) {
        const item = index.items[i]
        if (!item) { tracked = []; break }
        const measured = item.box ? item : measure(view,item.node)
        if (measured) tracked.push(measured)
      }
      queue()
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
      controller?.abort()
      stopSize(resize)
      watching = false
      invalidate()
      clearTimeout(mutationTimer)
      cancelAnimationFrame(scheduled)
      stopChanges(mutations)
      window.removeEventListener('scroll',queue,true)
      window.removeEventListener('resize',queue)
      close(port)
    }
  })
  start(port)
  send({type:'ready'})
},true)
