/**
 * Links of a published page to other sites, and the in-frame proof a real activation happened.
 * The page's frame may not open a window (its sandbox has no popups), so a small script in the page
 * asks the reader, which checks the address and opens the tab itself (reader-navigation.ts).
 * The router inserts this inline script before any policy meta in the head, ahead of the page's scripts.
 *
 * The reader hands this script a private port and a fresh nonce over it. Each trusted click, tap or
 * Enter inside the frame spends one serial of that nonce: the serial travels with an outside-link
 * request this script posts itself, and on its own over the port for a request the page posts from
 * its own control. The reader accepts a request only by spending one such proof, once. Activation
 * in the reader window reaches none of this, and the browser's own accessors are captured here,
 * while the parser is still blocked ahead of the page's scripts.
 * What the proof cannot do is separate the reader's click on a page control from page code acting
 * on that same click; that pairing is accepted, and every address check stays in the reader.
 * Links of the page itself, of other pages and of the site are left alone. ASCII only: it goes
 * into any encoding.
 */
export function readerLinkScript(site: string) {
  const { hostname, origin } = new URL(site);
  return `<script>(()=>{if(parent===self||parent!==top)return;` +
    `const siteOrigin=${JSON.stringify(origin)},siteHost=${JSON.stringify('.' + hostname)};` +
    `const attach=Function.call.bind(EventTarget.prototype.addEventListener);` +
    `const detach=Function.call.bind(EventTarget.prototype.removeEventListener);` +
    `const trustedOf=Function.call.bind(Object.getOwnPropertyDescriptor(Event.prototype,"isTrusted").get);` +
    `const preventedOf=Function.call.bind(Object.getOwnPropertyDescriptor(Event.prototype,"defaultPrevented").get);` +
    `const buttonOf=Function.call.bind(Object.getOwnPropertyDescriptor(MouseEvent.prototype,"button").get);` +
    `const detailOf=Function.call.bind(Object.getOwnPropertyDescriptor(MouseEvent.prototype,"detail").get);` +
    `const keyOf=Function.call.bind(Object.getOwnPropertyDescriptor(KeyboardEvent.prototype,"key").get);` +
    `const sourceOf=Function.call.bind(Object.getOwnPropertyDescriptor(MessageEvent.prototype,"source").get);` +
    `const dataOf=Function.call.bind(Object.getOwnPropertyDescriptor(MessageEvent.prototype,"data").get);` +
    `const messageOriginOf=Function.call.bind(Object.getOwnPropertyDescriptor(MessageEvent.prototype,"origin").get);` +
    `const portsOf=Function.call.bind(Object.getOwnPropertyDescriptor(MessageEvent.prototype,"ports").get);` +
    `const pathOf=Function.call.bind(Event.prototype.composedPath);` +
    `const matchesOf=Function.call.bind(Element.prototype.matches);` +
    `const hasOf=Function.call.bind(Element.prototype.hasAttribute);` +
    `const getOf=Function.call.bind(Element.prototype.getAttribute);` +
    `const preventOf=Function.call.bind(Event.prototype.preventDefault);` +
    `const stopOf=Function.call.bind(Event.prototype.stopImmediatePropagation);` +
    `const postOf=Function.call.bind(Window.prototype.postMessage);` +
    `const portPost=Function.call.bind(MessagePort.prototype.postMessage);` +
    `const portStart=Function.call.bind(MessagePort.prototype.start);` +
    `const portClose=Function.call.bind(MessagePort.prototype.close);` +
    `const timestamp=Function.call.bind(Date.now);` +
    `const Url=URL,FrameElement=Element;` +
    `let port=null,nonce="",serial=0,proofValue="",keyboardAt=0,activeEvent=null,activeProof="";` +
    `function activate(){if(!port||!nonce)return"";serial+=1;proofValue=nonce+"."+serial;` +
    `portPost(port,{type:"pages.navigation.activate.v1",proof:proofValue});return proofValue}` +
    `function onPort(event){if(!trustedOf(event)||portsOf(event).length)return;const data=dataOf(event);` +
    `if(!data||typeof data!=="object")return;` +
    `if(data.type==="pages.navigation.challenge.v1"){` +
    `if(typeof data.nonce==="string"&&data.nonce.length>=32&&data.nonce.length<=128&&!nonce)nonce=data.nonce;return}` +
    `if(data.type==="probe"){if(port&&Number.isSafeInteger(data.serial))portPost(port,{type:"alive",serial:data.serial});return}` +
    `if(data.type==="pages.navigation.close.v1"){const old=port;port=null;nonce="";proofValue="";keyboardAt=0;if(old)portClose(old)}}` +
    `function onBind(event){if(!trustedOf(event)||sourceOf(event)!==parent||messageOriginOf(event)!==siteOrigin||` +
    `dataOf(event)!=="pages.navigation.v1"||portsOf(event).length!==1)return;` +
    `stopOf(event);detach(window,"message",onBind,true);` +
    `port=portsOf(event)[0];nonce="";serial=0;proofValue="";keyboardAt=0;attach(port,"message",onPort);portStart(port)}` +
    `attach(window,"message",onBind,true);` +
    `function spendKeyboard(){const fresh=keyboardAt&&timestamp()-keyboardAt<1000;keyboardAt=0;return fresh?proofValue:""}` +
    `function onCapture(event){if(!trustedOf(event)||preventedOf(event)||buttonOf(event))return;` +
    `if(keyboardAt&&timestamp()-keyboardAt<1000&&detailOf(event)===0){activeEvent=event;activeProof=proofValue;return}` +
    `activeEvent=event;activeProof=activate()}` +
    `attach(window,"click",onCapture,true);` +
    `function onClick(event){if(!trustedOf(event)||preventedOf(event)||buttonOf(event))return;` +
    `const reuse=activeEvent===event?activeProof:"";activeEvent=null;activeProof="";` +
    `const link=pathOf(event).find((node)=>node instanceof FrameElement&&matchesOf(node,"a[href],area[href]"));` +
    `if(!link||hasOf(link,"download"))return;` +
    `let url;try{url=new Url(getOf(link,"href"),document.baseURI)}catch{return}` +
    `if(!/^https?:$/.test(url.protocol)||("."+url.hostname.replace(/\\.$/,"")).endsWith(siteHost))return;` +
    `preventOf(event);const proof=reuse||spendKeyboard()||activate();` +
    `postOf(parent,{type:"pages.open-link.v1",url:url.href,proof},siteOrigin)}` +
    `attach(window,"click",onClick);` +
    `function onKeydown(event){if(!trustedOf(event)||keyOf(event)!=="Enter")return;if(activate())keyboardAt=timestamp()}` +
    `attach(window,"keydown",onKeydown,true)})()</script>`;
}
