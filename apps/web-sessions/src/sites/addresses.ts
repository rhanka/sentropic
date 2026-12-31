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

export const siteNames = {
  'copilot-web': 'Copilot', 'chatgpt-web': 'ChatGPT', 'gemini-web': 'Gemini',
  'claude-web': 'Claude', 'vibe-web': 'Vibe',
} as const;
export type WebProvider = keyof typeof siteNames;
export const sessionSites = Object.keys(siteNames) as WebProvider[];

export function providerFor(address?: string) {
  if (address && sitePattern(address)) return siteByHost[new URL(address).hostname as keyof typeof siteByHost];
}

export function sessionPattern(address?: string) {
  const provider = providerFor(address);
  if (address && provider === 'vibe-web' && /^\/code(?:\/|$)/.test(new URL(address).pathname)) return;
  if (provider && sessionSites.includes(provider)) return sitePattern(address);
}

export const copilotHosts = Object.keys(siteByHost).filter(host => siteByHost[host as keyof typeof siteByHost] === 'copilot-web');

export function copilotPattern(address?: string) {
  const pattern = sitePattern(address);
  return copilotHosts.some(host => pattern === `https://${host}/*`) ? pattern : undefined;
}

export function sitePattern(address?: string): string | undefined {
  try {
    if (!address) return;
    const { protocol, port, hostname, username, password, origin } = new URL(address);
    if (protocol === 'https:' && !port && !username && !password && Object.hasOwn(siteByHost, hostname)) return `${origin}/*`;
  } catch { return undefined; }
}
