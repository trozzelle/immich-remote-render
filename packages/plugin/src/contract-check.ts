export interface ContractCheckResult {
  ok: boolean;
  missing: string[];
}

export interface ClassLike {
  prototype?: object;
}

/**
 * Verifies that `targetClass.prototype` exposes every expected method before patching.
 * `_name` identifies the repository/core in caller diagnostics; callers format log output from `missing`.
 */
export function verifyRepositoryContract(
  targetClass: ClassLike | undefined,
  requiredMethods: readonly string[],
  _name: string,
): ContractCheckResult {
  const proto = targetClass?.prototype as Record<string, unknown> | undefined;
  if (!proto || typeof proto !== 'object') {
    return {
      ok: false,
      missing: [...requiredMethods],
    };
  }

  const missing: string[] = [];
  for (const method of requiredMethods) {
    if (typeof proto[method] !== 'function') {
      missing.push(method);
    }
  }

  return {
    ok: missing.length === 0,
    missing,
  };
}
