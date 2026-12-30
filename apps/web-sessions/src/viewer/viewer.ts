const htmlStart = /^\s*<(?:!doctype\s+html|html\b|head\b|body\b|main\b|article\b|section\b|div\b|h[1-6]\b|table\b)/i;

export function pageInAnswer(answer: string): string | undefined {
  if (htmlStart.test(answer)) return answer.trim();
  let fence: { marker: string; language: string; lines: string[] } | undefined;
  for (const line of answer.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})([\w+#.-]*)\s*$/.exec(line);
    if (!fence) {
      if (marker) fence = { marker: marker[1], language: marker[2].toLowerCase(), lines: [] };
    } else if (marker && !marker[2] && marker[1].startsWith(fence.marker)) {
      const source = fence.lines.join('\n');
      if (source.trim() && (['html', 'htm'].includes(fence.language) || (!fence.language && htmlStart.test(source)))) return source;
      fence = undefined;
    } else fence.lines.push(line);
  }
}
