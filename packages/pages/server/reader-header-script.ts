import { readFileSync } from 'node:fs';

/** One line: at the door of nginx the scripts travel in a header, which holds no line break. The build ends its file with one. */
export function readerHeaderScript(site: string, assets?: string) {
  // Use the same browser build in source servers and in the bundled instance worker.
  const script = readFileSync(assets ? assets + '/reader-header.js' : new URL('../dist/reader-header.js', import.meta.url), 'utf8');
  return `<script>((pagesParentOrigin)=>{${script.trimEnd()}})(${JSON.stringify(new URL(site).origin)});</script>`;
}
