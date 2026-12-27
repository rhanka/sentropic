// A snapshot belongs to one reader root. Only descriptors, never DOM references,
// cross the boundary into a saved comment.
export function parent(node){
  return node.assignedSlot || node.parentElement || node.getRootNode().host
}

export function labelOf(node){
  return (node.innerText || node.getAttribute('alt') || node.getAttribute('aria-label') ||
    node.textContent || '').replace(/\s+/g,' ').trim()
}

export function boxOf(node,origin){
  const {left,top,width,height}=node.getBoundingClientRect()
  return {left:left-origin.left,top:top-origin.top,width,height}
}

export function bounds(boxes){
  const left=Math.min(...boxes.map(b=>b.left)), top=Math.min(...boxes.map(b=>b.top))
  return {left,top,width:Math.max(...boxes.map(b=>b.left+b.width))-left,
    height:Math.max(...boxes.map(b=>b.top+b.height))-top}
}

export function pathOf(root,node){
  const parts=[]
  while(node && node!==root){
    const tag=node.localName
    if(node.id){
      parts.unshift('#'+(node.ownerDocument.defaultView.CSS?.escape(node.id) ?? node.id))
      const host=node.getRootNode().host
      if(!host) break
      parts.unshift('>>>')
      node=host
      continue
    }
    let index=1
    for(let prev=node.previousElementSibling;prev;prev=prev.previousElementSibling)
      if(prev.localName===tag) index++
    parts.unshift(tag+':nth-of-type('+index+')')
    if(node.parentNode.host) parts.unshift('>>>')
    node=node.parentElement || node.parentNode.host
  }
  return parts.join(' > ').replaceAll(' > >>> > ',' >>> ') || ':scope'
}

// Logical positions, including holes left by rowspans. A grouped header can
// contribute to several columns and a merged body cell can have several labels.
export function tableGrid(table){
  const rows=[...table.rows], grid=rows.map(()=>[]), cells=new Map()
  for(const [r,row] of rows.entries()){
    let c=0
    for(const cell of row.cells){
      while(grid[r][c]) c++
      const span=cell.rowSpan || row.parentElement.rows.length-row.sectionRowIndex
      const rowSpan=Math.min(span,row.parentElement.rows.length-row.sectionRowIndex)
      cells.set(cell,{row:r,column:c,rowSpan,columnSpan:cell.colSpan})
      for(let y=r;y<r+rowSpan;y++) for(let x=c;x<c+cell.colSpan;x++) grid[y][x]=cell
      c+=cell.colSpan
    }
  }
  const unique=nodes=>[...new Set(nodes.filter(Boolean))]
  for(const [cell,pos] of cells){
    const {row:r,column:c,rowSpan,columnSpan}=pos
    const isHead=cell.closest('thead') || (r===0 && cell.localName==='th' && cell.scope!=='row')
    const columns=unique(grid.slice(0,r+1).flatMap(line=>line.slice(c,c+columnSpan))
      .filter(n=>n?.localName==='th' && !n.scope.startsWith('row') && (n.closest('thead') || n.scope.startsWith('col') || cells.get(n).row===0)))
    const headers=isHead?[]:unique(grid.slice(r,r+rowSpan).map(line=>
      line.find(n=>n?.scope?.startsWith('row')) || line[0]))
    pos.columnHeader=columns.map(labelOf).join(' / ')
    pos.rowHeader=headers.map(labelOf).join(' / ')
    pos.columnKey=columns.map(n=>n.id).filter(Boolean).join('/')
    pos.rowKey=cell.parentElement.id
  }
  return cells
}

function roleOf(node,children,root){
  const role=node.getAttribute('role')
  if(role && !['none','presentation','main','document'].includes(role)) return role
  const tag=node.localName
  if(/^h[1-6]$/.test(tag)) return 'heading'
  const semantic={td:'cell',th:node.scope==='row'?'rowheader':'columnheader',tr:'row',
    p:'paragraph',li:'listitem',ul:'list',ol:'list',a:'link',img:'img',figcaption:'caption',
    article:'card',section:'section',aside:'aside',header:'header',button:'button',figure:'figure',
    table:'table',blockquote:'quote',pre:'code',input:'input',video:'video',canvas:'img'}
  if(semantic[tag]) return semantic[tag]
  if(tag!=='div' && !tag.includes('-')) return
  const own=[...node.childNodes].some(n=>n.nodeType===3 && n.data.trim())
  if(!own && children.length===1){
    const box=node.getBoundingClientRect(), child=children[0].getBoundingClientRect()
    if(['left','top','right','bottom'].every(key=>Math.abs(box[key]-child[key])<=4)) return
  }
  if(!own && !children.length) return
  if(!own && root.children.length===1 && node.parentElement===root) return
  return 'group'
}

export function snapshot(root){
  const origin=root.getBoundingClientRect()
  const items=[], byNode=new Map(), tables=new Map()
  function visit(node){
    const children=node.localName==='slot'?node.assignedElements({flatten:true}):(node.shadowRoot||node).children
    const role=roleOf(node,children,root)
    const box=boxOf(node,origin)
    if(role && box.width && box.height && node.ownerDocument.defaultView.getComputedStyle(node).visibility==='visible'){
      const item={node,role,box,text:labelOf(node),path:pathOf(root,node),id:node.id}
      if(role==='table' && node.rows) tables.set(node,tableGrid(node))
      const table=node.closest('table')
      const cell=tables.get(table)?.get(node)
      if(cell) item.table={...cell,path:pathOf(root,table)}
      items.push(item)
      byNode.set(node,item)
    }
    if(role!=='img' && role!=='button') for(const child of children) visit(child)
  }
  for(const child of (root.shadowRoot||root).children) visit(child)
  return {root,items,byNode,origin}
}

