import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';

export type PathResolutionResult =
  | { ok: true; path: string }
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
