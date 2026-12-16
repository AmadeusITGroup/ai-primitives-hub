import type {
  RegistrySource,
} from '@ai-primitives-hub/core';
import {
  countManifestItemsByKind,
} from '@ai-primitives-hub/core';
import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  GitHubAdapter,
} from '../../src/adapters/github-adapter';
import {
  FakeGitHubApi,
} from '../helpers/fake-github-api';
import {
  MemoryReleaseAssetCache,
} from '../helpers/memory-release-asset-cache';
import {
  RecordingGitHubApi,
} from '../helpers/recording-github-api';

function makeSource(overrides: Partial<RegistrySource> = {}): RegistrySource {
  return {
    id: 'github-test',
    name: 'GitHub Test',
    type: 'github',
    url: 'https://github.com/owner/repo',
    enabled: true,
    priority: 0,
    ...overrides
  };
}

const RELEASES_PATH = '/repos/owner/repo/releases';
const REPO_PATH = '/repos/owner/repo';
const MANIFEST_ASSET_URL = 'https://api.github.com/repos/owner/repo/releases/assets/1';
const BUNDLE_ASSET_URL = 'https://api.github.com/repos/owner/repo/releases/assets/2';

const MANIFEST_YAML = ['id: my-collection', 'name: My Bundle', 'version: 1.0.0', 'description: From manifest', 'author: manifest-author', 'tags: [from-manifest]', 'license: MIT'].join(
  '\n'
);

const MANIFEST_SIZE = Buffer.byteLength(MANIFEST_YAML);
/** The cache key of the manifest asset, the same convention as `GitHubReleaseSource`'s. */
const MANIFEST_KEY = `manifest:${MANIFEST_ASSET_URL}`;
function makeRelease(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tag_name: 'v1.0.0',
    name: 'Release Name',
    body: 'A release description.\n\nSecond paragraph.',
    assets: [
      { name: 'deployment-manifest.yml', browser_download_url: 'https://github.com/owner/repo/releases/download/v1.0.0/deployment-manifest.yml', url: MANIFEST_ASSET_URL, size: MANIFEST_SIZE },
      { name: 'bundle.zip', browser_download_url: 'https://github.com/owner/repo/releases/download/v1.0.0/bundle.zip', url: BUNDLE_ASSET_URL, size: 4096 }
    ],
    published_at: '2024-01-01T00:00:00Z',
    ...overrides
  };
}

