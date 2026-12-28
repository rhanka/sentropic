import {parent} from './blocks.js'
import {createView,measure,visible} from './measure.js'

// Input never waits for the background index. Keep this view local to the
// gesture. In particular it cannot establish uniqueness for a saved pin.
export function localView(start,x,y,frames=[]){
  const view=createView(document.body)
  const seen=new Set()
  function add(node){
    if(node?.nodeType===3) node=node.parentElement
    for(;node && node!==view.root && node!==document.documentElement;node=parent(node)){
      if(seen.has(node) || view.items.length>=96) break
      seen.add(node)
      if(visible(node)) measure(view,node)
    }
  }
  function hit(left,top){
    let node=document.elementFromPoint(left,top)
    while(node?.shadowRoot){
      const next=node.shadowRoot.elementFromPoint(left,top)
      if(!next || next===node) break
      node=next
    }
    if(node===document.body || node===document.documentElement){
      // A publication can disable pointer hit testing on all descendants.
      const caret=document.caretPositionFromPoint?.(left,top) ?? document.caretRangeFromPoint?.(left,top)
      add(caret?.offsetNode ?? caret?.startContainer)
      for(const child of document.body.children){
        if(seen.size>=32) break
        add(child)
      }
    }
    add(node)
  }
  view.add=add
  view.hit=hit
  if(start) add(start)
  if(x!==undefined){
    for(const frame of frames){
      const r=frame.getBoundingClientRect()
      if(x>=r.left && x<=r.right && y>=r.top && y<=r.bottom) add(frame)
    }
    if(start===document.body || start===document.documentElement) hit(x,y)
    // A table's outer edge can be just beyond the element at the pointer.
    if(!start.closest?.('table')){
      for(const [a,b] of [[-10,0],[10,0],[0,-10],[0,10]]){
        const table=document.elementFromPoint(x+a,y+b)?.closest('table')
        if(table) add(table)
      }
    }
  }
  return view
}

export function areaView(points,range){
  const view=localView(range?.startContainer)
  if(range && range.startContainer===range.endContainer && view.items.length) return view
  if(range) view.add(range.endContainer)
  const xs=points.map(p=>p[0]), ys=points.map(p=>p[1])
  const left=Math.min(...xs), top=Math.min(...ys)
  const width=Math.max(...xs)-left, height=Math.max(...ys)-top
  // Sample inside the stroke bounds, then test the real polygon against
  // the resulting blocks. Do not enumerate off-screen siblings.
  const nx=Math.min(6,Math.ceil(width/40)), ny=Math.min(12,Math.ceil(height/14))
  for(let y=0;y<=ny;y++) for(let x=0;x<=nx;x++)
    view.hit(left+width*x/(nx||1),top+height*y/(ny||1))
  return view
}
