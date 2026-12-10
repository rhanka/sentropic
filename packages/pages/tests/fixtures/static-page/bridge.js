const parentOrigin = document.querySelector('meta[name="pages-parent-origin"]').content;
let activating = false;

window.addEventListener('message', async ({ source, origin, data }) => {
  if (source !== window.parent || origin !== parentOrigin || activating || data?.type !== 'reader-ticket' ||
      Object.keys(data).length !== 3 || typeof data.flowId !== 'string' || typeof data.ticketId !== 'string') return;
  activating = true;
  try {
    const response = await fetch('/_reader/activate', {
      method: 'POST',
      headers: { 'X-Artifact-Activation': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ flowId: data.flowId, ticketId: data.ticketId }),
    });
    if (!response.ok) throw new Error('Activation failed.');
    window.parent.postMessage({ type: 'reader-active' }, parentOrigin);
  } catch {
    window.parent.postMessage({ type: 'reader-failed', code: 'activation_failed' }, parentOrigin);
  } finally {
    activating = false;
  }
});

const response = await fetch('/_reader/nonce');
if (response.ok) {
  const { nonce } = await response.json();
  window.parent.postMessage({ type: 'reader-nonce', nonce }, parentOrigin);
}
