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
  transcode(inputPath: string, outputPath: string, options: TranscodeOptions, signal?: AbortSignal): Promise<void>;
  getVideoFrame(inputPath: string, options: Record<string, unknown>, signal?: AbortSignal): Promise<Buffer>;
  probe(inputPath: string, options?: ProbeOptions, signal?: AbortSignal): Promise<unknown>;
  probePackets(inputPath: string, options: ProbePacketsOptions, signal?: AbortSignal): Promise<unknown | null>;
  decodeImage(inputPath: string | Buffer, options: DecodeImageOptions, signal?: AbortSignal): Promise<BitmapHandle>;
  generateThumbnail(
    bitmap: BitmapHandle,
    options: GenerateThumbnailOptions,
    outputPath: string,
    signal?: AbortSignal,
  ): Promise<void>;
  generateThumbhash(bitmap: BitmapHandle, options: GenerateThumbhashOptions, signal?: AbortSignal): Promise<Buffer>;
  getImageMetadata(inputPath: string | Buffer, signal?: AbortSignal): Promise<unknown>;
  getEmbeddedImages(inputPath: string, options: EmbeddedImagesOptions, signal?: AbortSignal): Promise<unknown[]>;
  writeExif(tags: Record<string, unknown>, outputPath: string, signal?: AbortSignal): Promise<boolean>;
  copyTagGroup(tagGroup: string, sourcePath: string, targetPath: string, signal?: AbortSignal): Promise<boolean>;
  readTags(inputPath: string, signal?: AbortSignal): Promise<unknown>;
  extractBinaryTag(inputPath: string, tagName: string, signal?: AbortSignal): Promise<Buffer>;
  teardown(): Promise<void>;
}
