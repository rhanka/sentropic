import { get } from 'svelte/store';
import { afterEach, describe, expect, it } from 'vitest';
import { isGuest, me, type MeResponse, type Role } from '../../src/lib/stores/me';
import { session } from '../../src/lib/stores/session';

const signedInAs = (role: Role) => session.setUser({ id: 'u1', email: null, displayName: null, role });
const loaded = (effectiveRole: Role, id = 'u1') => me.set({ loading: false, error: null,
  data: { user: { id } as MeResponse['user'], workspace: null, effectiveRole } });

describe('isGuest', () => {
  afterEach(() => {
    me.set({ loading: false, data: null, error: null });
    session.clearUser();
  });

  it('uses the session role until the profile is loaded', () => {
    expect(get(isGuest)).toBe(false);
    signedInAs('guest');
    expect(get(isGuest)).toBe(true);
    signedInAs('editor');
    expect(get(isGuest)).toBe(false);
  });

  it('then follows the role that the server applies', () => {
    signedInAs('editor');
    loaded('guest');
    expect(get(isGuest)).toBe(true);
    loaded('admin_app');
    expect(get(isGuest)).toBe(false);
    loaded('guest', 'previous-user');
    expect(get(isGuest)).toBe(false);
  });
});
