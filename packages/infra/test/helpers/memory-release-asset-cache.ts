/**
 * In-memory `ReleaseAssetCache` test double, shared by the tests of the
 * adapters and sources that cache GitHub release assets, in place of
 * `FileReplicationCache`.
 */
import type {
  ReleaseAssetCache,
} from '@ai-primitives-hub/core';

export class MemoryReleaseAssetCache implements ReleaseAssetCache {
  private readonly values = new Map<string, Uint8Array>();
  /**
   * Seed an entry, as text (stored as its UTF-8 bytes) or bytes.
   * @param key - Cache key.
   * @param value - Entry content.
   */
  public seed(key: string, value: string | Uint8Array): this {
    this.values.set(key, typeof value === 'string' ? new TextEncoder().encode(value) : value);
    return this;
  }

  /**
   * The entry as UTF-8 text, or `undefined` when there is none.
   * @param key - Cache key.
   */
  public text(key: string): string | undefined {
    const value = this.values.get(key);
    return value === undefined ? undefined : new TextDecoder().decode(value);
  }

  public get(key: string): Promise<Uint8Array | undefined> {
    return Promise.resolve(this.values.get(key));
  }

  public set(key: string, value: Uint8Array): Promise<void> {
    this.values.set(key, value);
    return Promise.resolve();
  }
}
