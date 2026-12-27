/**
 * Links of a published page to other sites. The page's frame may not open a window (its sandbox has no popups), so a
 * small script in the page asks the reader, which checks the address and opens the tab itself (reader-navigation.ts).
 * Inline, because pages with their own policy `script-src 'unsafe-inline'` block a script file. A page whose policy
 * allows neither keeps links that do nothing. The page can forge the request: every check is in the reader.
 * Links of the page itself, of other pages and of the site are left alone. ASCII only: it goes into any encoding.
 */
export function readerLinkScript(site: string) {
  const { hostname, origin } = new URL(site);
  return `<script>(()=>{if(parent===self||parent!==top)return;addEventListener("click",(event)=>{` +
    `if(!event.isTrusted||event.defaultPrevented||event.button)return;` +
    `const link=event.composedPath().find((node)=>node instanceof Element&&node.matches("a[href],area[href]"));` +
    `if(!link||link.hasAttribute("download"))return;let url;` +
    `try{url=new URL(link.getAttribute("href"),document.baseURI)}catch{return}` +
    `if(!/^https?:$/.test(url.protocol)||("."+url.hostname.replace(/\\.$/,"")).endsWith(${JSON.stringify('.' + hostname)}))return;` +
    `event.preventDefault();parent.postMessage({type:"pages.open-link.v1",url:url.href},${JSON.stringify(origin)})})})()</script>`;
}
