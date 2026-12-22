/**
 * Coverage tests for infra/resolvers/github-resolver.ts.
 *
 * No equivalent test existed in the reference branch this module was
 * ported from (a pre-existing gap there, not something dropped during
 * this port) — written fresh against `GitHubBundleResolver`'s actual
 * behavior. Rewritten to seed `FakeGitHubApi` (the shared `GitHubApi`
 * test double) instead of `FakeHttpClient` when the resolver moved off
 * raw `HttpClient`+`TokenProvider` onto the `GitHubApi` port — see
 * `github-resolver.ts`'s module doc.
 */
import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  extractSemver,
  GitHubBundleResolver,
} from '../../src/resolvers/github-resolver';
import {
  FakeGitHubApi,
} from '../helpers/fake-github-api';
import {
  RecordingGitHubApi,
} from '../helpers/recording-github-api';

const RELEASES_PATH = '/repos/owner/repo/releases';

const release = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  tag_name: 'owner-repo-mybundle-v1.0.0',
  assets: [
    { name: 'bundle.zip', browser_download_url: 'https://github.com/owner/repo/releases/download/v1.0.0/bundle.zip', url: 'https://api.github.com/assets/1' }
  ],
  draft: false,
  prerelease: false,
  ...overrides
});

describe('extractSemver', () => {
  it('extracts bare semver', () => {
    expect(extractSemver('1.2.3')).toBe('1.2.3');
  });

  it('extracts v-prefixed semver', () => {
    expect(extractSemver('v1.2.3')).toBe('1.2.3');
  });

  it('extracts semver from a suffixed tag', () => {
    expect(extractSemver('my-bundle-1.0.0')).toBe('1.0.0');
  });

  it('extracts prerelease semver', () => {
    expect(extractSemver('v1.2.3-rc.1')).toBe('1.2.3-rc.1');
  });

  it('returns null when no semver pattern is present', () => {
    expect(extractSemver('release')).toBeNull();
  });
});

