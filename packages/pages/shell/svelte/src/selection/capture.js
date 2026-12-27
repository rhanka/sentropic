import { draw } from './draw.js'
import { descriptor, snapshot, levels, bounds } from './blocks.js'
import { corners, saveShape } from './shapes.js'
import { preview } from './preview.js'
import { selectedText, selectWord } from './text.js'
import { elementRef, validAnchor, encodePin } from '../../../../core/src/review/anchor.ts'

export function brief(item) {
  const ref = descriptor(item)
  ref.text = ref.text.slice(0, 256)
  if (ref.table) {
    ref.table = { ...ref.table }
    for (const key of ['columnHeader','rowHeader','columnKey','rowKey']) ref.table[key] = ref.table[key].slice(0,160)
  }
  return ref
}

// The preview never leaves the frame as an arbitrary image file.
function thumbnail(view, points) {
  const image = preview(view, points, true)
  const canvas = document.createElement('canvas')
  canvas.width = 96
  canvas.height = 56
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = 'white'
  ctx.fillRect(0, 0, 96, 56)
  const scale = Math.min(96 / image.width, 56 / image.height)
  ctx.drawImage(image, 0, 0, image.width * scale, image.height * scale)
  const {data} = ctx.getImageData(0, 0, 96, 56)
  let bytes = '', byte = 0
  for (let i = 0; i < data.length; i += 4) {
    const [r,g,b] = [data[i],data[i+1],data[i+2]]
    const color = r-b > 50 && g-b > 30 ? 3 : g < 100 ? 0 : g < 208 ? 1 : 2
    byte = (byte << 2) | color
    if (i % 16 === 12) { bytes += String.fromCharCode(byte); byte = 0 }
  }
  return btoa(bytes)
}

const unit = [[0,0],[1,0],[1,1],[0,1]]
const precision = (_, value) => typeof value === 'number' ? Math.round(value * 10000) / 10000 : value
const rect = ({left,top,width,height}, origin) =>
  ({left:left+origin.left, top:top+origin.top, width, height})

export function capture(options, send, signal) {
  const {kind, version, theme, locale} = options
  const drawing = kind === 'rect' || kind === 'lasso'
  const context = () => ({version,theme,width:innerWidth,height:innerHeight,zoom:devicePixelRatio * (visualViewport?.scale || 1)})
  const listen = (type, fn) => window.addEventListener(type, fn, {capture:true,signal})
  let hover, depth = 0, keyboard = 0
  const point = event => [event.clientX, event.clientY]
  const stop = event => { event.preventDefault(); event.stopImmediatePropagation() }
  function commit(anchor, box, choices = []) {
    const compact = JSON.parse(JSON.stringify(anchor, precision))
    if (!validAnchor(compact, version) || new TextEncoder().encode(encodePin(compact)).length > 8192) {
      send({type:'invalid'})
      return
    }
    send({type:'pick', anchor:compact, box, choices})
  }
  function pickBlock(view, node) {
    if (view.limited) return send({type:'invalid'})
    const chain = levels(view, node).slice(0, 12)
    if (!chain.length) return
    const item = chain[Math.min(depth,chain.length-1)]
    const choices = chain.map(brief).filter(ref => elementRef(ref))
    const anchor = {kind:'block',context:context(),container:{path:item.path,points:unit},
      elements:[{...brief(item),points:unit,share:1}]}
    commit(anchor, rect(item.box,view.origin), choices)
  }
  function pickArea(view, points, quote) {
    const shape = saveShape(view, quote ? 'text' : kind, points, context())
    if (!shape || shape.elements.length > 32) return send({type:'invalid'})
    shape.elements = shape.elements.map(item => ({...item,...brief(item)}))
    if (quote) shape.quote = quote
    else {
      try { shape.image = thumbnail(view,points) } catch { return send({type:'invalid'}) }
    }
    const box = bounds(points.map(([left,top]) => ({left,top,width:0,height:0})))
    if (!signal.aborted) commit(shape,rect(box,view.origin))
  }
  function readText() {
    const selection = selectedText(document.body)
    if (selection) signal.addEventListener("abort", () => getSelection().removeAllRanges(), {once:true})
    if (!selection) return false
    const view = snapshot(document.body)
    const box = getSelection().getRangeAt(0).getBoundingClientRect()
    const start = [box.left-view.origin.left,box.top-view.origin.top]
    pickArea(view,corners([start,[start[0]+box.width,start[1]+box.height]],'rect'),selection.quote)
    return true
  }
  function outline(view, node) {
    if (view.limited) return
    const chain = levels(view,node)
    if (hover !== node) depth = 0
    hover = node
    depth = Math.max(0,Math.min(depth,chain.length-1))
    const item = chain[depth]
    if (item) send({type:'hover',box:rect(item.box,view.origin),item:brief(item)})
  }
  listen('keydown', event => {
    if (event.key === 'Escape') { stop(event); send({type:'cancel'}); return }
    if (event.key === 'Enter' && readText()) return stop(event)
    if (!['ArrowUp','ArrowDown','Enter'].includes(event.key)) return
    stop(event)
    const view = snapshot(document.body)
    if (!view.items.length) return send({type:'invalid'})
    const step = event.key === 'ArrowUp' ? -1 : 1
    if (event.altKey && hover) { depth -= step; outline(view,hover); return }
    if (event.key === 'Enter') return pickBlock(view, hover || view.items[0].node)
    keyboard = (keyboard + step + view.items.length) % view.items.length
    const item = view.items[keyboard]
    item.node.scrollIntoView({block:'nearest'})
    outline(snapshot(document.body),item.node)
  })
  listen('click', event => {
    stop(event)
    if (drawing) return
    const node = event.composedPath()[0]
    if (kind === 'text' && getSelection().isCollapsed) selectWord(node,event,locale)
    if (!readText() && kind === 'block') pickBlock(snapshot(document.body),node)
  })
  if (!drawing) {
    listen('pointermove', event => {
      const node = event.composedPath()[0]
      if (!event.buttons && event.pointerType === "mouse" && node !== hover) outline(snapshot(document.body),node)
    })
    return
  }
  draw(kind,listen,point,stop,send,signal,pickArea)
}
