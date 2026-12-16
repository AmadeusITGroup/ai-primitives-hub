import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  aggregateTrials,
} from '../../../src/domain/evals/aggregate-trials';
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
    passRate: { withSkill: rate, withoutSkill: null, previous: null },
    blindComparison: null,
    usage: { totalTokens: null, durationSeconds: null },
    reportUrl: null
  },
  history: [{
    iteration: 1,
    date: '2026-12-16T00:00:00Z',
    skillVersion: null,
    evalsRun: 1,
    passRateWithSkill: rate,
    passRateWithoutSkill: null,
    totalTokens: null
  }]
});

describe('aggregateTrials', () => {
  it('averages rates and records the range across repeated workspaces', () => {
    const result = aggregateTrials([trial(0.5), trial(1)]);

    expect(result.latest.passRate.withSkill).toBe(0.75);
    expect(result.latest.trials).toEqual({
      count: 2,
      passRateWithSkill: { min: 0.5, max: 1 },
      passRateWithoutSkill: null
    });
  });
});