describe('GitHubBundleResolver', () => {
  it('returns null when the repo has no releases', async () => {
    const githubApi = new FakeGitHubApi().seedJson(RELEASES_PATH, []);
    const resolver = new GitHubBundleResolver({ repoSlug: 'owner/repo', githubApi });

    const result = await resolver.resolve({ bundleId: 'owner-repo-mybundle', bundleVersion: 'latest' });
    expect(result).toBeNull();
  });

  it('resolves the latest matching release', async () => {
    const githubApi = new FakeGitHubApi().seedJson(RELEASES_PATH, [release()]);
    const resolver = new GitHubBundleResolver({ repoSlug: 'owner/repo', githubApi });

    const result = await resolver.resolve({ bundleId: 'owner-repo-mybundle', bundleVersion: 'latest' });
    expect(result).not.toBeNull();
    expect(result?.ref.bundleVersion).toBe('1.0.0');
    expect(result?.ref.sourceType).toBe('github');
    expect(result?.downloadUrl).toBe('https://api.github.com/assets/1');
  });

  it('resolves a specific version', async () => {
    const githubApi = new FakeGitHubApi().seedJson(RELEASES_PATH, [
      release({ tag_name: 'owner-repo-mybundle-v1.0.0' }),
      release({ tag_name: 'owner-repo-mybundle-v2.0.0' })
    ]);
    const resolver = new GitHubBundleResolver({ repoSlug: 'owner/repo', githubApi });

    const result = await resolver.resolve({ bundleId: 'owner-repo-mybundle', bundleVersion: '1.0.0' });
    expect(result?.ref.bundleVersion).toBe('1.0.0');
  });

  it('resolves a versionless hub id {owner}-{repo}-{name} to that bundle\'s release', async () => {
    const githubApi = new FakeGitHubApi().seedJson('/repos/acme-org/sample-skills/releases', [
      release({ tag_name: 'other-tool-v2.0.0' }),
      release({ tag_name: 'sample-skills-v1.8.1' })
    ]);
    const resolver = new GitHubBundleResolver({ repoSlug: 'acme-org/sample-skills', githubApi });

    const result = await resolver.resolve({
      bundleId: 'acme-org-sample-skills-sample-skills',
      bundleVersion: 'latest'
    });
    expect(result?.ref.bundleVersion).toBe('1.8.1');
  });

  it('matches the repo prefix of the bundle id case-insensitively', async () => {
    const githubApi = new FakeGitHubApi().seedJson('/repos/Acme-Org/repo/releases', [
      release({ tag_name: 'other-v3.0.0' }),
      release({ tag_name: 'mybundle-v1.0.0' })
    ]);
    const resolver = new GitHubBundleResolver({ repoSlug: 'Acme-Org/repo', githubApi });

    const result = await resolver.resolve({ bundleId: 'acme-org-repo-mybundle', bundleVersion: 'latest' });
    expect(result?.ref.bundleVersion).toBe('1.0.0');
  });

  it('ignores draft and prerelease releases when picking latest', async () => {
    const githubApi = new FakeGitHubApi().seedJson(RELEASES_PATH, [
      release({ tag_name: 'owner-repo-mybundle-v2.0.0', draft: true }),
      release({ tag_name: 'owner-repo-mybundle-v1.0.0' })
    ]);
    const resolver = new GitHubBundleResolver({ repoSlug: 'owner/repo', githubApi });

    const result = await resolver.resolve({ bundleId: 'owner-repo-mybundle', bundleVersion: 'latest' });
    expect(result?.ref.bundleVersion).toBe('1.0.0');
  });

  it('returns null when no asset matches the expected name', async () => {
    const githubApi = new FakeGitHubApi().seedJson(RELEASES_PATH, [
      release({ assets: [{ name: 'unrelated.txt', browser_download_url: 'https://x', url: 'https://x' }] })
    ]);
    const resolver = new GitHubBundleResolver({ repoSlug: 'owner/repo', githubApi });

    const result = await resolver.resolve({ bundleId: 'owner-repo-mybundle', bundleVersion: 'latest' });
    expect(result).toBeNull();
  });

  it('matches a bundle-id-specific asset name', async () => {
    const githubApi = new FakeGitHubApi().seedJson(RELEASES_PATH, [release({
      assets: [{ name: 'owner-repo-mybundle.bundle.zip', browser_download_url: 'https://x', url: 'https://api.github.com/assets/9' }]
    })]);
    const resolver = new GitHubBundleResolver({ repoSlug: 'owner/repo', githubApi });

    const result = await resolver.resolve({ bundleId: 'owner-repo-mybundle', bundleVersion: 'latest' });
    expect(result?.downloadUrl).toBe('https://api.github.com/assets/9');
  });

  it('uses a custom asset name when configured', async () => {
    const githubApi = new FakeGitHubApi().seedJson(RELEASES_PATH, [release({
      assets: [{ name: 'custom.zip', browser_download_url: 'https://x', url: 'https://api.github.com/assets/custom' }]
    })]);
    const resolver = new GitHubBundleResolver({ repoSlug: 'owner/repo', assetName: 'custom.zip', githubApi });

    const result = await resolver.resolve({ bundleId: 'owner-repo-mybundle', bundleVersion: 'latest' });
    expect(result?.downloadUrl).toBe('https://api.github.com/assets/custom');
  });

  it('calls the releases endpoint through the shared GitHubApi', async () => {
    const inner = new FakeGitHubApi().seedJson(RELEASES_PATH, [release()]);
    const githubApi = new RecordingGitHubApi(inner);
    const resolver = new GitHubBundleResolver({ repoSlug: 'owner/repo', githubApi });

    await resolver.resolve({ bundleId: 'owner-repo-mybundle', bundleVersion: 'latest' });
    expect(githubApi.calls).toEqual([{ method: 'getJsonWithHeaders', pathOrUrl: RELEASES_PATH }]);
  });

  it('treats a 404 releases response as an empty release list', async () => {
    // Nothing seeded -> FakeGitHubApi.getJson throws a 404-shaped error,
    // mirroring a real "repo not found or not accessible" response.
    const resolver = new GitHubBundleResolver({ repoSlug: 'owner/repo', githubApi: new FakeGitHubApi() });

    const result = await resolver.resolve({ bundleId: 'owner-repo-mybundle', bundleVersion: 'latest' });
    expect(result).toBeNull();
  });

  it('throws on non-2xx, non-404 API errors', async () => {
    const githubApi = {
      getJsonWithHeaders: async (): Promise<never> => {
        throw new Error('GitHub API error: 500 (url)');
      }
    };
    const resolver = new GitHubBundleResolver({ repoSlug: 'owner/repo', githubApi: githubApi as never });

    await expect(resolver.resolve({ bundleId: 'owner-repo-mybundle', bundleVersion: 'latest' }))
      .rejects.toThrow('GitHub API error: 500');
  });

  it('caches the release list across multiple resolve calls', async () => {
    const inner = new FakeGitHubApi().seedJson(RELEASES_PATH, [release()]);
    const githubApi = new RecordingGitHubApi(inner);
    const resolver = new GitHubBundleResolver({ repoSlug: 'owner/repo', githubApi });

    await resolver.resolve({ bundleId: 'owner-repo-mybundle', bundleVersion: 'latest' });
    await resolver.resolve({ bundleId: 'owner-repo-mybundle', bundleVersion: 'latest' });
    expect(githubApi.countOf('getJsonWithHeaders')).toBe(1);
  });
});

