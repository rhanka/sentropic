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
for (const type of ['click','keydown','pointerdown','pointermove','pointerup','pointercancel','touchstart','touchend']) {
  window.addEventListener(type,route,{capture:true,passive:type.startsWith('touch')})
}
const post = Function.call.bind(MessagePort.prototype.postMessage)
const stringify = JSON.stringify

// The parent transfers a private, document-scoped port only after the pinned
// agent binds. The document never receives comments, old page text or images.
window.addEventListener('message', function bind(event) {
  if (!event.isTrusted || event.source !== parent || parent === window || event.data !== 'pages.selection.v1' ||
      event.ports.length !== 1 || event.origin !== pagesParentOrigin) return
  event.stopImmediatePropagation()
  window.removeEventListener('message',bind,true)
  const [port] = event.ports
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
  // Animation-driven attribute updates must not schedule a walk per frame.
  let mutationTimer
  const mutations = new MutationObserver(() => {
    if (watching && !mutationTimer) mutationTimer = setTimeout(() => {
      mutationTimer = undefined
      queue()
    },150)
  })
  resize.observe(document.documentElement)
  mutations.observe(document.documentElement,{subtree:true,childList:true,characterData:true,attributes:true})
  window.addEventListener('resize',queue)
  window.addEventListener('scroll',queue,true)
  port.onmessage = ({data}) => {
    if (data.type === 'watch') {
      serial = data.serial
      watching = data.enabled
      queue()
    } else if (data.type === 'reveal') nodes[data.index]?.scrollIntoView({block:'center'})
    else if (data.type === 'stop' || data.type === 'arm') {
      controller?.abort()
      if (data.type === 'arm') {
        controller = new AbortController()
        handlers = Object.create(null)
        controller.signal.addEventListener('abort',()=>{handlers=undefined},{once:true})
        capture(data, message=>send({...message,serial:data.serial}),controller.signal,
          (type,fn)=>{handlers[type]=fn})
      }
    } else if (data.type === 'close') {
      controller?.abort()
      resize.disconnect()
      watching = false
      clearTimeout(mutationTimer)
      cancelAnimationFrame(scheduled)
      mutations.disconnect()
      window.removeEventListener('scroll',queue,true)
      window.removeEventListener('resize',queue)
      port.close()
    }
  }
  send({type:'ready'})
},true)
