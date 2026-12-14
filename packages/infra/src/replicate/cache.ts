/* eslint-disable @stylistic/max-len, @stylistic/max-statements-per-line -- atomic cache adapter */
import {
  createHash,
} from 'node:crypto';
import {
  promises as fs,
} from 'node:fs';
import * as path from 'node:path';
import type {
  ReleaseAssetCache,
} from '@ai-primitives-hub/core';

/**
 * The on-disk `ReleaseAssetCache`: one file per key, named from the key's
 * SHA-256, written atomically (temporary file, then rename) and readable by
 * the user only (folder 0700, files 0600), as entries can come from private
 * repositories. Entries are never pruned; the folder can be deleted at any
 * time, and the next sync or replication downloads them again.
 */
export class FileReplicationCache implements ReleaseAssetCache {
  public constructor(private readonly root: string) {}
  private file(key: string): string {
    return path.join(this.root, createHash('sha256').update(key).digest('hex'));
  }

  public async get(key: string): Promise<Uint8Array | undefined> {
    try {
      return await fs.readFile(this.file(key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      } throw error;
    }
  }

  public async set(key: string, value: Uint8Array): Promise<void> {
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 }); await fs.chmod(this.root, 0o700); const target = this.file(key); const temporary = `${target}.tmp-${process.pid}-${Date.now()}`; await fs.writeFile(temporary, value, { mode: 0o600 }); await fs.rename(temporary, target); await fs.chmod(target, 0o600);
  }
}
