/**
 * GitHubBundleResolver.
 *
 * Resolves a `BundleSpec` against a GitHub repository's releases,
 * mirroring `GitHubAdapter.fetchBundles + getDownloadUrl` from the
 * VS Code extension. Produces an `Installable` whose `downloadUrl`
 * points at the release asset that `BundleDownloader` will fetch.
 *
 * The `SourceAdapter` (`adapters/github-adapter.ts`) vs `BundleResolver`
 * (this file) split is intentional and stays: `GitHubAdapter` lists every
 * bundle in a source for marketplace browsing, this resolver looks up a
 * single `BundleSpec` for CLI `install <spec>` — different call shapes for
 * different consumers, not the same responsibility twice.
 *
 * What *was* duplicated (now fixed): this resolver used to talk to GitHub
 * via a raw `HttpClient` + `TokenProvider`, reimplementing auth headers and
 * error handling that `core`'s `GitHubApi` port + `infra`'s
 * `GitHubApiClient` already provide — with none of that client's retry/
 * backoff/rate-limit handling. Now takes a `GitHubApi` directly, same as
 * `GitHubAdapter`, so both share one hardened GitHub transport.
 *
 * Dropped in that move: automatic repo-slug update on a GitHub redirect
 * (e.g. a renamed repository) that the old raw-`HttpClient` path derived
 * from the response's `finalUrl`. The redirect itself is still followed
 * (data comes back correctly either way) — only the *display* slug used
 * for bundle-ID decomposition/`sourceId` could stay stale for a renamed
 * repo. This was untested and `GitHubAdapter` never had it either; not
 * worth keeping a resolver-only special case for.
 * @module resolvers/github-resolver
 */
import {
  type BundleResolver,
  type BundleSpec,
  generateSourceId,
  type GitHubApi,
  type Installable,
  parseBundleId,
} from '@ai-primitives-hub/core';
import {
  listAllGitHubReleases,
} from '../http/github-releases';

/** A tag that is a version alone, `1.2.3` or `v1.2.3` with an optional prerelease; the version is group 1. */
const VERSION_TAG = /^v?(\d+\.\d+\.\d+(?:-[a-zA-Z0-9._-]+)?)$/;

/**
 * Minimal shape of GitHub's `/releases` API response (subset we use).
 */
/* eslint-disable @typescript-eslint/naming-convention -- GitHub REST API field names are fixed external identifiers */
interface GitHubRelease {
  tag_name: string;
  name?: string;
  assets: { name: string; browser_download_url: string; url?: string }[];
  draft?: boolean;
  prerelease?: boolean;
}
/* eslint-enable @typescript-eslint/naming-convention */

/**
 * Options for GitHubBundleResolver.
 */
export interface GitHubResolverOptions {
  /** GitHub repo slug, e.g. `owner/repo`. */
  repoSlug: string;
  /** Asset filename within each release; defaults to `bundle.zip`. */
  assetName?: string;
  /**
   * GitHub API client. Configure its own `baseUrl` for GHES — the resolver
   * always calls relative paths (`/repos/...`) so it inherits whatever base
   * the caller configured.
   */
  githubApi: GitHubApi;
}

/**
 * Resolver that lists releases of a GitHub repo and matches them
 * against a `BundleSpec`. Returns a single `Installable` whose
 * `downloadUrl` is the release-asset URL.
 *
 * Caches the release list per instance to avoid repeated API calls
 * when `resolve` is invoked multiple times in one process.
 */
/* eslint-disable @typescript-eslint/member-ordering -- public surface first, private helpers below */
export class GitHubBundleResolver implements BundleResolver {
  private cachedReleases: GitHubRelease[] | null = null;

  /**
   * Create a GitHubBundleResolver.
   * @param opts Options for the resolver.
   */
  constructor(private readonly opts: GitHubResolverOptions) {
    // Intentionally empty
  }

