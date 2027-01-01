interface LoadContext {
  format?: string | null;
  conditions?: string[];
  importAttributes?: Record<string, string>;
}

interface LoadResult {
  format: string;
  source?: string | ArrayBuffer | Uint8Array;
  shortCircuit?: boolean;
}

type NextLoad = (url: string, context: LoadContext) => Promise<LoadResult>;

const RUNTIME_HOOK_URL = new URL('./runtime-hook.mjs', import.meta.url).href;

const TARGETS = [
  {
    suffix: '/repositories/media.repository.js',
    exportName: 'MediaRepository',
    patchFn: '__irrPatchMediaRepository',
  },
  {
    suffix: '/repositories/metadata.repository.js',
    exportName: 'MetadataRepository',
    patchFn: '__irrPatchMetadataRepository',
  },
  {
    suffix: '/cores/storage.core.js',
    exportName: 'StorageCore',
    patchFn: '__irrPatchStorageCore',
  },
] as const;

function stripQueryAndHash(url: string): string {
  return url.split('#')[0]!.split('?')[0]!.replace(/\\/g, '/');
}

export async function load(url: string, context: LoadContext, nextLoad: NextLoad): Promise<LoadResult> {
  const result = await nextLoad(url, context);
  if (result.format !== 'module' || !result.source) {
    return result;
  }

  const normalizedUrl = stripQueryAndHash(url);
  const matched = TARGETS.find((target) => normalizedUrl.endsWith(target.suffix));
  if (!matched) {
    return result;
  }

  const sourceText =
    typeof result.source === 'string'
      ? result.source
      : Buffer.from(result.source instanceof ArrayBuffer ? new Uint8Array(result.source) : result.source).toString(
          'utf8',
        );

  const patchSnippet =
    `\nimport { ${matched.patchFn} as __irrPatchFn } from ${JSON.stringify(RUNTIME_HOOK_URL)};\n` +
    `if (typeof ${matched.exportName} === 'function') { __irrPatchFn(${matched.exportName}); }\n`;

  return {
    ...result,
    source: sourceText + patchSnippet,
  };
}
