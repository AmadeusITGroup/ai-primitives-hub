import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  summarizeSkillEval,
} from '../../../src/domain/evals/summarize-skill-eval';

describe('summarizeSkillEval', () => {
  it('does not round an invalid input rate into the valid range', () => {
    expect(() => summarizeSkillEval({
      kind: 'skill',
      framework: { name: 'skill-eval', version: '1' },
      harness: 'test',
      suite: { evalCount: 1, sha256: 'hash' },
      reportUrl: null,
      iterations: [{
        iteration: 1,
        benchmark: {
          metadata: { timestamp: '2026-01-01', evals_run: ['one'] },
          runs: [{ configuration: 'current_skill' }],
          run_summary: { current_skill: { pass_rate: { mean: 1.000_01 } } }
        }
      }]
    })).toThrow(expect.objectContaining({ code: 'EVAL.INVALID_WORKSPACE' }));
  });
  it.each([
    [{}, undefined],
    [[{ configuration: 'current_skill' }], { total_api_duration_ms: '12' }],
    [[{ configuration: 'current_skill' }], { total_api_duration_ms: null }],
    [[{ configuration: 'current_skill' }], { total_tokens: Infinity }]
  ])('rejects malformed runs or usage as workspace errors', (runs, session) => {
    expect(() => summarizeSkillEval({
      kind: 'skill',
      framework: { name: 'skill-eval', version: '1' },
      harness: 'test',
      suite: { evalCount: 1, sha256: 'hash' },
      reportUrl: null,
      iterations: [{
        iteration: 1,
        benchmark: {
          metadata: { timestamp: '2026-01-01', evals_run: ['one'] },
          runs,
          run_summary: { current_skill: { pass_rate: { mean: 0.5 } } }
        },
        usage: { session }
      }]
    })).toThrow(expect.objectContaining({ code: 'EVAL.INVALID_WORKSPACE' }));
  });
  it('maps latest benchmark, history, and usage into a summary item', () => {
    const item = summarizeSkillEval({
      kind: 'skill',
      framework: { name: 'skill-eval', version: '1.4.0' },
      harness: 'test-harness',
      suite: { evalCount: 2, sha256: 'a'.repeat(64) },
      reportUrl: null,
      iterations: [{
        iteration: 1,
        benchmark: {
          metadata: { timestamp: '2026-12-16T00:00:00Z', skill_version: '1.0.0', evals_run: ['one', 'two'] },
          runs: [{ configuration: 'current_skill' }],
          run_summary: { current_skill: { pass_rate: { mean: 0.75 } }, models: ['model-a'] },
          comparisons: {}
        },
        usage: { session: { total_tokens: 200, total_api_duration_ms: 1500 } }
      }]
    });

    expect(item.suite.evalCount).toBe(2);
    expect(item.latest.passRate.withItem).toBe(0.75);
    expect(item.latest.evalsRun).toBe(2);
    expect(item.latest.usage).toEqual({ totalTokens: 200, durationSeconds: 1.5 });
    expect(item.history[0].itemVersion).toBe('1.0.0');
  });

  it('uses the referenced baseline iteration and neutral comparison names', () => {
    const item = summarizeSkillEval({
      kind: 'skill',
      framework: { name: 'skill-eval', version: '1' },
      harness: 'test',
      suite: { evalCount: 1, sha256: 'hash' },
      reportUrl: null,
      iterations: [{
        iteration: 1,
        benchmark: {
          metadata: { timestamp: '2026-01-01', evals_run: ['one'] },
          runs: [{ configuration: 'current_skill' }, { configuration: 'without_skill' }],
          run_summary: { current_skill: { pass_rate: { mean: 0.6 } }, without_skill: { pass_rate: { mean: 0.3 } } }
        }
      }, {
        iteration: 2,
        config: { baseline_iteration: 1 },
        benchmark: {
          metadata: { timestamp: '2026-01-02', evals_run: ['one'] },
          runs: [{ configuration: 'current_skill' }],
          run_summary: { current_skill: { pass_rate: { mean: 0.8 } } },
          comparisons: { current_skill_wins: 3, without_skill_wins: 1, ties: 0 }
        }
      }]
    });

    expect(item.latest.passRate).toEqual({ withItem: 0.8, baseline: 0.3, previous: null });
    expect(item.latest.blindComparison).toEqual({ mode: 'baseline', itemWins: 3, baselineWins: 1, ties: 0 });
    expect(item.history[1].passRateBaseline).toBe(0.3);
  });

  it('uses previous runs, regression comparison, usage models and iteration filtering', () => {
    const makeIteration = (iteration: number) => ({
      iteration,
      benchmark: {
        metadata: { timestamp: '2026-01-01', evals_run: ['one'] },
        runs: [{ configuration: 'current_skill' }, { configuration: 'previous_skill' }],
        run_summary: { current_skill: { pass_rate: { mean: 0.8 } }, previous_skill: { pass_rate: { mean: 0.4 } } },
        comparisons: { current_wins: 2, previous_wins: 1, regression_ties: 3 }
      },
      usage: { session: { models: ['fallback'] } }
    });
    const result = summarizeSkillEval({
      kind: 'skill', framework: { name: 'skill-eval', version: '1' }, harness: 'test',
      suite: { evalCount: 1, sha256: 'hash' }, reportUrl: null,
      iterations: [makeIteration(1), makeIteration(2)], upToIteration: 1
    });
    expect(result.history).toHaveLength(1);
    expect(result.latest).toMatchObject({
      iteration: 1, models: ['fallback'], passRate: { withItem: 0.8, baseline: null, previous: 0.4 },
      blindComparison: { mode: 'regression', itemWins: 2, baselineWins: 1, ties: 3 }
    });
  });

  it.each([
    [[], 'No iterations found'],
    [[{ iteration: 1, benchmark: null }], 'benchmark must be an object'],
    [[{ iteration: 1, benchmark: { runs: [] } }], 'metadata timestamp and evals_run are required'],
    [[{ iteration: 1, benchmark: { metadata: { timestamp: '2026-01-01', evals_run: [] }, runs: [] } }], 'missing current skill pass rate'],
    [[{ iteration: 1, benchmark: { metadata: { timestamp: '2026-01-01', evals_run: [] }, runs: [], run_summary: { current_skill: { pass_rate: { mean: 1 } } } } }], 'no current_skill runs']
  ])('rejects invalid workspace iterations with %s', (iterations, message) => {
    expect(() => summarizeSkillEval({
      kind: 'skill', framework: { name: 'skill-eval', version: '1' }, harness: 'test',
      suite: { evalCount: 1, sha256: 'hash' }, reportUrl: null, iterations
    })).toThrow(expect.objectContaining({ code: 'EVAL.INVALID_WORKSPACE', message: expect.stringContaining(message) }));
  });
});
