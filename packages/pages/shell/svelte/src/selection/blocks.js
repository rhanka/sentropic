// A snapshot belongs to one reader root. Only descriptors, never DOM references,
// cross the boundary into a saved comment.
export function parent(node){
  return node.assignedSlot || node.parentElement || node.getRootNode().host
}

export function labelOf(node){
  // innerText on a table or article can flatten megabytes on a pointer event.
  const explicit=node.getAttribute('alt') || node.getAttribute('aria-label') ||
    (node.localName==='iframe' && node.title)
  const walker=node.ownerDocument?.createTreeWalker(node,5)
  let text=''
  if(walker) for(let i=0;i<48 && text.length<320;i++){
    const child=walker.nextNode()
    if(!child) break
    if(child.nodeType===3 && !['style','script'].includes(child.parentElement.localName))
      text+=child.substringData(0,320-text.length)
  }
  return (text.trim() || explicit || '').slice(0,320).replace(/\s+/g,' ').trim()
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

export function pathOf(root,node,positions){
  const parts=[]
  let ordered=false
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
    const container=node.parentNode
    if(container.childElementCount>128) ordered=true
    let index=positions?.get(node)
    if(!index){
      index=1
      for(let prev=node.previousElementSibling;prev;prev=prev.previousElementSibling)
        if(prev.localName===tag) index++
      positions?.set(node,index)
    }
    parts.unshift(tag+':nth-of-type('+index+')')
    if(node.parentNode.host) parts.unshift('>>>')
    node=node.parentElement || node.parentNode.host
  }
  const path=parts.join(' > ').replaceAll(' > >>> > ',' >>> ') || ':scope'
  // Deep generated trees often repeat the same wrapper hundreds of times.
  // This path is opaque to the resolver. Never use it as a CSS selector.
  if(path.length>740){
    const compact=[]
    for(let i=0;i<parts.length;){
      let j=i+1
      while(parts[j]===parts[i]) j++
      compact.push((j-i>1?(j-i)+'*':'')+parts[i].replace(/:nth-of-type\((\d+)\)$/,'/$1'))
      i=j
    }
    return ':scope > '+compact.join('>')
  }
  return ordered ? ':scope > '+path : path
}

// Logical positions, including holes left by rowspans. A grouped header can
// contribute to several columns and a merged body cell can have several labels.
export function tableGrid(table,check=()=>{}){
  let slots=0
  const rows=[...table.rows], grid=rows.map(()=>[]), cells=new Map()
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
    const headers=isHead?[]:unique(grid.slice(r,r+rowSpan).map(line=>
      line.find(n=>n?.scope?.startsWith('row')) || line[0]))
    pos.columnHeader=columns.map(labelOf).join(' / ')
    pos.rowHeader=headers.map(labelOf).join(' / ')
    pos.columnKey=columns.map(n=>n.id).filter(Boolean).join('/')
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
    const box=node.getBoundingClientRect(), child=children[0].getBoundingClientRect()
    if(['left','top','right','bottom'].every(key=>Math.abs(box[key]-child[key])<=4)) return
  }
  if(!own && !children.length) return
  if(!own && root.children.length===1 && node.parentElement===root) return
  return 'group'
}

