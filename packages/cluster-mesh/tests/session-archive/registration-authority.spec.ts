import { describe, expect, it } from 'vitest';
import * as writes from '../../src/session-archive/archive-writes.js';
import * as registration from '../../src/session-archive/register.js';

describe('registration authority', () => {
  it('exposes registration without exposing preparation or issuance', () => {
    expect(registration.registerLegacyArchives).toBeTypeOf('function');
    expect(registration).not.toHaveProperty('prepareLegacyRegistration');
    expect(registration).not.toHaveProperty('commitPreparedRegistration');
    expect(writes).not.toHaveProperty('beginArchivePreparation');
    expect(writes).not.toHaveProperty('issueArchiveBatch');
  });
});
