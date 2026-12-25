/**
 * GitHub source adapter — fetches bundles from a repository's GitHub
 * Releases.
 *
 * Ported from `src/adapters/github-adapter.ts`. The biggest structural
 * change: all raw HTTP (redirects, auth headers, error parsing) moves to
 * an injected `GitHubApi` (backed by `GitHubApiClient` + `NodeHttpClient`
 * in production), so this class only ever deals with GitHub's REST API
 * shapes. See `http/github-api-client.ts`'s module doc for the two
 * behaviors deliberately not ported (HTML-error scraping, multi-strategy
 * auth retry) and why.
 *
 * Ported, deliberately unchanged in shape from `main`: the ad hoc
 * `(bundle as any).prompts`/`.mcpServers` attachment the Marketplace
 * webview's content-breakdown UI reads (`ui/marketplace-view-provider.ts`'s
 * `getContentBreakdown`), since extended with `.items`/`.formatVersion` so
 * items declared only in a release's canonical `items[]` are counted too.
 * None of these fields is part of `Bundle`'s real type
 * (see `src/types/registry.ts`'s `DeploymentManifest`, not `Bundle`) — kept
 * as the same ad hoc cast rather than promoted to a real `Bundle` field,
 * to land this as a pure behavior-parity fix, not a type-system change.
 * @module adapters/github-adapter
 */
import type {
  Bundle,
  GitHubApi,
  RegistrySource,
  ReleaseAssetCache,
  SourceMetadata,
  ValidationResult,
} from '@ai-primitives-hub/core';
import {
  generateGitHubReleaseBundleId,
  parseGitHubOwnerRepo,
} from '@ai-primitives-hub/core';
import * as yaml from 'js-yaml';
import {
  BaseSourceAdapter,
} from './base-source-adapter';

/**
 * Manifest downloads are fetched in parallel, this many at a time, to
 * bound concurrent outbound requests. Mirrors
 * `CONCURRENCY_CONSTANTS.MANIFEST_DOWNLOAD_CONCURRENCY` from
 * `src/utils/constants.ts` (GitHub's authenticated rate limit is 5000
 * requests/hour, so this is about throughput, not staying under it).
 */
const MANIFEST_DOWNLOAD_CONCURRENCY = 10;

interface GitHubReleaseAsset {
  name: string;
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches external API response shape
  browser_download_url: string;
  /** API endpoint for downloading the asset (requires Accept: application/octet-stream). */
  url: string;
  size: number;
}

interface GitHubRelease {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches external API response shape
  tag_name: string;
  name: string;
  body: string;
  assets: GitHubReleaseAsset[];
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches external API response shape
  published_at: string;
}

interface GitHubRepo {
  name: string;
  description: string | null;
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches external API response shape
  updated_at: string;
}

interface DeploymentManifest {
  id?: string;
  name?: string;
  version?: string;
  description?: string;
  author?: string;
  environments?: string[];
  tags?: string[];
  dependencies?: Bundle['dependencies'];
  license?: string;
  /** Name of the README asset on the release, if any. */
  readme?: string;
  /** Read only for the Marketplace webview's content-breakdown UI - see this module's own doc. */
  formatVersion?: unknown;
  /** Read only for the Marketplace webview's content-breakdown UI - see this module's own doc. */
  items?: unknown[];
  /** Read only for the Marketplace webview's content-breakdown UI - see this module's own doc. */
  prompts?: unknown[];
  /** Read only for the Marketplace webview's content-breakdown UI - see this module's own doc. */
  mcpServers?: Record<string, unknown>;
  /** Read only for the Marketplace webview's content-breakdown UI - see this module's own doc. */
  mcpInputs?: unknown[];
}

export interface GitHubAdapterOptions {
  /**
   * Keeps the manifests read from release assets beyond this adapter
   * instance, so syncing the source again in a new session costs one
   * request (the release list) instead of one per release.
   */
  releaseAssetCache?: ReleaseAssetCache;
}
function parseManifest(asset: GitHubReleaseAsset, text: string): DeploymentManifest {
  return (asset.name.endsWith('.json') ? JSON.parse(text) : yaml.load(text)) as DeploymentManifest;
}
/**
 * The release-asset cache key of a manifest asset: the convention
 * `GitHubReleaseSource` uses too, so both can share a cache.
 * @param asset - The manifest asset.
 */
