import { z } from 'zod';

export const PROTOCOL_VERSION = 1 as const;

export const JobDomainSchema = z.enum(['video', 'thumbnail', 'metadata']);
export type JobDomain = z.infer<typeof JobDomainSchema>;

export const OfflinePolicySchema = z.enum(['wait', 'fallback', 'local']);
export type OfflinePolicy = z.infer<typeof OfflinePolicySchema>;

export const SlotStatsSchema = z.object({
  active: z.number().int().nonnegative(),
  queued: z.number().int().nonnegative(),
  max: z.number().int().positive(),
});
export type SlotStats = z.infer<typeof SlotStatsSchema>;

export const HealthResponseSchema = z.object({
  status: z.literal('ok'),
  protocolVersion: z.number().int().positive(),
  immichVersion: z.string(),
  uptimeSec: z.number().nonnegative(),
  slots: z.object({
    video: SlotStatsSchema,
    thumbnail: SlotStatsSchema,
    metadata: SlotStatsSchema,
  }),
  sessions: z.object({
    active: z.number().int().nonnegative(),
    max: z.number().int().positive(),
  }),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const VideoInterfacesSchema = z.object({
  dri: z.array(z.string()),
  mali: z.boolean(),
});
export type VideoInterfaces = z.infer<typeof VideoInterfacesSchema>;

export const CapabilitiesResponseSchema = z.object({
  immichVersion: z.string(),
  protocolVersion: z.number().int().positive(),
  videoInterfaces: VideoInterfacesSchema,
  allowedRoots: z.array(z.string()),
  allowedWriteRoots: z.array(z.string()),
  limits: z.object({
    maxVideoConcurrency: z.number().int().positive(),
    maxImageConcurrency: z.number().int().positive(),
    maxMetadataConcurrency: z.number().int().positive(),
    maxSessions: z.number().int().positive(),
  }),
});
export type CapabilitiesResponse = z.infer<typeof CapabilitiesResponseSchema>;

export const TranscodeOptionsSchema = z
  .object({
    inputOptions: z.array(z.string()),
    outputOptions: z.array(z.string()),
    twoPass: z.boolean().optional().default(false),
    progress: z
      .object({
        frameCount: z.number(),
        percentInterval: z.number(),
      })
      .optional()
      .default({ frameCount: 0, percentInterval: 10 }),
  })
  .passthrough();
export type TranscodeOptions = z.infer<typeof TranscodeOptionsSchema>;

export const ProbeOptionsSchema = z
  .object({
    countFrames: z.boolean().optional(),
  })
  .passthrough();
export type ProbeOptions = z.infer<typeof ProbeOptionsSchema>;

export const ProbePacketsOptionsSchema = z.object({
  streamIndex: z.number().int().nonnegative(),
});
export type ProbePacketsOptions = z.infer<typeof ProbePacketsOptionsSchema>;

export const DecodeImageOptionsSchema = z.record(z.unknown());
export type DecodeImageOptions = z.infer<typeof DecodeImageOptionsSchema>;

export const GenerateThumbnailOptionsSchema = z.record(z.unknown());
export type GenerateThumbnailOptions = z.infer<typeof GenerateThumbnailOptionsSchema>;

export const GenerateThumbhashOptionsSchema = z.record(z.unknown());
export type GenerateThumbhashOptions = z.infer<typeof GenerateThumbhashOptionsSchema>;

export const ReadTagsOptionsSchema = z.object({}).passthrough();
export type ReadTagsOptions = z.infer<typeof ReadTagsOptionsSchema>;

// Explicit read-only ExifTool tag allowlists verified against Immich v4.0.1
// (prevents ExifTool command-flag injection such as restore_original / overwrite_original).
export const ALLOWED_EMBEDDED_IMAGE_TAGS = [
  'JpgFromRaw2',
  'JpgFromRaw',
  'PreviewJXL',
  'PreviewImage',
  'ThumbnailImage',
  'OtherImage',
] as const;

export const ALLOWED_BINARY_TAGS = [
  'MotionPhotoVideo',
  'EmbeddedVideoFile',
  'ThumbnailImage',
  'PreviewImage',
  'JpgFromRaw',
  'JpgFromRaw2',
  'PreviewJXL',
] as const;

export const ALLOWED_TAG_GROUPS = ['XMP-GPano'] as const;

export const ExtractBinaryTagOptionsSchema = z.object({
  tagName: z.enum(ALLOWED_BINARY_TAGS),
});
export type ExtractBinaryTagOptions = z.infer<typeof ExtractBinaryTagOptionsSchema>;

export const EmbeddedImagesOptionsSchema = z.object({
  tags: z.array(z.enum(ALLOWED_EMBEDDED_IMAGE_TAGS)).max(16),
});
export type EmbeddedImagesOptions = z.infer<typeof EmbeddedImagesOptionsSchema>;

export const WriteExifOptionsSchema = z.object({
  tags: z.record(z.unknown()),
});
export type WriteExifOptions = z.infer<typeof WriteExifOptionsSchema>;

export const CopyTagGroupOptionsSchema = z.object({
  tagGroup: z.enum(ALLOWED_TAG_GROUPS),
});
export type CopyTagGroupOptions = z.infer<typeof CopyTagGroupOptionsSchema>;

export const PathRequestBodySchema = z.object({
  remotePath: z.string().min(1),
  remoteOutputPath: z.string().min(1).optional(),
  options: z.unknown().optional(),
  outputExt: z.string().optional(),
});
export type PathRequestBody = z.infer<typeof PathRequestBodySchema>;

export const CopyTagGroupPathBodySchema = z.object({
  tagGroup: z.enum(ALLOWED_TAG_GROUPS),
  remoteSourcePath: z.string().min(1),
  remoteTargetPath: z.string().min(1),
  remoteOutputPath: z.string().min(1).optional(),
});
export type CopyTagGroupPathBody = z.infer<typeof CopyTagGroupPathBodySchema>;

export const SessionThumbnailBodySchema = z.object({
  options: GenerateThumbnailOptionsSchema,
  remoteOutputPath: z.string().min(1).optional(),
  outputExt: z.string().optional(),
});
export type SessionThumbnailBody = z.infer<typeof SessionThumbnailBodySchema>;

export const SessionOpenResponseSchema = z.object({
  sessionId: z.string().min(1),
  expiresAt: z.string().min(1),
  width: z.number().int().nonnegative().optional(),
  height: z.number().int().nonnegative().optional(),
  isTransparent: z.boolean().optional(),
});
export type SessionOpenResponse = z.infer<typeof SessionOpenResponseSchema>;

export const DirectWriteResponseSchema = z.object({
  writtenDirect: z.literal(true),
  bytes: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  ok: z.boolean().optional(),
});
export type DirectWriteResponse = z.infer<typeof DirectWriteResponseSchema>;

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export function encodeOptionsHeader(value: unknown): string {
  return Buffer.from(JSON.stringify(value ?? {}), 'utf8').toString('base64url');
}

export function decodeOptionsHeader<T>(raw: string | undefined, schema: z.ZodType<T>): T {
  if (!raw || !BASE64URL_RE.test(raw)) {
    throw new Error('Invalid or missing X-IRR-Options header');
  }
  const decoded = Buffer.from(raw, 'base64url').toString('utf8');
  const parsed: unknown = JSON.parse(decoded);
  return schema.parse(parsed);
}
