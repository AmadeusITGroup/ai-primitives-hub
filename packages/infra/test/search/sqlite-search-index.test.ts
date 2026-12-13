import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  getBundleRefKey,
  type Primitive,
} from '@ai-primitives-hub/core';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
} from 'vitest';
import {
  PrimitiveIndex,
} from '../../src/search/primitive-index';
import {
  openSqliteIndex,
  SqliteSearchIndex,
} from '../../src/search/sqlite-search-index';
import type {
  EmbeddingProvider,
  SearchQuery,
  SearchResult,
} from '../../src/search/types';
import {
  saveIndexSqlite,
} from '../../src/stores/sqlite-index-store';

const WORDS = ['rust', 'python', 'terraform', 'review', 'debug', 'cloud', 'agent', 'prompt', 'skill', 'test',
  'deploy', 'lint', 'docs', 'security', 'api', 'data', 'model', 'chat', 'git', 'build'];
const KINDS = ['prompt', 'skill', 'agent'] as const;
const VERSIONS = ['1.0.0', '1.10.0', '1.9.0'];

function random(seed: number): () => number {
  let state = seed + 1;
  return () => {
    state = (state * 16_807) % 2_147_483_647;
    return state / 2_147_483_647;
  };
}

/** Bundles with up to three versions; newer versions change one primitive and drop another. */
function corpus(): Primitive[] {
  const primitives: Primitive[] = [];
  for (let b = 0; b < 12; b++) {
    const sourceId = `source-${String(b % 3)}`;
    const bundleId = `bundle-${String(b)}`;
    const versions = VERSIONS.slice(0, 1 + (b % 3));
    for (const [v, bundleVersion] of versions.entries()) {
      for (let i = 0; i < 5 - v; i++) {
        const next = random(b * 100 + i);
        const words = (n: number): string => Array.from({ length: n }, () => WORDS[Math.floor(next() * WORDS.length)]).join(' ');
        const title = words(2);
        primitives.push({
          id: `${sourceId}/${bundleId}/p${String(i)}@${bundleVersion}`,
          bundle: { sourceId, sourceType: 'github', bundleId, bundleVersion, installed: b === 1 },
          kind: KINDS[i % 3],
          title: i === 0 ? `${title} v${String(v)}` : title,
          description: words(6),
          path: `p${String(i)}.md`,
          tags: [words(1), i % 2 === 0 ? 'Cloud' : 'docs'],
          bodyPreview: words(1 + Math.floor(next() * 25)),
          contentHash: `h${String(b)}-${String(i)}`,
          ...(i === 2 ? { rating: 4 } : {})
        });
      }
    }
  }
  return primitives;
}

const embedder: EmbeddingProvider = {
  name: 'fake',
  model: 'fake@1',
  dim: 16,
  embed: (texts) => Promise.resolve(texts.map((text) => {
    const vector = new Float32Array(16);
    for (const word of text.split(/\s+/)) {
      const code = [...word].reduce((sum, c) => sum * 31 + c.charCodeAt(0), 7);
      vector[Math.abs(code) % 16] += code % 2 === 0 ? 1 : -0.5;
    }
    return vector;
  }))
};

const view = (result: SearchResult): unknown => ({
  total: result.total,
  facets: result.facets,
  hits: result.hits.map((h) => ({ primitive: h.primitive, score: h.score, matches: h.matches }))
});

