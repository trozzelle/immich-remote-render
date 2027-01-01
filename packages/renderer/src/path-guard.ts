import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';

export type PathResolutionResult =
  | { ok: true; path: string }
  | { ok: false; status: 403 | 409; reason: string };

export interface PinnedReadableFile {
  handle: fs.FileHandle;
  canonicalPath: string;
  close(): Promise<void>;
}

export type PinnedReadResult =
  | { ok: true; file: PinnedReadableFile }
  | { ok: false; status: 403 | 409; reason: string };

function isWithinRoot(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  if (root === path.sep) return candidate.startsWith(path.sep);
  return candidate.startsWith(root + path.sep);
}

function isAnyRoot(candidate: string, roots: readonly string[]): boolean {
  return roots.some((root) => isWithinRoot(candidate, root));
}

async function resolveWithExistingAncestor(targetPath: string): Promise<string> {
  const normalized = path.resolve(targetPath);
  const trailingSegments: string[] = [];
  let cursor = normalized;

  while (true) {
    try {
      const canonical = await fs.realpath(cursor);
      return trailingSegments.length === 0
        ? canonical
        : path.join(canonical, ...trailingSegments.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw error;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return normalized;
      }
      trailingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export class PathGuard {
  private constructor(
    readonly allowedRoots: readonly string[],
    readonly allowedWriteRoots: readonly string[],
  ) {}

  static async create(allowedRoots: readonly string[], allowedWriteRoots: readonly string[]): Promise<PathGuard> {
    const canonicalRead = await Promise.all(allowedRoots.map((root) => fs.realpath(root)));
    const canonicalWrite = await Promise.all(allowedWriteRoots.map((root) => fs.realpath(root)));
    return new PathGuard(canonicalRead, canonicalWrite);
  }

  async resolveReadablePath(inputPath: string): Promise<PathResolutionResult> {
    if (this.allowedRoots.length === 0) {
      return { ok: false, status: 403, reason: 'Shared-mount read roots are not configured' };
    }
    if (!path.isAbsolute(inputPath)) {
      return { ok: false, status: 403, reason: 'Path must be absolute' };
    }

    try {
      const real = await fs.realpath(inputPath);
      if (!isAnyRoot(real, this.allowedRoots)) {
        return { ok: false, status: 403, reason: 'Path escapes allowed read roots' };
      }
      await fs.access(real, fsConstants.R_OK);
      return { ok: true, path: real };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const canonicalCandidate = await resolveWithExistingAncestor(inputPath);
        if (!isAnyRoot(canonicalCandidate, this.allowedRoots)) {
          return { ok: false, status: 403, reason: 'Path escapes allowed read roots' };
        }
        return { ok: false, status: 409, reason: 'Remote path does not exist or is not accessible' };
      }
      if (code === 'EACCES' || code === 'EPERM') {
        return { ok: false, status: 403, reason: 'Permission denied' };
      }
      return { ok: false, status: 409, reason: 'Remote path is not accessible' };
    }
  }

  /**
   * Opens and pins a readable regular file strictly inside allowedRoots so concurrent
   * shared-mount writers cannot swap path components between validation and execution.
   */
  async openContainedReadableFile(inputPath: string): Promise<PinnedReadResult> {
    const resolved = await this.resolveReadablePath(inputPath);
    if (!resolved.ok) {
      return resolved;
    }

    const canonical = resolved.path;
    const matchedRoot = [...this.allowedRoots]
      .filter((root) => isWithinRoot(canonical, root))
      .sort((a, b) => b.length - a.length)[0];
    if (!matchedRoot) {
      return { ok: false, status: 403, reason: 'Path escapes allowed read roots' };
    }

    const rel = path.relative(matchedRoot, canonical);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { ok: false, status: 403, reason: 'Path must refer to a file inside allowed read roots' };
    }
    const segments = rel.split(path.sep).filter(Boolean);
    if (segments.length === 0) {
      return { ok: false, status: 403, reason: 'Path must refer to a file inside allowed read roots' };
    }

    const oNofollow = fsConstants.O_NOFOLLOW ?? 0;
    const oDirectory = fsConstants.O_DIRECTORY ?? 0;
    const oNonblock = fsConstants.O_NONBLOCK ?? 0;

    if (process.platform === 'linux') {
      let dirHandle: fs.FileHandle | undefined;
      let fileHandle: fs.FileHandle | undefined;
      try {
        dirHandle = await fs.open(matchedRoot, fsConstants.O_RDONLY | oDirectory | oNofollow);
        for (let i = 0; i < segments.length - 1; i++) {
          const nextDir = await fs.open(
            `/proc/self/fd/${dirHandle.fd}/${segments[i]!}`,
            fsConstants.O_RDONLY | oDirectory | oNofollow,
          );
          await dirHandle.close();
          dirHandle = nextDir;
        }
        const leaf = segments[segments.length - 1]!;
        fileHandle = await fs.open(
          `/proc/self/fd/${dirHandle.fd}/${leaf}`,
          fsConstants.O_RDONLY | oNofollow | oNonblock,
        );
        await dirHandle.close();
        dirHandle = undefined;

        const st = await fileHandle.stat();
        if (!st.isFile()) {
          await fileHandle.close();
          return { ok: false, status: 403, reason: 'Remote path must be a regular file' };
        }

        const fdReal = await fs.realpath(`/proc/self/fd/${fileHandle.fd}`);
        if (!isAnyRoot(fdReal, this.allowedRoots)) {
          await fileHandle.close();
          return { ok: false, status: 403, reason: 'Pinned file escapes allowed read roots' };
        }

        const pinnedHandle = fileHandle;
        fileHandle = undefined;
        return {
          ok: true,
          file: {
            handle: pinnedHandle,
            canonicalPath: fdReal,
            close: () => pinnedHandle.close(),
          },
        };
      } catch (error) {
        await fileHandle?.close().catch(() => {});
        await dirHandle?.close().catch(() => {});
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          return { ok: false, status: 409, reason: 'Remote path does not exist or is not accessible' };
        }
        if (code === 'ELOOP' || code === 'ENOTDIR' || code === 'EISDIR' || code === 'EACCES' || code === 'EPERM') {
          return { ok: false, status: 403, reason: 'Remote path failed containment verification' };
        }
        return { ok: false, status: 409, reason: 'Remote path is not accessible' };
      }
    }

    let fileHandle: fs.FileHandle | undefined;
    try {
      fileHandle = await fs.open(canonical, fsConstants.O_RDONLY | oNofollow | oNonblock);
      const st = await fileHandle.stat();
      if (!st.isFile()) {
        await fileHandle.close();
        return { ok: false, status: 403, reason: 'Remote path must be a regular file' };
      }
      const lstat = await fs.lstat(canonical);
      if (lstat.isSymbolicLink() || lstat.dev !== st.dev || lstat.ino !== st.ino) {
        await fileHandle.close();
        return { ok: false, status: 403, reason: 'Remote path changed during containment verification' };
      }
      const rechecked = await fs.realpath(canonical);
      if (!isAnyRoot(rechecked, this.allowedRoots)) {
        await fileHandle.close();
        return { ok: false, status: 403, reason: 'Pinned file escapes allowed read roots' };
      }

      const pinnedHandle = fileHandle;
      fileHandle = undefined;
      return {
        ok: true,
        file: {
          handle: pinnedHandle,
          canonicalPath: rechecked,
          close: () => pinnedHandle.close(),
        },
      };
    } catch (error) {
      await fileHandle?.close().catch(() => {});
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return { ok: false, status: 409, reason: 'Remote path does not exist or is not accessible' };
      }
      if (code === 'ELOOP' || code === 'ENOTDIR' || code === 'EISDIR' || code === 'EACCES' || code === 'EPERM') {
        return { ok: false, status: 403, reason: 'Remote path failed containment verification' };
      }
      return { ok: false, status: 409, reason: 'Remote path is not accessible' };
    }
  }

  async resolveWritablePath(outputPath: string): Promise<PathResolutionResult> {
    if (this.allowedWriteRoots.length === 0) {
      return { ok: false, status: 403, reason: 'Direct writes are disabled (no allowed write roots)' };
    }
    if (!path.isAbsolute(outputPath)) {
      return { ok: false, status: 403, reason: 'Output path must be absolute' };
    }

    try {
      const normalized = path.resolve(outputPath);
      const parsed = path.parse(normalized);
      const segments = normalized.slice(parsed.root.length).split(path.sep).filter(Boolean);

      let cursor = parsed.root;
      let insideWriteRoot = this.allowedWriteRoots.includes(parsed.root);

      for (const segment of segments) {
        cursor = path.join(cursor, segment);
        if (!insideWriteRoot) {
          let realPrefix: string;
          try {
            realPrefix = await fs.realpath(cursor);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'ENOENT' || code === 'ENOTDIR') {
              return { ok: false, status: 403, reason: 'Write path escapes allowed write roots' };
            }
            return { ok: false, status: 403, reason: 'Unable to validate write path containment' };
          }
          if (this.allowedWriteRoots.includes(realPrefix)) {
            insideWriteRoot = true;
          }
          continue;
        }

        try {
          const st = await fs.lstat(cursor);
          if (st.isSymbolicLink()) {
            return { ok: false, status: 403, reason: 'Symlinks are not permitted in write target path' };
          }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') {
            break;
          }
          if (code === 'ENOTDIR') {
            return { ok: false, status: 403, reason: 'Write path ancestor is not a directory' };
          }
          return { ok: false, status: 403, reason: 'Unable to validate write path containment' };
        }
      }

      if (!insideWriteRoot) {
        return { ok: false, status: 403, reason: 'Write path escapes allowed write roots' };
      }

      const canonicalTarget = await resolveWithExistingAncestor(normalized);
      if (!isAnyRoot(canonicalTarget, this.allowedWriteRoots)) {
        return { ok: false, status: 403, reason: 'Write path escapes allowed write roots' };
      }

      try {
        const targetStat = await fs.lstat(normalized);
        if (targetStat.isSymbolicLink()) {
          return { ok: false, status: 403, reason: 'Symlinks are not permitted in write target path' };
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          return { ok: false, status: 403, reason: 'Unable to validate write path containment' };
        }
      }

      return { ok: true, path: canonicalTarget };
    } catch {
      return { ok: false, status: 403, reason: 'Unable to validate write path containment' };
    }
  }
}
