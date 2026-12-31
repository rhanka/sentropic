import { ANCHOR_KEY_PREFIX, MAX_SECTION_KEY_LENGTH, captureBlockAnchor, isSafeSelector } from '@sentropic/design-system-review-core'
import { draw } from './draw.js'
import { attach, consume, hitAt, map, method, parse, path, prevent, rangeRect, rectOf, setTimeout, stringify, styleOf } from './dom.js'
import { brief, levels, bounds, tableEdge } from './blocks.js'
import { localView, areaView } from './local.js'
import { finishLabels } from './measure.js'
import { corners, saveShape } from './shapes.js'
import { preview } from './preview.js'
import { dragSelection, selectedText, selectWord } from './text.js'
import { elementRef, validAnchor, encodePinJSON } from '../../../../core/src/review/anchor.ts'

// Keep the browser's own observer even if the page replaces the global one.
const {MutationObserver} = globalThis
const watch = method(MutationObserver,'observe'), unwatch = method(MutationObserver,'disconnect')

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
const encoder = new TextEncoder()
const encode = encoder.encode.bind(encoder)
const precision = (_, value) => typeof value === 'number' ? Math.round(value * 1e8) / 1e8 : value
const rect = ({left,top,width,height}, origin) =>
  ({left:left+origin.left, top:top+origin.top, width, height})

// Preserve full matching text on saved descriptors. Hover only uses explicit names.
function hoverRef(item) {
  const ref = brief(item)
  if (['table','row','section','card'].includes(item.role)) {
    const node = item.node
    const title = node.querySelector(':scope > :is(h1,h2,h3,h4,h5,h6,th[scope="row"])')
    ref.text = (node.getAttribute('aria-label') || title?.innerText || '').trim().slice(0,80)
  }
  return ref
}

