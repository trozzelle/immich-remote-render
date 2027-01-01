import { describe, expect, it } from 'vitest';
import { verifyBearerAuth } from '../src/auth.js';

describe('verifyBearerAuth', () => {
  it('validates matching bearer tokens in constant time and rejects mismatches', () => {
    expect(verifyBearerAuth('Bearer secret-key', 'secret-key')).toBe(true);
    expect(verifyBearerAuth('bearer secret-key', 'secret-key')).toBe(true);
    expect(verifyBearerAuth('Bearer wrong-key', 'secret-key')).toBe(false);
    expect(verifyBearerAuth('Bearer short', 'secret-key')).toBe(false);
    expect(verifyBearerAuth('Basic secret-key', 'secret-key')).toBe(false);
    expect(verifyBearerAuth(undefined, 'secret-key')).toBe(false);
    expect(verifyBearerAuth(undefined, undefined)).toBe(true);
  });
});
