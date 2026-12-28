import {createView,measurement,visible} from './measure.js'
import {brief,tableGrid} from './blocks.js'
import {elementRef} from '../../../../core/src/review/anchor.ts'

import {clearTimeout,now,setTimeout} from './dom.js'
const {requestIdleCallback,cancelIdleCallback} = globalThis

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
    let item
    if(visible(node)){
      if(!level.slot) view.positions.set(node,index)
      if(node.localName==='table') yield* tableGrid(node,view.tables)
      item=yield* measurement(view,node,true)
      if(item?.role!=='img' && item?.role!=='button' && (node.firstElementChild || node.shadowRoot || node.localName==='slot')) enter(node)
    }
    // Assign an index only to descriptors that the reader can accept.
    const ref=item && brief(item)
    if(ref && elementRef(ref)){
      view.items[view.items.length]=item
      yield ref
    }else yield
  }
}

// Schedule work only while watched. Time and visit limits are independent
// because the browser can reduce the precision of the clock.
export function survey(root,batch,complete,visit=walk){
  const view=createView(root)
  const steps=visit(view)
  let idle, count=0
  const schedule=()=>{
    idle=requestIdleCallback ? requestIdleCallback(run,{timeout:8}) : setTimeout(run,0)
  }
  function run(deadline){
    const until=now()+6
    let items=[]
    try {
      do {
        const step=steps.next()
        if(step.done){
          complete(view,items)
          return
        }
        // Keep work and memory budgets independent. A skipped sibling
        // consumes a visit but no descriptor in the host's index.
        count++
        if(count>1_000_000 || view.items.length>200000) throw new RangeError('Document budget')
        if(step.value) items.push(step.value)
        if(items.length===96){
          batch(items)
          items=[]
        }
      } while(count%1024 && now()<until &&
        (!deadline || deadline.didTimeout || deadline.timeRemaining()>1))
      if(items.length) batch(items)
    } catch {
      // No prefix is evidence of a unique match, even on a malformed tree.
      complete(undefined,[])
      return
    }
    schedule()
  }
  if(batch) schedule()
  else run()
  return ()=>cancelIdleCallback ? cancelIdleCallback(idle) : clearTimeout(idle)
}
