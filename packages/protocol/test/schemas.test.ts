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

  it('rejects ExifTool argument injection in tag schemas', async () => {
    const { EmbeddedImagesOptionsSchema, ExtractBinaryTagOptionsSchema, CopyTagGroupOptionsSchema } = await import(
      '../src/schemas.js'
    );
    expect(EmbeddedImagesOptionsSchema.safeParse({ tags: ['PreviewImage', 'JpgFromRaw'] }).success).toBe(true);
    expect(EmbeddedImagesOptionsSchema.safeParse({ tags: ['-Artist=pwned'] }).success).toBe(false);
    expect(EmbeddedImagesOptionsSchema.safeParse({ tags: ['TagsFromFile=/etc/passwd'] }).success).toBe(false);
    expect(ExtractBinaryTagOptionsSchema.safeParse({ tagName: 'MotionPhotoVideo' }).success).toBe(true);
    expect(ExtractBinaryTagOptionsSchema.safeParse({ tagName: 'restore_original' }).success).toBe(false);
    expect(ExtractBinaryTagOptionsSchema.safeParse({ tagName: 'ThumbnailImage=/tmp/x' }).success).toBe(false);
    expect(EmbeddedImagesOptionsSchema.safeParse({ tags: ['restore_original'] }).success).toBe(false);
    expect(CopyTagGroupOptionsSchema.safeParse({ tagGroup: 'XMP-GPano' }).success).toBe(true);
    expect(CopyTagGroupOptionsSchema.safeParse({ tagGroup: '-overwrite_original' }).success).toBe(false);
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
