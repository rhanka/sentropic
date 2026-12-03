import { createHash } from 'node:crypto';
import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { renderUploadPage, renderUploadPageDocument } from '../src/server/upload-page.js';

const s3Origin = 'https://s3.example.test';
const render = (): string => renderUploadPage({ s3Origins: [s3Origin] });

describe('browser upload page', () => {
  it('parses every script in the rendered document', () => {
    const scripts = [...render().matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, attributes, source] of scripts) {
      expect(attributes).not.toMatch(/\bsrc\s*=/);
      expect(() => new Script(source!, { filename: 'upload-page.inline.js' })).not.toThrow();
    }
  });

  it('allows every inline script and style under its own CSP', () => {
    const html = render();
    const policy = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/)?.[1];
    expect(policy).toBeDefined();
    const directives = policy!.split('; ').map((directive) => directive.split(' '));
    for (const [tag, directive] of [['script', 'script-src'], ['style', 'style-src']]) {
      const blocks = [...html.matchAll(new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)</${tag}>`, 'g'))];
      expect(blocks.length).toBeGreaterThan(0);
      const sources = directives.find(([name]) => name === directive);
      for (const [, attributes, source] of blocks) {
        const nonce = attributes?.match(/\bnonce="([^"]+)"/)?.[1];
        const hash = createHash('sha256').update(source!).digest('base64');
        const nonceAllowed = nonce !== undefined && sources?.includes(`'nonce-${nonce}'`);
        const hashAllowed = sources?.includes(`'sha256-${hash}'`);
        expect(nonceAllowed || hashAllowed, `CSP source for inline <${tag}>`).toBe(true);
      }
    }
    for (const directive of ['default-src', 'base-uri', 'form-action']) {
      expect(directives).toContainEqual([directive, "'none'"]);
    }
    expect(directives).toContainEqual(['connect-src', "'self'", s3Origin]);
  });

  it('returns the matching header policy and a fresh nonce on every render', () => {
    const options = { s3Origins: [s3Origin] };
    const first = renderUploadPageDocument(options);
    const second = renderUploadPageDocument(options);
    expect(first.nonce).not.toBe(second.nonce);
    for (const { html, csp, nonce } of [first, second]) {
      expect(Buffer.from(nonce, 'base64')).toHaveLength(16);
      expect(csp).toContain("; frame-ancestors 'none'");
      expect(html).toContain(`content="${csp.replace("; frame-ancestors 'none'", '')}"`);
      expect(csp).toContain(`script-src 'self' 'nonce-${nonce}'`);
      expect(csp).toContain(`style-src 'self' 'nonce-${nonce}'`);
    }
  });
});
