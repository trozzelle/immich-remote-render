import { describe, expect, it } from 'vitest';
import { redactHeaders, redactText, redactUrl } from '../src/redact.js';

describe('secret redaction', () => {
  it('scrubs Bearer tokens, query keys, and URL userinfo', () => {
    expect(redactText('Authorization: Bearer super-secret-token-123')).toBe('Authorization: Bearer [REDACTED]');
    expect(redactText('failed connecting to http://user:pass@10.0.0.5:3004/health')).toBe(
      'failed connecting to http://[REDACTED]@10.0.0.5:3004/health',
    );
    expect(redactUrl('https://admin:s3cr3t@renderer.local:3004/v1/video?api_key=abc&foo=bar')).toBe(
      'https://[REDACTED]@renderer.local:3004/v1/video?api_key=[REDACTED]&foo=bar',
    );
  });

  it('redacts sensitive HTTP headers case-insensitively', () => {
    const cleaned = redactHeaders({
      Authorization: 'Bearer topsecret',
      'x-api-key': 'secret',
      'content-type': 'application/octet-stream',
    });
    expect(cleaned.Authorization).toBe('[REDACTED]');
    expect(cleaned['x-api-key']).toBe('[REDACTED]');
    expect(cleaned['content-type']).toBe('application/octet-stream');
  });
});
