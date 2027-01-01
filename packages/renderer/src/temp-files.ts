import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { PinnedReadableFile } from './path-guard.js';

export class PayloadTooLargeError extends Error {
  readonly statusCode = 413 as const;
  readonly code = 'PAYLOAD_TOO_LARGE' as const;

  constructor(maxBytes: number, message?: string) {
    super(message ?? `Upload exceeds maximum allowed size of ${maxBytes} bytes`);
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
    await fs.mkdir(this.tmpDir, { recursive: true, mode: 0o700 });
    const entries = await fs.readdir(this.tmpDir, { withFileTypes: true });
    await Promise.all(
      entries
        .filter(
          (entry) =>
            ((entry.isFile() || entry.isSymbolicLink()) &&
              (entry.name.endsWith('.irr.tmp') || entry.name.startsWith('irr-'))) ||
            (entry.isDirectory() && entry.name.startsWith('irr-job-')),
        )
        .map((entry) => fs.rm(path.join(this.tmpDir, entry.name), { recursive: true, force: true })),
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

  /**
   * Reserves an output path inside a dedicated per-job scratch directory so any
   * auxiliary files produced alongside the output are isolated and recursively removed.
   */
  async reserveJobOutputFile(filenameOrExt?: string, suffix = ''): Promise<TempFileHandle> {
    const ext = sanitizeExtension(filenameOrExt);
    const jobDir = path.join(this.tmpDir, `irr-job-${crypto.randomUUID()}`);
    await fs.mkdir(jobDir, { recursive: true, mode: 0o700 });
    const filePath = path.join(jobDir, `output${suffix}${ext}`);
    return {
      path: filePath,
      bytes: 0,
      cleanup: async () => {
        await fs.rm(jobDir, { recursive: true, force: true });
      },
    };
  }

  /**
   * Exposes a pinned readable FileHandle at a private extension-preserving path in tmpDir:
   * - On Linux: creates a private symlink to `/proc/<pid>/fd/<fd>` (zero-copy, TOCTOU-free)
   *   and keeps the FileHandle open until cleanup().
   * - On non-Linux: copies directly from the pinned FileHandle into a private temp snapshot
   *   and closes the handle immediately.
   */
  async exposePinnedReadableFile(pinned: PinnedReadableFile, signal?: AbortSignal): Promise<TempFileHandle> {
    if (process.platform === 'linux') {
      const linkPath = this.createTempPath(pinned.canonicalPath, '.pin');
      try {
        await fs.symlink(`/proc/${process.pid}/fd/${pinned.handle.fd}`, linkPath);
      } catch (error) {
        await pinned.close().catch(() => {});
        throw error;
      }
      return {
        path: linkPath,
        bytes: 0,
        cleanup: async () => {
          await fs.rm(linkPath, { force: true }).catch(() => {});
          await pinned.close().catch(() => {});
        },
      };
    }

    const snapPath = this.createTempPath(pinned.canonicalPath, '.pin');
    try {
      const rs = pinned.handle.createReadStream({ autoClose: false });
      const ws = fsSync.createWriteStream(snapPath, { mode: 0o600 });
      await pipeline(rs, ws, signal ? { signal } : undefined);
      const stat = await fs.stat(snapPath);
      await pinned.close().catch(() => {});
      return {
        path: snapPath,
        bytes: stat.size,
        cleanup: async () => {
          await fs.rm(snapPath, { force: true }).catch(() => {});
        },
      };
    } catch (error) {
      await pinned.close().catch(() => {});
      await fs.rm(snapPath, { force: true }).catch(() => {});
      throw error;
    }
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

  private async openContainedParentDir(
    targetDir: string,
    allowedWriteRoots: readonly string[],
  ): Promise<{ handle: fs.FileHandle; useProcAnchor: boolean }> {
    const dirFlags =
      fsSync.constants.O_RDONLY |
      (fsSync.constants.O_DIRECTORY ?? 0) |
      (fsSync.constants.O_NOFOLLOW ?? 0);

    // Find the deepest canonical allowedWriteRoot containing targetDir.
    const sortedRoots = [...allowedWriteRoots].sort((a, b) => b.length - a.length);
    const matchedRoot = sortedRoots.find(
      (root) => targetDir === root || targetDir.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`),
    );
    if (!matchedRoot) {
      throw new Error('Direct-write target directory is outside allowed write roots');
    }

    const rel = path.relative(matchedRoot, targetDir);
    const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
    for (const seg of segments) {
      if (seg === '.' || seg === '..') {
        throw new Error('Invalid path segment in direct-write target directory');
      }
    }

    let currentFh = await fs.open(matchedRoot, dirFlags);
    let currentPath = matchedRoot;
    const useProcAnchor = process.platform === 'linux' && fsSync.existsSync(`/proc/self/fd/${currentFh.fd}`);

    try {
      for (const seg of segments) {
        const nextAnchor = useProcAnchor ? `/proc/self/fd/${currentFh.fd}/${seg}` : path.join(currentPath, seg);
        try {
          await fs.mkdir(nextAnchor, 0o755);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
            throw err;
          }
        }
        const nextFh = await fs.open(nextAnchor, dirFlags);
        await currentFh.close().catch(() => {});
        currentFh = nextFh;
        currentPath = path.join(currentPath, seg);
      }

      // Verify the pinned descriptor's canonical path stays contained inside matchedRoot.
      const resolvedPinned = useProcAnchor
        ? await fs.realpath(`/proc/self/fd/${currentFh.fd}`)
        : await fs.realpath(currentPath);
      if (
        resolvedPinned !== matchedRoot &&
        !resolvedPinned.startsWith(matchedRoot.endsWith(path.sep) ? matchedRoot : `${matchedRoot}${path.sep}`)
      ) {
        throw new Error('Pinned direct-write directory escaped allowed write root');
      }
      return { handle: currentFh, useProcAnchor };
    } catch (err) {
      await currentFh.close().catch(() => {});
      throw err;
    }
  }

  async atomicDirectWriteFromFile(
    sourcePath: string,
    targetPath: string,
    options?: {
      signal?: AbortSignal;
      allowedWriteRoots?: readonly string[];
      verifyContained?: (dirPath: string) => Promise<void>;
    },
  ): Promise<number> {
    const signal = options?.signal;
    if (signal?.aborted) {
      throw signal.reason ?? new Error('Direct write aborted');
    }

    const parentDir = path.dirname(targetPath);
    const { handle: parentFh, useProcAnchor } =
      options?.allowedWriteRoots && options.allowedWriteRoots.length > 0
        ? await this.openContainedParentDir(parentDir, options.allowedWriteRoots)
        : await (async () => {
            await fs.mkdir(parentDir, { recursive: true });
            const dirFlags =
              fsSync.constants.O_RDONLY |
              (fsSync.constants.O_DIRECTORY ?? 0) |
              (fsSync.constants.O_NOFOLLOW ?? 0);
            const h = await fs.open(parentDir, dirFlags);
            return { handle: h, useProcAnchor: process.platform === 'linux' && fsSync.existsSync(`/proc/self/fd/${h.fd}`) };
          })();

    const targetName = path.basename(targetPath);
    const tmpName = `${targetName}.irr.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const anchorDir = useProcAnchor ? `/proc/self/fd/${parentFh.fd}` : parentDir;
    const anchoredTmp = path.join(anchorDir, tmpName);
    const anchoredTarget = path.join(anchorDir, targetName);
    const allowedRoots = options?.allowedWriteRoots ?? [];
    let fh: fs.FileHandle | undefined;
    try {
      const pinnedStat = await parentFh.stat();
      if (!pinnedStat.isDirectory()) {
        throw new Error('Direct-write parent is not a directory');
      }
      const verifyParentIdentity = async () => {
        if (useProcAnchor && allowedRoots.length > 0) {
          const pinnedReal = await fs.realpath(`/proc/self/fd/${parentFh.fd}`);
          const stillContained = allowedRoots.some(
            (root) =>
              pinnedReal === root ||
              pinnedReal.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`),
          );
          if (!stillContained) {
            throw new Error('Pinned direct-write directory moved outside allowed write roots');
          }
        }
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

      if (options?.verifyContained) {
        await options.verifyContained(parentDir);
      }
      await verifyParentIdentity();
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
