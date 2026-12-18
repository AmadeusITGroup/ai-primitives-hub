import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  PrimitiveIndex,
} from '../../src/search/primitive-index';
import {
  getRankingConfig,
} from '../../src/search/ranking';
import type {
  BundleRef,
  Primitive,
} from '../../src/search/types';

function mkP(id: string, title: string, description = ''): Primitive {
  const bundle: BundleRef = { sourceId: 's', sourceType: 'local', bundleId: 'b', bundleVersion: '1', installed: false };
  return { id, bundle, kind: 'skill', path: `skills/${id}/SKILL.md`, title, description, tags: [], bodyPreview: '', contentHash: id };
}

describe('keyword ranking versions', () => {
  it('treats an index without a version as version 1', () => {
    expect(getRankingConfig(undefined).version).toBe(1);
    expect(getRankingConfig(1).version).toBe(1);
    expect(getRankingConfig(2).version).toBe(2);
  });

  it('refuses a version this build does not know', () => {
    expect(() => getRankingConfig(3)).toThrow(/Unsupported keyword ranking version: 3/);
  });

  it('writes no ranking version for a version 1 index, so its file is unchanged', () => {
    const idx = PrimitiveIndex.fromPrimitives([mkP('a', 'code-review')]);
    expect(idx.toJSON()).not.toHaveProperty('rankingVersion');
    expect(idx.getMetadata()).not.toHaveProperty('rankingVersion');
  });

  it('records the ranking version of the build and keeps it through save and load', () => {
    const idx = PrimitiveIndex.fromPrimitives([mkP('a', 'code-review')], { rankingVersion: 2, searchProfileId: 'bm25-v2' });
    expect(idx.getMetadata().rankingVersion).toBe(2);
    const loaded = PrimitiveIndex.fromJSON(structuredClone(idx.toJSON()));
    expect(loaded.getMetadata().rankingVersion).toBe(2);
    expect(loaded.search({ q: 'code review' }).hits.map((h) => h.primitive.id)).toEqual(['a']);
  });

  it('names the version 2 keyword profile when a version 2 build gives no profile', () => {
    expect(PrimitiveIndex.fromPrimitives([mkP('a', 'x')], { rankingVersion: 2 }).getMetadata().searchProfileId).toBe('bm25-v2');
    expect(PrimitiveIndex.fromPrimitives([mkP('a', 'x')]).getMetadata().searchProfileId).toBe('bm25-v1');
  });

  it('refuses to load an index built with an unknown ranking version', () => {
    const raw = { ...(PrimitiveIndex.fromPrimitives([mkP('a', 'x')]).toJSON() as object), rankingVersion: 9 };
    expect(() => PrimitiveIndex.fromJSON(raw)).toThrow(/Unsupported keyword ranking version: 9/);
  });

  describe('the whole body (version 2)', () => {
    const late = 'Setup. '.repeat(100) + 'Use flamegraphs to find the slow function.';
    const prims = (): Primitive[] => [
      { ...mkP('a', 'profiling', 'Profile a program'), bodyPreview: late.slice(0, 400), bodyText: late },
      mkP('b', 'linting', 'Lint a program'),
      mkP('c', 'testing', 'Test a program')
    ];

    it('finds a term past the body preview only in version 2', () => {
      expect(PrimitiveIndex.fromPrimitives(prims()).search({ q: 'flamegraphs' }).hits).toEqual([]);
      const v2 = PrimitiveIndex.fromPrimitives(prims(), { rankingVersion: 2 });
      expect(v2.search({ q: 'flamegraphs' }).hits.map((h) => h.primitive.id)).toEqual(['a']);
    });

    it('counts the body terms again when a previous version 2 index was built without the body text', () => {
      // Built from primitives an older extraction gave, without body text.
      const previous = PrimitiveIndex.fromPrimitives(prims().map(({ bodyText: _bodyText, ...rest }) => rest), { rankingVersion: 2 });
      expect(previous.search({ q: 'flamegraphs' }).hits).toEqual([]);

      const rebuilt = PrimitiveIndex.fromPrimitives(prims(), { rankingVersion: 2, previousIndex: previous });

      expect(rebuilt.search({ q: 'flamegraphs' }).hits.map((h) => h.primitive.id)).toEqual(['a']);
    });

    it('stores body terms, not the body text, and searches them after loading', () => {
      const json = PrimitiveIndex.fromPrimitives(prims(), { rankingVersion: 2 }).toJSON() as { primitives: Record<string, unknown>[] };
      expect(json.primitives[0]).not.toHaveProperty('bodyText');
      expect(json.primitives[0].bodyTerms).toMatch(/(^| )flamegraph:1( |$)/);
      const loaded = PrimitiveIndex.fromJSON(json);
      expect(loaded.search({ q: 'flamegraphs' }).hits.map((h) => h.primitive.id)).toEqual(['a']);
      expect(loaded.get('a')).not.toHaveProperty('bodyText');
    });

    it('stores neither body text nor terms in a version 1 index', () => {
      const json = PrimitiveIndex.fromPrimitives(prims()).toJSON() as { primitives: Record<string, unknown>[] };
      expect(json.primitives[0]).not.toHaveProperty('bodyText');
      expect(json.primitives[0]).not.toHaveProperty('bodyTerms');
    });
  });

  it('does not let a bundle tag outweigh a primitive\'s own description (version 2)', () => {
    const prims = (): Primitive[] => [
      { ...mkP('deploy', 'release-checklist', 'Steps before a release'), tags: ['kubernetes'], bundleTags: ['kubernetes'] },
      { ...mkP('k8s', 'cluster-debugging', 'Debug a kubernetes cluster'), tags: ['debugging'] },
      { ...mkP('lint', 'linting', 'Lint a program'), tags: ['quality'] },
      { ...mkP('test', 'testing', 'Test a program'), tags: ['quality'] }
    ];
    expect(PrimitiveIndex.fromPrimitives(prims()).search({ q: 'kubernetes' }).hits[0].primitive.id).toBe('deploy');
    const v2 = PrimitiveIndex.fromPrimitives(prims(), { rankingVersion: 2 });
    expect(v2.search({ q: 'kubernetes' }).hits.map((h) => h.primitive.id)).toEqual(['k8s', 'deploy']);
  });

  it('keeps bundle tags through save and load', () => {
    const idx = PrimitiveIndex.fromPrimitives([{ ...mkP('a', 'x'), tags: ['org'], bundleTags: ['org'] }], { rankingVersion: 2 });
    expect(PrimitiveIndex.fromJSON(structuredClone(idx.toJSON())).get('a')?.bundleTags).toEqual(['org']);
  });

  describe('keyword score scale with embeddings', () => {
    // Two-dimensional vectors: [cloud deployment topic, anything else].
    const topicVector = (text: string): Float32Array => (/deploy|ship|release/i.test(text) ? new Float32Array([1, 0]) : new Float32Array([0, 1]));
    const embeddings = { name: 'fake', dim: 2, embed: (texts: string[]) => Promise.resolve(texts.map((t) => topicVector(t))) };
    const prims = (): Primitive[] => [
      mkP('weak', 'naming-guide', 'How to name a kubernetes namespace'),
      mkP('strong', 'rollout-planner', 'Release services safely'),
      mkP('other', 'linting', 'Lint a program')
    ];

    const top = async (rankingVersion: 1 | 2): Promise<string> => {
      const idx = await PrimitiveIndex.buildFromPrimitives(prims(), { embeddings, rankingVersion });
      const res = idx.search({ q: 'deploy to kubernetes', ranking: 'hybrid', queryEmbedding: topicVector('deploy') });
      return res.hits[0].primitive.id;
    };

    it('gives the best keyword match the full keyword weight in version 1', async () => {
      await expect(top(1)).resolves.toBe('weak');
    });

    it('keeps a weak keyword match weak in version 2', async () => {
      await expect(top(2)).resolves.toBe('strong');
    });
  });

  describe('persisted vectors', () => {
    const vectors = [new Float32Array([0.1, -0.25, 3.5e-8]), new Float32Array([1, 0, -1])];
    const embeddings = {
      name: 'fake',
      dim: 3,
      embed: (texts: string[]) => Promise.resolve(texts.map((_, i) => vectors[i % 2]))
    };
    const build = (rankingVersion: 1 | 2): Promise<PrimitiveIndex> =>
      PrimitiveIndex.buildFromPrimitives([mkP('a', 'alpha'), mkP('b', 'beta')], { embeddings, rankingVersion });

    it('writes version 2 indexes with schema 2 and base64 vectors, once each, that load back exactly', async () => {
      type Persisted = { schemaVersion: number; primitives: { embedding?: unknown; embeddings?: { combined?: unknown } }[] };
      const json = (await build(2)).toJSON() as Persisted;
      expect(json.schemaVersion).toBe(2);
      expect(typeof json.primitives[0].embeddings?.combined).toBe('string');
      expect(json.primitives[0]).not.toHaveProperty('embedding');
      const loaded = PrimitiveIndex.fromJSON(structuredClone(json));
      const reloaded = loaded.toJSON() as Persisted;
      expect(reloaded.primitives.map((p) => p.embeddings?.combined)).toEqual(json.primitives.map((p) => p.embeddings?.combined));
      const res = loaded.search({ q: 'alpha', ranking: 'hybrid', queryEmbedding: vectors[0] });
      expect(res.hits[0].primitive.id).toBe('a');
    });

    it('keeps schema 1 and number arrays for version 1 indexes', async () => {
      const json = (await build(1)).toJSON() as { schemaVersion: number; primitives: { embedding?: unknown }[] };
      expect(json.schemaVersion).toBe(1);
      expect(json.primitives[0].embedding).toEqual(Array.from(vectors[0]));
      expect(json.primitives[0]).toHaveProperty('embeddings.combined');
    });

    it('refuses an unknown schema version', () => {
      const raw = { ...(PrimitiveIndex.fromPrimitives([mkP('a', 'x')]).toJSON() as object), schemaVersion: 3 };
      expect(() => PrimitiveIndex.fromJSON(raw)).toThrow(/Unsupported primitive-index schemaVersion: 3/);
    });
  });
});
