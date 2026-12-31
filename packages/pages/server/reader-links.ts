/**
 * Links of a published page to other sites. The page's frame may not open a window (its sandbox has no popups), so a
 * small script in the page asks the reader, which checks the address and opens the tab itself (reader-navigation.ts).
 * The router inserts this inline listener before any policy meta in the head.
 * The page can forge the request. Every check is in the reader.
 * Published page addresses use the reader's page navigation. Other site links are left alone. ASCII only.
 */
export function readerLinkScript(site: string) {
  const { hostname, origin } = new URL(site);
  const pagePath = /^\/p\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  return `<script>(()=>{if(parent===self||parent!==top)return;addEventListener("click",(event)=>{` +
    `if(!event.isTrusted||event.defaultPrevented||event.button)return;` +
    `const link=event.composedPath().find((node)=>node instanceof Element&&node.matches("a[href],area[href]"));` +
    `if(!link||link.hasAttribute("download"))return;let url;` +
    `try{url=new URL(link.getAttribute("href"),document.baseURI)}catch{return}` +
    `if(url.origin===${JSON.stringify(origin)}&&!url.username&&!url.password&&!url.search&&${pagePath}.test(url.pathname)){` +
    `event.preventDefault();parent.postMessage({type:"pages.navigate.v1",artifactId:url.pathname.slice(3),hash:url.hash},${JSON.stringify(origin)});return}` +
    `if(!/^https?:$/.test(url.protocol)||("."+url.hostname.replace(/\\.$/,"")).endsWith(${JSON.stringify('.' + hostname)}))return;` +
    `event.preventDefault();parent.postMessage({type:"pages.open-link.v1",url:url.href},${JSON.stringify(origin)})})})()</script>`;
}