describe('SQLite search index', () => {
  const all = corpus();
  const installedKeys = [getBundleRefKey({ sourceId: 'source-2', bundleId: 'bundle-2', bundleVersion: '1.10.0' })];
  const opened: SqliteSearchIndex[] = [];
  let dir: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-search-index-'));
  });

  afterAll(() => {
    for (const index of opened) {
      index.close();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Windows cannot replace a file that an earlier case still has open.
  let saved = 0;
  const fileFor = (name: string): string => path.join(dir, `${name}-${String(saved++)}.sqlite`);

  const open = (file: string): SqliteSearchIndex => {
    const index = openSqliteIndex(file);
    opened.push(index);
    return index;
  };

  const build = async (opts: Parameters<typeof PrimitiveIndex.buildFromPrimitives>[1]): Promise<{
    full: PrimitiveIndex; reference: PrimitiveIndex; file: string;
  }> => {
    const full = await PrimitiveIndex.buildFromPrimitives(all, { hubId: 'hub', sourceRevisions: { 'source-0': 'r0' }, ...opts });
    const reference = PrimitiveIndex.fromJSON(full.toJSON());
    const file = fileFor(String(opts?.embeddingStrategy ?? 'bm25'));
    saveIndexSqlite(full, file);
    return { full, reference, file };
  };

  it.each<SearchQuery>([
    { q: 'rust debug' },
    { q: 'Rust', kinds: ['prompt'] },
    {},
    { tags: ['CLOUD'], limit: 50 },
    { sources: ['source-1'], limit: 3, offset: 2 },
    { bundles: ['bundle-4', 'bundle-5'] },
    { q: 'cloud docs', explain: true },
    { q: 'security api', minScore: 0.2, minRelativeScore: 0.5 },
    { installedOnly: true },
    { installedOnly: true, installedBundleKeys: installedKeys },
    { q: 'data', installedBundleKeys: installedKeys },
    { q: 'absentword' }
  ])('ranks the latest versions like a multi-version PrimitiveIndex for %j', async (query) => {
    const { reference, file } = await build({});
    expect(view(open(file).search(query))).toEqual(view(reference.search(query)));
  });

  it.each([
    { strategy: 'dual' as const, query: { q: 'rust cloud', ranking: 'multi' as const, minScore: 0.3, minRelativeScore: 0.4 } },
    { strategy: 'dual' as const, query: { q: 'agent', ranking: 'multi' as const, embeddingWeights: { bm25: 0.2, body: 0.8 } } },
    { strategy: 'single' as const, query: { q: 'deploy git', ranking: 'hybrid' as const, kinds: ['skill' as const] } }
  ])('ranks semantic $strategy queries like PrimitiveIndex', async ({ strategy, query }) => {
    const { reference, file } = await build({ embeddings: embedder, embeddingStrategy: strategy, vectorEncoding: 'i8' });
    const [vector] = await embedder.embed([query.q]);
    const embedded: SearchQuery = strategy === 'dual'
      ? { ...query, queryEmbeddings: { metadata: vector, body: vector } }
      : { ...query, queryEmbedding: vector };
    expect(view(open(file).search(embedded))).toEqual(view(reference.search(embedded)));
  });

  it('serves every version and the index metadata', async () => {
    const { full, file } = await build({ embeddings: embedder, embeddingStrategy: 'dual', vectorEncoding: 'i8' });
    const index = open(file);
    const old = all.find((p) => p.bundle.bundleVersion === '1.0.0' && p.bundle.bundleId === 'bundle-2')!;
    expect(index.get(old.id)).toEqual(full.get(old.id));
    expect(index.get('missing')).toBeUndefined();
    expect(index.stats()).toEqual(full.stats());
    expect(index.getSearchMetadata()).toEqual(full.getSearchMetadata());
    expect(index.getSourceRevisions()).toEqual(full.getSourceRevisions());
    expect(index.hasCompleteEmbeddings(['metadata', 'body'], embedder.dim)).toBe(true);
    expect(index.hasCompleteEmbeddings(['combined'], embedder.dim)).toBe(false);
    expect(index.hasCompleteEmbeddings(['metadata'], embedder.dim + 1)).toBe(false);
  });

  it.each<SearchQuery>([
    { q: 'rust debug' },
    {},
    { q: 'cloud docs', explain: true, kinds: ['skill', 'prompt'] },
    { q: 'security api', minScore: 0.2, minRelativeScore: 0.5 },
    { q: 'agent', sources: ['source-2'] },
    { q: 'data', installedOnly: true }
  ])('searches a base and an overlay as one index for %j', async (query) => {
    const opts = { embeddings: embedder, embeddingStrategy: 'dual' as const, vectorEncoding: 'i8' as const };
    const { file } = await build(opts);
    const shard = async (name: string, keep: (p: Primitive) => boolean): Promise<SqliteSearchIndex> => {
      const shardFile = fileFor(name);
      saveIndexSqlite(await PrimitiveIndex.buildFromPrimitives(all.filter((p) => keep(p)), opts), shardFile);
      return open(shardFile);
    };
    const base = await shard('base', (p) => p.bundle.sourceId !== 'source-2');
    const overlay = await shard('overlay', (p) => p.bundle.sourceId === 'source-2');
    const [vector] = await embedder.embed([query.q ?? '']);
    const embedded: SearchQuery = { ...query, ranking: 'multi', queryEmbeddings: { metadata: vector, body: vector }, limit: 100 };
    const unordered = (result: SearchResult): unknown => ({
      ...view(result) as object,
      hits: result.hits.map((h) => ({ id: h.primitive.id, score: h.score, matches: h.matches })).toSorted((a, b) => a.id.localeCompare(b.id))
    });
    expect(unordered(SqliteSearchIndex.searchAll([base, overlay], embedded))).toEqual(unordered(open(file).search(embedded)));
  });
});
