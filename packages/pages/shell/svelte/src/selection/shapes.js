import {boxOf,descriptor,parent,pathOf,resolveItem} from './blocks.js'

export function corners(points,kind){
  if(kind!=='rect') return points
  const [x,y]=points[0], [a,b]=points.at(-1)
  return [[x,y],[a,y],[a,b],[x,b]]
}

function clip(points,axis,edge,sign){
  const result=[]
  let previous=points.at(-1)
  for(const point of points){
    const a=(previous[axis]-edge)*sign, b=(point[axis]-edge)*sign
    if((a<0)!==(b<0)) result.push(point.map((v,i)=>v+(previous[i]-v)*b/(b-a)))
    if(b>=0) result.push(point)
    previous=point
  }
  return result
}

// Clip the actual closed stroke against the element, not the lasso's bounding box.
export function coverage(points,{left,top,width,height}){
  if(!width || !height) return 0
  let polygon=clip(clip(points,0,left,1),0,left+width,-1)
  polygon=clip(clip(polygon,1,top,1),1,top+height,-1)
  let twiceArea=0, prev=polygon.at(-1)
  for(const p of polygon){
    twiceArea+=prev[0]*p[1]-prev[1]*p[0]
    prev=p
  }
  return Math.min(1,Math.abs(twiceArea)/(2*width*height))
}

function relative(points,box){
  return points.map(([x,y])=>[(x-box.left)/box.width,(y-box.top)/box.height])
}

function commonBox(view,items){
  const branches=items.map(({node})=>{
    const nodes=[]
    for(let n=node;n && n!==view.root;n=parent(n)) nodes.push(n)
    return [...nodes,view.root]
  })
  const node=branches[0].find(n=>branches.every(path=>path.includes(n)) && n.getBoundingClientRect().width && n.getBoundingClientRect().height)
  return {path:pathOf(view.root,node),box:boxOf(node,view.origin)}
}

export function candidates(view){
  const containers=new Set()
  for(const item of view.items){
    for(let n=parent(item.node);n && n!==view.root;n=parent(n)) containers.add(n)
  }
  return view.items.filter(item=>!containers.has(item.node) || item.table)
}

function encode(item,points,share){
  return {...descriptor(item),share,points:relative(points,item.box)}
}

export function saveShape(view,kind,points,context,image){
  const hits=candidates(view).map(item=>({item,share:coverage(points,item.box)})).filter(hit=>hit.share>1e-7)
  if(!hits.length) return
  const {path,box}=commonBox(view,hits.map(hit=>hit.item))
  return {kind,context,image,container:{path,points:relative(points,box)},
    elements:hits.map(({item,share})=>encode(item,points,share))}
}

// Manual corrections change the interpretation, while retaining the original
// geometry and image for review. Extra context need not intersect the stroke.
export function toggleElement(shape,item,points){
  const index=shape.elements.findIndex(el=>el.path===item.path)
  const elements=shape.elements.slice()
  if(index<0) elements.push(encode(item,points,coverage(points,item.box)))
  else {
    const entry=elements[index]
    if(!entry.excluded && elements.filter(e=>!e.excluded).length===1) return shape
    elements[index]={...entry,excluded:!entry.excluded}
  }
  return {...shape,elements}
}

function distance([x,y]){
  return Math.max(0,-x,x-1)**2+Math.max(0,-y,y-1)**2
}

// Each vertex follows its closest covered element. For rectangles derive the
// four edges independently so line wrapping never turns a box into a trapezoid.
export function project(view,shape){
  const anchors=shape.elements.filter(el=>el.share>0)
  const targets=anchors.map(el=>resolveItem(view,el))
  if(!targets.length || targets.some(item=>!item) || new Set(targets).size!==targets.length) return
  const polygon=shape.container.points.map((_,i)=>{
    let best=0
    for(let j=1;j<anchors.length;j++){
      if(distance(anchors[j].points[i])<distance(anchors[best].points[i])) best=j
    }
    const [x,y]=anchors[best].points[i],box=targets[best].box
    return [box.left+x*box.width,box.top+y*box.height]
  })
  if(shape.kind==='rect'){
    polygon[1]=[polygon[2][0],polygon[0][1]]
    polygon[3]=[polygon[0][0],polygon[2][1]]
  }
  // Reordering, deletion or a new intervening cell must not silently frame
  // different content, even if the old selector still exists.
  if(targets.some(item=>coverage(polygon,item.box)<1e-7)) return
  const tables=new Set(targets.map(item=>item.table?.path).filter(Boolean))
  if(view.items.some(item=>tables.has(item.table?.path) && !targets.includes(item) && coverage(polygon,item.box)>.001)) return
  return polygon
}

export function summary(shape,t){
  const selected=shape.elements.filter(el=>!el.excluded)
  const table=selected[0]?.table
  if(table && selected.every(el=>el.table?.path===table.path)){
    const columns=[...new Set(selected.map(el=>el.table.columnHeader || String(el.table.column+1)))]
    const rows=new Set(selected.flatMap(({table})=>Array.from({length:table.rowSpan},(_,i)=>table.row+i)))
    const names=new Intl.ListFormat(t('fr','en')).format(columns)
    return t('Tableau : colonne','Table: column')+(columns.length>1?'s ':' ')+names+
      ', '+rows.size+t(' ligne',' row')+(rows.size>1?'s':'')+
      (rows.size===1 && table.rowHeader?' · '+table.rowHeader:'')
  }
  return selected.map(el=>el.text.slice(0,65)||el.role).join(' · ')
}

export function agentMessage(row,description,messages){
  const {image,elements,...geometry}=row.shape||{}
  return {description,messages,paths:elements?.filter(el=>!el.excluded) || (row.anchor?[row.anchor]:[{path:'#'+row.block}]),
    ...(image?{geometry,image}:{})}
}
