import {caretOf,createRange,map,rangeRects,rectOf,styleOf} from './dom.js'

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

const {HTMLElement}=globalThis
const rendered=HTMLElement && Function.call.bind(Object.getOwnPropertyDescriptor(HTMLElement.prototype,'innerText').get)
const normalize=text=>text.replace(/\s+/g,' ').trimStart()

// Never ask the browser for the entire rendered text of a multi-MB root.
// Stop at the saved prefix, preserving inline words and block boundaries.
function* prefix(node,indexing){
  let text='', work=0
  function* read(n,depth){
    if(depth>256 || text.length>256) return
    if(++work%256===0 && indexing) yield
    if(n.nodeType===3){
      for(let i=0;i<n.length && text.length<=256;i+=1024){
        text=normalize(text+n.substringData(i,1024))
        if(++work%64===0 && indexing) yield
        if(!indexing && work>=2048) break
      }
    }else if(n.nodeType===1 && !n.hidden){
      const style=styleOf(n)
      if(style.display==='none' || style.visibility!=='visible') return
      const space=n.localName==='br' || !/^(inline|contents)/.test(style.display)
      if(space) text=normalize(text+' ')
      for(let c=n.firstChild;c && (indexing || work<2048) && text.length<=256;c=c.nextSibling)
        yield* read(c,depth+1)
      if(space) text=normalize(text+' ')
    }
  }
  yield* read(node,0)
  return text
}

export function visible(node){
  if(node.hidden || ['script','style','template','noscript'].includes(node.localName)) return false
  const style=styleOf(node)
  return style.display!=='none' && style.visibility==='visible' && style.contentVisibility!=='hidden'
}

// Count visible content as in the original snapshot. A hidden subtree can
// be very large without changing layout, transforms or the rendered label.
function* fits(node,indexing){
  let child=node.firstChild, steps=0, nodes=0, remaining=500000
  while(child){
    if(++steps%256===0 && indexing) yield
    if(!indexing && steps>8192) return false
    if(child.nodeType!==1 || visible(child)){
      if(++nodes>4000 || (child.nodeType===3 && (remaining-=child.length)<0)) return false
      if(child.firstChild){
        child=child.firstChild
        continue
      }
    }
    while(child!==node && !child.nextSibling) child=child.parentNode
    if(child===node) break
    child=child.nextSibling
  }
  return true
}

const explicitLabel=node=>node.getAttribute('alt') || node.getAttribute('aria-label')

export function* label(node,indexing){
  const html=rendered && node instanceof HTMLElement
  // SVG has no innerText. Its accessible name precedes descendant text.
  const text=(!html && explicitLabel(node)) || ((yield* fits(node,indexing)) ?
    (html ? rendered(node) : node.textContent) : yield* prefix(node,indexing))
  const value=text?.trim() || explicitLabel(node) ||
    (node.localName==='iframe' && node.title) || ''
  let result=''
  for(let i=0;i<value.length && result.length<=256;i+=1024)
    result=normalize(result+value.slice(i,i+1024))
  return result.trimEnd().slice(0,256)
}
const labelOf=node=>label(node).next().value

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
export function* tableGrid(table,tables,hover=false){
  const grid=[], cells=new Map(), heads=[]
  let slots=0, r=0
  // Keep the same logical slots as the original snapshot. Only header
  // cells contribute to the column label, in document order, once each.
  // Without spans or headers, rowIndex, cellIndex and the first cell
  // already give the complete grid. Avoid allocating slots for plain data.
  const rows=table.querySelector('th,[scope],[rowspan],[colspan]') ? table.rows : []
  rows: for(const row of rows){
    let c=0
    const line=grid[r]??=[]
    for(const cell of row.cells){
      while(line[c]) c++
      const left=cell.rowSpan===1?1:row.parentElement.rows.length-row.sectionRowIndex
      const rowSpan=Math.min(cell.rowSpan||left,left), columnSpan=cell.colSpan
      slots+=rowSpan*columnSpan
      if(slots>10000 || (hover && cells.size>=128)) break rows
      const pos={row:r,column:c,rowSpan,columnSpan}
      cells.set(cell,pos)
      if(cell.localName==='th' && !cell.scope.startsWith('row') &&
        (r===0 || cell.closest('thead') || cell.scope.startsWith('col'))) heads.push(cell)
      for(let y=r;y<r+rowSpan;y++){
        const slots=grid[y]??=[]
        for(let x=c;x<c+columnSpan;x++) slots[x]=cell
      }
      c+=columnSpan
      if(!hover && cells.size%64===0) yield
    }
    r++
    if(hover && r>=32) break
    if(!hover && r%64===0) yield
  }
  tables.set(table,cell=>{
    const row=cell.parentElement
    const pos=cells.get(cell) ?? {row:row.rowIndex,column:cell.cellIndex,rowSpan:cell.rowSpan||1,columnSpan:cell.colSpan}
    const {row:r,column:c,columnSpan,rowSpan}=pos
    const columns=heads.filter(n=>{
      const h=cells.get(n)
      return h.row<=r && h.column<c+columnSpan && h.column+h.columnSpan>c
    })
    const isHead=cell.closest('thead') || (r===0 && cell.localName==='th' && cell.scope!=='row')
    const headers=isHead?[]:[...new Set(map(grid.slice(r,r+rowSpan),line=>
      line.find(n=>n?.scope.startsWith('row')) || line[0]).filter(Boolean))]
    if(!isHead && !headers.length) headers.push(row.cells[0])
    return {...pos,columnHeader:map(columns,labelOf).join(' / '),rowHeader:map(headers,labelOf).join(' / '),
      columnKey:map(columns,n=>n.id).filter(Boolean).join('/'),rowKey:row.id}
  })
}

export function* roleOf(node,children,root,indexing){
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
  let own=false, work=0
  for(let n=node.firstChild;n;n=n.nextSibling){
    if(++work%256===0 && indexing) yield
    if(!indexing && work>8192) break
    if(n.nodeType===3 && /\S/.test(n.data)){ own=true; break }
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

export function brief(item) {
  const ref = descriptor(item)
  ref.text = ref.text.slice(0, 256)
  if (ref.table) {
    ref.table = { ...ref.table }
    for (const key of ['columnHeader','rowHeader','columnKey','rowKey']) ref.table[key] = ref.table[key].slice(0,160)
  }
  return ref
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
      // A cell ID stops its own path before the table. Its table path can
      // still have acquired the structural prefix independently.
      if(!next || t.columnSpan!==next.columnSpan) return false
      if(t.path!==next.path && structuralPath(t.path)!==next.path) return false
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
