import {attach,map,method} from './dom.js'
import {areaView} from './local.js'
import {corners} from './shapes.js'

const capturePointer = method(Element,'setPointerCapture')

export function draw(kind,listen,point,stop,send,signal,pickArea,indexed) {
  const surface = document.createElement('canvas')
  surface.width = innerWidth
  surface.height = innerHeight
  // CSSOM properties work under a strict style-src. Override author resets
  // only on this temporary, reader-owned drawing surface.
  for (const [key,value] of Object.entries({
    all:'initial',display:'block',position:'fixed',inset:'0','z-index':'2147483647',
    'touch-action':'none','pointer-events':'auto',cursor:'crosshair',
    width:'100vw',height:'100vh',visibility:'visible',
  })) surface.style.setProperty(key,value,'important')
  document.documentElement.append(surface)
  const ctx = surface.getContext('2d')
  attach(signal,'abort',()=>surface.remove(),{once:true})
  let stroke, pointer
  listen('pointerdown',event=>{
    if (!event.isPrimary || event.button !== 0) return
    stop(event)
    pointer = event.pointerId
    capturePointer(surface,pointer)
    stroke = [point(event)]
  })
  listen('pointermove',event=>{
    if (!stroke || event.pointerId !== pointer) return
    stop(event)
    const [x,y] = point(event)
    const [a,b] = stroke.at(-1)
    if (Math.hypot(x-a,y-b) < 3) return
    stroke.push([x,y])
    if (stroke.length > 96) stroke = stroke.filter((_,i)=>i%2===0)
    ctx.clearRect(0,0,surface.width,surface.height)
    ctx.beginPath()
    for (const [u,v] of corners(stroke,kind)) ctx.lineTo(u,v)
    ctx.closePath()
    ctx.strokeStyle = '#edaa13'
    ctx.lineWidth = 3
    ctx.fillStyle = 'rgba(254,203,55,.15)'
    ctx.fill()
    ctx.stroke()
  })
  listen('pointercancel',()=>{stroke=null;ctx.clearRect(0,0,surface.width,surface.height)})
  listen('pointerup',async event=>{
    if (!stroke || event.pointerId !== pointer) return
    stop(event)
    stroke.push(point(event))
    const count = Math.min(stroke.length,24)
    const sampled = Array.from({length:count},(_,i)=>stroke[Math.round(i*(stroke.length-1)/(count-1))])
    stroke = null
    const points = corners(sampled,kind)
    surface.style.setProperty('pointer-events','none','important')
    try {
      // Word measurements also need the caret under the stroke.
      const view = areaView(points,indexed())
      await pickArea(view,map(points,([x,y])=>[x-view.origin.left,y-view.origin.top]))
    } finally {
      surface.style.setProperty('pointer-events','auto','important')
    }
  })
}
