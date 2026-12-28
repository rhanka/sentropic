// Capture methods while the parser is still blocked, before author scripts.
// Pure geometry tests supply DOM-shaped objects outside a browser.
export const method = (type,key) => type ? Function.call.bind(type.prototype[key]) :
  (node,...args) => node[key]?.(...args)
const {Element,Range,Document,TreeWalker,ShadowRoot,getComputedStyle} = globalThis
export const map = method(Array,'map')
const {keys,setPrototypeOf} = Object
const {isArray} = Array
const {parse,stringify:json} = JSON
export {parse}
// JSON calls inherited toJSON before a replacer sees the value. Copy only
// own fields of our bounded records and arrays without either prototype.
function plain(value){
  if(!value || typeof value!=='object') return value
  const copy=isArray(value) ? setPrototypeOf([],null) : {__proto__:null}
  const list=keys(value)
  for(let i=0;i<list.length;i++){
    const key=list[i]
    copy[key]=plain(value[key])
  }
  return copy
}
export const stringify = (value,replacer) => json(plain(value),replacer)
export const now = performance.now.bind(performance)
export const {setTimeout,clearTimeout} = globalThis
export const attach = method(EventTarget,'addEventListener')
export const detach = method(EventTarget,'removeEventListener')
export const consume = method(Event,'stopImmediatePropagation')
export const prevent = method(Event,'preventDefault')
export const path = method(Event,'composedPath')
export const styleOf = getComputedStyle ?? (node=>node.ownerDocument.defaultView.getComputedStyle(node))
const elementRect = method(Element,'getBoundingClientRect')
export const rangeRect = method(Range,'getBoundingClientRect')
export const rectOf = node => Range && node instanceof Range ? rangeRect(node) : elementRect(node)
export const rangeRects = method(Range,'getClientRects')
export const createRange = method(Document,'createRange')
export const walkerOf = method(Document,'createTreeWalker')
export const nextNode = method(TreeWalker,'nextNode')
export const hitAt = method(Document,'elementFromPoint')
export const shadowHit = method(ShadowRoot,'elementFromPoint')
const position = Document && !Document.prototype.caretPositionFromPoint ? null : method(Document,'caretPositionFromPoint')
const caretRange = Document && !Document.prototype.caretRangeFromPoint ? null : method(Document,'caretRangeFromPoint')
export const caretOf = (doc,x,y,options) => position?.(doc,x,y,options) ?? caretRange?.(doc,x,y)
