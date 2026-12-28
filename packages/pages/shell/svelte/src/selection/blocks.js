import {caretOf,createRange,map,nextNode,rangeRects,rectOf,walkerOf} from './dom.js'

// A snapshot belongs to one reader root. Only descriptors, never DOM references,
// cross the boundary into a saved comment.
export function parent(node){
  return node.assignedSlot || node.parentElement || node.getRootNode().host
}

// Count wrappers even when they have no role. A single local view shares
// its visit allowance across hits, paths and sibling ordinal lookups.
export function visitBudget(){
  let remaining=8192
  return (depth=0)=>{
    if(depth>256 || --remaining<0) throw new RangeError('Traversal budget')
  }
}

export function* ancestors(view,node,next=parent){
  const visit=view.visit ?? visitBudget()
  for(let depth=1;node && node!==view.root;node=next(node)){
    visit(depth++)
    yield node
  }
}

const rendered=globalThis.HTMLElement && Function.call.bind(Object.getOwnPropertyDescriptor(HTMLElement.prototype,'innerText').get)
export function labelOf(node){
  // Use the original rendered label (including breaks, hidden runs and text
  // transforms) only after bounding the work, even on a single huge text node.
  const explicit=node.getAttribute('alt') || node.getAttribute('aria-label') ||
    (node.localName==='iframe' && node.title)
  const walker=walkerOf(node.ownerDocument,node,5)
  let text='', remaining=8192
  if(walker) for(let i=0;i<2048;i++){
    const child=nextNode(walker)
    if(!child){
      if(rendered && node instanceof HTMLElement) text=rendered(node)
      break
    }
    if(child.nodeType===3){
      if(text.length<320 && !['style','script'].includes(child.parentElement.localName))
        text+=child.substringData(0,320-text.length)
      if((remaining-=child.length)<0) break
    }
  }
  return (text || explicit || '').replace(/\s+/g,' ').trim().slice(0,320)
}

export function boxOf(node,origin){
  const {left,top,width,height}=rectOf(node)
  return {left:left-origin.left,top:top-origin.top,width,height}
}

export function bounds(boxes){
  const left=Math.min(...map(boxes,b=>b.left)), top=Math.min(...map(boxes,b=>b.top))
  return {left,top,width:Math.max(...map(boxes,b=>b.left+b.width))-left,
    height:Math.max(...map(boxes,b=>b.top+b.height))-top}
}

export function pathOf(root,node,positions,visit=visitBudget()){
  const parts=[]
  let ordered=false, depth=0
  while(node && node!==root){
    visit(++depth)
    const tag=node.localName
    if(node.id){
      parts.unshift('#'+(node.ownerDocument.defaultView.CSS?.escape(node.id) ?? node.id))
      const host=node.getRootNode().host
      if(!host) break
      parts.unshift('>>>')
      node=host
      continue
    }
    const container=node.parentNode
    if(container.childElementCount>128) ordered=true
    let index=positions?.get(node)
    if(!index && tag==='tr' && node.sectionRowIndex>=0) index=node.sectionRowIndex+1
    if(!index){
      index=1
      for(let prev=node.previousElementSibling;prev;prev=prev.previousElementSibling){
        visit()
        if(prev.localName===tag) index++
      }
      positions?.set(node,index)
    }
    parts.unshift(tag+':nth-of-type('+index+')')
    if(node.parentNode.host) parts.unshift('>>>')
    node=node.parentElement || node.parentNode.host
  }
  const path=parts.join(' > ').replaceAll(' > >>> > ',' >>> ') || ':scope'
  // Deep generated trees often repeat the same wrapper hundreds of times.
  // This path is opaque to the resolver. Never use it as a CSS selector.
  if(path.length>740) return compactPath(parts)
  return ordered ? ':scope > '+path : path
}

function compactPath(parts){
  const compact=[]
  for(let i=0;i<parts.length;){
    let j=i+1
    while(parts[j]===parts[i]) j++
    compact.push((j-i>1?(j-i)+'*':'')+parts[i].replace(/:nth-of-type\((\d+)\)$/,'/$1'))
    i=j
  }
  return ':scope > '+compact.join('>')
}

