import {boxOf,label,pathOf,roleOf,tableGrid} from './blocks.js'
import {rectOf} from './dom.js'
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
  const item={node,role,box,id:node.id,text:yield* label(node,indexing),path}
  if(node.localName==='td' || node.localName==='th'){
    const table=node.closest('table')
    if(table && node.cellIndex>=0 && node.parentElement.rowIndex>=0){
      item.table={...cellPosition(table,node,view),path:pathOf(view.root,table,view.positions,view.visit)}
    }
  }
  return item
}
