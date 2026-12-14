/**
 * ReleaseAssetCache port — keeps GitHub release assets (deployment manifests,
 * archives) across adapter instances, sessions and runs, so a sync or a
 * replication does not request them from the API again.
 *
 * GitHub never changes the content of a release asset under its API URL: a
 * replaced asset gets a new id, so a new URL. Callers key entries by the asset
 * URL with a prefix naming what they hold (`manifest:<url>`, `archive:<url>`).
 * Callers check what they read (for example against the asset's size from a
 * fresh release list) and treat a rejected call as a miss.
 * @module ports/release-asset-cache
 */
export interface ReleaseAssetCache {
  /**
   * The bytes kept under `key`, or `undefined` when none are.
   * @param key - Cache key, such as `manifest:<asset URL>`.
   */
  get(key: string): Promise<Uint8Array | undefined>;
  /**
   * Keep `value` under `key`, replacing any earlier entry.
   * @param key - Cache key, such as `manifest:<asset URL>`.
   * @param value - The asset's bytes.
   */
  set(key: string, value: Uint8Array): Promise<void>;
}