// Only upgrade old paths. A new structural reference must never become a
// text-only reference when a wide or deeply nested page gets shorter.
export function structuralPath(path){
  if(path.startsWith(':scope > ')) return path
  return path.length>740 ? compactPath(path.replaceAll(' >>> ',' > >>> > ').split(' > ')) : ':scope > '+path
}

// Logical positions, including holes left by rowspans. A grouped header can
// contribute to several columns and a merged body cell can have several labels.
export function tableGrid(table,check=()=>{}){
  let slots=0
  const rows=[...table.rows], grid=map(rows,()=>[]), cells=new Map()
  for(const [r,row] of rows.entries()){
    let c=0
    for(const cell of row.cells){
      check()
      while(grid[r][c]) c++
      const span=cell.rowSpan || row.parentElement.rows.length-row.sectionRowIndex
      const rowSpan=Math.min(span,row.parentElement.rows.length-row.sectionRowIndex)
      slots+=rowSpan*cell.colSpan
      if(slots>10000) throw new RangeError('Table budget')
      cells.set(cell,{row:r,column:c,rowSpan,columnSpan:cell.colSpan})
      for(let y=r;y<r+rowSpan;y++) for(let x=c;x<c+cell.colSpan;x++) grid[y][x]=cell
      c+=cell.colSpan
    }
  }
  const unique=nodes=>[...new Set(nodes.filter(Boolean))]
  for(const [cell,pos] of cells){
    check()
    const {row:r,column:c,rowSpan,columnSpan}=pos
    const isHead=cell.closest('thead') || (r===0 && cell.localName==='th' && cell.scope!=='row')
    const columns=unique(grid.slice(0,r+1).flatMap(line=>line.slice(c,c+columnSpan))
      .filter(n=>n?.localName==='th' && !n.scope.startsWith('row') && (n.closest('thead') || n.scope.startsWith('col') || cells.get(n).row===0)))
    const headers=isHead?[]:unique(map(grid.slice(r,r+rowSpan),line=>
      line.find(n=>n?.scope?.startsWith('row')) || line[0]))
    pos.columnHeader=map(columns,labelOf).join(' / ')
    pos.rowHeader=map(headers,labelOf).join(' / ')
    pos.columnKey=map(columns,n=>n.id).filter(Boolean).join('/')
    pos.rowKey=cell.parentElement.id
  }
  return cells
}

export function roleOf(node,children,root){
  const role=node.getAttribute('role')
  if(role && !['none','presentation','main','document'].includes(role)) return role
  const tag=node.localName
  if(/^h[1-6]$/.test(tag)) return 'heading'
  const semantic={td:'cell',th:node.scope==='row'?'rowheader':'columnheader',tr:'row',
    p:'paragraph',li:'listitem',ul:'list',ol:'list',a:'link',img:'img',figcaption:'caption',
    article:'card',section:'section',aside:'aside',header:'header',button:'button',figure:'figure',
    table:'table',blockquote:'quote',pre:'code',input:'input',video:'video',canvas:'img',svg:'img',iframe:'img'}
  if(semantic[tag]) return semantic[tag]
  if(tag!=='div' && !tag.includes('-')) return
  let own=false, remaining=32
  for(let n=node.firstChild;n && remaining--;n=n.nextSibling){
    if(n.nodeType===3 && n.substringData(0,256).trim()){ own=true; break }
  }
  if(!own && children.length===1){
    const box=rectOf(node), child=rectOf(children[0])
    if(['left','top','right','bottom'].every(key=>Math.abs(box[key]-child[key])<=4)) return
  }
  if(!own && !children.length) return
  if(!own && root.children.length===1 && node.parentElement===root) return
  return 'group'
}

// A caret can snap to a nearby line even in empty padding. Check the
// rendered characters on either side before giving the text priority.
function overText(doc,x,y){
  const caret=caretOf(doc,x,y)
  const text=caret?.offsetNode ?? caret?.startContainer
  if(text?.nodeType!==3) return false
  const offset=caret.offset ?? caret.startOffset
  const range=createRange(doc)
  range.setStart(text,Math.max(0,offset-1))
  range.setEnd(text,Math.min(text.length,offset+1))
  return [...rangeRects(range)].some(r=>x>=r.left && x<=r.right && y>=r.top && y<=r.bottom)
}

