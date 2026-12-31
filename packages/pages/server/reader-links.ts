/**
 * Links of a published page to other sites, and the in-frame proof a real activation happened.
 * The page's frame may not open a window (its sandbox has no popups), so a small script in the page
 * asks the reader, which checks the address and opens the tab itself (reader-navigation.ts).
 * The router inserts this inline script before any policy meta in the head, ahead of the page's scripts.
 *
 * At parse time, while the parser is still blocked ahead of the page's scripts, this script captures
 * its parent window, the channel post method bound to its end and the key fields its keydown reads,
 * opens a private channel to the reader and transfers one end to it. A trusted Enter keydown or a
 * trusted primary click inside the frame, heard in the capture phase before the page can cancel or
 * stop the event, sends one activation message over that channel; a trusted click that reaches the
 * bubble phase uncancelled on an outside link sends the link address instead, and the reader opens it
 * without another question. A request the page posts from its own control spends one banked
 * activation. Activation in the reader window reaches none of this. Accepted limit, stated plainly:
 * page code acting on the same real click inside the frame shares that click's proof, and every
 * address check stays in the reader. Links of the page itself, of other pages and of the site are
 * left alone. ASCII only: it goes into any encoding.
 *
 * Channel messages: "a" activation, {u} outside-link address, "p" alive reply. The reader sends
 * "probe" and "c" (close). The transfer that binds the channel is "pages.navigation.v1".
 */
export function readerLinkScript(site: string) {
  const { origin } = new URL(site);
  return `<script>(()=>{if(parent!==top)return;` +
    `const U=URL,A=addEventListener,S=${JSON.stringify(origin)},H="."+new U(S).hostname,` +
    `{port1:o,port2:t}=new MessageChannel(),s=o.postMessage.bind(o),K=KeyboardEvent.prototype,` +
    `g=n=>Function.call.bind(Object.getOwnPropertyDescriptor(K,n).get),kf=g("key"),rf=g("repeat");` +
    `parent.postMessage("pages.navigation.v1",S,[t]);o.onmessage=()=>s("p");` +
    `A("keydown",e=>{if(e.isTrusted&&!rf(e)&&kf(e)=="Enter")s("a")},true);` +
    `A("click",e=>{if(e.isTrusted&&!e.button)s("a")},true);` +
    `A("click",e=>{if(!e.isTrusted||e.defaultPrevented)return;` +
    `const a=e.composedPath().find(n=>n.matches?.(":is(a,area)[href]:not([download])")),u=a&&new U(a.href);` +
    `if(u&&/^https?:$/.test(u.protocol)&&!("."+u.hostname.replace(/\\.$/,"")).endsWith(H)){e.preventDefault();s({u:a.href})}});})()</script>`;
}
