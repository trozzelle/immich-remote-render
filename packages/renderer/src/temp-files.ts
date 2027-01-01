import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export class PayloadTooLargeError extends Error {
  readonly statusCode = 413 as const;
  readonly code = 'PAYLOAD_TOO_LARGE' as const;

  constructor(maxBytes: number) {
    super(`Upload exceeds maximum allowed size of ${maxBytes} bytes`);
    this.name = 'PayloadTooLargeError';
  }
}

export interface TempFileHandle {
  path: string;
  bytes: number;
  cleanup(): Promise<void>;
}

export interface ReceiveStreamOptions {
  maxBytes?: number;
  signal?: AbortSignal;
  onChunk?: (chunkBytes: number) => void;
}

const SAFE_EXT_RE = /^\.[A-Za-z0-9_-]{1,16}$/;

export function sanitizeExtension(filenameOrExt?: string): string {
  if (!filenameOrExt) return '';
  const trimmed = filenameOrExt.trim();
  if (!trimmed) return '';
  const base = path.basename(trimmed);
  const ext = base.startsWith('.') && !base.slice(1).includes('.') ? base : path.extname(base);
  return SAFE_EXT_RE.test(ext) ? ext : '';
}

export class TempFileManager {
  constructor(
    readonly tmpDir: string,
    readonly maxUploadBytes: number,
  ) {}

  async init(): Promise<void> {
    await fs.mkdir(this.tmpDir, { recursive: true });
    const entries = await fs.readdir(this.tmpDir, { withFileTypes: true });
    await Promise.all(
      entries
        .filter((entry) => entry.isFile() && (entry.name.endsWith('.irr.tmp') || entry.name.startsWith('irr-')))
        .map((entry) => fs.rm(path.join(this.tmpDir, entry.name), { force: true })),
    );
  }

  createTempPath(filenameOrExt?: string, suffix = ''): string {
    const ext = sanitizeExtension(filenameOrExt);
    return path.join(this.tmpDir, `irr-${crypto.randomUUID()}${suffix}${ext}`);
  }

  reserveTempFile(filenameOrExt?: string, suffix = ''): TempFileHandle {
    const filePath = this.createTempPath(filenameOrExt, suffix);
    return {
      path: filePath,
      bytes: 0,
      cleanup: async () => {
        await fs.rm(filePath, { force: true });
      },
    };
  }

  async copyToTemp(sourcePath: string, filenameOrExt?: string): Promise<TempFileHandle> {
    const filePath = this.createTempPath(filenameOrExt ?? sourcePath);
    try {
      await fs.copyFile(sourcePath, filePath);
      const stat = await fs.stat(filePath);
      return {
        path: filePath,
        bytes: stat.size,
        cleanup: async () => {
          await fs.rm(filePath, { force: true });
        },
      };
    } catch (error) {
      await fs.rm(filePath, { force: true }).catch(() => {});
      throw error;
    }
  }

