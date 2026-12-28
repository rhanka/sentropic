export const readerAgentPath = '/_reader/agent.js';
export const readerSelectionPath = '/_reader/selection.js';
export const readerAgentTag = `<script src="${readerAgentPath}"></script><script src="${readerSelectionPath}"></script>`;

export function isReaderScript(method: string | undefined, path: string) {
  return method === 'GET' && (path === readerAgentPath || path === readerSelectionPath);
}
