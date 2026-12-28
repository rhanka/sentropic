export function blockOf(article,node){
  while(node && node.parentNode!==article) node=node.parentNode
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
    const caret=doc.caretPositionFromPoint?.(x,y) ?? doc.caretRangeFromPoint?.(x,y)
    if((caret?.offsetNode ?? caret?.startContainer)!==text) return
    base=Math.max(0,(caret.offset ?? caret.startOffset)-48)
  }
  const sample=text.length>2048 ? text.substringData(base,96) : text.data
  for(const word of sample.matchAll(/\S+/gu)){
    word.index+=base
    yield word
  }
}

// A tap in Text mode starts a real browser selection, adjustable with touch handles.
export function selectWord(node,event,locale){
  const document=node.ownerDocument
  const {clientX:x,clientY:y}=event
  const shadowRoots=[]
  for(let root=node.getRootNode();root.host;root=root.host.getRootNode()) shadowRoots.push(root)
  const caret=document.caretPositionFromPoint?.(x,y,{shadowRoots})??document.caretRangeFromPoint?.(x,y)
  const text=caret?.offsetNode??caret?.startContainer
  if(!text || text.nodeType!==3 || !node.contains(text)) return
  const offset=caret.offset??caret.startOffset
  const base=Math.max(0,offset-1024)
  const words=new Intl.Segmenter(locale,{granularity:'word'}).segment(text.substringData(base,2048))
  const word=words.containing(offset-base)
  const hit=word?.isWordLike?word:words.containing(offset-base-1)
  if(!hit?.isWordLike) return
  const range=document.createRange()
  range.setStart(text,base+hit.index)
  range.setEnd(text,base+hit.index+hit.segment.length)
  const selection=document.getSelection()
  selection.removeAllRanges()
  selection.addRange(range)
  return range
}

function locate(block,index){
  const walker=block.ownerDocument.createTreeWalker(block,4)
  while(walker.nextNode()){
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
  const range=document.createRange()
  range.setStart(...a)
  range.setEnd(...b)
  if(range.toString()===quote) return range
}
