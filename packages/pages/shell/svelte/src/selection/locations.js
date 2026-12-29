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
