import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PathGuard } from '../src/path-guard.js';

describe('PathGuard', () => {
  it('allows canonical paths inside allowed roots and blocks traversal/symlinks escaping root', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-guard-'));
    const allowed = path.join(tmp, 'allowed');
    const writeRoot = path.join(tmp, 'write');
    const outside = path.join(tmp, 'outside');
    await fs.mkdir(allowed, { recursive: true });
    await fs.mkdir(writeRoot, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(allowed, 'ok.jpg'), 'ok');
    await fs.writeFile(path.join(outside, 'secret.txt'), 'nope');
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(allowed, 'escape.jpg'));
    await fs.symlink(outside, path.join(writeRoot, 'escape-dir'));

    try {
      const guard = await PathGuard.create([allowed], []);
      expect((await guard.resolveReadablePath(path.join(allowed, 'ok.jpg'))).ok).toBe(true);
      expect(await guard.resolveReadablePath(path.join(allowed, 'missing.jpg'))).toMatchObject({
        ok: false,
        status: 409,
      });
      expect(await guard.resolveReadablePath(path.join(allowed, 'escape.jpg'))).toMatchObject({
        ok: false,
        status: 403,
      });
      expect(await guard.resolveReadablePath(path.join(allowed, '../outside/secret.txt'))).toMatchObject({
        ok: false,
        status: 403,
      });
      expect(await guard.resolveReadablePath('relative/ok.jpg')).toMatchObject({
        ok: false,
        status: 403,
      });
      expect(await guard.resolveWritablePath(path.join(allowed, 'out.webp'))).toMatchObject({
        ok: false,
        status: 403,
      });

      const writeGuard = await PathGuard.create([allowed], [writeRoot]);
      const writable = await writeGuard.resolveWritablePath(path.join(writeRoot, 'nested/out.webp'));
      expect(writable.ok).toBe(true);
      expect(
        await writeGuard.resolveWritablePath(path.join(writeRoot, 'escape-dir/out.webp')),
      ).toMatchObject({ ok: false, status: 403 });

      // Dangling symlink at target and dangling symlink as intermediate directory
      await fs.symlink(path.join(outside, 'does-not-exist.webp'), path.join(writeRoot, 'dangling-target.webp'));
      await fs.symlink(path.join(outside, 'does-not-exist-dir'), path.join(writeRoot, 'dangling-dir'));
      expect(
        await writeGuard.resolveWritablePath(path.join(writeRoot, 'dangling-target.webp')),
      ).toMatchObject({ ok: false, status: 403, reason: 'Symlinks are not permitted in write target path' });
      expect(
        await writeGuard.resolveWritablePath(path.join(writeRoot, 'dangling-dir/out.webp')),
      ).toMatchObject({ ok: false, status: 403, reason: 'Symlinks are not permitted in write target path' });

      // Symlink inside writeRoot pointing to another dir inside writeRoot
      await fs.mkdir(path.join(writeRoot, 'real-sub'), { recursive: true });
      await fs.symlink(path.join(writeRoot, 'real-sub'), path.join(writeRoot, 'internal-link'));
      expect(
        await writeGuard.resolveWritablePath(path.join(writeRoot, 'internal-link/out.webp')),
      ).toMatchObject({ ok: false, status: 403, reason: 'Symlinks are not permitted in write target path' });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