export function tableEdge(tables,x,y,previous){
  let hit, nearest=Infinity
  for(const table of tables){
    const {left,right,top,bottom}=rectOf(table)
    const distance=Math.max(left-x,x-right,top-y,y-bottom)
    const slack=table===previous?2:0
    if(distance < -4-slack || distance > 10+slack || Math.abs(distance)>=nearest) continue
    if(distance>0 && overText(table.ownerDocument,x,y)) continue
    nearest=Math.abs(distance)
    hit=table
  }
  return hit
}

export function levels(view,start){
  const result=[]
  let cell
  for(const node of ancestors(view,start)){
    const item=view.byNode.get(node)
    if(!item) continue
    if(item.role==='group' && (result.length || !item.text)) continue
    if(['section','card'].includes(item.role) && !node.getAttribute('aria-label') &&
      !node.getAttribute('aria-labelledby') && !node.querySelector(':scope > :is(h1,h2,h3,h4,h5,h6)')) continue
    if(item.table) cell=item
    if(item.role==='table' && cell){
      const {path,column,columnSpan}=cell.table
      const matches=view.items.filter(({table:t})=>t?.path===path && t.column<column+columnSpan && t.column+t.columnSpan>column)
      // Clip spanning headers to the chosen column's horizontal extent.
      result.push({...cell,role:'column',box:{...cell.box,top:item.box.top,height:item.box.height},
        text:cell.table.columnHeader || map(matches,n=>n.text).join(' ')})
    }
    result.push(item)
    if(item.role==='table' || (!cell && item.role!=='row' && !node.closest('table'))) break
  }
  return result
}

export function descriptor({id,role,text,path,table}){
  return {id,role,text,path,table}
}

export function matcher(saved){
  const structural=structuralPath(saved.path)
  return item=>{
    if(saved.role!=='column' && item.role!==saved.role) return false
    if(item.path.startsWith(':scope > ') || saved.path.startsWith(':scope > ')){
      if(item.path!==structural || item.id!==saved.id) return false
      if(saved.role==='column') return !!item.table && item.table.column===saved.table?.column &&
        item.table.columnHeader===saved.table.columnHeader
      return item.text===saved.text && item.table?.rowHeader===saved.table?.rowHeader &&
        item.table?.columnHeader===saved.table?.columnHeader
    }
    // A page can reuse an ID or row key while replacing the text underneath.
    if(saved.role!=='column' && item.text!==saved.text) return false
    if(saved.id && saved.role!=='column') return item.id===saved.id
    const t=saved.table, next=item.table
    if(t){
      if(!next || t.path!==next.path || t.columnSpan!==next.columnSpan) return false
      const sameColumn=t.columnKey ? t.columnKey===next.columnKey :
        t.columnHeader ? t.columnHeader===next.columnHeader : t.column===next.column
      if(!sameColumn) return false
      if(saved.role==='column') return next.row===t.row && (!t.rowKey || t.rowKey===next.rowKey)
      if(t.rowSpan!==next.rowSpan) return false
      if(t.rowKey && (t.columnKey || t.columnHeader)) return t.rowKey===next.rowKey
      if(t.rowHeader!==next.rowHeader) return false
      if(t.rowHeader && t.columnHeader) return true
    }
    if(!saved.text && saved.role==='img') return !item.text && item.path===saved.path
    return !!saved.text
  }
}

export function resolveItem(view,saved){
  const matches=view.items.filter(matcher(saved))
  if(matches.length!==1) return
  // The shell has the same snapshot without DOM nodes. Derive the column
  // extent from the captured table box just as levels() does in the frame.
  if(saved.role==='column' && !matches[0].node){
    const cell=matches[0], table=view.items.find(i=>i.path===cell.table?.path)
    if(!table) return
    return {...cell,role:'column',box:{...cell.box,top:table.box.top,height:table.box.height}}
  }
  if(saved.role==='column') return levels(view,matches[0].node).find(i=>i.role==='column')
  return matches[0]
}
