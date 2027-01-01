import { describe, expect, it } from 'vitest';
import { verifyRepositoryContract } from '../src/contract-check.js';

describe('startup contract self-check', () => {
  it('passes when all required methods exist and reports missing methods on drift', () => {
    class GoodRepo {
      transcode() {}
      probe() {}
    }
    class DriftedRepo {
      transcode() {}
    }
    expect(verifyRepositoryContract(GoodRepo, ['transcode', 'probe'], 'MediaRepository')).toEqual({
      ok: true,
      missing: [],
    });
    expect(verifyRepositoryContract(DriftedRepo, ['transcode', 'probe'], 'MediaRepository')).toEqual({
      ok: false,
      missing: ['probe'],
    });
  });
});
