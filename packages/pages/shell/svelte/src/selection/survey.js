import {createView,measure,visible} from './measure.js'

// Yield even for hidden and non-commentable elements. A loop over thousands
// of siblings, or a tower of wrappers, must never occupy one callback.
export function* walk(view){
  const stack=[]
  function enter(parent){
    const slot=parent.localName==='slot' && parent.assignedElements({flatten:true})
    const children=slot || (parent.shadowRoot||parent).children
    stack.push({children,index:0,counts:new Map(),slot})
  }
  enter(view.root)
  while(stack.length){
    const level=stack.at(-1)
    const node=level.children[level.index++]
    if(!node){ stack.pop(); continue }
    const index=(level.counts.get(node.localName)||0)+1
    level.counts.set(node.localName,index)
    if(!level.slot) view.positions.set(node,index)
    let item
    if(visible(node)){
      item=measure(view,node)
      if(item?.role!=='img' && item?.role!=='button' && (node.firstElementChild || node.shadowRoot || node.localName==='slot')) enter(node)
    }
    yield item
  }
}

// Schedule work only while watched. Time and visit limits are independent
// because the browser can reduce the precision of the clock.
export function survey(root,batch,complete){
  const view=createView(root)
  const steps=walk(view)
  let idle, count=0
  const schedule=()=>{
    idle=window.requestIdleCallback ? requestIdleCallback(run,{timeout:32}) : setTimeout(run,0)
  }
  function run(deadline){
    const until=performance.now()+5
    const items=[]
    try {
      do {
        const step=steps.next()
        if(step.done){
          complete(view,items)
          return
        }
        if(++count>200000) throw new RangeError('Document budget')
        if(step.value) items.push(step.value)
      } while(count%256 && items.length<96 && performance.now()<until &&
        (!deadline || deadline.didTimeout || deadline.timeRemaining()>1))
    } catch {
      // No prefix is evidence of a unique match, even on a malformed tree.
      complete(undefined,[])
      return
    }
    if(items.length) batch(items)
    schedule()
  }
  schedule()
  return ()=>window.cancelIdleCallback ? cancelIdleCallback(idle) : clearTimeout(idle)
}
