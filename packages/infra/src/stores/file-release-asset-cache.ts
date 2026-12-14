/**
 * FileReleaseAssetCache — the on-disk `ReleaseAssetCache`: one file per
 * asset URL under a cache folder, named from the URL's SHA-256 so no URL
 * text reaches a file name.
 *
 * Entries are never invalidated: GitHub gives a replaced asset a new URL (see
 * the port's doc). The folder holds small manifests only and can be deleted
 * at any time; the next sync downloads them again.
 * @module stores/file-release-asset-cache
 */
import {
  createHash,
} from 'node:crypto';
import * as path from 'node:path';
import type {
  FileSystem,
  ReleaseAssetCache,
} from '@ai-primitives-hub/core';

export class FileReleaseAssetCache implements ReleaseAssetCache {
  /**
   * Construct a FileReleaseAssetCache instance.
   * @param root - Folder the entries are kept in; created on first write.
   * @param fs - Filesystem abstraction.
   */
  public constructor(
    private readonly root: string,
    private readonly fs: FileSystem
  ) {}

  private pathFor(url: string): string {
    return path.join(this.root, createHash('sha256').update(url).digest('hex'));
  }

  public async get(url: string): Promise<string | undefined> {
    const file = this.pathFor(url);
    return (await this.fs.exists(file)) ? this.fs.readFile(file) : undefined;
  }

  public async set(url: string, text: string): Promise<void> {
    await this.fs.mkdir(this.root, { recursive: true });
    await this.fs.writeFile(this.pathFor(url), text);
  }
}
