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
        passRate: { withItem: 0.5, baseline: null, previous: null },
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

  it.each([
    ['https:example.com', false],
    ['https://example.com:bad', false],
    ['https://example.com/a b', false],
    ['https://user@example.com', false],
    ['https://example.com\n', false],
    ['HTTPS://example.com:443/path?q=1#fragment', true],
    ['https://[::1]:8443/', true]
  ])('validates framework URL %s', (url, valid) => {
    const value = structuredClone(summary);
    value.items.sample.framework.url = url;
    if (valid) {
      expect(validateEvalSummary(value)).toEqual(value);
    } else {
      expect(() => validateEvalSummary(value)).toThrow('framework.url must be an HTTPS URL');
    }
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

  it('accepts additive fields at every summary level', () => {
    const extended = structuredClone(summary);
    Object.assign(extended, { future: true });
    Object.assign(extended.items.sample, { future: true });
    Object.assign(extended.items.sample.latest.passRate, { future: true });

    expect(validateEvalSummary(extended)).toEqual(extended);
  });

  it('rejects non-finite pass rates', () => {
    const invalid = structuredClone(summary);
    invalid.items.sample.latest.passRate.withItem = Number.NaN;

    expect(() => validateEvalSummary(invalid)).toThrow('passRate.withItem must be a number in [0,1]');
  });

  it('bounds diagnostics for large invalid item ids and histories', () => {
    const item = structuredClone(summary.items.sample);
    item.history = Array.from({ length: 1000 }).fill(null);
    try {
      validateEvalSummary({ schemaVersion: 1, items: { ['x'.repeat(10_000)]: item } });
      expect.fail('expected invalid summary');
    } catch (error) {
      expect((error as Error).message.length).toBeLessThan(5000);
    }
  });

  it('bounds diagnostics when many items are not objects', () => {
    const items = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`item-${i}`, null]));
    try {
      validateEvalSummary({ schemaVersion: 1, items });
      expect.fail('expected invalid summary');
    } catch (error) {
      expect((error as Error).message.length).toBeLessThan(1500);
    }
  });
});