  async receiveStreamToTemp(
    source: Readable,
    filenameOrExt?: string,
    signalOrOptions?: AbortSignal | number | ReceiveStreamOptions,
    signalArg?: AbortSignal,
  ): Promise<TempFileHandle> {
    let maxBytes = this.maxUploadBytes;
    let signal = signalArg;
    let onChunk: ((chunkBytes: number) => void) | undefined;

    if (typeof signalOrOptions === 'number') {
      maxBytes = signalOrOptions;
    } else if (signalOrOptions && 'aborted' in signalOrOptions) {
      signal = signalOrOptions;
    } else if (signalOrOptions) {
      maxBytes = signalOrOptions.maxBytes ?? this.maxUploadBytes;
      signal = signalOrOptions.signal ?? signalArg;
      onChunk = signalOrOptions.onChunk;
    }

    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    const filePath = this.createTempPath(filenameOrExt);
    let bytes = 0;

    const byteCounter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          callback(new PayloadTooLargeError(maxBytes));
          return;
        }
        try {
          onChunk?.(chunk.length);
        } catch (err) {
          callback(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        callback(null, chunk);
      },
    });

    try {
      await pipeline(
        source,
        byteCounter,
        fsSync.createWriteStream(filePath),
        signal ? { signal } : undefined,
      );
      return {
        path: filePath,
        bytes,
        cleanup: async () => {
          await fs.rm(filePath, { force: true });
        },
      };
    } catch (error) {
      await fs.rm(filePath, { force: true }).catch(() => {});
      if (signal?.aborted && !(error instanceof PayloadTooLargeError) && signal.reason !== undefined) {
        throw signal.reason;
      }
      throw error;
    }
  }

  async atomicDirectWriteFromFile(
    sourcePath: string,
    targetPath: string,
    options?: {
      signal?: AbortSignal;
      verifyContained?: (dirPath: string) => Promise<void>;
    },
  ): Promise<number> {
    const signal = options?.signal;
    if (signal?.aborted) {
      throw signal.reason ?? new Error('Direct write aborted');
    }

    const parentDir = path.dirname(targetPath);
    await fs.mkdir(parentDir, { recursive: true });
    if (options?.verifyContained) {
      await options.verifyContained(parentDir);
    }

    const dirFlags =
      fsSync.constants.O_RDONLY |
      (fsSync.constants.O_DIRECTORY ?? 0) |
      (fsSync.constants.O_NOFOLLOW ?? 0);
    const parentFh = await fs.open(parentDir, dirFlags);
    const targetName = path.basename(targetPath);
    const tmpName = `${targetName}.irr.${crypto.randomBytes(6).toString('hex')}.tmp`;
    // On Linux, anchor creation/stat/rename/cleanup directly through the pinned directory fd
    // (/proc/self/fd/<dirFd>/<name>) so ancestor directory swaps cannot redirect writes.
    const procDirPrefix = process.platform === 'linux' ? `/proc/self/fd/${parentFh.fd}` : null;
    const useProcAnchor = procDirPrefix !== null && fsSync.existsSync(procDirPrefix);
    const anchorDir = useProcAnchor ? procDirPrefix : parentDir;
    const anchoredTmp = path.join(anchorDir, tmpName);
    const anchoredTarget = path.join(anchorDir, targetName);
    let fh: fs.FileHandle | undefined;
    try {
      const pinnedStat = await parentFh.stat();
      if (!pinnedStat.isDirectory()) {
        throw new Error('Direct-write parent is not a directory');
      }
      const verifyParentIdentity = async () => {
        if (useProcAnchor) return;
        const currentParentStat = await fs.lstat(parentDir);
        if (
          currentParentStat.isSymbolicLink() ||
          currentParentStat.dev !== pinnedStat.dev ||
          currentParentStat.ino !== pinnedStat.ino
        ) {
          throw new Error('Direct-write parent directory changed during write');
        }
      };
      await verifyParentIdentity();

      fh = await fs.open(
        anchoredTmp,
        fsSync.constants.O_CREAT |
          fsSync.constants.O_EXCL |
          fsSync.constants.O_WRONLY |
          fsSync.constants.O_NOFOLLOW,
        0o644,
      );
      const ws = fh.createWriteStream();
      fh = undefined;
      await pipeline(fsSync.createReadStream(sourcePath), ws, signal ? { signal } : undefined);

      const stat = await fs.lstat(anchoredTmp);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error('Refusing to rename non-regular temp output');
      }
      try {
        const targetStat = await fs.lstat(anchoredTarget);
        if (targetStat.isSymbolicLink()) {
          throw new Error('Symlinks are not permitted at direct-write target');
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err;
        }
      }

      await verifyParentIdentity();
      if (options?.verifyContained) {
        await options.verifyContained(parentDir);
      }
      // Synchronous cancellation check immediately before atomic rename publication.
      if (signal?.aborted) {
        throw signal.reason ?? new Error('Direct write aborted before publish');
      }
      await fs.rename(anchoredTmp, anchoredTarget);
      return stat.size;
    } catch (error) {
      await fh?.close().catch(() => {});
      await fs.rm(anchoredTmp, { force: true }).catch(() => {});
      throw error;
    } finally {
      await parentFh.close().catch(() => {});
    }
  }
}
