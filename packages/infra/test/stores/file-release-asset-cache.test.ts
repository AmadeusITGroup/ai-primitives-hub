import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  FileReleaseAssetCache,
} from '../../src/stores/file-release-asset-cache';
import {
  InMemoryFileSystem,
} from '../helpers/in-memory-filesystem';

const ROOT = '/cache/github-release-assets';
const URL_A = 'https://api.github.com/repos/owner/repo/releases/assets/1';
const URL_B = 'https://api.github.com/repos/owner/repo/releases/assets/2';

describe('FileReleaseAssetCache', () => {
  it('misses for an asset URL it never kept', async () => {
    expect(await new FileReleaseAssetCache(ROOT, new InMemoryFileSystem()).get(URL_A)).toBeUndefined();
  });

  it('returns what it kept for an asset URL to another instance on the same folder', async () => {
    const fs = new InMemoryFileSystem();
    await new FileReleaseAssetCache(ROOT, fs).set(URL_A, 'id: a');
    await new FileReleaseAssetCache(ROOT, fs).set(URL_B, 'id: b');
    const cache = new FileReleaseAssetCache(ROOT, fs);
    expect(await cache.get(URL_A)).toBe('id: a');
    expect(await cache.get(URL_B)).toBe('id: b');
  });

  it('keeps each entry in one file under its folder, named from the URL hash rather than the URL', async () => {
    const fs = new InMemoryFileSystem();
    await new FileReleaseAssetCache(ROOT, fs).set(URL_A, 'id: a');
    const names = await fs.readDir(ROOT);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^[a-f0-9]{64}$/);
  });
});
