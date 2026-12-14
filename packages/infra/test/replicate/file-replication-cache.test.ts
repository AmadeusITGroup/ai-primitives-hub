import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  afterEach,
  describe,
  expect,
  it,
} from 'vitest';
import {
  FileReplicationCache,
} from '../../src/replicate/cache';
import {
  createTempDir,
} from '../helpers/temp-dir';

const KEY_A = 'manifest:https://api.github.com/repos/owner/repo/releases/assets/1';
const KEY_B = 'archive:https://api.github.com/repos/owner/repo/releases/assets/2';
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const decoded = (value: Uint8Array | undefined): string | undefined => (value === undefined ? undefined : new TextDecoder().decode(value));

describe('FileReplicationCache', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) {
      cleanup();
    }
  });
  const folder = (): string => {
    const [dir, cleanup] = createTempDir('release-asset-cache-');
    cleanups.push(cleanup);
    return path.join(dir, 'cache');
  };

  it('misses for a key it never kept, even before its folder exists', async () => {
    expect(await new FileReplicationCache(folder()).get(KEY_A)).toBeUndefined();
  });

  it('returns what it kept for each key to another instance on the same folder', async () => {
    const root = folder();
    await new FileReplicationCache(root).set(KEY_A, bytes('id: a'));
    await new FileReplicationCache(root).set(KEY_B, bytes('archive'));
    const cache = new FileReplicationCache(root);
    expect(decoded(await cache.get(KEY_A))).toBe('id: a');
    expect(decoded(await cache.get(KEY_B))).toBe('archive');
  });

  it('replaces an entry with the latest value', async () => {
    const root = folder();
    const cache = new FileReplicationCache(root);
    await cache.set(KEY_A, bytes('first, longer value'));
    await cache.set(KEY_A, bytes('second'));
    expect(decoded(await new FileReplicationCache(root).get(KEY_A))).toBe('second');
  });

  it('keeps one file per key, named from the key\'s hash, and leaves no temporary file', async () => {
    const root = folder();
    const cache = new FileReplicationCache(root);
    await cache.set(KEY_A, bytes('id: a'));
    await cache.set(KEY_A, bytes('id: a again'));
    const names = fs.readdirSync(root);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^[a-f0-9]{64}$/);
  });

  it.skipIf(process.platform === 'win32')('keeps its folder and entries readable by the user only', async () => {
    const root = folder();
    await new FileReplicationCache(root).set(KEY_A, bytes('id: a'));
    // The permission bits, as `ls -l` shows them.
    const permissions = (file: string): string => (fs.statSync(file).mode % 0o1000).toString(8);
    expect(permissions(root)).toBe('700');
    expect(permissions(path.join(root, fs.readdirSync(root)[0]))).toBe('600');
  });
});