function manifestKey(asset: GitHubReleaseAsset): string {
  return `manifest:${asset.url}`;
}
function isMapping(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isManifestAssetName(name: string): boolean {
  return name === 'deployment-manifest.yml' || name === 'deployment-manifest.yaml' || name === 'deployment-manifest.json';
}

function isBundleAssetName(name: string): boolean {
  return name.endsWith('.zip') || name.endsWith('.tar.gz');
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * First non-empty paragraph of a release body, truncated for use as a description.
 * @param body - Release body (markdown).
 */
function extractDescription(body: string): string {
  if (!body) {
    return '';
  }
  const descLines: string[] = [];
  for (const line of body.split('\n')) {
    if (line.trim() === '' && descLines.length > 0) {
      break;
    }
    if (line.trim()) {
      descLines.push(line.trim());
    }
  }
  return descLines.join(' ').substring(0, 200);
}

function extractListField(body: string, fieldPattern: RegExp): string[] {
  const match = body?.match(fieldPattern);
  if (!match) {
    return [];
  }
  return match[1].split(/[,\s]+/).filter((value) => value.trim());
}

const ENVIRONMENTS_PATTERN = /(?:environments?|platforms?):\s*([^\n]+)/i;
const TAGS_PATTERN = /(?:tags?):\s*([^\n]+)/i;
const VALIDATION_CACHE_TTL_MS = 60_000;

/**
 * Unlike tags, environments fall back to `['vscode']` when the release body declares none.
 * @param body - Release body (markdown).
 */
function extractEnvironments(body: string): string[] {
  const environments = extractListField(body, ENVIRONMENTS_PATTERN);
  return environments.length > 0 ? environments : ['vscode'];
}

function extractTags(body: string): string[] {
  return extractListField(body, TAGS_PATTERN);
}

export class GitHubAdapter extends BaseSourceAdapter {
  public readonly type = 'github';

  private readonly manifestCache = new Map<string, DeploymentManifest>();
  private cachedReleases: { releases: GitHubRelease[]; fetchedAt: number } | undefined;

  public constructor(
    source: RegistrySource,
    private readonly githubApi: GitHubApi,
    private readonly options: GitHubAdapterOptions = {}
  ) {
    super(source);
    if (!GitHubAdapter.isValidGitHubUrl(source.url)) {
      throw new Error(`Invalid GitHub URL: ${source.url}`);
    }
  }

  private static isValidGitHubUrl(url: string): boolean {
    if (url.startsWith('https://')) {
      return url.includes('github.com');
    }
    if (url.startsWith('git@')) {
      return url.includes('github.com:');
    }
    return false;
  }

  private parseGitHubUrl(): { owner: string; repo: string } {
    const parsed = parseGitHubOwnerRepo(this.source.url);
    if (!parsed) {
      throw new Error(`Invalid GitHub URL format: ${this.source.url}`);
    }
    return { owner: parsed.owner, repo: parsed.repo };
  }

  private async fetchManifestWithCache(asset: GitHubReleaseAsset): Promise<DeploymentManifest | undefined> {
    const cached = this.manifestCache.get(asset.url);
    if (cached) {
      return cached;
    }
    const stored = await this.readStoredManifest(asset);
    if (stored) {
      this.manifestCache.set(asset.url, stored);
      return stored;
    }
    const text = await this.githubApi.getText(asset.url);
    const manifest = parseManifest(asset, text);
    this.manifestCache.set(asset.url, manifest);
    // Kept only when it is all of the asset (the release list sizes it in
    // bytes) and a mapping: an incomplete response is never cached.
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength === asset.size && isMapping(manifest)) {
      await this.options.releaseAssetCache?.set(manifestKey(asset), bytes).catch(() => undefined);
    }
    return manifest;
  }

  /**
   * The manifest kept in the release-asset cache, or `undefined` (then
   * downloaded again and replaced) on a miss, a cache failure, or an entry
   * that is not the whole asset or does not parse to a mapping.
   * @param asset - The manifest asset, from a fresh release list.
   */
  private async readStoredManifest(asset: GitHubReleaseAsset): Promise<DeploymentManifest | undefined> {
    try {
      const bytes = await this.options.releaseAssetCache?.get(manifestKey(asset));
      if (bytes?.byteLength !== asset.size) {
        return undefined;
      }
      const manifest = parseManifest(asset, new TextDecoder().decode(bytes));
      return isMapping(manifest) ? manifest : undefined;
    } catch {
      return undefined;
    }
  }

  private async processRelease(release: GitHubRelease, owner: string, repo: string): Promise<Bundle | undefined> {
    const manifestAsset = release.assets.find((asset) => isManifestAssetName(asset.name));
    const bundleAsset = release.assets.find((asset) => isBundleAssetName(asset.name));
    if (!manifestAsset || !bundleAsset) {
      return undefined;
    }

    let manifest: DeploymentManifest | undefined;
    try {
      manifest = await this.fetchManifestWithCache(manifestAsset);
    } catch {
      // Continue without manifest data - the release still counts as a
      // bundle, just with fallback metadata derived from the release itself.
    }

    const bundleId = generateGitHubReleaseBundleId(owner, repo, release.tag_name, manifest?.id, manifest?.version);

    const readmeAsset = manifest?.readme
      ? release.assets.find((asset) => asset.name.toLowerCase() === manifest.readme!.toLowerCase())
      : undefined;

    const bundle: Bundle = {
      id: bundleId,
      name: manifest?.name ?? release.name ?? `${repo} ${release.tag_name}`,
      version: manifest?.version ?? release.tag_name.replace(/^v/, ''),
      description: manifest?.description ?? extractDescription(release.body),
      author: manifest?.author ?? owner,
      sourceId: this.source.id,
      environments: manifest?.environments ?? extractEnvironments(release.body),
      tags: manifest?.tags ?? extractTags(release.body),
      lastUpdated: release.published_at,
      size: formatByteSize(bundleAsset.size),
      dependencies: manifest?.dependencies ?? [],
      license: manifest?.license ?? 'Unknown',
      manifestUrl: manifestAsset.url,
      downloadUrl: bundleAsset.url,
      repository: this.source.url,
      readmeUrl: readmeAsset?.url,
      readmeRevision: release.tag_name
    };

    // Attach items/prompts/mcpServers from the manifest for the Marketplace
    // webview's content-breakdown UI. Not part of `Bundle`'s real type -
    // see this module's own doc. `formatVersion` travels with `items`: it
    // marks `prompts` as a projection of the same items, not extra ones.
    if (manifest?.items && Array.isArray(manifest.items)) {
      (bundle as Bundle & { items?: unknown }).items = manifest.items;
      if (manifest.formatVersion !== undefined) {
        (bundle as Bundle & { formatVersion?: unknown }).formatVersion = manifest.formatVersion;
      }
    }
    if (manifest?.prompts && Array.isArray(manifest.prompts)) {
      (bundle as Bundle & { prompts?: unknown }).prompts = manifest.prompts;
    }
    if (manifest?.mcpServers && typeof manifest.mcpServers === 'object') {
      (bundle as Bundle & { mcpServers?: unknown }).mcpServers = manifest.mcpServers;
    }
    if (manifest?.mcpInputs && Array.isArray(manifest.mcpInputs) && manifest.mcpInputs.length > 0) {
      (bundle as Bundle & { mcpInputs?: unknown[] }).mcpInputs = manifest.mcpInputs;
    }

    return bundle;
  }

  private consumeCachedReleases(): GitHubRelease[] | undefined {
    if (!this.cachedReleases) {
      return undefined;
    }
    const { releases, fetchedAt } = this.cachedReleases;
    this.cachedReleases = undefined;
    return Date.now() - fetchedAt <= VALIDATION_CACHE_TTL_MS ? releases : undefined;
  }

  public async fetchBundles(): Promise<Bundle[]> {
    const { owner, repo } = this.parseGitHubUrl();

    let releases: GitHubRelease[];
    try {
      const cached = this.consumeCachedReleases();
      releases = cached ?? await this.githubApi.getJson<GitHubRelease[]>(`/repos/${owner}/${repo}/releases`);
    } catch (error) {
      throw new Error(`Failed to fetch bundles from GitHub: ${error instanceof Error ? error.message : error}`);
    }

    const validReleases = releases.filter(
      (release) => release.assets.some((asset) => isManifestAssetName(asset.name))
        && release.assets.some((asset) => isBundleAssetName(asset.name))
    );

    const bundles: Bundle[] = [];
    for (let i = 0; i < validReleases.length; i += MANIFEST_DOWNLOAD_CONCURRENCY) {
      const batch = validReleases.slice(i, i + MANIFEST_DOWNLOAD_CONCURRENCY);
      const results = await Promise.allSettled(batch.map((release) => this.processRelease(release, owner, repo)));
      for (const result of results) {
        if (result.status === 'fulfilled' && result.value) {
          bundles.push(result.value);
        }
      }
    }
    return bundles;
  }

  /**
   * Fast catalog discovery for hub validation: derives `{ id, version }` directly
   * from `<collectionId>-v<semver>` release tags without downloading individual
   * `deployment-manifest.yml` assets, falling back to `processRelease` only for
   * generic release tags (e.g. `v1.0.0`).
   */
  public async fetchCatalog(): Promise<{ id: string; version: string }[]> {
    const { owner, repo } = this.parseGitHubUrl();

    let releases: GitHubRelease[];
    try {
      const cached = this.consumeCachedReleases();
      releases = cached ?? await this.githubApi.getJson<GitHubRelease[]>(`/repos/${owner}/${repo}/releases`);
    } catch (error) {
      throw new Error(`Failed to fetch bundles from GitHub: ${error instanceof Error ? error.message : error}`);
    }

    const validReleases = releases.filter(
      (release) => release.assets.some((asset) => isManifestAssetName(asset.name))
        && release.assets.some((asset) => isBundleAssetName(asset.name))
    );

    const catalog: { id: string; version: string }[] = [];
    const needsManifest: GitHubRelease[] = [];

    for (const release of validReleases) {
      const tagMatch = /^([a-zA-Z0-9._-]+)-v(\d+\.\d+\.\d+(?:-[a-zA-Z0-9._-]+)?)$/.exec(release.tag_name);
      if (tagMatch) {
        const [, collectionId, version] = tagMatch;
        catalog.push({
          id: generateGitHubReleaseBundleId(owner, repo, release.tag_name, collectionId, version),
          version
        });
      } else {
        needsManifest.push(release);
      }
    }

    for (let i = 0; i < needsManifest.length; i += MANIFEST_DOWNLOAD_CONCURRENCY) {
      const batch = needsManifest.slice(i, i + MANIFEST_DOWNLOAD_CONCURRENCY);
      const results = await Promise.allSettled(batch.map((release) => this.processRelease(release, owner, repo)));
      for (const result of results) {
        if (result.status === 'fulfilled' && result.value) {
          catalog.push({ id: result.value.id, version: result.value.version });
        }
      }
    }

    return catalog;
  }

  public async downloadBundle(bundle: Bundle): Promise<Buffer> {
    try {
      const bytes = await this.githubApi.download(bundle.downloadUrl);
      return Buffer.from(bytes);
    } catch (error) {
      throw new Error(`Failed to download bundle: ${error instanceof Error ? error.message : error}`);
    }
  }

  public async downloadReadme(bundle: Bundle): Promise<string | null> {
    if (!bundle.readmeUrl) {
      return null;
    }
    try {
      return await this.githubApi.getText(bundle.readmeUrl);
    } catch {
      return null;
    }
  }

  public async fetchMetadata(): Promise<SourceMetadata> {
    const { owner, repo } = this.parseGitHubUrl();
    try {
      const repoData = await this.githubApi.getJson<GitHubRepo>(`/repos/${owner}/${repo}`);
      const releases = await this.githubApi.getJson<GitHubRelease[]>(`/repos/${owner}/${repo}/releases`);
      return {
        name: repoData.name,
        description: repoData.description ?? '',
        bundleCount: releases.length,
        lastUpdated: repoData.updated_at,
        version: '1.0.0'
      };
    } catch (error) {
      throw new Error(`Failed to fetch GitHub metadata: ${error instanceof Error ? error.message : error}`);
    }
  }

  public async validate(): Promise<ValidationResult> {
    try {
      const { owner, repo } = this.parseGitHubUrl();
      await this.githubApi.getJson(`/repos/${owner}/${repo}`);
      const releases = await this.githubApi.getJson<GitHubRelease[]>(`/repos/${owner}/${repo}/releases`);
      this.cachedReleases = { releases, fetchedAt: Date.now() };
      return {
        valid: true,
        errors: [],
        warnings: releases.length === 0 ? ['No releases found in repository'] : [],
        bundlesFound: releases.length
      };
    } catch (error) {
      this.cachedReleases = undefined;
      return {
        valid: false,
        errors: [`GitHub validation failed: ${error instanceof Error ? error.message : error}`],
        warnings: [],
        bundlesFound: 0
      };
    }
  }

  public getManifestUrl(_bundleId: string, version?: string): string {
    const { owner, repo } = this.parseGitHubUrl();
    const tag = version ? `v${version}` : 'latest';
    return `https://github.com/${owner}/${repo}/releases/download/${tag}/deployment-manifest.json`;
  }

  public getDownloadUrl(_bundleId: string, version?: string): string {
    const { owner, repo } = this.parseGitHubUrl();
    const tag = version ? `v${version}` : 'latest';
    return `https://github.com/${owner}/${repo}/releases/download/${tag}/bundle.zip`;
  }

  /**
   * Clear the manifest cache. Called by consumers (e.g. a manual,
   * user-initiated source re-sync) that need to guarantee fresh data
   * rather than whatever was cached from an earlier `fetchBundles` call.
   * The release-asset cache is kept: an asset's content never changes under
   * its URL, and every entry is checked against the fresh release list.
   */
  public clearManifestCache(): void {
    this.manifestCache.clear();
    this.cachedReleases = undefined;
  }
}
