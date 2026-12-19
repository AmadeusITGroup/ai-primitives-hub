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

interface CodedError extends Error {
  cause?: unknown;
  code?: string;
}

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

  const corpus = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../packages/core/test/fixtures/evals/release-inputs.json'), 'utf8')) as {
    summary: { framework: { name: string; version: string } };
    urlCases: { name: string; url: string; accept: boolean }[];
    cases: { name: string; itemId: string; entry: unknown; report?: string; outcome: string; message: string; expectedSummary?: unknown }[];
  };
  ['constructor', '__proto__'].forEach((id) => {
    it(`ignores inherited collection entry ${id}`, async () => {
      write(inputsFile, JSON.stringify({ schemaVersion: 1, collections: {} }));
      assert.deepStrictEqual(await prepareReleaseEvalInputs({ ...baseOptions(), collectionId: id }),
        { reportAssets: [], warnings: [] });
    });
  });
  ['__proto__', 'constructor'].forEach((id) => {
    it(`preserves prototype-named item id ${id}`, async () => {
      write(inputsFile, JSON.stringify({
        schemaVersion: 1, collections: { constructor: { [id]: { summary: 'summary.json' } } }
      }));
      write(path.join(repoRoot, 'ci', 'summary.json'), JSON.stringify(corpus.summary));
      const options = baseOptions();
      const result = await prepareReleaseEvalInputs({
        ...options, collectionId: 'constructor',
        caseFiles: new Map([[id, Buffer.from(cases)]]),
        items: [{ ...options.items[0], id }]
      });
      assert.deepStrictEqual(Object.keys(result.summary!.items), [id]);
      assert.strictEqual(result.summary!.items[id].framework.name, 'promptfoo');
    });
  });
  corpus.urlCases.forEach(({ name, url, accept }) => {
    it(`shares framework URL fixture: ${name}`, async () => {
      write(inputsFile, JSON.stringify({ schemaVersion: 1, collections: { example: { 'skill-a': { summary: 'summary.json' } } } }));
      write(path.join(repoRoot, 'ci', 'summary.json'), JSON.stringify({ ...corpus.summary, framework: { ...corpus.summary.framework, url } }));
      if (accept) {
        assert.strictEqual((await prepareReleaseEvalInputs(baseOptions())).summary?.items['skill-a'].framework.url, url);
      } else {
        await assert.rejects(prepareReleaseEvalInputs(baseOptions()), /framework.url/);
      }
    });
  });
  corpus.cases.forEach((fixture) => {
    it(`shares release-input fixture: ${fixture.name}`, async () => {
      const readFile = fs.promises.readFile;
      const realpath = fs.promises.realpath;
      write(inputsFile, JSON.stringify({ schemaVersion: 1, collections: { example: { [fixture.itemId]: fixture.entry } } }));
      write(path.join(repoRoot, 'ci', 'summary.json'), JSON.stringify(corpus.summary));
      switch (fixture.report) {
        case 'small': {
          write(path.join(repoRoot, 'ci', 'report.html'), 'small');

          break;
        }
        case 'directory': {
          fs.mkdirSync(path.join(repoRoot, 'ci', 'report.html'));

          break;
        }
        case 'unreadable':
        case 'realpath-failure': {
          const reportPath = path.join(repoRoot, 'ci', 'report.html');
          write(reportPath, report);
          if (fixture.report === 'unreadable') {
            const realReportPath = fs.realpathSync(reportPath);
            fs.promises.readFile = ((file: string, ...args: unknown[]) => {
              if (file === realReportPath) {
                return Promise.reject(new Error('EACCES'));
              }
              return (readFile as (...params: unknown[]) => Promise<unknown>)(file, ...args);
            }) as typeof fs.promises.readFile;
          } else {
            fs.promises.realpath = ((file: string, ...args: unknown[]) => {
              if (file === reportPath) {
                return Promise.reject(new Error('EACCES'));
              }
              return (realpath as (...params: unknown[]) => Promise<unknown>)(file, ...args);
            }) as typeof fs.promises.realpath;
          }

          break;
        }
      // No default
      }
      try {
        if (fixture.outcome === 'reject') {
          await assert.rejects(prepareReleaseEvalInputs(baseOptions()), (error: Error) =>
            error.message.toLowerCase().includes(fixture.message.toLowerCase()));
        } else {
          const result = await prepareReleaseEvalInputs(baseOptions());
          assert.notStrictEqual(fixture.expectedSummary, undefined);
          assert.deepStrictEqual(result.summary, fixture.expectedSummary);
          assert.ok(result.warnings.join('\n').includes(fixture.message));
        }
      } finally {
        fs.promises.readFile = readFile;
        fs.promises.realpath = realpath;
      }
    });
  });

  it('reports ambiguous summary inputs as input errors', async () => {
    write(inputsFile, JSON.stringify({
      schemaVersion: 1,
      collections: { example: { 'skill-a': { summary: 'summary.json', workspace: 'workspace' } } }
    }));
    await assert.rejects(prepareReleaseEvalInputs(baseOptions()), /cannot combine summary and format inputs/);
  });

  it('identifies a missing benchmark file and its iteration directory', async () => {
    write(inputsFile, JSON.stringify({
      schemaVersion: 1,
      collections: { example: { 'skill-a': { format: 'skill-eval', workspace: 'workspace', harness: 'test', frameworkVersion: '1' } } }
    }));
    fs.mkdirSync(path.join(repoRoot, 'ci', 'workspace', 'iteration-1'), { recursive: true });
    const options = baseOptions();
    options.items[0].evals.framework = 'skill-eval';
    await assert.rejects(prepareReleaseEvalInputs(options), /iteration-1 has no benchmark\.json in/);
  });

  it('classifies a missing benchmark file as FS.NOT_FOUND', async () => {
    write(inputsFile, JSON.stringify({
      schemaVersion: 1,
      collections: { example: { 'skill-a': { format: 'skill-eval', workspace: 'workspace', harness: 'test', frameworkVersion: '1' } } }
    }));
    fs.mkdirSync(path.join(repoRoot, 'ci', 'workspace', 'iteration-1'), { recursive: true });
    const options = baseOptions();
    options.items[0].evals.framework = 'skill-eval';
    await assert.rejects(prepareReleaseEvalInputs(options), { code: 'FS.NOT_FOUND', message: /iteration-1 has no benchmark\.json/ });
  });

  it('classifies a missing summary file as FS.NOT_FOUND', async () => {
    write(inputsFile, JSON.stringify({
      schemaVersion: 1,
      collections: { example: { 'skill-a': { summary: 'summary.json' } } }
    }));
    await assert.rejects(prepareReleaseEvalInputs(baseOptions()), { code: 'FS.NOT_FOUND', message: /summary\.json/ });
  });

  it('classifies an unreadable inputs file as FS.READ_FAILED and keeps the cause', async () => {
    fs.mkdirSync(inputsFile, { recursive: true });
    await assert.rejects(prepareReleaseEvalInputs(baseOptions()), (error: CodedError) => {
      assert.equal(error.code, 'FS.READ_FAILED');
      assert.match(error.message, /Cannot read eval inputs/);
      assert.ok(error.cause instanceof Error);
      return true;
    });
  });

  it('keeps invalid JSON distinct from filesystem failures', async () => {
    write(inputsFile, '{');
    await assert.rejects(prepareReleaseEvalInputs(baseOptions()), (error: CodedError) => {
      assert.notEqual(error.code, 'FS.NOT_FOUND');
      assert.notEqual(error.code, 'FS.READ_FAILED');
      assert.match(error.message, /not valid JSON/);
      return true;
    });
  });

  it('accepts a framework-neutral summary and creates a report release URL', async () => {
    const item = {
      kind: 'skill',
      framework: { name: 'promptfoo', version: '1.0.0', url: 'https://promptfoo.dev', future: true },
      suite: { evalCount: 2, sha256: casesHash },
      latest: {
        iteration: 1,
        date: '2026-12-01T00:00:00Z',
        evalsRun: 2,
        harness: 'test',
        models: ['model-a'],
        passRate: { withItem: 0.8, baseline: null, previous: null, future: true },
        blindComparison: null,
        usage: { totalTokens: null, durationSeconds: null },
        reportUrl: 'https://stale.example/report'
      },
      history: [],
      future: true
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

    item.framework.url = 'HTTPS://promptfoo.dev:443/path?x=1#section';
    write(path.join(repoRoot, 'ci', 'summaries', 'skill.json'), JSON.stringify(item));
    const uppercase = await prepareReleaseEvalInputs(baseOptions());
    assert.strictEqual(uppercase.summary?.items['skill-a']?.framework.url, item.framework.url);

    for (const url of ['https:example.com', 'https://example.com:bad', 'https://example.com/a b', 'https://user@example.com']) {
      item.framework.url = url;
      write(path.join(repoRoot, 'ci', 'summaries', 'skill.json'), JSON.stringify(item));
      await assert.rejects(prepareReleaseEvalInputs(baseOptions()), /framework.url must be an HTTPS URL/);
    }

    item.framework.url = 'https://promptfoo.dev';
    item.kind = 'prompt';
    write(path.join(repoRoot, 'ci', 'summaries', 'skill.json'), JSON.stringify(item));
    await assert.rejects(prepareReleaseEvalInputs(baseOptions()), /does not match the declared eval framework/);
  });

  it('does not warn about unknown ids when collection discovery was not supplied', async () => {
    write(inputsFile, JSON.stringify({ schemaVersion: 1, collections: { example: {}, other: {} } }));
    const result = await prepareReleaseEvalInputs(baseOptions());
    assert.deepStrictEqual(result.warnings, []);
  });

  it('only warns about collection ids absent from known repository collections', async () => {
    write(inputsFile, JSON.stringify({ schemaVersion: 1, collections: { example: {}, other: {}, typo: {} } }));
    const result = await prepareReleaseEvalInputs({ ...baseOptions(), knownCollectionIds: ['example', 'other'] });
    assert.match(result.warnings.join(' '), /typo/);
    assert.doesNotMatch(result.warnings.join(' '), /other/);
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

  it('accepts a full summary document and warns for an unaddressable report', async () => {
    const item = {
      kind: 'skill', framework: { name: 'promptfoo', version: '1' },
      suite: { evalCount: 1, sha256: casesHash },
      latest: {
        iteration: 1, date: '2026-01-01', evalsRun: 1, harness: 'test', models: [],
        passRate: { withItem: 1, baseline: null, previous: null }, blindComparison: null,
        usage: { totalTokens: null, durationSeconds: null }, reportUrl: null
      },
      history: []
    };
    const summaryPath = path.join(repoRoot, 'ci', 'summary.json');
    write(summaryPath, JSON.stringify({ schemaVersion: 1, items: { 'skill-a': item } }));
    write(path.join(repoRoot, 'ci', 'report.html'), report);
    write(inputsFile, JSON.stringify({
      schemaVersion: 1, collections: { example: { 'skill-a': { summary: 'summary.json', report: 'report.html' } } }
    }));
    const result = await prepareReleaseEvalInputs(baseOptions());
    assert.strictEqual(result.summary?.items['skill-a'].kind, 'skill');
    assert.strictEqual(result.reportAssets.length, 1);
    assert.match(result.warnings.join(' '), /reportUrl/);
    write(summaryPath, JSON.stringify({ schemaVersion: 1, items: { other: item } }));
    await assert.rejects(prepareReleaseEvalInputs(baseOptions()), /skill-a/);
  });

  it('ignores noncanonical iteration directories and rounds rates', async () => {
    const benchmark = JSON.stringify({
      metadata: { timestamp: '2026-01-01', evals_run: ['one'] },
      runs: [{ configuration: 'current_skill' }],
      run_summary: { current_skill: { pass_rate: { mean: 0.123_456 } } }
    });

    write(path.join(repoRoot, 'ci/workspace/iteration-1/benchmark.json'), benchmark);
    write(path.join(repoRoot, 'ci/workspace/iteration-01/benchmark.json'), benchmark);
    write(inputsFile, JSON.stringify({
      schemaVersion: 1, collections: { example: {
        'skill-a': { format: 'skill-eval', workspace: 'workspace', harness: 'test', frameworkVersion: '1' }
      } }
    }));
    const result = await prepareReleaseEvalInputs({
      ...baseOptions(),
      items: [{ id: 'skill-a', kind: 'skill', evals: { sourcePath: 'evals/cases.json', framework: 'skill-eval' } }]
    });
    assert.strictEqual(result.summary?.items['skill-a'].history.length, 1);
    assert.strictEqual(result.summary?.items['skill-a'].latest.passRate.withItem, 0.1235);
  });
  it('rejects invalid usage durations on historical iterations', async () => {
    const benchmark = JSON.stringify({
      metadata: { timestamp: '2026-01-01', evals_run: ['one'] },
      runs: [{ configuration: 'current_skill' }],
      run_summary: { current_skill: { pass_rate: { mean: 0.5 } } }
    });
    for (const iteration of [1, 2]) {
      write(path.join(repoRoot, `ci/workspace/iteration-${iteration}/benchmark.json`), benchmark);
    }
    write(inputsFile, JSON.stringify({
      schemaVersion: 1, collections: { example: {
        'skill-a': { format: 'skill-eval', workspace: 'workspace', harness: 'test', frameworkVersion: '1' }
      } }
    }));
    for (const duration of ['12', null]) {
      write(path.join(repoRoot, 'ci/workspace/iteration-1/usage_summary.json'),
        JSON.stringify({ session: { total_api_duration_ms: duration } }));
      await assert.rejects(prepareReleaseEvalInputs({
        ...baseOptions(),
        items: [{ id: 'skill-a', kind: 'skill', evals: { sourcePath: 'evals/cases.json', framework: 'skill-eval' } }]
      }), /Iteration 1: usage values must be finite numbers/);
    }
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
        passRate: { withItem: 1, baseline: null, previous: null },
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
        passRate: { withItem: 1, baseline: null, previous: null },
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
        passRate: { withItem: 1, baseline: null, previous: null },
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
        passRate: { withItem: 1, baseline: null, previous: null },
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
        passRate: { withItem: 1, baseline: null, previous: null },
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
          passRate: { withItem: 1, baseline: null, previous: null },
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
