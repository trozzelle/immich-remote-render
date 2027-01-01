import crypto from 'node:crypto';

/**
 * Constant-time HTTP Bearer token verification.
 * When `expectedKey` is undefined/empty (loopback or explicit insecure mode), auth succeeds.
 */
export function verifyBearerAuth(header: string | undefined, expectedKey: string | undefined): boolean {
  if (!expectedKey) return true;
  if (!header) return false;

  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match?.[1]) return false;

  const providedBuf = Buffer.from(match[1], 'utf8');
  const expectedBuf = Buffer.from(expectedKey, 'utf8');
  if (providedBuf.length !== expectedBuf.length) {
    // Perform dummy comparison to keep timing uniform across invalid attempts.
    crypto.timingSafeEqual(expectedBuf, expectedBuf);
    return false;
  }

  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}
