import type {
  DecodeImageOptions,
  EmbeddedImagesOptions,
  GenerateThumbhashOptions,
  GenerateThumbnailOptions,
  ProbeOptions,
  ProbePacketsOptions,
  TranscodeOptions,
  VideoInterfaces,
} from '@immich-remote-render/protocol';

export interface BitmapHandle {
  readonly width?: number;
  readonly height?: number;
  readonly isTransparent?: boolean;
  close(): void;
  [Symbol.dispose]?(): void;
}

export interface MediaExecutor {
  readonly immichVersion: string;
  getVideoInterfaces(): Promise<VideoInterfaces>;
  transcode(inputPath: string, outputPath: string, options: TranscodeOptions): Promise<void>;
  getVideoFrame(inputPath: string, options: Record<string, unknown>): Promise<Buffer>;
  probe(inputPath: string, options?: ProbeOptions): Promise<unknown>;
  probePackets(inputPath: string, options: ProbePacketsOptions): Promise<unknown | null>;
  decodeImage(inputPath: string | Buffer, options: DecodeImageOptions): Promise<BitmapHandle>;
  generateThumbnail(bitmap: BitmapHandle, options: GenerateThumbnailOptions, outputPath: string): Promise<void>;
  generateThumbhash(bitmap: BitmapHandle, options: GenerateThumbhashOptions): Promise<Buffer>;
  getImageMetadata(inputPath: string | Buffer): Promise<unknown>;
  getEmbeddedImages(inputPath: string, options: EmbeddedImagesOptions): Promise<unknown[]>;
  writeExif(tags: Record<string, unknown>, outputPath: string): Promise<boolean>;
  copyTagGroup(tagGroup: string, sourcePath: string, targetPath: string): Promise<boolean>;
  readTags(inputPath: string): Promise<unknown>;
  extractBinaryTag(inputPath: string, tagName: string): Promise<Buffer>;
  teardown(): Promise<void>;
}