export function capture(options, send, signal, register, indexed) {
  const {kind, version, theme, locale} = options
  const drawing = kind === 'rect' || kind === 'lasso'
  const words = kind === 'text' ? new Intl.Segmenter(locale,{granularity:'word'}) : null
  const context = () => ({version,theme,width:innerWidth,height:innerHeight,zoom:devicePixelRatio * (visualViewport?.scale || 1)})
  let hover, depth = 0, keyboard = 0
  let attempt = 0
  function invalid(error) {
    if (signal.aborted) return
    hover = target = edge = undefined
    send({type:error instanceof RangeError ? 'limited' : 'invalid'})
  }
  function listen(type,handler) {
    register(type,async event=>{
      if ((!drawing && type==='click') || (drawing && type==='pointerup') ||
          (type==='keydown' && event.key==='Enter')) attempt++
      const current = attempt
      try { await handler(event) } catch (error) {
        if (current === attempt && type !== 'pointermove') invalid(error)
      }
    })
  }
  const point = event => [event.clientX, event.clientY]
  const stop = event => { prevent(event); consume(event) }
  // Only the frame can try a shorter ancestor. Check the unpadded base64url
  // length here and leave the section key codec in the trusted reader.
  function boundedTarget(target) {
    const payload = {t:'element',v:version,...target}
    const bytes = encode(stringify(payload)).length
    if (ANCHOR_KEY_PREFIX.length + Math.ceil(bytes*4/3) <= MAX_SECTION_KEY_LENGTH) return payload
  }
  function blockTarget({node,path:measured},visit) {
    const root = node.closest('[data-st-dossier]') ??
      node.closest('article.focus-document[data-ref]') ??
      node.closest('[data-focus-document]') ?? node.closest('article[data-ref]') ?? document.body
    // The ordinal path has already counted every sibling in this branch.
    // Avoid recomputing it for the cell, row and column of a long table.
    const sel = measured.replace(/^:scope > /,'')
    if (root === document.body && isSafeSelector(sel) && !sel.startsWith('#') &&
        !node.closest('[data-anchor-id],iframe,input,textarea,select,[contenteditable],[data-review-passthrough]')) {
      const target = boundedTarget({sel})
      if (target) return target
    }
    for (let hops=1; node && !root.contains(node); hops++) {
      visit(hops)
      node = node.getRootNode().host
    }
    // Keep the target eight levels below the root without storing the path.
    let distance = 0
    for (let n=node; n && n!==root; n=n.parentElement) {
      visit(++distance)
      if (distance>8) node=node.parentElement
    }
    while (node && root.contains(node)) {
      const target = captureBlockAnchor(root,node)
      const payload = target && boundedTarget(target)
      if (payload) return payload
      node = node.parentElement
    }
  }
  function commit(view, anchor, box, targets, choices = []) {
    const json = stringify(anchor, precision)
    const compact = parse(json)
    if (!validAnchor(compact, version) || encode(encodePinJSON(json)).length > 8192) {
      send({type:'invalid'})
      return
    }
    if (targets.some(target => !target)) return send({type:'invalid'})
    // The draft may be drawn before the first idle callback. Its local
    // geometry is private to this gesture, never an input for saved pins.
    const near = []
    let length = 0
    for (const item of view.items) {
      const ref = brief(item)
      if (!elementRef(ref)) continue
      const entry = {...ref,box:rect(item.box,view.origin)}
      length += stringify(entry).length
      if (length > 24000 || near.length >= 64) break
      near.push(entry)
    }
    send({type:'pick',anchor:compact,box,targets,choices,near})
  }
  async function pickBlock(view, node) {
    const level = depth, current = attempt
    if (view.pending) {
      const done = await finishLabels(view,signal)
      if (signal.aborted || current !== attempt) return
      if (!done) return send({type:'invalid'})
    }
    const chain = levels(view, node).slice(0, 12)
    if (!chain.length) return send({type:'invalid'})
    const item = chain[Math.min(level,chain.length-1)]
    const available = chain.filter(entry => elementRef(brief(entry)))
    const anchor = {kind:'block',context:context(),container:{path:item.path,points:unit},
      elements:[{...brief(item),points:unit,share:1}]}
    commit(view,anchor, rect(item.box,view.origin), map(available,entry=>blockTarget(entry,view.visit)), map(available,brief))
  }
  async function pickArea(view, points, quote) {
    const current = attempt
    if (view.pending) {
      const done = await finishLabels(view,signal)
      if (signal.aborted || current !== attempt) return
      if (!done) return send({type:'invalid'})
    }
    let shape
    try { shape = saveShape(view, quote ? 'text' : kind, points, context()) }
    catch (error) {
      if (error instanceof RangeError) return send({type:'invalid'})
      throw error
    }
    if (!shape || shape.elements.length > 32) return send({type:'invalid'})
    shape.elements = map(shape.elements,item => ({...item,...brief(item)}))
    if (quote) shape.quote = quote
    else {
      // Paint the existing preview in its own task. The stroke and the hit
      // list already belong to this gesture, independent of the idle survey.
      await new Promise(resolve => setTimeout(resolve,0))
      if (signal.aborted || current !== attempt) return
      if (view.root !== document.body || view.items.some(item => !item.node.isConnected)) {
        return send({type:'invalid'})
      }
      try { shape.image = thumbnail(view,points) } catch { return send({type:'invalid'}) }
    }
    const box = bounds(map(points,([left,top]) => ({left,top,width:0,height:0})))
    const target = view.items.find(item => item.path === shape.container.path) ??
      view.items.find(item => item.path === shape.elements[0].path)
    if (!signal.aborted) commit(view,shape,rect(box,view.origin),[target && blockTarget(target,view.visit)])
  }
  function readText(word) {
    // A document Selection can be retargeted to a shadow host, or be empty
    // under user-select:none. Keep the actual hit range for a single tap.
    const quote = word?.toString() || selectedText(document.body)?.quote
    if (!quote) return false
    attach(signal,"abort", () => getSelection().removeAllRanges(), {once:true})
    const range = word ?? getSelection().getRangeAt(0)
    const box = rangeRect(range)
    const points = corners([[box.left,box.top],[box.right,box.bottom]],'rect')
    const view = areaView(points,indexed(),range)
    const current = attempt
    pickArea(view,map(points,([x,y])=>[x-view.origin.left,y-view.origin.top]),quote)
      .catch(error=>{ if (current === attempt) invalid(error) })
    return true
  }
  // Events inside a child browsing context never bubble into this document.
  // Keep taps in the outer document for both tools. A text tap cannot
  // infer a range inside another browsing context.
  const frames = []
  const routed = new Map()
  const observed = new Set()
  function visibleFrame(frame) {
    if (!frame.isConnected) return false
    const box = rectOf(frame)
    if (!(box.width > 0 && box.height > 0)) return false
    const style = styleOf(frame)
    return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0'
  }
  function framesIn(root, found = []) {
    if (!root?.querySelectorAll) return found
    // The root itself may be a shadow host (an inserted component), and
    // window.length never counts frames inside shadow roots. Closed shadow
    // roots stay invisible: a tap in such a frame does nothing (known limit).
    if (root.shadowRoot) framesIn(root.shadowRoot,found)
    for (const node of root.querySelectorAll('*')) {
      if (node.localName === 'iframe') found.push(node)
      if (node.shadowRoot) framesIn(node.shadowRoot,found)
    }
    return found
  }
  function shadowRootsIn(root, found = []) {
    if (!root?.querySelectorAll) return found
    if (root.shadowRoot) { found.push(root.shadowRoot); shadowRootsIn(root.shadowRoot,found) }
    for (const node of root.querySelectorAll('*')) {
      if (node.shadowRoot) {
        found.push(node.shadowRoot)
        shadowRootsIn(node.shadowRoot,found)
      }
    }
    return found
  }
  function applyFrame(frame, initial = false) {
    let record = routed.get(frame)
    if (!record) {
      record = { value: frame.style.getPropertyValue('pointer-events'),
        priority: frame.style.getPropertyPriority('pointer-events'), reapplies: 0 }
      // A frame inserted after arming whose style is already exactly our
      // correction was cloned from a corrected frame: keeping 'none' as its
      // own value would leave it unusable after the tool closes.
      if (!initial && record.value === 'none' && record.priority === 'important') {
        record.value = ''
        record.priority = ''
      }
      routed.set(frame,record)
      frames.push(frame)
      attach(signal,'abort',()=>frame.style.setProperty('pointer-events',record.value,record.priority),{once:true})
    }
    if (frame.style.getPropertyValue('pointer-events') !== 'none' ||
        frame.style.getPropertyPriority('pointer-events') !== 'important') {
      // Record the page's current value before correcting it, so closing
      // the tool restores what the page last chose, not an older snapshot.
      // Past the correction cap we stop correcting but keep recording, so
      // closing never puts back a value from before the cap.
      record.value = frame.style.getPropertyValue('pointer-events')
      record.priority = frame.style.getPropertyPriority('pointer-events')
      if (record.reapplies < 20) {
        record.reapplies++
        frame.style.setProperty('pointer-events','none','important')
      }
    }
  }
  if (!drawing) {
    for (const frame of framesIn(document)) applyFrame(frame,true)
    // A frame inserted after arming keeps taps in its own context unless the
    // same routing is applied to it when it appears.
    const inserted = new MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'attributes') {
          if (routed.has(record.target)) applyFrame(record.target)
          continue
        }
        for (const node of record.addedNodes) {
          if (node.localName === 'iframe') applyFrame(node)
          else if (node.nodeType === 1) {
            for (const frame of framesIn(node)) applyFrame(frame)
            for (const root of shadowRootsIn(node)) observeRoot(root)
          }
        }
        // Removed frames keep their record: the page may move a frame while
        // a tool is active, and re-insertion must restore the value recorded
        // before our own correction, never the correction itself.
        // visibleFrame() already skips frames no longer in the page.
      }
    })
    function observeRoot(root) {
      if (!root || observed.has(root)) return
      observed.add(root)
      try { watch(inserted,root,{childList:true,subtree:true,attributes:true,attributeFilter:['style']}) } catch { observed.delete(root) }
    }
    for (const root of shadowRootsIn(document)) observeRoot(root)
    observeRoot(document.documentElement ?? document.body)
    attach(signal,'abort',()=>unwatch(inserted),{once:true})
  }
  let target, edge, tables = []
  function pointer(event, click) {
    const start = path(event)[0]
    const [x,y] = point(event)
    let view
    if (click || target !== start) {
      view = localView(start,indexed(),x,y,frames,!click)
      tables = map(view.items.filter(item => item.role === 'table'),item => item.node)
    }
    const touch = event.pointerType === 'touch'
    const next = kind === 'block' && tableEdge(tables,x,y,touch ? undefined : edge)
    if (!click && start === target && next === edge && start !== document.documentElement && start !== document.body) return
    view ??= localView(start,indexed(),x,y,frames,!click)
    // Project the border onto its adjacent cell to keep the full level path.
    let node = hitTarget(view,start,x,y)
    if (next) {
      const {left,right,top,bottom} = rectOf(next)
      const inside = hitAt(document,Math.max(left+2,Math.min(x,right-2)),
        Math.max(top+2,Math.min(y,bottom-2)))
      node = next.contains(inside) ? inside : next
      view.add(node)
    }
    if (touch || next !== edge || node !== hover) {
      depth = next ? Math.max(0,levels(view,node).findIndex(item => item.node === next)) : 0
    }
    target = start
    edge = next
    if (click) return pickBlock(view,node)
    else outline(view,node,depth)
  }
  function hitTarget(view,start,x,y) {
    // An author may turn off hit testing on all visible descendants.
    const fallback = start === document.body || start === document.documentElement
    const hit = view.items.findLast(({node,box}) => {
      if (!fallback && node.localName !== 'iframe') return false
      const left = box.left+view.origin.left, top = box.top+view.origin.top
      return x>=left && x<=left+box.width && y>=top && y<=top+box.height
    })
    return hit?.node ?? start
  }
  function outline(view, node, index = hover === node ? depth : 0) {
    const chain = levels(view,node)
    hover = node
    depth = Math.max(0,Math.min(index,chain.length-1))
    const item = chain[depth]
    if (item) send({type:'hover',box:rect(item.box,view.origin),item:hoverRef(item)})
  }
  listen('keydown', event => {
    if (event.key === 'Escape') { stop(event); send({type:'cancel'}); return }
    if (event.key === 'Enter' && readText()) return stop(event)
    if (!['ArrowUp','ArrowDown','Enter'].includes(event.key)) return
    stop(event)
    const view = indexed()
    const step = event.key === 'ArrowUp' ? -1 : 1
    if (event.altKey && hover?.isConnected) { depth -= step; outline(localView(hover,view),hover); return }
    if (event.key === 'Enter') {
      const node = hover?.isConnected ? hover : view?.items[0]?.node ?? document.body.firstElementChild
      if (node) return pickBlock(localView(node,view),node)
      return send({type:'invalid'})
    }
    if (!view?.items.length) return
    keyboard = (keyboard + step + view.items.length) % view.items.length
    const item = view.items[keyboard]
    target = edge = undefined
    item.node.scrollIntoView({block:'nearest'})
    outline(localView(item.node,view),item.node)
  })
  listen('click', event => {
    stop(event)
    if (drawing) return
    const node = path(event)[0]
    if (words && event.detail) for (const frame of frames) {
      if (!visibleFrame(frame)) continue
      const {left,top,right,bottom} = rectOf(frame)
      if (event.clientX>=left && event.clientX<right && event.clientY>=top && event.clientY<bottom)
        return send({type:'invalid'})
    }
    const word = words && getSelection().isCollapsed ? selectWord(node,event,words) : undefined
    if (readText(word)) return
    if (kind !== 'block') return send({type:'invalid'})
    if (event.detail) return pointer(event,true)
    return pickBlock(localView(node,indexed()),node)
  })
  if (!drawing) {
    const drag = dragSelection(listen)
    listen('pointermove', event => {
      if (event.buttons) return drag(event)
      if (event.pointerType === "mouse") pointer(event,false)
    })
    return
  }
  draw(kind,listen,point,stop,send,signal,pickArea,indexed)
}
