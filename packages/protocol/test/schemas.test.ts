import { describe, expect, it } from 'vitest';
import {
  HealthResponseSchema,
  PROTOCOL_VERSION,
  TranscodeOptionsSchema,
  decodeOptionsHeader,
  encodeOptionsHeader,
} from '../src/schemas.js';

describe('protocol schemas & option header encoding', () => {
  it('encodes and validates TranscodeOptions via base64url header', () => {
    const opts = {
      inputOptions: ['-hwaccel', 'cuda'],
      outputOptions: ['-c:v', 'h264_nvenc', '-crf', '23'],
      twoPass: false,
    };
    const encoded = encodeOptionsHeader(opts);
    expect(encoded).not.toContain('+');
    expect(encoded).not.toContain('/');
    expect(decodeOptionsHeader(encoded, TranscodeOptionsSchema)).toEqual({
      ...opts,
      progress: { frameCount: 0, percentInterval: 10 },
    });
  });

  it('rejects malformed option headers', () => {
    expect(() => decodeOptionsHeader('not-valid-base64!!!', TranscodeOptionsSchema)).toThrow();
    expect(() => decodeOptionsHeader(undefined, TranscodeOptionsSchema)).toThrow();
  });

  it('validates HealthResponse payload', () => {
    const parsed = HealthResponseSchema.parse({
      status: 'ok',
      protocolVersion: PROTOCOL_VERSION,
      immichVersion: '4.0.1',
      uptimeSec: 42,
      slots: {
        video: { active: 1, queued: 0, max: 2 },
        thumbnail: { active: 0, queued: 0, max: 4 },
        metadata: { active: 0, queued: 0, max: 4 },
      },
      sessions: { active: 2, max: 64 },
    });
    expect(parsed.status).toBe('ok');
  });
});
