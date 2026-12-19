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
        passRate: { withItem: 1, baseline: null, previous: null },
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

  it('rejects an invalid v1 summary rather than publishing it', () => {
    const invalid = {
      ...summary,
      items: { sample: { ...summary.items.sample, suite: { evalCount: -1, sha256: 'abc' } } }
    };
    expect(() => attachEvalSummary(manifest, invalid)).toThrow(expect.objectContaining({
      code: 'EVAL.INVALID_SUMMARY'
    }));
  });

  it.each([
    ['unknown item', { ...manifest, items: [] }, summary, 'EVAL.UNKNOWN_ITEM', 'Unknown eval summary item'],
    ['non-skill item', { ...manifest, items: [{ ...manifest.items[0], kind: 'prompt' }] }, summary, 'EVAL.INVALID_SUMMARY', 'must reference a skill'],
    ['item without cases', { ...manifest, items: [{ ...manifest.items[0], evals: undefined }] }, summary, 'EVAL.INVALID_SUMMARY', 'must reference a skill'],
    ['non-skill summary kind', manifest, {
      ...summary,
      items: {
        sample: { ...summary.items.sample, kind: 'prompt' }
      }
    }, 'EVAL.INVALID_SUMMARY', 'must reference a skill'],
    ['framework mismatch', manifest, {
      ...summary,
      items: {
        sample: {
          ...summary.items.sample,
          framework: { name: 'another-evaluator', version: '1' }
        }
      }
    }, 'EVAL.INVALID_SUMMARY', 'does not match']
  ])('rejects a summary with %s', (_reason, targetManifest, targetSummary, code, message) => {
    expect(() => attachEvalSummary(targetManifest, targetSummary)).toThrow(expect.objectContaining({
      code, message: expect.stringContaining(message)
    }));
  });
});
