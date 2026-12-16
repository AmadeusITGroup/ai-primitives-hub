import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  summarizeSkillEval,
} from '../../../src/domain/evals/summarize-skill-eval';

describe('summarizeSkillEval', () => {
  it('maps latest benchmark, history, and usage into a validated summary item', () => {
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
    expect(item.latest.passRate.withSkill).toBe(0.75);
    expect(item.latest.evalsRun).toBe(2);
    expect(item.latest.usage).toEqual({ totalTokens: 200, durationSeconds: 1.5 });
    expect(item.history[0].skillVersion).toBe('1.0.0');
  });
});
