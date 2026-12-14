/**
 * ReleaseAssetCache port — keeps small release assets (deployment manifests)
 * across adapter instances and sessions.
 *
 * GitHub never changes the content of a release asset under its API URL: a
 * replaced asset gets a new id, so a new URL. Text read once for a URL can
 * therefore be reused for as long as it is kept, and saves one request
 * against the API rate limit each time a source is synced again (a new
 * window, a restart).
 *
 * Implementations must be best-effort: a failure is reported by rejecting,
 * and callers treat it as a cache miss.
 * @module ports/release-asset-cache
 */
export interface ReleaseAssetCache {
  /**
   * The text kept for an asset URL, or `undefined` when none is.
   * @param url - The asset's API URL.
   */
  get(url: string): Promise<string | undefined>;
  /**
   * Keep the text read from an asset URL.
   * @param url - The asset's API URL.
   * @param text - The asset's content.
   */
  set(url: string, text: string): Promise<void>;
}
