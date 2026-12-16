import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  attachEvalSummary,
} from '../../../src/domain/evals/attach-eval-summary';
import type {
  EvalSummary,
} from '../../../src/domain/evals/types';

const summary: EvalSummary = {
  schemaVersion: 1,
  items: {
    sample: {
      kind: 'skill',
      framework: { name: 'custom-evaluator', version: '2.1' },
      suite: { evalCount: 1, sha256: 'a'.repeat(64) },
      latest: {
        iteration: 1,
        date: '2026-12-16T00:00:00Z',
        evalsRun: 1,
        harness: 'test-harness',
        models: [],
        passRate: { withSkill: 1, withoutSkill: null, previous: null },
        blindComparison: null,
        usage: { totalTokens: null, durationSeconds: null },
        reportUrl: null
      },
      history: []
    }
  }
};

const manifest = {
  formatVersion: 1,
  items: [{
    id: 'sample',
    kind: 'skill',
    path: 'skills/sample/SKILL.md',
    evals: {
      path: 'metadata/evals/sample/cases.yaml',
      sourcePath: 'evals/sample/cases.yaml',
      framework: 'custom-evaluator'
    }
  }]
};

describe('attachEvalSummary', () => {
  it('attaches results for a declared skill and matching framework', () => {
    expect(attachEvalSummary(manifest, summary)).toMatchObject({ evals: summary });
  });

  it.each([
    ['unknown item', { ...manifest, items: [] }, summary],
    ['non-skill item', { ...manifest, items: [{ ...manifest.items[0], kind: 'prompt' }] }, summary],
    ['item without cases', { ...manifest, items: [{ ...manifest.items[0], evals: undefined }] }, summary],
    ['non-skill summary kind', manifest, {
      ...summary,
      items: {
        sample: { ...summary.items.sample, kind: 'prompt' }
      }
    }],
    ['framework mismatch', manifest, {
      ...summary,
      items: {
        sample: {
          ...summary.items.sample,
          framework: { name: 'another-evaluator', version: '1' }
        }
      }
    }]
  ])('rejects a summary with %s', (_reason, targetManifest, targetSummary) => {
    expect(() => attachEvalSummary(targetManifest, targetSummary)).toThrow();
  });
});
