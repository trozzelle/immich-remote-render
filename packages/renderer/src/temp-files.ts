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
    maxBytes = this.maxUploadBytes,
  ): Promise<TempFileHandle> {
    const filePath = this.createTempPath(filenameOrExt);
    let bytes = 0;

    const byteCounter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          callback(new PayloadTooLargeError(maxBytes));
          return;
        }
        callback(null, chunk);
      },
    });

    try {
      await pipeline(source, byteCounter, fsSync.createWriteStream(filePath));
      return {
        path: filePath,
        bytes,
        cleanup: async () => {
          await fs.rm(filePath, { force: true });
        },
      };
    } catch (error) {
      await fs.rm(filePath, { force: true }).catch(() => {});
      throw error;
    }
  }

  async atomicDirectWriteFromFile(sourcePath: string, targetPath: string): Promise<number> {
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    const tmpTarget = `${targetPath}.irr.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      await pipeline(fsSync.createReadStream(sourcePath), fsSync.createWriteStream(tmpTarget));
      const stat = await fs.stat(tmpTarget);
      await fs.rename(tmpTarget, targetPath);
      return stat.size;
    } catch (error) {
      await fs.rm(tmpTarget, { force: true }).catch(() => {});
      throw error;
    }
  }
}
