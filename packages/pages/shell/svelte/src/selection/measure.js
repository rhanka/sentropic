import {boxOf,labelOf,pathOf,roleOf,tableGrid} from './blocks.js'
import {rectOf,styleOf} from './dom.js'

export function visible(node){
  if(node.hidden || ['script','style','template','noscript'].includes(node.localName)) return false
  const style=styleOf(node)
  return style.display!=='none' && style.visibility==='visible' && style.contentVisibility!=='hidden'
}

// Preserve span-aware levels on ordinary tables. For long grids, consulting
// the entire rows collection or building a slot per cell defeats a local pick.
function cellPosition(table,cell,view){
  let grid=view.tables.get(table)
  if(!grid){
    grid=new Map()
    // A short header can still have multiple tiers over thousands of rows.
    for(const part of [table,table.tHead]){
      if(!part || part.rows.length>32) continue
      let cells=0
      for(const row of part.rows) cells+=row.cells.length
      if(cells<=128){
        try { grid=tableGrid(part); break } catch { /* Very large spans. */ }
      }
    }
    view.tables.set(table,grid)
  }
  const position=grid.get(cell)
  if(position) return position
  const row=cell.parentElement
  const column=cell.cellIndex
  const header=(table.tHead?.rows[0] ?? table.rows[0])?.cells[column]
  const columnHeader=header?.localName==='th' ? header : undefined
  const isHead=cell.closest('thead') || (row.rowIndex===0 && cell.localName==='th' && cell.scope!=='row')
  const rowHeader=!isHead && row.cells[0]
  return {row:row.rowIndex,column,rowSpan:cell.rowSpan || 1,columnSpan:cell.colSpan,
    columnHeader:columnHeader ? labelOf(columnHeader) : '',columnKey:columnHeader?.id || '',
    rowHeader:rowHeader ? labelOf(rowHeader) : '',rowKey:row.id}
}

export function createView(root){
  return {root,origin:rectOf(root),items:[],byNode:new Map(),
    positions:new WeakMap(),tables:new WeakMap()}
}

export function measure(view,node,indexing=false){
  const children=(node.shadowRoot||node).children
  const role=roleOf(node,children,view.root)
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
  const item={node,role,box,id:node.id,text:labelOf(node),path}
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