  /**
   * The version in a release tag of the bundle's own: `<bundle>-v<version>`,
   * `<bundle>-<version>`, or either with the bundle's full id
   * (`<owner>-<repo>-<bundle>-v<version>`). The tag must start with the
   * bundle name and continue with a version, so `core` does not take the
   * releases of `core-extras`, and a name that contains `-v`, such as
   * `node-v18`, is read correctly.
   * @param release - Release.
   * @param bundleName - Bundle name, without the repository prefix.
   * @returns The version, or `undefined` when the tag does not name this bundle.
   */
  private ownVersion(release: GitHubRelease, bundleName: string): string | undefined {
    const tag = release.tag_name.toLowerCase();
    for (const prefix of [bundleName, `${this.opts.repoSlug.replace('/', '-')}-${bundleName}`]) {
      const start = `${prefix.toLowerCase()}-`;
      const version = tag.startsWith(start) ? VERSION_TAG.exec(release.tag_name.slice(start.length))?.[1] : undefined;
      if (version !== undefined) {
        return version;
      }
    }
    return undefined;
  }

  /**
   * The releases a bundle may come from: its own releases, or, when it has
   * none, the releases tagged with a version alone (such as `v1.2.3` in a
   * repository that publishes one bundle). Never another collection's
   * releases: installing one would fail on its manifest id.
   * @param releases - All releases.
   * @param bundleName - Bundle name.
   * @returns The candidate releases, newest first.
   */
  private candidateReleases(releases: GitHubRelease[], bundleName: string): GitHubRelease[] {
    const published = releases.filter((r) => r.draft !== true);
    const own = published.filter((r) => this.ownVersion(r, bundleName) !== undefined);
    return own.length > 0 ? own : published.filter((r) => VERSION_TAG.test(r.tag_name));
  }