export function snapshot(root){
  // Bound visible content before measuring boxes. The deadline also covers
  // checking skipped siblings, even if none of them consume the element cap.
  const skipped=new WeakSet()
  const positions=new WeakMap()
  const deadline=performance.now()+24
  let nodes=0, elements=0, chars=0, scanned=0, windowed=false
  function check(){
    if(performance.now()>deadline) throw new RangeError('Snapshot budget')
  }
  function count(node,depth){
    check()
    if(node.nodeType===1){
      if(node.hidden || ['script','style','template','noscript'].includes(node.localName)){
        skipped.add(node)
        return
      }
      const style=node.ownerDocument?.defaultView?.getComputedStyle(node)
      if(style && (style.display==='none' || style.visibility!=='visible' || style.contentVisibility==='hidden')){
        skipped.add(node)
        return
      }
    }
    if(depth>64 || ++nodes>4000) throw new RangeError('Document budget')
    if(node.nodeType===1 && ++elements>1000) throw new RangeError('Element budget')
    chars+=node.nodeType===3 ? node.length : (node.id?.length||0)
    if(chars>500000) throw new RangeError('Text budget')
    if(node.shadowRoot) count(node.shadowRoot,depth+1)
    // A long list can exceed the descriptor budget by many screens. Keep
    // absolute sibling positions but measure only the rows near the viewport.
    const height=node.ownerDocument?.defaultView?.innerHeight
    const longList=node.childElementCount>1000 && height && node.scrollHeight>height*3 && !node.closest('table')
    if(longList) windowed=true
    // Count siblings once per snapshot. Even hidden siblings affect nth-of-type.
    let counts
    for(let child=node.firstChild;child;child=child.nextSibling){
      if(child.nodeType===1){
        counts??=new Map()
        const index=(counts.get(child.localName)||0)+1
        counts.set(child.localName,index)
        positions.set(child,index)
        if(longList){
          check()
          if(++scanned>12000) throw new RangeError('List budget')
          const rect=child.getBoundingClientRect()
          if(rect.height && (rect.bottom < -height || rect.top > height*2)){
            skipped.add(child)
            continue
          }
        }
      }
      count(child,depth+1)
    }
  }
  try{
    count(root,0)
    const view=measure(root,check,skipped,positions)
    if(windowed){
      // A viewport cannot establish global text uniqueness. Mark these
      // paths as root-relative and require an exact structural match.
      for(const item of view.items) item.path=':scope > '+item.path
      view.windowed=true
    }
    return view
  }catch{
    // A partial view can make a duplicate look unique.
    return {root,items:[],byNode:new Map(),origin:{left:0,top:0},limited:true}
  }
}

function measure(root,check,skipped,positions){
  const origin=root.getBoundingClientRect()
  const items=[], byNode=new Map(), tables=new Map()
  function visit(node){
    check()
    if(skipped.has(node)) return
    const children=node.localName==='slot'?node.assignedElements({flatten:true}):(node.shadowRoot||node).children
    const role=roleOf(node,children,root)
    const box=boxOf(node,origin)
    if(role && box.width && box.height){
      const item={node,role,box,text:labelOf(node),path:pathOf(root,node,positions),id:node.id}
      if(role==='table' && node.rows) tables.set(node,tableGrid(node,check))
      const table=node.closest('table')
      const cell=tables.get(table)?.get(node)
      if(cell) item.table={...cell,path:pathOf(root,table,positions)}
      items.push(item)
      byNode.set(node,item)
    }
    if(role!=='img' && role!=='button') for(const child of children) visit(child)
  }
  for(const child of (root.shadowRoot||root).children) visit(child)
  check()
  return {root,items,byNode,origin}
}

// A caret can snap to a nearby line even in empty padding. Check the
// rendered characters on either side before giving the text priority.
function overText(doc,x,y){
  const caret=doc.caretPositionFromPoint?.(x,y) ?? doc.caretRangeFromPoint?.(x,y)
  const text=caret?.offsetNode ?? caret?.startContainer
  if(text?.nodeType!==3) return false
  const offset=caret.offset ?? caret.startOffset
  const range=doc.createRange()
  range.setStart(text,Math.max(0,offset-1))
  range.setEnd(text,Math.min(text.length,offset+1))
  return [...range.getClientRects()].some(r=>x>=r.left && x<=r.right && y>=r.top && y<=r.bottom)
}

export function tableEdge(tables,x,y,previous){
  let hit, nearest=Infinity
  for(const table of tables){
    const {left,right,top,bottom}=table.getBoundingClientRect()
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
  for(let node=start;node && node!==view.root;node=parent(node)){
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
        text:cell.table.columnHeader || matches.map(n=>n.text).join(' ')})
    }
    result.push(item)
    if(item.role==='table' || (!cell && item.role!=='row' && !node.closest('table'))) break
  }
  return result
}

export function descriptor({id,role,text,path,table}){
  return {id,role,text,path,table}
}

export function resolveItem(view,saved){
  const matches=view.items.filter(item=>{
    if(saved.role!=='column' && item.role!==saved.role) return false
    if(item.path.startsWith(':scope > ') || saved.path.startsWith(':scope > ')){
      if(item.path!==saved.path || item.id!==saved.id) return false
      if(saved.role==='column') return !!item.table && item.table.column===saved.table?.column
      return item.text===saved.text && item.table?.rowHeader===saved.table?.rowHeader &&
        item.table?.columnHeader===saved.table?.columnHeader
    }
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
    return item.text===saved.text && !!saved.text
  })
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
