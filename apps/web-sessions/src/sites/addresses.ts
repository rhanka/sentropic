export const siteByHost = {
  'copilot.cloud.microsoft': 'copilot-web',
  'copilot.cloud.microsoft.mcas.ms': 'copilot-web',
  'm365.cloud.microsoft': 'copilot-web',
  'copilot.microsoft.com': 'copilot-web',
  'chatgpt.com': 'chatgpt-web',
  'gemini.google.com': 'gemini-web',
  'claude.ai': 'claude-web',
  'chat.mistral.ai': 'vibe-web',
} as const;

export function sitePattern(address?: string): string | undefined {
  try {
    if (!address) return;
    const { protocol, port, hostname, username, password, origin } = new URL(address);
    if (protocol === 'https:' && !port && !username && !password && Object.hasOwn(siteByHost, hostname)) return `${origin}/*`;
  } catch { return undefined; }
}
