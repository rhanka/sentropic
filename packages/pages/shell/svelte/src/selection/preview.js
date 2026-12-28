import {ancestors,boxOf} from './blocks.js'
import {localWords} from './text.js'
import {createRange,map,now,rangeRect,styleOf} from './dom.js'

// Paint the local reading surface, with native line breaks, into a bounded PNG.
// No screen capture, cloned page, external image fetch or network fallback.
export function preview(view,points,asCanvas=false){
  const doc=view.root.ownerDocument, win=doc.defaultView
  const xs=map(points,p=>p[0]),ys=map(points,p=>p[1])
  const left=Math.min(...xs)-16,top=Math.min(...ys)-16
  const width=Math.max(...xs)-left+16,height=Math.max(...ys)-top+16
  const scale=Math.min(2,560/width,340/height)
  const canvas=doc.createElement('canvas')
  canvas.width=Math.ceil(width*scale)
  canvas.height=Math.ceil(height*scale)
  const ctx=canvas.getContext('2d')
  ctx.fillStyle=styleOf(doc.body).backgroundColor
  ctx.fillRect(0,0,canvas.width,canvas.height)
  ctx.scale(scale,scale)
  ctx.translate(-left,-top)
  const range=createRange(doc)
  const deadline=now()+24
  function paint(node,depth=1){
    if(depth>256) throw new RangeError('Preview depth')
    if(now()>deadline) throw new RangeError('Preview budget')
    const box=boxOf(node,view.origin),style=styleOf(node)
    if(box.left+box.width<left || box.left>left+width || box.top+box.height<top || box.top>top+height ||
        style.visibility!=='visible' || style.display==='none') return
    ctx.fillStyle=style.backgroundColor
    ctx.fillRect(box.left,box.top,box.width,box.height)
    const border=parseFloat(style.borderBottomWidth)
    ctx.fillStyle=style.borderBottomColor
    ctx.fillRect(box.left,box.top+box.height-border,box.width,border)
    if(node.localName==='img' && node.complete && node.naturalWidth && node.currentSrc.startsWith('data:image/')){
      ctx.drawImage(node,box.left,box.top,box.width,box.height)
      return
    }
    if(node.localName==='svg'){
      ctx.save()
      ctx.translate(box.left,box.top)
      ctx.scale(box.width/24,box.height/24)
      ctx.strokeStyle=style.color
      ctx.lineWidth=2
      ctx.lineJoin=ctx.lineCap='round'
      for(const path of node.querySelectorAll('path[d]')) ctx.stroke(new win.Path2D(path.getAttribute('d')))
      ctx.restore()
      return
    }
    for(const child of (node.shadowRoot||node).childNodes){
      if(child.nodeType===1) paint(child,depth+1)
      if(child.nodeType!==3) continue
      ctx.font=style.fontWeight+' '+style.fontSize+' '+style.fontFamily
      ctx.textBaseline='middle'
      ctx.fillStyle=style.color
      for(const word of localWords(child,left+width/2+view.origin.left,top+height/2+view.origin.top)){
        if(now()>deadline) throw new RangeError('Preview budget')
        range.setStart(child,word.index)
        range.setEnd(child,word.index+word[0].length)
        const rect=rangeRect(range)
        ctx.fillText(word[0],rect.left-view.origin.left,rect.top-view.origin.top+rect.height/2,rect.width)
      }
    }
  }
  // Start with the blocks under the stroke. Walking from the body would
  // revisit every sibling before reaching the selected part of a long page.
  const parents=new Set()
  for(const {node} of view.items){
    for(const n of ancestors(view,node.parentElement,p=>p.parentElement)) parents.add(n)
  }
  for(const {node} of view.items) if(!parents.has(node)) paint(node)
  ctx.beginPath()
  for(const [x,y] of points) ctx.lineTo(x,y)
  ctx.closePath()
  ctx.lineWidth=3/scale
  ctx.strokeStyle='#edaa13'
  ctx.fillStyle='rgba(254,203,55,.15)'
  ctx.fill()
  ctx.stroke()
  return asCanvas ? canvas : canvas.toDataURL()
}