describe('GitHubAdapter', () => {
  describe('URL validation', () => {
    it('rejects a non-GitHub HTTPS URL', () => {
      expect(() => new GitHubAdapter(makeSource({ url: 'https://gitlab.com/owner/repo' }), new FakeGitHubApi())).toThrow(
        'Invalid GitHub URL'
      );
    });

    it('accepts an HTTPS github.com URL', () => {
      expect(() => new GitHubAdapter(makeSource(), new FakeGitHubApi())).not.toThrow();
    });

    it('accepts an SSH git@github.com URL', () => {
      expect(() => new GitHubAdapter(makeSource({ url: 'git@github.com:owner/repo.git' }), new FakeGitHubApi())).not.toThrow();
    });

    it('rejects a URL that is neither https:// nor git@', () => {
      expect(() => new GitHubAdapter(makeSource({ url: 'ftp://github.com/owner/repo' }), new FakeGitHubApi())).toThrow(
        'Invalid GitHub URL'
      );
    });
  });

  describe('requiresAuthentication', () => {
    it('defaults to false when the source is not marked private', () => {
      expect(new GitHubAdapter(makeSource(), new FakeGitHubApi()).requiresAuthentication()).toBe(false);
    });

    it('is true when the source is marked private', () => {
      expect(new GitHubAdapter(makeSource({ private: true }), new FakeGitHubApi()).requiresAuthentication()).toBe(true);
    });
  });

  describe('getManifestUrl / getDownloadUrl', () => {
    it('builds "latest" URLs when no version is given', () => {
      const adapter = new GitHubAdapter(makeSource(), new FakeGitHubApi());
      expect(adapter.getManifestUrl('my-bundle')).toBe(
        'https://github.com/owner/repo/releases/download/latest/deployment-manifest.json'
      );
      expect(adapter.getDownloadUrl('my-bundle')).toBe('https://github.com/owner/repo/releases/download/latest/bundle.zip');
    });

    it('builds v-prefixed URLs when a version is given', () => {
      const adapter = new GitHubAdapter(makeSource(), new FakeGitHubApi());
      expect(adapter.getManifestUrl('my-bundle', '2.0.0')).toBe(
        'https://github.com/owner/repo/releases/download/v2.0.0/deployment-manifest.json'
      );
      expect(adapter.getDownloadUrl('my-bundle', '2.0.0')).toBe('https://github.com/owner/repo/releases/download/v2.0.0/bundle.zip');
    });
  });

  describe('fetchBundles', () => {
    it('builds a bundle from a release with both a manifest and a bundle asset', async () => {
      const api = new FakeGitHubApi().seedJson(RELEASES_PATH, [makeRelease()]).seedText(MANIFEST_ASSET_URL, MANIFEST_YAML);
      const bundles = await new GitHubAdapter(makeSource(), api).fetchBundles();

      expect(bundles).toHaveLength(1);
      expect(bundles[0]).toMatchObject({
        id: 'owner-repo-my-collection-1.0.0',
        name: 'My Bundle',
        version: '1.0.0',
        description: 'From manifest',
        author: 'manifest-author',
        sourceId: 'github-test',
        tags: ['from-manifest'],
        license: 'MIT',
        size: '4.0 KB',
        manifestUrl: MANIFEST_ASSET_URL,
        downloadUrl: BUNDLE_ASSET_URL,
        repository: 'https://github.com/owner/repo'
      });
    });

    it('parses a JSON manifest asset by its .json extension', async () => {
      const release = makeRelease({
        assets: [
          { name: 'deployment-manifest.json', browser_download_url: '', url: MANIFEST_ASSET_URL, size: 128 },
          { name: 'bundle.zip', browser_download_url: '', url: BUNDLE_ASSET_URL, size: 4096 }
        ]
      });
      const api = new FakeGitHubApi()
        .seedJson(RELEASES_PATH, [release])
        .seedText(MANIFEST_ASSET_URL, JSON.stringify({ id: 'json-collection', name: 'JSON Bundle', version: '3.0.0' }));

      const bundles = await new GitHubAdapter(makeSource(), api).fetchBundles();

      expect(bundles[0]).toMatchObject({ id: 'owner-repo-json-collection-3.0.0', name: 'JSON Bundle', version: '3.0.0' });
    });

    it('attaches manifest prompts/mcpServers to the bundle for the Marketplace content-breakdown UI', async () => {
      const manifestYaml = [
        'id: my-collection',
        'name: My Bundle',
        'version: 1.0.0',
        'prompts:',
        '  - id: example',
        '    file: prompts/example.prompt.md',
        'mcpServers:',
        '  example-server:',
        '    command: node'
      ].join('\n');
      const api = new FakeGitHubApi().seedJson(RELEASES_PATH, [makeRelease()]).seedText(MANIFEST_ASSET_URL, manifestYaml);

      const bundles = await new GitHubAdapter(makeSource(), api).fetchBundles();

      expect((bundles[0] as unknown as { prompts: unknown[] }).prompts).toEqual([{ id: 'example', file: 'prompts/example.prompt.md' }]);
      expect((bundles[0] as unknown as { mcpServers: unknown }).mcpServers).toEqual({ 'example-server': { command: 'node' } });
    });

    it('attaches manifest items so a plugin declared only in items[] counts once', async () => {
      const manifestYaml = [
        'formatVersion: 1',
        'id: my-collection',
        'name: My Bundle',
        'version: 1.0.0',
        'items:',
        '  - id: demo',
        '    kind: plugin',
        '    path: plugins/demo/plugin.json'
      ].join('\n');
      const api = new FakeGitHubApi().seedJson(RELEASES_PATH, [makeRelease()]).seedText(MANIFEST_ASSET_URL, manifestYaml);

      const bundles = await new GitHubAdapter(makeSource(), api).fetchBundles();

      expect(bundles[0]).toMatchObject({ formatVersion: 1, items: [{ id: 'demo', kind: 'plugin', path: 'plugins/demo/plugin.json' }] });
      expect(countManifestItemsByKind(bundles[0])).toEqual({ plugin: 1 });
    });

    it('does not double-count items a release also projects into prompts', async () => {
      const manifestYaml = [
        'formatVersion: 1',
        'id: my-collection',
        'name: My Bundle',
        'version: 1.0.0',
        'items:',
        '  - { id: demo, kind: plugin, path: plugins/demo/plugin.json }',
        'prompts:',
        '  - { id: demo, file: plugins/demo/plugin.json, type: plugin }'
      ].join('\n');
      const api = new FakeGitHubApi().seedJson(RELEASES_PATH, [makeRelease()]).seedText(MANIFEST_ASSET_URL, manifestYaml);

      const bundles = await new GitHubAdapter(makeSource(), api).fetchBundles();

      expect(countManifestItemsByKind(bundles[0])).toEqual({ plugin: 1 });
    });

    it('attaches mcpInputs and mcpServers from their top-level manifest fields', async () => {
      const manifestYaml = [
        'id: my-collection',
        'name: My Bundle',
        'version: 1.0.0',
        'mcpInputs:',
        '  - id: ocToken',
        '    type: promptString',
        '    description: Access token',
        '    password: true',
        'mcpServers:',
        '  openshift:',
        '    command: podman'
      ].join('\n');
      const api = new FakeGitHubApi().seedJson(RELEASES_PATH, [makeRelease()]).seedText(MANIFEST_ASSET_URL, manifestYaml);

      const bundles = await new GitHubAdapter(makeSource(), api).fetchBundles();

      const bundle = bundles[0] as unknown as { mcpInputs: { id: string; password?: boolean }[]; mcpServers: unknown };
      expect(bundle.mcpInputs).toHaveLength(1);
      expect(bundle.mcpInputs[0].id).toBe('ocToken');
      expect(bundle.mcpInputs[0].password).toBe(true);
      expect(bundle.mcpServers).toEqual({ openshift: { command: 'podman' } });
    });

    it('does not attach mcpInputs when not defined in the manifest', async () => {
      const api = new FakeGitHubApi().seedJson(RELEASES_PATH, [makeRelease()]).seedText(MANIFEST_ASSET_URL, MANIFEST_YAML);
      const bundles = await new GitHubAdapter(makeSource(), api).fetchBundles();

      expect(bundles[0]).not.toHaveProperty('mcpInputs');
    });

    it('does not attach prompts/mcpServers when the manifest declares neither', async () => {
      const bundles = await new GitHubAdapter(makeSource(), new FakeGitHubApi().seedJson(RELEASES_PATH, [makeRelease()]).seedText(MANIFEST_ASSET_URL, MANIFEST_YAML)).fetchBundles();

      expect(bundles[0]).not.toHaveProperty('items');
      expect(bundles[0]).not.toHaveProperty('formatVersion');
      expect(bundles[0]).not.toHaveProperty('prompts');
      expect(bundles[0]).not.toHaveProperty('mcpServers');
    });

    it('skips a release missing a manifest asset', async () => {
      const release = makeRelease({ assets: [{ name: 'bundle.zip', browser_download_url: '', url: BUNDLE_ASSET_URL, size: 10 }] });
      const api = new FakeGitHubApi().seedJson(RELEASES_PATH, [release]);
      expect(await new GitHubAdapter(makeSource(), api).fetchBundles()).toEqual([]);
    });

    it('skips a release missing a bundle asset', async () => {
      const release = makeRelease({
        assets: [{ name: 'deployment-manifest.yml', browser_download_url: '', url: MANIFEST_ASSET_URL, size: 10 }]
      });
      const api = new FakeGitHubApi().seedJson(RELEASES_PATH, [release]);
      expect(await new GitHubAdapter(makeSource(), api).fetchBundles()).toEqual([]);
    });

    it('falls back to release-derived metadata when the manifest download fails', async () => {
      // MANIFEST_ASSET_URL deliberately not seeded in getText, so it 404s.
      const release = makeRelease({
        tag_name: 'v9.9.9',
        name: 'Fallback Release',
        body: 'Description paragraph.\n\nenvironments: vscode, jetbrains\ntags: alpha, beta'
      });
      const api = new FakeGitHubApi().seedJson(RELEASES_PATH, [release]);

      const bundles = await new GitHubAdapter(makeSource(), api).fetchBundles();

      expect(bundles).toHaveLength(1);
      expect(bundles[0]).toMatchObject({
        id: 'owner-repo-v9.9.9',
        name: 'Fallback Release',
        version: '9.9.9',
        description: 'Description paragraph.',
        author: 'owner',
        environments: ['vscode', 'jetbrains'],
        tags: ['alpha', 'beta'],
        license: 'Unknown'
      });
    });

    it('defaults environments to ["vscode"] when the release body declares none', async () => {
      const release = makeRelease({ body: 'No structured fields here.' });
      const api = new FakeGitHubApi().seedJson(RELEASES_PATH, [release]);
      const bundles = await new GitHubAdapter(makeSource(), api).fetchBundles();
      expect(bundles[0].environments).toEqual(['vscode']);
      expect(bundles[0].tags).toEqual([]);
    });

    it('processes every release across a manifest-download concurrency batch boundary', async () => {
      const releaseCount = 12; // > MANIFEST_DOWNLOAD_CONCURRENCY (10)
      const api = new FakeGitHubApi();
      const releases = Array.from({ length: releaseCount }, (_, i) => {
        const manifestUrl = `https://api.github.com/repos/owner/repo/releases/assets/manifest-${i}`;
        const bundleUrl = `https://api.github.com/repos/owner/repo/releases/assets/bundle-${i}`;
        api.seedText(manifestUrl, `id: bundle-${i}\nversion: 1.0.${i}`);
        return makeRelease({
          tag_name: `v1.0.${i}`,
          assets: [
            { name: 'deployment-manifest.yml', browser_download_url: '', url: manifestUrl, size: 10 },
            { name: 'bundle.zip', browser_download_url: '', url: bundleUrl, size: 10 }
          ]
        });
      });
      api.seedJson(RELEASES_PATH, releases);

      const bundles = await new GitHubAdapter(makeSource(), api).fetchBundles();

      expect(bundles).toHaveLength(releaseCount);
      expect(new Set(bundles.map((b) => b.id)).size).toBe(releaseCount);
    });

    it('caches a manifest across repeated fetchBundles() calls instead of re-downloading it', async () => {
      const api = new FakeGitHubApi().seedJson(RELEASES_PATH, [makeRelease()]).seedText(MANIFEST_ASSET_URL, MANIFEST_YAML);
      const recordingApi = new RecordingGitHubApi(api);

      const adapter = new GitHubAdapter(makeSource(), recordingApi);
      await adapter.fetchBundles();
      await adapter.fetchBundles();

      expect(recordingApi.countOf('getText')).toBe(1);
    });

    it('clearManifestCache() forces the next fetchBundles() to re-download the manifest', async () => {
      const api = new FakeGitHubApi().seedJson(RELEASES_PATH, [makeRelease()]).seedText(MANIFEST_ASSET_URL, MANIFEST_YAML);
      const recordingApi = new RecordingGitHubApi(api);

      const adapter = new GitHubAdapter(makeSource(), recordingApi);
      await adapter.fetchBundles();
      adapter.clearManifestCache();
      await adapter.fetchBundles();

      expect(recordingApi.countOf('getText')).toBe(2);
    });

    // A release asset's content never changes under its asset URL, so a
    // manifest read once is kept by the release-asset cache across adapter
    // instances (a new window, a restart) and costs no further API request.
    const withManifest = (text: string, size = Buffer.byteLength(text), name = 'deployment-manifest.yml'): FakeGitHubApi =>
      new FakeGitHubApi().seedJson(RELEASES_PATH, [makeRelease({ assets: [
        { name, browser_download_url: '', url: MANIFEST_ASSET_URL, size },
        { name: 'bundle.zip', browser_download_url: '', url: BUNDLE_ASSET_URL, size: 1 }
      ] })]).seedText(MANIFEST_ASSET_URL, text);
    it('reads a manifest from the release-asset cache instead of downloading it', async () => {
      const api = new RecordingGitHubApi(new FakeGitHubApi().seedJson(RELEASES_PATH, [makeRelease()]));
      const cache = new MemoryReleaseAssetCache().seed(MANIFEST_KEY, MANIFEST_YAML);
      const bundles = await new GitHubAdapter(makeSource(), api, { releaseAssetCache: cache }).fetchBundles();
      expect(bundles[0]).toMatchObject({ id: 'owner-repo-my-collection-1.0.0', description: 'From manifest' });
      expect(api.countOf('getText')).toBe(0);
    });
    it('stores a downloaded manifest in the release-asset cache, so another adapter does not download it again', async () => {
      const api = new RecordingGitHubApi(withManifest(MANIFEST_YAML));
      const cache = new MemoryReleaseAssetCache();
      await new GitHubAdapter(makeSource(), api, { releaseAssetCache: cache }).fetchBundles();
      const bundles = await new GitHubAdapter(makeSource(), api, { releaseAssetCache: cache }).fetchBundles();
      expect(bundles[0].name).toBe('My Bundle');
      expect(api.countOf('getText')).toBe(1);
      expect(cache.text(MANIFEST_KEY)).toBe(MANIFEST_YAML);
    });
    it('clearManifestCache() keeps the cached copies: the next sync of the same adapter reads them, not the API', async () => {
      const api = new RecordingGitHubApi(withManifest(MANIFEST_YAML));
      const adapter = new GitHubAdapter(makeSource(), api, { releaseAssetCache: new MemoryReleaseAssetCache() });
      await adapter.fetchBundles();
      adapter.clearManifestCache();
      expect((await adapter.fetchBundles())[0].name).toBe('My Bundle');
      expect(api.countOf('getText')).toBe(1);
    });
    it('still syncs when the release-asset cache cannot be read or written', async () => {
      const api = new RecordingGitHubApi(withManifest(MANIFEST_YAML));
      const broken = { get: () => Promise.reject(new Error('unreadable')), set: () => Promise.reject(new Error('read-only')) };
      const bundles = await new GitHubAdapter(makeSource(), api, { releaseAssetCache: broken }).fetchBundles();
      expect(bundles[0].name).toBe('My Bundle');
      expect(api.countOf('getText')).toBe(1);
    });
    // The release list gives each asset's size: a cached copy of another
    // size is not trusted, and a download of another size (an incomplete
    // response) is not kept. Each cut-short text below is still valid YAML.
    it('downloads again, and replaces, a cached manifest whose size is not the release asset\'s', async () => {
      const truncated = MANIFEST_YAML.slice(0, MANIFEST_YAML.indexOf('\ndescription'));
      const api = new RecordingGitHubApi(withManifest(MANIFEST_YAML));
      const cache = new MemoryReleaseAssetCache().seed(MANIFEST_KEY, truncated);
      const bundles = await new GitHubAdapter(makeSource(), api, { releaseAssetCache: cache }).fetchBundles();
      expect(bundles[0].description).toBe('From manifest');
      expect(api.countOf('getText')).toBe(1);
      expect(cache.text(MANIFEST_KEY)).toBe(MANIFEST_YAML);
    });
    it('sizes a manifest in bytes, so one with non-ASCII text is kept', async () => {
      const text = MANIFEST_YAML.replace('My Bundle', 'Mon paquet é');
      const cache = new MemoryReleaseAssetCache();
      await new GitHubAdapter(makeSource(), withManifest(text), { releaseAssetCache: cache }).fetchBundles();
      expect(cache.text(MANIFEST_KEY)).toBe(text);
    });
    it('does not keep a downloaded manifest whose size is not the release asset\'s', async () => {
      const partial = MANIFEST_YAML.split('\n').slice(0, 2).join('\n');
      const cache = new MemoryReleaseAssetCache();
      await new GitHubAdapter(makeSource(), withManifest(partial, MANIFEST_SIZE), { releaseAssetCache: cache }).fetchBundles();
      expect(cache.text(MANIFEST_KEY)).toBeUndefined();
    });
    it.each([
      ['a scalar', 'just a string'],
      ['a list', '- one\n- two'],
      ['text that does not parse', 'id: [unclosed']
    ])('downloads again, and replaces, a cached manifest of the right size that is %s', async (_kind, text) => {
      // Padded with a YAML comment to the size the release list gives.
      const padded = `${text}\n#`.padEnd(MANIFEST_SIZE, 'x');
      expect(Buffer.byteLength(padded)).toBe(MANIFEST_SIZE);
      const api = new RecordingGitHubApi(withManifest(MANIFEST_YAML));
      const cache = new MemoryReleaseAssetCache().seed(MANIFEST_KEY, padded);
      const bundles = await new GitHubAdapter(makeSource(), api, { releaseAssetCache: cache }).fetchBundles();
      expect(bundles[0].name).toBe('My Bundle');
      expect(api.countOf('getText')).toBe(1);
      expect(cache.text(MANIFEST_KEY)).toBe(MANIFEST_YAML);
    });
    it.each([
      ['a YAML scalar', 'just a string', 'deployment-manifest.yml'],
      ['a YAML list', '- one\n- two', 'deployment-manifest.yml'],
      ['JSON that does not parse', '{ not json', 'deployment-manifest.json']
    ])('does not keep a downloaded manifest of the right size that is %s', async (_kind, text, name) => {
      const cache = new MemoryReleaseAssetCache();
      const bundles = await new GitHubAdapter(makeSource(), withManifest(text, Buffer.byteLength(text), name), { releaseAssetCache: cache })
        .fetchBundles();
      expect(bundles[0].name).toBe('Release Name');
      expect(cache.text(MANIFEST_KEY)).toBeUndefined();
    });
    it('wraps a releases-list failure with a descriptive error', async () => {
      await expect(new GitHubAdapter(makeSource(), new FakeGitHubApi()).fetchBundles()).rejects.toThrow(
        'Failed to fetch bundles from GitHub'
      );
    });
  });

  describe('downloadBundle', () => {
    it('returns the downloaded bytes as a Buffer', async () => {
      const bytes = new Uint8Array([0x50, 0x4B, 0x03, 0x04]);
      const api = new FakeGitHubApi().seedBytes(BUNDLE_ASSET_URL, bytes);
      const buffer = await new GitHubAdapter(makeSource(), api).downloadBundle({ downloadUrl: BUNDLE_ASSET_URL } as never);
      expect(buffer).toEqual(Buffer.from(bytes));
    });

    it('wraps a download failure with a descriptive error', async () => {
      const api = new FakeGitHubApi();
      await expect(new GitHubAdapter(makeSource(), api).downloadBundle({ downloadUrl: BUNDLE_ASSET_URL } as never)).rejects.toThrow(
        'Failed to download bundle'
      );
    });
  });

  describe('fetchMetadata', () => {
    it('combines repo info and release count', async () => {
      const api = new FakeGitHubApi()
        .seedJson(REPO_PATH, { name: 'repo', description: 'A repo', updated_at: '2024-06-01T00:00:00Z' })
        .seedJson(RELEASES_PATH, [makeRelease(), makeRelease({ tag_name: 'v1.0.1' })]);

      const metadata = await new GitHubAdapter(makeSource(), api).fetchMetadata();

      expect(metadata).toEqual({ name: 'repo', description: 'A repo', bundleCount: 2, lastUpdated: '2024-06-01T00:00:00Z', version: '1.0.0' });
    });

    it('wraps a failure with a descriptive error', async () => {
      await expect(new GitHubAdapter(makeSource(), new FakeGitHubApi()).fetchMetadata()).rejects.toThrow(
        'Failed to fetch GitHub metadata'
      );
    });
  });

  describe('validate', () => {
    it('is valid with no warnings when releases exist', async () => {
      const api = new FakeGitHubApi().seedJson(REPO_PATH, { name: 'repo' }).seedJson(RELEASES_PATH, [makeRelease()]);
      expect(await new GitHubAdapter(makeSource(), api).validate()).toEqual({ valid: true, errors: [], warnings: [], bundlesFound: 1 });
    });

    it('is valid but warns when there are no releases', async () => {
      const api = new FakeGitHubApi().seedJson(REPO_PATH, { name: 'repo' }).seedJson(RELEASES_PATH, []);
      expect(await new GitHubAdapter(makeSource(), api).validate()).toEqual({
        valid: true,
        errors: [],
        warnings: ['No releases found in repository'],
        bundlesFound: 0
      });
    });

    it('is invalid when the repository cannot be reached', async () => {
      const result = await new GitHubAdapter(makeSource(), new FakeGitHubApi()).validate();
      expect(result.valid).toBe(false);
      expect(result.errors[0]).toContain('GitHub validation failed');
      expect(result.bundlesFound).toBe(0);
    });
  });

  describe('fetchCatalog', () => {
    it('derives catalog entries from <collectionId>-v<semver> tags without downloading manifests and reuses cached releases from validate()', async () => {
      const api = new FakeGitHubApi()
        .seedJson(REPO_PATH, { name: 'repo' })
        .seedJson(RELEASES_PATH, [
          makeRelease({
            tag_name: 'workflow-nevio-v2.0.8',
            assets: [
              { name: 'deployment-manifest.yml', browser_download_url: '', url: MANIFEST_ASSET_URL, size: 128 },
              { name: 'workflow-nevio.bundle.zip', browser_download_url: '', url: BUNDLE_ASSET_URL, size: 4096 }
            ]
          })
        ]);
      const recordingApi = new RecordingGitHubApi(api);
      const adapter = new GitHubAdapter(makeSource(), recordingApi);

      const validation = await adapter.validate();
      expect(validation.valid).toBe(true);

      const catalog = await adapter.fetchCatalog();
      expect(catalog).toEqual([
        {
          id: 'owner-repo-workflow-nevio-2.0.8',
          version: '2.0.8'
        }
      ]);
      expect(recordingApi.countOf('getText')).toBe(0);
      // Only 2 getJson calls total (/repos/owner/repo and /repos/owner/repo/releases during validate)
      expect(recordingApi.countOf('getJson')).toBe(2);
    });
  });
});
