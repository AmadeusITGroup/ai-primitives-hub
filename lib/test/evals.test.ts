import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  afterEach,
  beforeEach,
  describe,
  it,
} from 'mocha';
import {
  prepareReleaseEvalInputs,
} from '../src/evals';

describe('release eval inputs', () => {
  let repoRoot: string;
  let inputsFile: string;

  const cases = JSON.stringify({
    evals: [
      { id: 'quality-1', expectations: ['answer'] },
      { id: 'quality-2', expectations: ['answer'] },
      { id: 'trigger-only', should_trigger: true }
    ]
  });
  const casesHash = crypto.createHash('sha256').update(cases).digest('hex');
  const report = `<html>${'x'.repeat(1024)}</html>`;

  const write = (file: string, content: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };

  const baseOptions = () => ({
    inputsFile,
    collectionId: 'example',
    caseFiles: new Map([['skill-a', Buffer.from(cases)]]),
    items: [{
      id: 'skill-a',
      kind: 'skill',
      evals: {
        path: 'metadata/evals/skill-a/cases.json',
        sourcePath: 'evals/cases.json',
        framework: 'promptfoo'
      }
    }]
  });

  beforeEach(() => {
    repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-evals-test-'));
    inputsFile = path.join(repoRoot, 'ci', 'eval-inputs.json');
    write(path.join(repoRoot, 'evals', 'cases.json'), cases);
  });

  afterEach(() => {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  });

  it('accepts a framework-neutral summary and creates a report release URL', async () => {
    const item = {
      kind: 'skill',
      framework: { name: 'promptfoo', version: '1.0.0', url: 'https://promptfoo.dev' },
      suite: { evalCount: 2, sha256: casesHash },
      latest: {
        iteration: 1,
        date: '2026-12-01T00:00:00Z',
        evalsRun: 2,
        harness: 'test',
        models: ['model-a'],
        passRate: { withSkill: 0.8, withoutSkill: null, previous: null },
        blindComparison: null,
        usage: { totalTokens: null, durationSeconds: null },
        reportUrl: 'https://stale.example/report'
      },
      history: []
    };
    write(path.join(repoRoot, 'ci', 'summaries', 'skill.json'), JSON.stringify(item));
    write(path.join(repoRoot, 'ci', 'reports', 'skill.html'), report);
    write(inputsFile, JSON.stringify({
      schemaVersion: 1,
      collections: { example: { 'skill-a': { summary: 'summaries/skill.json', report: 'reports/skill.html' } } }
    }));

    const result = await prepareReleaseEvalInputs({
      ...baseOptions(),
      repositoryUrl: 'https://github.com/example/example.git',
      releaseTag: 'release/v1'
    });

    assert.deepStrictEqual(result.summary?.items['skill-a']?.framework, item.framework);
    assert.deepStrictEqual(result.summary?.items['skill-a']?.suite, {
      evalCount: 2,
      sha256: casesHash,
      path: 'metadata/evals/skill-a/cases.json',
      sourcePath: 'evals/cases.json'
    });
    assert.strictEqual(
      result.summary?.items['skill-a']?.latest.reportUrl,
      'https://github.com/example/example/releases/download/release%2Fv1/example.skill-a.eval-report.html'
    );
    assert.strictEqual(result.reportAssets[0]?.fileName, 'example.skill-a.eval-report.html');
    assert.deepStrictEqual(result.reportAssets[0]?.bytes, Buffer.from(report));
    assert.deepStrictEqual(result.warnings, []);
  });

  it('converts skill-eval workspaces and counts only quality cases', async () => {
    write(path.join(repoRoot, 'ci', 'workspace', 'iteration-1', 'benchmark.json'), JSON.stringify({
      metadata: { timestamp: '2026-12-01T00:00:00Z', evals_run: ['quality-1', 'quality-2'] },
      runs: [{ configuration: 'current_skill' }],
      run_summary: { current_skill: { pass_rate: { mean: 0.75 } }, models: ['model-a'] },
      comparisons: {}
    }));
    write(inputsFile, JSON.stringify({
      schemaVersion: 1,
      collections: {
        example: {
          'skill-a': {
            format: 'skill-eval',
            workspace: 'workspace',
            harness: 'test-harness',
            frameworkVersion: '1.4.0'
          }
        }
      }
    }));

    const result = await prepareReleaseEvalInputs({
      ...baseOptions(),
      items: [{
        id: 'skill-a',
        kind: 'skill',
        evals: { sourcePath: 'evals/cases.json', framework: 'skill-eval' }
      }]
    });
    assert.strictEqual(result.summary?.items['skill-a']?.suite.evalCount, 2);
    assert.deepStrictEqual(result.summary?.items['skill-a']?.framework, {
      name: 'skill-eval',
      version: '1.4.0',
      url: 'https://github.com/AmadeusITGroup/community-collections'
    });
    assert.strictEqual(result.summary?.items['skill-a']?.suite.path, undefined);
  });

  it('summarizes using the cases bytes pinned in the release plan', async () => {
    const pinnedCases = JSON.stringify({ evals: [{ id: 'pinned', expectations: ['answer'] }] });
    const workingCases = JSON.stringify({
      evals: [
        { id: 'working-1', expectations: ['answer'] },
        { id: 'working-2', expectations: ['answer'] }
      ]
    });
    write(path.join(repoRoot, 'evals', 'cases.json'), workingCases);
    write(path.join(repoRoot, 'ci', 'workspace', 'iteration-1', 'benchmark.json'), JSON.stringify({
      metadata: { timestamp: '2026-12-01T00:00:00Z', evals_run: ['pinned'] },
      runs: [{ configuration: 'current_skill' }],
      run_summary: { current_skill: { pass_rate: { mean: 1 } }, models: ['model-a'] },
      comparisons: {}
    }));
    write(inputsFile, JSON.stringify({
      schemaVersion: 1,
      collections: {
        example: {
          'skill-a': {
            format: 'skill-eval',
            workspace: 'workspace',
            harness: 'test-harness',
            frameworkVersion: '1.4.0'
          }
        }
      }
    }));
    const options = {
      ...baseOptions(),
      caseFiles: new Map([['skill-a', Buffer.from(pinnedCases)]]),
      items: [{
        id: 'skill-a',
        kind: 'skill',
        evals: { sourcePath: 'evals/cases.json', framework: 'skill-eval' }
      }]
    };

    const result = await prepareReleaseEvalInputs(options);

    assert.strictEqual(result.summary?.items['skill-a']?.suite.evalCount, 1);
    assert.strictEqual(
      result.summary?.items['skill-a']?.suite.sha256,
      crypto.createHash('sha256').update(pinnedCases).digest('hex')
    );
    assert.deepStrictEqual(result.warnings, []);
  });

  it('removes a stale bundle path from legacy summary input', async () => {
    const item = {
      kind: 'skill',
      framework: { name: 'promptfoo', version: '1.0.0' },
      suite: { evalCount: 1, sha256: casesHash, path: 'old/metadata/evals/cases.json' },
      latest: {
        iteration: 1,
        date: '2026-12-01T00:00:00Z',
        evalsRun: 1,
        harness: 'test',
        models: [],
        passRate: { withSkill: 1, withoutSkill: null, previous: null },
        blindComparison: null,
        usage: { totalTokens: null, durationSeconds: null },
        reportUrl: null
      },
      history: []
    };
    write(path.join(repoRoot, 'ci', 'summary.json'), JSON.stringify(item));
    write(inputsFile, JSON.stringify({
      schemaVersion: 1,
      collections: { example: { 'skill-a': { summary: 'summary.json' } } }
    }));

    const result = await prepareReleaseEvalInputs({
      ...baseOptions(),
      items: [{
        id: 'skill-a',
        kind: 'skill',
        evals: { sourcePath: 'evals/cases.json', framework: 'promptfoo' }
      }]
    });

    assert.strictEqual(result.summary?.items['skill-a']?.suite.path, undefined);
  });

  it('rejects inputs paths escaping the inputs directory and framework mismatches', async () => {
    write(inputsFile, JSON.stringify({
      schemaVersion: 1,
      collections: { example: { 'skill-a': { summary: '../../outside.json' } } }
    }));
    await assert.rejects(prepareReleaseEvalInputs(baseOptions()), /escapes/i);

    write(path.join(repoRoot, 'ci', 'summary.json'), JSON.stringify({
      kind: 'skill',
      framework: { name: 'other', version: '1.0.0' },
      suite: { evalCount: 1, sha256: casesHash },
      latest: {
        iteration: 1,
        date: '2026-12-01T00:00:00Z',
        evalsRun: 1,
        harness: 'test',
        models: [],
        passRate: { withSkill: 1, withoutSkill: null, previous: null },
        blindComparison: null,
        usage: { totalTokens: null, durationSeconds: null },
        reportUrl: null
      },
      history: []
    }));
    write(inputsFile, JSON.stringify({
      schemaVersion: 1,
      collections: { example: { 'skill-a': { summary: 'summary.json' } } }
    }));
    await assert.rejects(prepareReleaseEvalInputs(baseOptions()), /framework/i);

    write(path.join(repoRoot, 'ci', 'summary.json'), JSON.stringify({
      kind: 'skill',
      framework: { name: 'promptfoo', version: '' },
      suite: { evalCount: 1, sha256: casesHash },
      latest: {
        iteration: 1,
        date: '2026-12-01T00:00:00Z',
        evalsRun: 1,
        harness: 'test',
        models: [],
        passRate: { withSkill: 1, withoutSkill: null, previous: null },
        blindComparison: null,
        usage: { totalTokens: null, durationSeconds: null },
        reportUrl: null
      },
      history: []
    }));
    write(inputsFile, JSON.stringify({
      schemaVersion: 1,
      collections: { example: { 'skill-a': { summary: 'summary.json' } } }
    }));
    await assert.rejects(prepareReleaseEvalInputs(baseOptions()), /framework\.version/i);
  });

  it('clears stale report URLs and warns when the optional report is missing or too small', async () => {
    const item = {
      kind: 'skill',
      framework: { name: 'promptfoo', version: '1.0.0' },
      suite: { evalCount: 1, sha256: casesHash },
      latest: {
        iteration: 1,
        date: '2026-12-01T00:00:00Z',
        evalsRun: 1,
        harness: 'test',
        models: [],
        passRate: { withSkill: 1, withoutSkill: null, previous: null },
        blindComparison: null,
        usage: { totalTokens: null, durationSeconds: null },
        reportUrl: 'https://stale.example/report'
      },
      history: []
    };
    write(path.join(repoRoot, 'ci', 'summary.json'), JSON.stringify(item));
    write(path.join(repoRoot, 'ci', 'reports', 'small.html'), '<html>small</html>');
    write(inputsFile, JSON.stringify({
      schemaVersion: 1,
      collections: {
        example: { 'skill-a': { summary: 'summary.json', report: 'reports/missing.html' } }
      }
    }));
    const missing = await prepareReleaseEvalInputs(baseOptions());
    assert.strictEqual(missing.summary?.items['skill-a']?.latest.reportUrl, null);
    assert.strictEqual(missing.reportAssets.length, 0);
    assert.ok(missing.warnings[0]?.includes('missing'));

    write(inputsFile, JSON.stringify({
      schemaVersion: 1,
      collections: {
        example: { 'skill-a': { summary: 'summary.json', report: 'reports/small.html' } }
      }
    }));
    const small = await prepareReleaseEvalInputs(baseOptions());
    assert.strictEqual(small.summary?.items['skill-a']?.latest.reportUrl, null);
    assert.strictEqual(small.reportAssets.length, 0);
    assert.ok(small.warnings[0]?.includes('1 KB'));
  });

  it('clears the report URL and warns when the optional report path is not a file', async () => {
    const item = {
      kind: 'skill',
      framework: { name: 'promptfoo', version: '1.0.0' },
      suite: { evalCount: 1, sha256: casesHash },
      latest: {
        iteration: 1,
        date: '2026-12-01T00:00:00Z',
        evalsRun: 1,
        harness: 'test',
        models: [],
        passRate: { withSkill: 1, withoutSkill: null, previous: null },
        blindComparison: null,
        usage: { totalTokens: null, durationSeconds: null },
        reportUrl: 'https://stale.example/report'
      },
      history: []
    };
    write(path.join(repoRoot, 'ci', 'summary.json'), JSON.stringify(item));
    fs.mkdirSync(path.join(repoRoot, 'ci', 'reports', 'not-a-file'), { recursive: true });
    write(inputsFile, JSON.stringify({
      schemaVersion: 1,
      collections: {
        example: { 'skill-a': { summary: 'summary.json', report: 'reports/not-a-file' } }
      }
    }));

    const result = await prepareReleaseEvalInputs(baseOptions());

    assert.strictEqual(result.reportAssets.length, 0);
    assert.strictEqual(result.summary?.items['skill-a']?.latest.reportUrl, null);
    assert.ok(result.warnings[0]?.includes('report'));
  });

  if (process.platform !== 'win32') {
    it('rejects a report symlink that resolves outside the inputs directory', async () => {
      const item = {
        kind: 'skill',
        framework: { name: 'promptfoo', version: '1.0.0' },
        suite: { evalCount: 1, sha256: casesHash },
        latest: {
          iteration: 1,
          date: '2026-12-01T00:00:00Z',
          evalsRun: 1,
          harness: 'test',
          models: [],
          passRate: { withSkill: 1, withoutSkill: null, previous: null },
          blindComparison: null,
          usage: { totalTokens: null, durationSeconds: null },
          reportUrl: null
        },
        history: []
      };
      const outsideReport = path.join(repoRoot, 'outside-report.html');
      const reportPath = path.join(repoRoot, 'ci', 'reports', 'external.html');
      write(path.join(repoRoot, 'ci', 'summary.json'), JSON.stringify(item));
      write(outsideReport, report);
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      fs.symlinkSync(outsideReport, reportPath);
      write(inputsFile, JSON.stringify({
        schemaVersion: 1,
        collections: {
          example: { 'skill-a': { summary: 'summary.json', report: 'reports/external.html' } }
        }
      }));

      await assert.rejects(prepareReleaseEvalInputs(baseOptions()), /outside|escapes/i);
    });

    it('rejects a workspace benchmark symlink that resolves outside the inputs directory', async () => {
      const benchmarkPath = path.join(repoRoot, 'ci', 'workspace', 'iteration-1', 'benchmark.json');
      const outsideBenchmark = path.join(repoRoot, 'outside-benchmark.json');
      write(outsideBenchmark, JSON.stringify({
        metadata: { timestamp: '2026-12-01T00:00:00Z', evals_run: ['quality-1'] },
        runs: [{ configuration: 'current_skill' }],
        run_summary: { current_skill: { pass_rate: { mean: 1 } }, models: ['model-a'] },
        comparisons: {}
      }));
      fs.mkdirSync(path.dirname(benchmarkPath), { recursive: true });
      fs.symlinkSync(outsideBenchmark, benchmarkPath);
      write(inputsFile, JSON.stringify({
        schemaVersion: 1,
        collections: {
          example: {
            'skill-a': {
              format: 'skill-eval',
              workspace: 'workspace',
              harness: 'test-harness',
              frameworkVersion: '1.4.0'
            }
          }
        }
      }));

      await assert.rejects(prepareReleaseEvalInputs({
        ...baseOptions(),
        items: [{
          id: 'skill-a',
          kind: 'skill',
          evals: { sourcePath: 'evals/cases.json', framework: 'skill-eval' }
        }]
      }), /outside|escapes/i);
    });
  }
});