  /**
   * Find the latest release for a specific bundle.
   * @param releases All releases.
   * @param bundleName Bundle name to match.
   * @returns Latest release, or undefined when the repository has no release of the bundle.
   */
  private findLatestRelease(releases: GitHubRelease[], bundleName: string): GitHubRelease | undefined {
    const matchingReleases = this.candidateReleases(releases, bundleName).filter((r) => r.prerelease !== true);
    if (matchingReleases.length === 0) {
      return undefined;
    }
    const withVersions = matchingReleases
      .map((r) => ({ release: r, version: this.ownVersion(r, bundleName) ?? extractSemver(r.tag_name) }))
      .filter((item) => item.version !== null) as { release: GitHubRelease; version: string }[];
    if (withVersions.length === 0) {
      return matchingReleases[0];
    }
    withVersions.sort((a, b) => {
      const partsA = a.version.split('.').map(Number);
      const partsB = b.version.split('.').map(Number);
      for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
        const partA = partsA[i] ?? 0;
        const partB = partsB[i] ?? 0;
        if (partA !== partB) {
          return partB - partA;
        }
      }
      return 0;
    });
    return withVersions[0].release;
  }

  /**
   * Find a release with a specific version, among the bundle's candidate
   * releases only: a release of another collection with the same version
   * is never taken.
   * @param releases All releases.
   * @param bundleName Bundle name to match.
   * @param wantVersion Version to find.
   * @returns Release or undefined.
   */
  private findSpecificRelease(releases: GitHubRelease[], bundleName: string, wantVersion: string): GitHubRelease | undefined {
    const candidates = this.candidateReleases(releases, bundleName);
    return candidates.find((r) => (this.ownVersion(r, bundleName) ?? extractSemver(r.tag_name)) === wantVersion)
      // A prerelease tag that starts with the version, such as `v0.0.0-prerelease.1`.
      ?? candidates.find((r) => r.tag_name.startsWith(`v${wantVersion}`));
  }

  /**
   * Find the matching asset from a release.
   * @param release Release to search.
   * @param bundleId Bundle ID for asset naming.
   * @returns Asset or undefined.
   */
  private findAsset(release: GitHubRelease, bundleId: string): GitHubRelease['assets'][number] | undefined {
    const candidates = this.assetCandidates(bundleId);
    for (const candidate of candidates) {
      const asset = candidate === '*.bundle.zip' ? release.assets.find((a) => a.name.endsWith('.bundle.zip')) : release.assets.find((a) => a.name === candidate);
      if (asset !== undefined) {
        return asset;
      }
    }
    return undefined;
  }

  /**
   * Find an Installable for the given spec.
   * @param spec Parsed BundleSpec.
   * @returns Installable, or `null` when the bundle is not present.
   */
  public async resolve(spec: BundleSpec): Promise<Installable | null> {
    const releases = await this.listReleases();
    if (releases.length === 0) {
      return null;
    }
    const { name: bundleName } = parseBundleId(spec.bundleId, this.opts.repoSlug);
    const wantVersion = spec.bundleVersion;
    const release: GitHubRelease | undefined = wantVersion === undefined || wantVersion === 'latest'
      ? this.findLatestRelease(releases, bundleName)
      : this.findSpecificRelease(releases, bundleName, wantVersion);
    if (release === undefined) {
      return null;
    }
    const asset = this.findAsset(release, spec.bundleId);
    if (asset === undefined) {
      return null;
    }
    const sourceId = generateSourceId('github', `https://github.com/${this.opts.repoSlug}`);
    const tag = this.ownVersion(release, bundleName) ?? extractSemver(release.tag_name) ?? release.tag_name.replace(/^v/, '');
    return {
      ref: {
        sourceId,
        sourceType: 'github',
        bundleId: spec.bundleId,
        bundleVersion: tag,
        installed: false
      },
      downloadUrl: asset.url ?? asset.browser_download_url
    };
  }

  /**
   * Build the asset-name candidate list per I-003.
   * @param bundleId
   */
  private assetCandidates(bundleId: string): string[] {
    if (this.opts.assetName !== undefined) {
      return [this.opts.assetName];
    }
    return ['bundle.zip', `${bundleId}.bundle.zip`, '*.bundle.zip'];
  }

  /**
   * Every page of GET /repos/{owner}/{repo}/releases via the injected `GitHubApi`.
   * Cached per resolver instance. A 404 (repo not found/inaccessible) is
   * treated as an empty release list rather than a thrown error, so
   * `resolve()` can return `null` instead of surfacing a raw HTTP error.
   * @returns Releases array (newest first per GitHub default ordering).
   */
  private async listReleases(): Promise<GitHubRelease[]> {
    if (this.cachedReleases !== null) {
      return this.cachedReleases;
    }
    let releases: GitHubRelease[];
    const [owner, repo] = this.opts.repoSlug.split('/');
    try {
      releases = await listAllGitHubReleases<GitHubRelease>(this.opts.githubApi, owner, repo);
    } catch (error) {
      if (error instanceof Error && error.message.includes('404')) {
        this.cachedReleases = [];
        return [];
      }
      throw error;
    }
    this.cachedReleases = releases;
    return releases;
  }
}

/**
 * Extract the semver portion from a release tag, handling all
 * common conventions (bare, v-prefixed, prerelease, suffixed).
 *
 * Examples:
 *   "v1.2.3"                   -> "1.2.3"
 *   "1.2.3"                    -> "1.2.3"
 *   "1.2.3-rc.1"               -> "1.2.3-rc.1"
 *   "dsre-git-skillset-v0.1.0" -> "0.1.0"
 *   "my-bundle-1.0.0"          -> "1.0.0"
 *   "release"                  -> null
 * @param tag Release tag.
 * @returns Bare semver or null.
 */
export const extractSemver = (tag: string): string | null => {
  const m = /(?:^|-)v?(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)$/.exec(tag);
  return m === null ? null : m[1];
};
