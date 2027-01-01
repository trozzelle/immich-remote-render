import path from 'node:path';

export interface PathMapping {
  localPrefix: string;
  remotePrefix: string;
}

function normalizePosixPrefix(raw: string): string {
  const normalized = path.posix.normalize(raw.trim());
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

export function parsePathMappings(raw: string): PathMapping[] {
  if (!raw || raw.trim() === '') return [];

  const mappings: PathMapping[] = [];
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0 || eqIndex === trimmed.length - 1) {
      throw new Error(`Invalid path mapping entry: ${trimmed}`);
    }
    const localPrefix = normalizePosixPrefix(trimmed.slice(0, eqIndex));
    const remotePrefix = normalizePosixPrefix(trimmed.slice(eqIndex + 1));
    mappings.push({ localPrefix, remotePrefix });
  }

  // Sort longest prefix first so more specific mounts take precedence.
  mappings.sort((a, b) => b.localPrefix.length - a.localPrefix.length);
  return mappings;
}

export function mapLocalToRemote(localPath: string, mappings: readonly PathMapping[]): string | null {
  if (mappings.length === 0) return null;
  const normalized = path.posix.normalize(localPath);
  const sorted = [...mappings].sort((a, b) => b.localPrefix.length - a.localPrefix.length);

  for (const mapping of sorted) {
    const localPrefix = normalizePosixPrefix(mapping.localPrefix);
    const remotePrefix = normalizePosixPrefix(mapping.remotePrefix);

    if (localPrefix === '/') {
      if (normalized.startsWith('/')) {
        return remotePrefix === '/' ? normalized : `${remotePrefix}${normalized}`;
      }
      continue;
    }

    if (normalized === localPrefix) {
      return remotePrefix;
    }

    if (normalized.startsWith(`${localPrefix}/`)) {
      const rest = normalized.slice(localPrefix.length);
      return remotePrefix === '/' ? rest : `${remotePrefix}${rest}`;
    }
  }

  return null;
}
