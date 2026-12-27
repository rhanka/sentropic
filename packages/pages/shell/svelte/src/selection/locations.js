import {resolveItem,bounds,boxOf} from './blocks.js'
import {project} from './shapes.js'
import {textRange} from './text.js'

export function locate(view,row,quote){
  if(!view || !row || row.moved) return
  if(row.shape){
    const points=project(view,row.shape)
    if(!points) return
    const box=bounds(points.map(([left,top])=>({left,top,width:0,height:0})))
    return {points,box}
  }
  if(row.anchor) return resolveItem(view,row.anchor)
  if(quote){
    const range=textRange(view.root,row,quote)
    if(range) return {range,box:boxOf(range,view.origin)}
    return
  }
  return view.items.find(item=>item.id===row.block)
}

export function pinPositions(rows,location,width){
  const pins=[]
  for(const row of rows){
    const box=location(row)?.box
    if(!box) continue
    // Keep the outer gutter for full-width blocks. A nested pin marks the
    // upper-right corner of its own selection, including a single cell.
    const nested=!!(row.anchor?.table || row.shape || row.anchor && box.width<width-2)
    const size=nested?22:32
    const left=nested?box.left+box.width-size/2:width+10
    let top=nested?box.top-size/2:box.top+Math.min(12,box.height/2-size/2)
    for(const other of pins.toSorted((a,b)=>a.top-b.top)){
      if(left<other.left+other.size+3 && left+size+3>other.left &&
         top<other.top+other.size+3 && top+size+3>other.top) top=other.top+other.size+3
    }
    pins.push({row,top,left,size})
  }
  return pins
}
