import {boxOf,label,pathOf,roleOf,tableGrid} from './blocks.js'
import {rectOf,styleOf} from './dom.js'

export function visible(node){
  if(node.hidden || ['script','style','template','noscript'].includes(node.localName)) return false
  const style=styleOf(node)
  return style.display!=='none' && style.visibility==='visible' && style.contentVisibility!=='hidden'
}

// Pointer input needs a bounded local grid before the idle survey completes.
function cellPosition(table,cell,view){
  if(!view.tables.has(table)) tableGrid(table,view.tables,true).next()
  return view.tables.get(table)(cell)
}

export function createView(root){
  return {root,origin:rectOf(root),items:[],byNode:new Map(),
    positions:new WeakMap(),tables:new WeakMap()}
}

export function measure(view,node){
  return measurement(view,node,false).next().value
}

export function* measurement(view,node,indexing){
  const children=(node.shadowRoot||node).children
  const role=yield* roleOf(node,children,view.root,indexing)
  if(!role) return
  const path=pathOf(view.root,node,view.positions,view.visit)
  // A structural reference cannot match a different path. Defer layout,
  // table metadata and text for these entries until the parent requests them.
  if(indexing && path.startsWith(':scope > ')){
    const candidate={node,role,path,id:'',text:''}
    view.items.push(candidate)
    return candidate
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
  view.items.push(item)
  view.byNode.set(node,item)
  return item
}
