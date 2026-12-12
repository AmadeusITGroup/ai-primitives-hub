import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  type Bm25Doc,
  Bm25Engine,
} from '../../src/search/bm25-engine';

function doc(id: string, fields: Partial<Bm25Doc['fields']>): Bm25Doc {
  return {
    id,
    fields: { title: [], tags: [], description: [], bodyPreview: [], ...fields }
  };
}

const UNIT_WEIGHTS = { title: 1, tags: 1, description: 1, bodyPreview: 1 };

function ranked(engine: Bm25Engine, docs: Bm25Doc[], query: string[]): string[] {
  const { scores } = engine.score(query);
  return [...scores.entries()].toSorted((a, b) => b[1] - a[1]).map(([i]) => docs[i].id);
}

describe('Bm25Engine', () => {
  it('gives BM25F the per-field score when every match is in one field', () => {
    const docs = [
      doc('a', { description: ['azure', 'cost', 'report'] }),
      doc('b', { description: ['azure', 'deploy'] }),
      doc('c', { description: ['python', 'lint', 'rules', 'check'] })
    ];
    const perField = new Bm25Engine(docs, { fieldWeights: UNIT_WEIGHTS }).score(['azure', 'cost']).scores;
    const bm25f = new Bm25Engine(docs, { fieldWeights: UNIT_WEIGHTS, scoring: 'bm25f' }).score(['azure', 'cost']).scores;
    expect([...bm25f.keys()].toSorted()).toEqual([...perField.keys()].toSorted());
    for (const [i, score] of perField) {
      expect(bm25f.get(i)).toBeCloseTo(score, 10);
    }
  });

  it('ranks the document matching every query term above ones repeating one term in many fields (BM25F)', () => {
    // The case from #788: per-field scoring rewards `azure` once per field.
    const docs = [
      doc('azure-everywhere', {
        title: ['azure', 'everywhere'],
        tags: ['azure'],
        description: ['deploy', 'to', 'azure', 'azure'],
        bodyPreview: ['azure', 'guide', 'step', 'one', 'two', 'three', 'four', 'five']
      }),
      doc('azure-functions', {
        title: ['azure', 'functions'],
        tags: ['azure'],
        description: ['azure', 'functions', 'runtime']
      }),
      doc('azure-cost', { description: ['estimate', 'azure', 'cost', 'monthly'] }),
      ...['python', 'react', 'docker', 'rust', 'go', 'java'].map((t) => doc(t, { title: [t], description: [t, 'guide'] }))
    ];
    expect(ranked(new Bm25Engine(docs), docs, ['azure', 'cost'])[0]).not.toBe('azure-cost');
    expect(ranked(new Bm25Engine(docs, { scoring: 'bm25f' }), docs, ['azure', 'cost'])[0]).toBe('azure-cost');
  });

  it('explains a BM25F score as per-field contributions that add up to it', () => {
    const docs = [
      doc('a', { title: ['azure'], description: ['azure', 'cost'] }),
      doc('b', { description: ['python'] }),
      doc('c', { description: ['rust'] })
    ];
    const { scores, explanations } = new Bm25Engine(docs, { scoring: 'bm25f' }).score(['azure', 'cost'], undefined, true);
    const parts = explanations?.get(0) ?? [];
    expect(parts.map((p) => `${p.field}:${p.term}`).toSorted()).toEqual(['description:azure', 'description:cost', 'title:azure']);
    expect(parts.reduce((sum, p) => sum + p.contribution, 0)).toBeCloseTo(scores.get(0)!, 10);
  });

  it('scores only the filtered candidates', () => {
    const docs = [doc('a', { title: ['azure'] }), doc('b', { title: ['azure'] }), doc('c', { title: ['rust'] })];
    const { scores } = new Bm25Engine(docs, { scoring: 'bm25f' }).score(['azure'], new Set([1]));
    expect([...scores.keys()]).toEqual([1]);
  });
});
