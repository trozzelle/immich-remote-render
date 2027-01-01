import { build } from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';

const rootDir = path.resolve(import.meta.dirname, '..');

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

const commonOptions = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  logLevel: 'info',
  banner: {
    js: `import { createRequire as __irrCreateRequire } from 'node:module'; const require = __irrCreateRequire(import.meta.url);`,
  },
};

const targets = [
  {
    entry: path.join(rootDir, 'packages/plugin/src/register.ts'),
    outfile: path.join(rootDir, 'dist/plugin/register.mjs'),
    external: ['./runtime-hook.mjs'],
  },
  {
    entry: path.join(rootDir, 'packages/plugin/src/loader.ts'),
    outfile: path.join(rootDir, 'dist/plugin/loader.mjs'),
  },
  {
    entry: path.join(rootDir, 'packages/plugin/src/runtime-hook.ts'),
    outfile: path.join(rootDir, 'dist/plugin/runtime-hook.mjs'),
  },
  {
    entry: path.join(rootDir, 'packages/renderer/src/index.ts'),
    outfile: path.join(rootDir, 'dist/renderer/server.mjs'),
  },
];

let built = 0;
for (const target of targets) {
  if (!(await exists(target.entry))) continue;
  await fs.mkdir(path.dirname(target.outfile), { recursive: true });
  await build({
    ...commonOptions,
    entryPoints: [target.entry],
    outfile: target.outfile,
    ...(target.external ? { external: target.external } : {}),
  });
  built++;
}

if (built === 0) {
  console.log('No bundle entrypoints present yet; skipping esbuild.');
}
