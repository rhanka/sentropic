import {snapshot} from './blocks.js'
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
  const send = data => post(port,stringify(data))
  function refresh() {
    scheduled = 0
    if (!watching) return
    const view = snapshot(document.body)
    nodes = []
    const items = []
    let length = 0
    for (const item of view.items) {
      const ref = brief(item)
      if (!elementRef(ref)) continue
      const {left,top,width,height} = item.box
      const entry = {...ref,box:{left:left+view.origin.left,top:top+view.origin.top,width,height}}
      length += JSON.stringify(entry).length+1
      if (length > 500000 || items.length >= 1000) {
        // Never project against a partial snapshot with potentially missing duplicates.
        nodes = []
        send({type:'view',serial,items:[],limited:true})
        return
      }
      nodes.push(item.node)
      items.push(entry)
    }
    send({type:'view',serial,items,limited:view.limited})
  }
  function queue() {
    if (!scheduled && watching) scheduled = requestAnimationFrame(refresh)
  }
  const resize = new ResizeObserver(queue)
  let mutationTimer, root, body, armed
  function observe() {
    root = document.documentElement
    body = document.body
    resize.disconnect()
    if (root) resize.observe(root)
    if (body) resize.observe(body)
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
      (type,fn)=>{handlers[type]=fn})
  }
  const mutations = new MutationObserver(() => {
    if (root !== document.documentElement || body !== document.body) {
      observe()
      if (body && armed) arm(armed)
      if (body) queue()
      return
    }
    // Animation-driven attribute updates must not schedule a walk per frame.
    if (watching && !mutationTimer) mutationTimer = setTimeout(() => {
      mutationTimer = undefined
      queue()
    },150)
  })
  observe()
  mutations.observe(document,{subtree:true,childList:true,characterData:true,attributes:true})
  attach(port,'message',event => {
    if (!event.isTrusted || portsOf(event).length) return
    const data = dataOf(event)
    if (data.type === 'probe') {
      send({type:'alive',serial:data.serial})
    } else if (data.type === 'watch') {
      serial = data.serial
      watching = data.enabled
      queue()
    } else if (data.type === 'reveal') nodes[data.index]?.scrollIntoView({block:'center'})
    else if (data.type === 'stop' || data.type === 'arm') {
      arm(data.type === 'arm' ? data : undefined)
    } else if (data.type === 'close') {
      controller?.abort()
      resize.disconnect()
      watching = false
      clearTimeout(mutationTimer)
      cancelAnimationFrame(scheduled)
      mutations.disconnect()
      window.removeEventListener('scroll',queue,true)
      window.removeEventListener('resize',queue)
      close(port)
    }
  })
  start(port)
  send({type:'ready'})
},true)
