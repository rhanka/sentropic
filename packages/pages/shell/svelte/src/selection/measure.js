import {boxOf,label,pathOf,roleOf,tableGrid} from './blocks.js'
import {rectOf,setTimeout} from './dom.js'
export {visible} from './blocks.js'

// Reuse a completed survey. Before it finishes, only hover may use a
// partial grid. A saved pick needs the same logical slots as its replay.
function cellPosition(table,cell,view){
  const grid=view.indexed?.get(table) ?? view.tables.get(table)
  if(grid) return grid(cell)
  const steps=tableGrid(table,view.tables,view.hover)
  while(!steps.next().done) {}
  return view.tables.get(table)(cell)
}

export function createView(root){
  return {root,origin:rectOf(root),items:[],byNode:new Map(),
    positions:new WeakMap(),tables:new WeakMap()}
}

export function measure(view,node){
  const item=measurement(view,node,false).next().value
  if(item){
    view.items.push(item)
    view.byNode.set(node,item)
  }
  return item
}

// Advance at most 32 of the survey's 256-visit chunks during input. A
// hidden prefix can exhaust that allowance before the first visible word.
function readLabel(item,steps){
  for(let i=0;i<32;i++){
    const step=steps.next()
    if(step.done){
      item.text=step.value
      return true
    }
  }
}

export async function finishLabels(view,signal){
  // Bound total slices as well as work per slice. Never save a truncated
  // descriptor that would match different text on replay.
  let remaining=8
  for(const [item,steps] of view.pending){
    do {
      if (!remaining--) return false
      await new Promise(resolve=>setTimeout(resolve,0))
      if(signal.aborted || view.root!==document.body || !item.node.isConnected) return false
    } while(!readLabel(item,steps))
  }
  return true
}

export function* measurement(view,node,indexing,defer=indexing){
  const children=(node.shadowRoot||node).children
  const role=yield* roleOf(node,children,view.root,indexing)
  if(!role) return
  const path=pathOf(view.root,node,view.positions,view.visit)
  // A structural reference cannot match a different path. Defer layout,
  // table metadata and text for these entries until the parent requests them.
  if(defer && path.startsWith(':scope > ')){
    return {node,role,path,id:'',text:''}
  }
  const box=boxOf(node,view.origin)
  if(!box.width || !box.height) return
  const item={node,role,box,id:node.id,text:'',path}
  if(indexing || view.hover) item.text=yield* label(node,indexing)
  else {
    const steps=label(node,true)
    if(!readLabel(item,steps)) (view.pending??=[]).push([item,steps])
  }
  if(node.localName==='td' || node.localName==='th'){
    const table=node.closest('table')
    if(table && node.cellIndex>=0 && node.parentElement.rowIndex>=0){
      item.table={...cellPosition(table,node,view),path:pathOf(view.root,table,view.positions,view.visit)}
    }
  }
  return item
}
