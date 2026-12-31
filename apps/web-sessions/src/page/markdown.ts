const OMIT = 'button,script,style,svg,iframe,object,embed,form,textarea,input,mat-icon,.code-block-decoration,.cdk-visually-hidden,sources-carousel-inline,source-footnote,sup.superscript,.export-sheets-button-container,.table-footer';
const BLOCK = /^(P|DIV|SECTION|ARTICLE|H[1-6]|UL|OL|LI|PRE|BLOCKQUOTE|TABLE|HR|CODE-BLOCK|TABLE-BLOCK|RESPONSE-ELEMENT)$/;

function hidden(element: Element): boolean {
  const style = element.ownerDocument.defaultView?.getComputedStyle(element);
  return element.matches('[hidden],[aria-hidden="true"],[inert]')
    || style?.display === 'none' || style?.visibility === 'hidden' || style?.visibility === 'collapse';
}

export function isVisible(element: Element): boolean {
  for (let current: Element | null = element; current; current = current.parentElement) {
    if (hidden(current)) return false;
  }
  return element.isConnected;
}

function skipped(element: Element): boolean {
  return element.matches(OMIT) || hidden(element);
}

function linesOf(children: NodeListOf<ChildNode>): string {
  const parts: string[] = [];
  let buffer = '';
  const flush = () => {
    if (buffer.trim()) parts.push(buffer.trim());
    buffer = '';
  };
  for (const child of children) {
    if (child.nodeType === 1 && BLOCK.test((child as Element).tagName)) {
      if (skipped(child as Element)) continue;
      flush();
      const text = block(child as Element);
      if (text) parts.push(text);
    } else buffer += inline(child);
  }
  flush();
  return parts.join('\n\n');
}

function ticks(text: string, minimum: number): string {
  return '`'.repeat((text.match(/`+/g) ?? []).reduce((length, run) => Math.max(length, run.length + 1), minimum));
}

function inline(node: Node): string {
  if (node.nodeType === 3) return (node.nodeValue ?? '').replace(/\s+/g, ' ');
  if (node.nodeType !== 1 || skipped(node as Element)) return '';
  const element = node as Element;
  const tag = element.tagName;
  if (tag === 'BR') return '\n';
  const text = Array.from(element.childNodes, inline).join('');
  if (!text.trim()) return text;
  if (tag === 'CODE') {
    const delimiter = ticks(text, 1);
    const content = text.includes('`') ? ` ${text.trim()} ` : text.trim();
    return `${delimiter}${content}${delimiter}`;
  }
  if (tag === 'Q') return `“${text.trim()}”`;
  const marker = /^(STRONG|B)$/.test(tag) ? '**' : /^(EM|I)$/.test(tag) ? '*' : /^(DEL|S)$/.test(tag) ? '~~' : '';
  return text.replace(/^(\s*)([\s\S]*?)(\s*)$/, `$1${marker}$2${marker}$3`);
}

function block(element: Element): string {
  const tag = element.tagName;
  if (/^H[1-6]$/.test(tag)) return `${'#'.repeat(Number(tag[1]))} ${inline(element).trim()}`;
  if (tag === 'HR') return '---';
  const pre = tag === 'PRE' ? element : tag === 'CODE-BLOCK' ? element.querySelector('pre') : null;
  if (pre && !hidden(pre)) {
    const code = (pre.querySelector('code') ?? pre).textContent?.replace(/\n$/, '') ?? '';
    const lang = element.querySelector('.code-block-decoration')?.textContent?.trim().toLowerCase() ?? '';
    const delimiter = ticks(code, 3);
    return `${delimiter}${/^[\w+#.-]{1,30}$/.test(lang) ? lang : ''}\n${code}\n${delimiter}`;
  }
  if (tag === 'BLOCKQUOTE') return linesOf(element.childNodes).split('\n').map((line) => `> ${line}`.trimEnd()).join('\n');
  if (tag === 'UL' || tag === 'OL') {
    let index = Number(element.getAttribute('start') || 1);
    return Array.from(element.children).filter((child) => child.tagName === 'LI' && !skipped(child)).map((child) => {
      const marker = tag === 'OL' ? `${index++}. ` : '- ';
      return marker + linesOf(child.childNodes).replace(/\n(?=.)/g, `\n${' '.repeat(marker.length)}`);
    }).join('\n');
  }
  if (tag === 'TABLE') {
    const rows = Array.from(element.querySelectorAll('tr')).filter(isVisible).map((row) =>
      Array.from(row.children, (cell) => inline(cell).trim().replace(/\s+/g, ' ').replace(/\|/g, '\\|')),
    );
    const width = rows.reduce((size, row) => Math.max(size, row.length), 0);
    const line = (row: string[]) => '| ' + Array.from({ length: width }, (_, i) => row[i] ?? '').join(' | ') + ' |';
    return width ? [line(rows[0]), line(Array<string>(width).fill('---')), ...rows.slice(1).map(line)].join('\n') : '';
  }
  return linesOf(element.childNodes);
}

export function mdOf(root: Element): string {
  return skipped(root) || !isVisible(root) ? '' : block(root).trim();
}
