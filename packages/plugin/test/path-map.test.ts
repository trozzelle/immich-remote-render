import { describe, expect, it } from 'vitest';
import { mapLocalToRemote, parsePathMappings } from '../src/path-map.js';

describe('path mapping', () => {
  it('matches longest prefix on path segment boundaries only', () => {
    const mappings = parsePathMappings('/data=/mnt/immich,/data/encoded-video=/mnt/fast-nvme/encoded');
    expect(mapLocalToRemote('/data/library/a.jpg', mappings)).toBe('/mnt/immich/library/a.jpg');
    expect(mapLocalToRemote('/data/encoded-video/u1/v.mp4', mappings)).toBe('/mnt/fast-nvme/encoded/u1/v.mp4');
    expect(mapLocalToRemote('/data', mappings)).toBe('/mnt/immich');
    expect(mapLocalToRemote('/data2/other.jpg', mappings)).toBeNull();
    expect(mapLocalToRemote('/tmp/scratch.jpg', mappings)).toBeNull();
  });
});