describe('GitHubBundleResolver in a repository of many collections (#819)', () => {
  const REPO = 'example-org/example-collections';
  const PAGE_2 = 'https://api.github.com/repositories/1/releases?page=2';
  const ofCollection = (collectionId: string, version: string): Record<string, unknown> => release({
    tag_name: `${collectionId}-v${version}`,
    assets: [{ name: `${collectionId}.bundle.zip`, browser_download_url: `https://x/${collectionId}-${version}`, url: `https://api/${collectionId}-${version}` }]
  });
  // 30 newer releases of other collections fill the first page.
  const firstPage = Array.from({ length: 30 }, (_, index) => ofCollection(`collection-${String(index).padStart(2, '0')}`, '1.2.2'));
  const resolverOf = (githubApi: FakeGitHubApi): GitHubBundleResolver => new GitHubBundleResolver({ repoSlug: REPO, githubApi });

  it('finds a collection whose newest release is on a later page of releases', async () => {
    const githubApi = new FakeGitHubApi()
      .seedPage(`/repos/${REPO}/releases`, firstPage, PAGE_2)
      .seedPage(PAGE_2, [ofCollection('collection-a', '1.0.1'), ofCollection('collection-a', '1.0.0')]);

    const result = await resolverOf(githubApi).resolve({ bundleId: 'example-org-example-collections-collection-a', bundleVersion: 'latest' });

    expect(result?.ref.bundleVersion).toBe('1.0.1');
    expect(result?.downloadUrl).toBe('https://api/collection-a-1.0.1');
  });

  it('finds nothing, rather than another collection\'s release, when the collection has no release', async () => {
    const githubApi = new FakeGitHubApi().seedJson(`/repos/${REPO}/releases`, [ofCollection('collection-z', '1.2.2')]);

    const result = await resolverOf(githubApi).resolve({ bundleId: 'example-org-example-collections-collection-a', bundleVersion: 'latest' });

    expect(result).toBeNull();
  });

  it('does not take another collection\'s release of a pinned version', async () => {
    const githubApi = new FakeGitHubApi().seedJson(`/repos/${REPO}/releases`, [
      ofCollection('collection-z', '1.0.2'),
      ofCollection('collection-a', '1.0.1')
    ]);

    const result = await resolverOf(githubApi).resolve({ bundleId: 'example-org-example-collections-collection-a', bundleVersion: '1.0.2' });

    expect(result).toBeNull();
  });

  it('does not take the releases of a longer collection id that starts with the bundle name', async () => {
    const githubApi = new FakeGitHubApi().seedJson(`/repos/${REPO}/releases`, [
      ofCollection('core-extras', '2.0.0'),
      ofCollection('core', '1.0.0')
    ]);

    const result = await resolverOf(githubApi).resolve({ bundleId: 'example-org-example-collections-core', bundleVersion: 'latest' });

    expect(result?.ref.bundleVersion).toBe('1.0.0');
  });

  it('still resolves the newest plain v<version> release of a repository that publishes one bundle', async () => {
    const githubApi = new FakeGitHubApi().seedJson(RELEASES_PATH, [
      release({ tag_name: 'v1.3.0' }),
      release({ tag_name: 'v1.2.0' })
    ]);

    const latest = await new GitHubBundleResolver({ repoSlug: 'owner/repo', githubApi }).resolve({ bundleId: 'owner-repo-mybundle', bundleVersion: 'latest' });
    const pinned = await new GitHubBundleResolver({ repoSlug: 'owner/repo', githubApi }).resolve({ bundleId: 'owner-repo-mybundle', bundleVersion: '1.2.0' });

    expect(latest?.ref.bundleVersion).toBe('1.3.0');
    expect(pinned?.ref.bundleVersion).toBe('1.2.0');
  });

  it('reads the version after the bundle name, even when the version itself contains -v', async () => {
    const githubApi = new FakeGitHubApi().seedJson(`/repos/${REPO}/releases`, [ofCollection('foo-v2.0.0-rc', '1.0.0')]);

    const pinned = await resolverOf(githubApi).resolve({ bundleId: 'example-org-example-collections-foo', bundleVersion: '2.0.0-rc-v1.0.0' });

    expect(pinned?.ref.bundleVersion).toBe('2.0.0-rc-v1.0.0');
  });

  it('reads a collection name that contains -v, such as node-v18', async () => {
    const githubApi = new FakeGitHubApi().seedJson(`/repos/${REPO}/releases`, [ofCollection('node-v18', '1.0.0'), ofCollection('node', '3.0.0')]);

    const node18 = await resolverOf(githubApi).resolve({ bundleId: 'example-org-example-collections-node-v18', bundleVersion: 'latest' });
    const node = await resolverOf(githubApi).resolve({ bundleId: 'example-org-example-collections-node', bundleVersion: 'latest' });

    expect(node18?.ref.bundleVersion).toBe('1.0.0');
    expect(node?.ref.bundleVersion).toBe('3.0.0');
  });

  it('does not fall back to a release tagged for another bundle without -v', async () => {
    const githubApi = new FakeGitHubApi().seedJson(`/repos/${REPO}/releases`, [release({ tag_name: 'other-1.0.0' })]);

    const latest = await resolverOf(githubApi).resolve({ bundleId: 'example-org-example-collections-foo', bundleVersion: 'latest' });
    const pinned = await resolverOf(githubApi).resolve({ bundleId: 'example-org-example-collections-foo', bundleVersion: '1.0.0' });

    expect(latest).toBeNull();
    expect(pinned).toBeNull();
  });

  it('takes a release tagged <bundle>-<version> without -v as the bundle\'s own', async () => {
    const githubApi = new FakeGitHubApi().seedJson(`/repos/${REPO}/releases`, [release({ tag_name: 'foo-1.1.0' }), release({ tag_name: 'foo-1.0.0' })]);

    const result = await resolverOf(githubApi).resolve({ bundleId: 'example-org-example-collections-foo', bundleVersion: 'latest' });

    expect(result?.ref.bundleVersion).toBe('1.1.0');
  });

  it('stops when the pages of releases link back to one already read', async () => {
    const githubApi = new FakeGitHubApi()
      .seedPage(`/repos/${REPO}/releases`, firstPage, PAGE_2)
      .seedPage(PAGE_2, [], PAGE_2);

    await expect(resolverOf(githubApi).resolve({ bundleId: 'example-org-example-collections-collection-a', bundleVersion: 'latest' }))
      .rejects.toThrow('GitHub releases pagination repeated');
  });
});
