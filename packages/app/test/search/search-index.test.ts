import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  getBundleRefKey,
} from '@ai-primitives-hub/core';
import {
  LocalFolderBundleProvider,
  PrimitiveIndex,
  TernlightEmbeddingProvider,
} from '@ai-primitives-hub/infra';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  buildIndex,
  canonicalizeIndexHubId,
  createIndexSearcher,
  searchIndex,
  SearchIndexError,
  searchPrimitives,
} from '../../src/search';

describe('canonicalizeIndexHubId', () => {
  it('converges generated timestamp-suffixed ids with their stable base id', () => {
    expect(canonicalizeIndexHubId('amadeus-hub-788228')).toBe('amadeus-hub');
  });

  it('preserves explicit ids that do not use the generated suffix format', () => {
    expect(canonicalizeIndexHubId('team-hub')).toBe('team-hub');
  });
});

describe('searchIndex', () => {
  let tempDir: string;
  let bundleDir: string;
  let embeddedIndex: string;
  let plainIndex: string;
  let keyedIndex: string;

  beforeEach(async () => {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'app-search-index-test-'));
    bundleDir = path.join(tempDir, 'local-foo');
    await fs.promises.mkdir(path.join(bundleDir, 'prompts'), { recursive: true });
    await fs.promises.writeFile(
      path.join(bundleDir, 'deployment-manifest.yml'),
      'id: local-foo\nversion: 1.0.0\nname: Local Foo\nitems:\n  - path: prompts/hello.prompt.md\n    kind: prompt\n'
    );
    await fs.promises.writeFile(
      path.join(bundleDir, 'prompts', 'hello.prompt.md'),
      '# Hello Prompt\n\nA diagnostic prompt.\n'
    );

    const provider = new LocalFolderBundleProvider({ root: tempDir, sourceId: 'local' });
    embeddedIndex = path.join(tempDir, 'embedded.json');
    plainIndex = path.join(tempDir, 'plain.json');
    keyedIndex = path.join(tempDir, 'keyed.json');
    await buildIndex({ provider, outFile: embeddedIndex, embed: true });
    await buildIndex({ provider, outFile: plainIndex, embed: false });
    await buildIndex({
      provider,
      outFile: keyedIndex,
      indexKey: {
        hubId: 'local-hub',
        sourceRevision: 'source-revision-1',
        searchProfileId: 'bm25-v1'
      }
    });
  });

  afterEach(async () => {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  it('performs keyword search with bm25 ranking', async () => {
    const result = await searchIndex({
      indexPath: embeddedIndex,
      query: { q: 'hello', limit: 5 }
    });
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits[0].primitive.title.toLowerCase()).toContain('hello');
  });

  it('performs hybrid search on an embedded index', async () => {
    const result = await searchIndex({
      indexPath: embeddedIndex,
      query: { q: 'diagnostic prompt', limit: 5 },
      ranking: 'hybrid'
    });
    expect(result.hits.length).toBeGreaterThan(0);
  });

  it('rejects hybrid ranking on a non-embedded index', async () => {
    await expect(searchIndex({
      indexPath: plainIndex,
      query: { q: 'diagnostic prompt', limit: 5 },
      ranking: 'hybrid'
    })).rejects.toBeInstanceOf(SearchIndexError);
  });

  it('rejects hybrid ranking without a text query', async () => {
    await expect(searchIndex({
      indexPath: embeddedIndex,
      query: { limit: 5 },
      ranking: 'hybrid'
    })).rejects.toBeInstanceOf(SearchIndexError);
  });

  it('rejects a profile that is incompatible with the persisted index', async () => {
    await expect(searchIndex({
      indexPath: embeddedIndex,
      query: { q: 'diagnostic prompt', limit: 5 },
      profile: 'ternlight-dual-v1'
    })).rejects.toMatchObject({
      code: 'PROFILE_MISMATCH'
    });
  });

  it('rejects a namespaced index with an incompatible source revision', async () => {
    await expect(searchIndex({
      indexPath: keyedIndex,
      indexKey: {
        hubId: 'local-hub',
        sourceRevision: 'source-revision-2',
        searchProfileId: 'bm25-v1'
      },
      query: { q: 'hello', limit: 5 }
    })).rejects.toMatchObject({
      code: 'SOURCE_REVISION_MISMATCH'
    });
  });

  it('reports the shared profile and embedding mode used for a query', async () => {
    const result = await searchIndex({
      indexPath: embeddedIndex,
      query: { q: 'diagnostic prompt', limit: 5 },
      profile: 'ternlight-single-v1'
    });
    expect(result.searchProfileId).toBe('ternlight-single-v1');
    expect(result.ranking).toBe('hybrid');
    expect(result.embeddingUsed).toBe(true);
  });

  it('infers the persisted embedding profile when no ranking is supplied', async () => {
    const result = await searchIndex({
      indexPath: embeddedIndex,
      query: { q: 'diagnostic prompt', limit: 5 }
    });
    expect(result.searchProfileId).toBe('ternlight-single-v1');
    expect(result.ranking).toBe('hybrid');
    expect(result.embeddingUsed).toBe(true);
  });

  it('keeps CLI-style and extension-style searches equivalent', async () => {
    const cliResult = await searchIndex({
      indexPath: embeddedIndex,
      query: { q: 'diagnostic prompt', limit: 5 }
    });
    const extensionResult = await searchIndex({
      indexPath: embeddedIndex,
      query: { q: 'diagnostic prompt', limit: 5 },
      profile: 'ternlight-single-v1'
    });

    expect(cliResult.hits.map((hit) => hit.primitive.id))
      .toEqual(extensionResult.hits.map((hit) => hit.primitive.id));
    expect(cliResult.searchProfileId).toBe(extensionResult.searchProfileId);
    expect(cliResult.ranking).toBe(extensionResult.ranking);
    expect(cliResult.embeddingUsed).toBe(extensionResult.embeddingUsed);
  });

  it('reads the index metadata without serializing the index', async () => {
    const toJSON = vi.spyOn(PrimitiveIndex.prototype, 'toJSON');
    try {
      const result = await searchIndex({ indexPath: embeddedIndex, query: { q: 'diagnostic prompt' } });
      expect(result.searchProfileId).toBe('ternlight-single-v1');
      expect(toJSON).not.toHaveBeenCalled();
    } finally {
      toJSON.mockRestore();
    }
  });

  it('embeds the query once for every stream of a dual index', async () => {
    const dualIndex = path.join(tempDir, 'dual.json');
    await buildIndex({
      provider: new LocalFolderBundleProvider({ root: tempDir, sourceId: 'local' }),
      outFile: dualIndex,
      profile: 'ternlight-dual-v1'
    });
    const embed = vi.spyOn(TernlightEmbeddingProvider.prototype, 'embed');
    try {
      const result = await searchIndex({ indexPath: dualIndex, query: { q: 'diagnostic prompt' } });
      expect(result.searchProfileId).toBe('ternlight-dual-v1');
      expect(result.hits.map((hit) => hit.primitive.title)).toEqual(['Hello Prompt']);
      expect(embed.mock.calls.map(([texts]) => texts)).toEqual([['diagnostic prompt']]);
    } finally {
      embed.mockRestore();
    }
  });

  it('searches an index built with a version 2 profile with that profile', async () => {
    const v2Index = path.join(tempDir, 'bm25-v2.json');
    await buildIndex({
      provider: new LocalFolderBundleProvider({ root: tempDir, sourceId: 'local' }),
      outFile: v2Index,
      profile: 'bm25-v2'
    });
    const result = await searchIndex({ indexPath: v2Index, query: { q: 'diagnostic prompt' } });
    expect(result.searchProfileId).toBe('bm25-v2');
    expect(result.hits.map((hit) => hit.primitive.title)).toEqual(['Hello Prompt']);
  });

  it('searches a version 2 index that names no profile with the version 2 profile', async () => {
    const v2Index = path.join(tempDir, 'unnamed-v2.json');
    await buildIndex({
      provider: new LocalFolderBundleProvider({ root: tempDir, sourceId: 'local' }),
      outFile: v2Index,
      profile: 'bm25-v2'
    });
    const raw = JSON.parse(fs.readFileSync(v2Index, 'utf8')) as Record<string, unknown>;
    delete raw.searchProfileId;
    fs.writeFileSync(v2Index, JSON.stringify(raw));

    const result = await searchIndex({ indexPath: v2Index, query: { q: 'diagnostic prompt' } });

    expect(result.searchProfileId).toBe('bm25-v2');
  });

  it('searches a version 2 index with its own profile when only the ranking is given', async () => {
    const v2Index = path.join(tempDir, 'single-v2.json');
    await buildIndex({
      provider: new LocalFolderBundleProvider({ root: tempDir, sourceId: 'local' }),
      outFile: v2Index,
      profile: 'ternlight-single-v2'
    });
    const result = await searchIndex({ indexPath: v2Index, ranking: 'hybrid', query: { q: 'diagnostic prompt' } });
    expect(result.searchProfileId).toBe('ternlight-single-v2');
    expect(result.embeddingUsed).toBe(true);
  });

  it('reports the version 2 keyword profile for a keyword search of a version 2 index', async () => {
    const v2Index = path.join(tempDir, 'single-v2-keyword.json');
    await buildIndex({
      provider: new LocalFolderBundleProvider({ root: tempDir, sourceId: 'local' }),
      outFile: v2Index,
      profile: 'ternlight-single-v2'
    });

    const result = await searchIndex({ indexPath: v2Index, ranking: 'bm25', query: { q: 'diagnostic prompt' } });

    expect(result.searchProfileId).toBe('bm25-v2');
    expect(result.hits.map((hit) => hit.primitive.title)).toEqual(['Hello Prompt']);
  });

  it('rejects a profile whose keyword ranking version differs from the index', async () => {
    await expect(searchIndex({
      indexPath: plainIndex,
      query: { q: 'diagnostic prompt' },
      profile: 'bm25-v2'
    })).rejects.toMatchObject({ code: 'PROFILE_MISMATCH' });
  });

  it('creates a searcher that ranks like the extension, embeddings included', async () => {
    const search = createIndexSearcher({ indexPath: embeddedIndex });
    const result = await search({ q: 'diagnostic prompt', limit: 5 });
    expect(result.searchProfileId).toBe('ternlight-single-v1');
    expect(result.embeddingUsed).toBe(true);
  });

  it('creates a searcher that lists an embedded index for a query without text', async () => {
    const search = createIndexSearcher({ indexPath: embeddedIndex, profile: 'ternlight-single-v1' });
    const result = await search({ kinds: ['prompt'] });
    expect(result.hits.map((hit) => hit.primitive.kind)).toEqual(['prompt']);
    expect(result.embeddingUsed).toBe(false);
  });
});

