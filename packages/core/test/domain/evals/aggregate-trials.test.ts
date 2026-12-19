import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  aggregateTrials,
} from '../../../src/domain/evals/aggregate-trials';
import {
  summarizeSkillEval,
} from '../../../src/domain/evals/summarize-skill-eval';
import type {
  EvalItemSummary,
} from '../../../src/domain/evals/types';

const trial = (rate: number): EvalItemSummary => ({
  kind: 'skill',
  framework: { name: 'skill-eval', version: '1.0.0' },
  suite: { evalCount: 1, sha256: 'a'.repeat(64) },
  latest: {
    iteration: 1,
    date: '2026-12-16T00:00:00Z',
    evalsRun: 1,
    harness: 'test-harness',
    models: ['model-a'],
    passRate: { withItem: rate, baseline: null, previous: null },
    blindComparison: null,
    usage: { totalTokens: null, durationSeconds: null },
    reportUrl: null
  },
  history: [{
    iteration: 1,
    date: '2026-12-16T00:00:00Z',
    itemVersion: null,
    evalsRun: 1,
    passRateWithItem: rate,
    passRateBaseline: null,
    totalTokens: null
  }]
});

describe('aggregateTrials', () => {
  it('aggregates full-precision trial rates before rounding the final fields', () => {
    const trials = [0.100_049, 0.100_049, 0.100_149].map((rate) => summarizeSkillEval({
      kind: 'skill',
      framework: { name: 'skill-eval', version: '1' },
      suite: { evalCount: 1, sha256: 'hash' },
      harness: 'test',
      reportUrl: null,
      iterations: [{
        iteration: 1,
        benchmark: {
          metadata: { timestamp: '2026-01-01', evals_run: ['one'] },
          runs: [{ configuration: 'current_skill' }, { configuration: 'without_skill' }],
          run_summary: { current_skill: { pass_rate: { mean: rate } }, without_skill: { pass_rate: { mean: rate } } }
        }
      }]
    }));
    const result = aggregateTrials(trials);
    expect(result.latest.passRate).toEqual({ withItem: 0.1001, baseline: 0.1001, previous: null });
    expect(result.history[0].passRateWithItem).toBe(0.1001);
    expect(result.history[0].passRateBaseline).toBe(0.1001);
    expect(result.latest.trials?.passRateWithItem).toEqual({ min: 0.1, max: 0.1001 });
  });

  it('rounds single-trial rates when producing the final summary', () => {
    const result = aggregateTrials([trial(0.123_456)]);
    expect(result.latest.passRate.withItem).toBe(0.1235);
    expect(result.history[0].passRateWithItem).toBe(0.1235);
  });
  it('rounds means and compares timestamps by instant', () => {
    const a = trial(0.1);
    const b = trial(0.2);
    const c = trial(0.2);
    a.latest.date = a.history[0].date = '2026-01-01T10:00:00+02:00';
    b.latest.date = b.history[0].date = '2026-01-01T09:00:00Z';
    c.latest.date = c.history[0].date = '2026-01-01T08:30:00Z';
    const result = aggregateTrials([a, b, c]);
    expect(result.latest.passRate.withItem).toBe(0.1667);
    expect(result.history[0].passRateWithItem).toBe(0.1667);
    expect(result.latest.date).toBe('2026-01-01T09:00:00Z');
    expect(result.history[0].date).toBe('2026-01-01T09:00:00Z');
  });
  it('averages rates and records the range across repeated workspaces', () => {
    const result = aggregateTrials([trial(0.5), trial(1)]);

    expect(result.latest.passRate.withItem).toBe(0.75);
    expect(result.latest.trials).toEqual({
      count: 2,
      passRateWithItem: { min: 0.5, max: 1 },
      passRateBaseline: null
    });
  });

  it('rejects empty trials and incompatible metadata or history', () => {
    expect(() => aggregateTrials([])).toThrow(expect.objectContaining({
      code: 'EVAL.INVALID_WORKSPACE', message: 'No trials provided'
    }));
    const changed = trial(1);
    changed.suite.sha256 = 'different';
    expect(() => aggregateTrials([trial(0.5), changed])).toThrow(expect.objectContaining({
      code: 'EVAL.INVALID_WORKSPACE', message: 'Trial metadata does not match'
    }));
    const missing = trial(1);
    missing.history = [];
    expect(() => aggregateTrials([trial(0.5), missing])).toThrow(expect.objectContaining({
      code: 'EVAL.INVALID_WORKSPACE', message: expect.stringContaining('history entry for iteration 1')
    }));
  });

  it('rejects conflicting metadata retained as a single value', () => {
    const mutations: ((value: EvalItemSummary) => void)[] = [
      (value) => {
        value.kind = 'prompt';
      },
      (value) => {
        value.framework.version = '2';
      },
      (value) => {
        value.suite.evalCount = 2;
      },
      (value) => {
        value.latest.harness = 'other';
      },
      (value) => {
        value.latest.reportUrl = 'https://example.com';
      },
      (value) => {
        value.history[0].itemVersion = '2';
      },
      (value) => {
        value.history[0].evalsRun = 2;
      }
    ];
    for (const mutate of mutations) {
      const changed = trial(1);
      mutate(changed);
      expect(() => aggregateTrials([trial(0.5), changed])).toThrow(/metadata.*match/i);
    }
  });

  it('sums blind comparisons and preserves null for partially missing baseline rates', () => {
    const a = trial(0.5);
    const b = trial(1);
    a.latest.passRate.baseline = 0.3;
    a.history[0].passRateBaseline = 0.3;
    a.latest.blindComparison = { mode: 'baseline', itemWins: 2, baselineWins: 1, ties: 3 };
    b.latest.blindComparison = { mode: 'baseline', itemWins: 4, baselineWins: 2, ties: 1 };
    const result = aggregateTrials([a, b]);
    expect(result.latest.passRate.baseline).toBeNull();
    expect(result.history[0].passRateBaseline).toBeNull();
    expect(result.latest.trials?.passRateBaseline).toBeNull();
    expect(result.latest.blindComparison).toEqual({ mode: 'baseline', itemWins: 6, baselineWins: 3, ties: 4 });
  });
});
