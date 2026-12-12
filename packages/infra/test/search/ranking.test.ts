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

  it('refuses to load an index built with an unknown ranking version', () => {
    const raw = { ...(PrimitiveIndex.fromPrimitives([mkP('a', 'x')]).toJSON() as object), rankingVersion: 9 };
    expect(() => PrimitiveIndex.fromJSON(raw)).toThrow(/Unsupported keyword ranking version: 9/);
  });
});