describe('searchPrimitives', () => {
  let tempDir: string;
  let bundleDir: string;
  let embeddedIndex: string;
  let plainIndex: string;

  beforeEach(async () => {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'app-search-primitives-test-'));
    bundleDir = path.join(tempDir, 'local-foo');
    await fs.promises.mkdir(path.join(bundleDir, 'prompts'), { recursive: true });
    await fs.promises.writeFile(
      path.join(bundleDir, 'deployment-manifest.yml'),
      'id: local-foo\nversion: 1.0.0\nname: Local Foo\nitems:\n  - path: prompts/hello.prompt.md\n    kind: prompt\n'
    );
    await fs.promises.writeFile(
      path.join(bundleDir, 'prompts', 'hello.prompt.md'),
      '# Hello Prompt\n\nA diagnostic prompt.\n'
    );

    const provider = new LocalFolderBundleProvider({ root: tempDir, sourceId: 'local' });
    embeddedIndex = path.join(tempDir, 'embedded.json');
    plainIndex = path.join(tempDir, 'plain.json');
    await buildIndex({ provider, outFile: embeddedIndex, embed: true });
    await buildIndex({ provider, outFile: plainIndex, embed: false });
  });

  afterEach(async () => {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  it('returns a typed ready response for a compatible persisted index', async () => {
    const response = await searchPrimitives({
      indexPath: plainIndex,
      request: { q: 'hello', limit: 5 }
    });

    expect(response.status).toBe('ready');
    expect(response.index.state).toBe('ready');
    expect(response.index.searchProfileId).toBe('bm25-v1');
    expect(response.result?.hits[0]?.primitive.title).toBe('Hello Prompt');
    expect(response.warning).toBeUndefined();
  });

  it('preserves lifecycle partial and refreshing states while returning indexed results', async () => {
    const partial = await searchPrimitives({
      indexPath: plainIndex,
      indexStatus: {
        state: 'partial',
        sourceCoverage: [{ sourceId: 'unsupported-source', state: 'unsupported' }]
      },
      request: { q: 'hello', limit: 5 }
    });
    const refreshing = await searchPrimitives({
      indexPath: plainIndex,
      indexStatus: { state: 'refreshing' },
      request: { q: 'hello', limit: 5 }
    });

    expect(partial.status).toBe('degraded');
    expect(partial.index.state).toBe('partial');
    expect(partial.result?.hits).toHaveLength(1);
    expect(refreshing.status).toBe('degraded');
    expect(refreshing.index.state).toBe('refreshing');
    expect(refreshing.result?.hits).toHaveLength(1);
  });

  it('applies the installed bundle overlay without rebuilding the index', async () => {
    const initial = await searchPrimitives({
      indexPath: plainIndex,
      request: { q: 'hello', limit: 5 }
    });
    const bundle = initial.result?.hits[0]?.primitive.bundle;
    expect(bundle).toBeDefined();

    const response = await searchPrimitives({
      indexPath: plainIndex,
      installedBundleKeys: [getBundleRefKey(bundle!)],
      request: { q: 'hello', installedOnly: true, limit: 5 }
    });

    expect(response.status).toBe('ready');
    expect(response.result?.hits).toHaveLength(1);
    expect(response.result?.hits[0]?.primitive.bundle.installed).toBe(true);
  });

  it('maps a missing persisted index to an unavailable response', async () => {
    const response = await searchPrimitives({
      indexPath: path.join(tempDir, 'missing.json'),
      request: { q: 'hello' }
    });

    expect(response).toMatchObject({
      status: 'unavailable',
      index: { state: 'missing' },
      warning: { code: 'INDEX_MISSING' }
    });
  });

  it('maps an incompatible profile to an unavailable response with a typed cause', async () => {
    const response = await searchPrimitives({
      indexPath: embeddedIndex,
      request: { q: 'diagnostic prompt', profile: 'ternlight-dual-v1' }
    });

    expect(response).toMatchObject({
      status: 'unavailable',
      index: { state: 'incompatible' },
      warning: {
        code: 'INDEX_INCOMPATIBLE',
        causeCode: 'PROFILE_MISMATCH'
      }
    });
  });

  it('maps an unreadable persisted index to a failed response', async () => {
    const malformedIndex = path.join(tempDir, 'malformed.json');
    await fs.promises.writeFile(malformedIndex, '{ not-json }');

    const response = await searchPrimitives({
      indexPath: malformedIndex,
      request: { q: 'hello' }
    });

    expect(response).toMatchObject({
      status: 'unavailable',
      index: { state: 'failed' },
      warning: { code: 'SEARCH_FAILED' }
    });
  });
});
