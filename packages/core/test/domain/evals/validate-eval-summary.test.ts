import {
  describe,
  expect,
  it,
} from 'vitest';
import type {
  EvalSummary,
} from '../../../src/domain/evals/types';
import {
  validateEvalSummary,
} from '../../../src/domain/evals/validate-eval-summary';

const summary: EvalSummary = {
  schemaVersion: 1,
  items: {
    sample: {
      kind: 'skill',
      framework: { name: 'custom-evaluator', version: '2.1', url: 'https://example.com/evaluator' },
      suite: {
        evalCount: 2,
        sha256: 'a'.repeat(64),
        path: 'metadata/evals/sample/cases.yaml',
        sourcePath: 'evals/sample/cases.yaml'
      },
      latest: {
        iteration: 1,
        date: '2026-12-16T00:00:00Z',
        evalsRun: 2,
        harness: 'test-harness',
        models: ['model-a'],
        passRate: { withSkill: 0.5, withoutSkill: null, previous: null },
        blindComparison: null,
        usage: { totalTokens: null, durationSeconds: null },
        reportUrl: null
      },
      history: []
    }
  }
};

describe('validateEvalSummary', () => {
  it('accepts a custom framework, HTTPS URL, and separate suite paths', () => {
    expect(validateEvalSummary(summary)).toEqual(summary);
  });

  it('rejects a framework URL that is not HTTPS', () => {
    const invalid = structuredClone(summary);
    invalid.items.sample.framework.url = 'http://example.com/evaluator';

    expect(() => validateEvalSummary(invalid)).toThrow('framework.url must be an HTTPS URL');
  });

  it('rejects an empty framework name', () => {
    const invalid = structuredClone(summary);
    invalid.items.sample.framework.name = ' ';

    expect(() => validateEvalSummary(invalid)).toThrow('framework.name must be a non-empty string');
  });

  it('rejects an unsafe source path', () => {
    const invalid = structuredClone(summary);
    invalid.items.sample.suite.sourcePath = '../outside/cases.yaml';

    expect(() => validateEvalSummary(invalid)).toThrow('suite.sourcePath must be a safe repo-relative path');
  });

  it('rejects fields outside the published summary contract', () => {
    const invalid = structuredClone(summary) as EvalSummary & { unexpected?: boolean };
    invalid.unexpected = true;

    expect(() => validateEvalSummary(invalid)).toThrow('unexpected property "unexpected"');
  });

  it('rejects non-finite pass rates', () => {
    const invalid = structuredClone(summary);
    invalid.items.sample.latest.passRate.withSkill = Number.NaN;

    expect(() => validateEvalSummary(invalid)).toThrow('passRate.withSkill must be a number in [0,1]');
  });
});
