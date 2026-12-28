import {caretOf,createRange,nextNode,walkerOf} from './dom.js'
import {visitBudget} from './blocks.js'

export function blockOf(article,node){
  const visit=visitBudget()
  for(let depth=1;node && node.parentNode!==article;node=node.parentNode) visit(depth++)
  return node?.nodeType===1 ? node : null
}

export function selectedText(article){
  const selection=article.ownerDocument.getSelection()
  if(!selection.rangeCount || selection.isCollapsed) return
  const range=selection.getRangeAt(0)
  const a=blockOf(article,range.startContainer), b=blockOf(article,range.endContainer)
  if(!a || !b || !range.toString().trim()) return
  return {quote:range.toString()}
}

// A publication can consist of a single text node many screens long.
// Start the word measurements at the stroke, not at byte zero of the page.
export function* localWords(text,x,y){
  let base=0
  if(text.length>2048){
    const doc=text.ownerDocument
    const caret=caretOf(doc,x,y)
    if((caret?.offsetNode ?? caret?.startContainer)!==text) return
    base=Math.max(0,(caret.offset ?? caret.startOffset)-48)
  }
  const sample=text.length>2048 ? text.substringData(base,96) : text.data
  for(const word of sample.matchAll(/\S+/gu)){
    word.index+=base
    yield word
  }
}

function caretAt(node,x,y){
  const document=node.ownerDocument
  const shadowRoots=[]
  const visit=visitBudget()
  for(let root=node.getRootNode();root.host;root=root.host.getRootNode()) visit(shadowRoots.push(root))
  const caret=caretOf(document,x,y,{shadowRoots})
  const text=caret?.offsetNode??caret?.startContainer
  if(text?.nodeType===3) return [text,caret.offset??caret.startOffset]
}

// On very tall pages Chromium may traverse the document to place a collapsed
// selection on mouse down. Only create a native selection on an actual drag.
export function dragSelection(listen){
  let start
  listen('pointerdown',event=>{
    start=undefined
    if(event.pointerType!=='mouse' || event.button!==0 || event.shiftKey ||
        document.documentElement.scrollHeight<100000) return
    event.preventDefault()
    start=caretAt(event.composedPath()[0],event.clientX,event.clientY)
    if(!getSelection().isCollapsed) getSelection().removeAllRanges()
  })
  listen('pointercancel',()=>{start=undefined})
  listen('pointerup',()=>{start=undefined})
  return event=>{
    if(!start || !(event.buttons&1)) return
    const end=caretAt(event.composedPath()[0],event.clientX,event.clientY)
    if(end && start[0].isConnected) getSelection().setBaseAndExtent(...start,...end)
  }
}

// A tap in Text mode starts a real browser selection, adjustable with touch handles.
export function selectWord(node,event,segmenter){
  const document=node.ownerDocument
  const [text,offset]=caretAt(node,event.clientX,event.clientY) ?? []
  if(!text || !node.contains(text)) return
  const base=Math.max(0,offset-1024)
  const words=segmenter.segment(text.substringData(base,2048))
  const word=words.containing(offset-base)
  const hit=word?.isWordLike?word:words.containing(offset-base-1)
  if(!hit?.isWordLike) return
  const range=createRange(document)
  range.setStart(text,base+hit.index)
  range.setEnd(text,base+hit.index+hit.segment.length)
  if(event.pointerType!=='mouse'){
    const selection=document.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
  }
  return range
}

function locate(block,index){
  const walker=walkerOf(block.ownerDocument,block,4)
  while(nextNode(walker)){
    const node=walker.currentNode
    if(index<=node.length) return [node,index]
    index-=node.length
  }
}

export function textRange(article,anchor,quote){
  const document=article.ownerDocument
  const first=document.getElementById(anchor.block)
  const last=document.getElementById(anchor.last||anchor.block)
  if(!article.contains(first) || !article.contains(last) || !quote) return
  const start=anchor.start??first.textContent.indexOf(quote)
  if(start<0) return
  const a=locate(first,start), b=locate(last,anchor.end??start+quote.length)
  if(!a || !b) return
  const range=createRange(document)
  range.setStart(...a)
  range.setEnd(...b)
  if(range.toString()===quote) return range
}
