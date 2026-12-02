import { describe, expect, it } from 'vitest';
import { parseInviteProductBindings } from '../../src/services/identity/cm-invite-bindings';

const good = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  clientId: 'pages-server',
  entryUrl: 'https://pages.sent-tech.ca/invitations/{id}',
  ...overrides,
});

describe('N10 product binding parser', () => {
  it('RED: binds one well-formed entry', () => {
    const bindings = parseInviteProductBindings(JSON.stringify([good()]));
    expect(bindings.get('pages-server')).toEqual({
      entryUrl: 'https://pages.sent-tech.ca/invitations/{id}',
    });
  });

  it('RED: absent or invalid JSON binds nothing', () => {
    expect(parseInviteProductBindings(undefined).size).toBe(0);
    expect(parseInviteProductBindings('').size).toBe(0);
    expect(parseInviteProductBindings('not-json').size).toBe(0);
    expect(parseInviteProductBindings(JSON.stringify({})).size).toBe(0);
  });

  const refused: Array<[string, unknown]> = [
    ['extra key', [{ ...good(), extra: 1 }]],
    ['duplicate client', [good(), good()]],
    ['http address', [good({ entryUrl: 'http://pages.sent-tech.ca/invitations/{id}' })]],
    ['missing {id}', [good({ entryUrl: 'https://pages.sent-tech.ca/invitations' })]],
    ['double {id}', [good({ entryUrl: 'https://pages.sent-tech.ca/{id}/invitations/{id}' })]],
    ['query string', [good({ entryUrl: 'https://pages.sent-tech.ca/invitations/{id}?x=1' })]],
    ['fragment', [good({ entryUrl: 'https://pages.sent-tech.ca/invitations/{id}#top' })]],
    ['credentials', [good({ entryUrl: 'https://user@pages.sent-tech.ca/invitations/{id}' })]],
    ['17th entry', Array.from({ length: 17 }, (_, i) => good({ clientId: `c${i}` }))],
    ['empty client', [good({ clientId: '' })]],
    ['non-string url', [good({ entryUrl: 42 })]],
  ];
  refused.forEach(([name, raw]) => {
    it(`RED: refuses binding with ${name}`, () => {
      expect(parseInviteProductBindings(JSON.stringify(raw)).size).toBe(0);
    });
  });
});
