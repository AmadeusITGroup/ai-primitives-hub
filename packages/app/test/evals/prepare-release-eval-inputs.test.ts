import {
  createHash,
} from 'node:crypto';
import {
  readFileSync,
} from 'node:fs';
import * as path from 'node:path';
import type {
  EvalItemSummary,
} from '@ai-primitives-hub/core';
import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  prepareReleaseEvalInputs,
} from '../../src/evals/prepare-release-eval-inputs';
import {
  InMemoryFileSystem,
} from '../helpers/in-memory-filesystem';

const abs = (posix: string): string => path.resolve(posix);
const INPUTS_FILE = abs('/repo/ci/eval-inputs.json');
const CASES_FILE = 'evals/cases.json';
const CASES_ABSOLUTE_FILE = abs('/repo/evals/cases.json');
const CASES = JSON.stringify({ evals: [{ id: 'case-1', expectations: ['answer'] }] });
const CASES_HASH = createHash('sha256').update(CASES).digest('hex');
const REPORT = `<html>${'x'.repeat(1024)}</html>`;

const summaryItem = (sha256 = 'a'.repeat(64), reportUrl: string | null = 'https://old.example/report'): EvalItemSummary => ({
  kind: 'skill',
  framework: { name: 'promptfoo', version: '1.0.0' },
  suite: { evalCount: 1, sha256 },
  latest: {
    iteration: 1,
    date: '2026-12-01T00:00:00Z',
    evalsRun: 1,
    harness: 'test',
    models: ['model-a'],
    passRate: { withItem: 1, baseline: null, previous: null },
    blindComparison: null,
    usage: { totalTokens: null, durationSeconds: null },
    reportUrl
  },
  history: [{
    iteration: 1,
    date: '2026-12-01T00:00:00Z',
    itemVersion: null,
    evalsRun: 1,
    passRateWithItem: 1,
    passRateBaseline: null,
    totalTokens: null
  }]
});

const createOptions = (fs: InMemoryFileSystem) => ({
  fs,
  inputsFile: INPUTS_FILE,
  collectionId: 'example',
  caseFiles: new Map([['skill-a', new TextEncoder().encode(CASES)]]),
  items: [{
    id: 'skill-a',
    kind: 'skill',
    evals: {
      path: 'metadata/evals/skill-a/cases.json',
      sourcePath: CASES_FILE,
      framework: 'promptfoo'
    }
  }]
});

const seedInput = (fs: InMemoryFileSystem, input: unknown): void => {
  fs.seed(INPUTS_FILE, JSON.stringify(input));
};

describe('prepareReleaseEvalInputs', () => {
  it.each(['constructor', '__proto__'])('ignores inherited collection entry %s', async (collectionId) => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, { schemaVersion: 1, collections: {} });
    expect(await prepareReleaseEvalInputs({ ...createOptions(fs), collectionId }))
      .toEqual({ reportAssets: [], warnings: [] });
  });
  it.each(['__proto__', 'constructor'])('preserves prototype-named item id %s', async (itemId) => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, { schemaVersion: 1, collections: { constructor: { [itemId]: { summary: 'summary.json' } } } });
    fs.seed(abs('/repo/ci/summary.json'), JSON.stringify(summaryItem(CASES_HASH)));
    const options = createOptions(fs);
    const result = await prepareReleaseEvalInputs({
      ...options, collectionId: 'constructor',
      caseFiles: new Map([[itemId, new TextEncoder().encode(CASES)]]),
      items: [{ ...options.items[0], id: itemId }]
    });
    expect(Object.keys(result.summary!.items)).toEqual([itemId]);
    expect(result.summary!.items[itemId].framework.name).toBe('promptfoo');
  });

  it('reports a missing summary during realpath as FS.NOT_FOUND', async () => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, { schemaVersion: 1, collections: { example: { 'skill-a': { summary: 'missing.json' } } } });
    const summary = abs('/repo/ci/missing.json');
    const realpath = fs.realpath.bind(fs);
    fs.realpath = (file) => file === summary
      ? Promise.reject(Object.assign(new Error('no such file'), { code: 'ENOENT' }))
      : realpath(file);
    await expect(prepareReleaseEvalInputs(createOptions(fs))).rejects.toMatchObject({
      code: 'FS.NOT_FOUND', message: expect.stringContaining(summary)
    });
  });

  it.each([
    ['ENOENT', 'FS.NOT_FOUND'],
    ['EACCES', 'FS.READ_FAILED']
  ])('reports %s while reading eval inputs as %s', async (failure, code) => {
    const fs = new InMemoryFileSystem();
    fs.readFile = () => Promise.reject(Object.assign(new Error('read failed'), { code: failure }));
    await expect(prepareReleaseEvalInputs(createOptions(fs))).rejects.toMatchObject({
      code, message: expect.stringContaining(INPUTS_FILE)
    });
  });

  it('keeps invalid eval inputs JSON as an input validation error', async () => {
    const fs = new InMemoryFileSystem();
    fs.seed(INPUTS_FILE, '{');
    await expect(prepareReleaseEvalInputs(createOptions(fs))).rejects.toMatchObject({
      code: 'EVAL.INVALID_INPUTS', message: expect.stringContaining('not valid JSON')
    });
  });

  it.each([
    ['ENOENT', 'FS.NOT_FOUND'],
    ['EACCES', 'FS.READ_FAILED']
  ])('reports %s while reading summary JSON as %s', async (failure, code) => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, { schemaVersion: 1, collections: { example: { 'skill-a': { summary: 'summary.json' } } } });
    const summary = abs('/repo/ci/summary.json');
    fs.seed(summary, JSON.stringify(summaryItem(CASES_HASH)));
    // The summary is read through its canonical path, which uses forward slashes on Windows too.
    const canonicalSummary = await fs.realpath(summary);
    const readFile = fs.readFile.bind(fs);
    fs.readFile = (file) => file === canonicalSummary
      ? Promise.reject(Object.assign(new Error('read failed'), { code: failure }))
      : readFile(file);
    await expect(prepareReleaseEvalInputs(createOptions(fs))).rejects.toMatchObject({
      code, message: expect.stringContaining(canonicalSummary)
    });
  });
  const corpus = JSON.parse(readFileSync(path.resolve(__dirname, '../../../core/test/fixtures/evals/release-inputs.json'), 'utf8')) as {
    summary: EvalItemSummary;
    urlCases: { name: string; url: string; accept: boolean }[];
    cases: { name: string; itemId: string; entry: unknown; report?: string; outcome: string; message: string; expectedSummary?: unknown }[];
  };
  it.each(corpus.urlCases)('shares framework URL fixture: $name', async ({ url, accept }) => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, { schemaVersion: 1, collections: { example: { 'skill-a': { summary: 'summary.json' } } } });
    fs.seed(abs('/repo/ci/summary.json'), JSON.stringify({ ...corpus.summary, framework: { ...corpus.summary.framework, url } }));
    if (accept) {
      expect((await prepareReleaseEvalInputs(createOptions(fs))).summary?.items['skill-a'].framework.url).toBe(url);
    } else {
      await expect(prepareReleaseEvalInputs(createOptions(fs))).rejects.toThrow('framework.url');
    }
  });
  it.each(corpus.cases)('shares release-input fixture: $name', async (fixture) => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, { schemaVersion: 1, collections: { example: { [fixture.itemId]: fixture.entry } } });
    fs.seed(abs('/repo/ci/summary.json'), JSON.stringify(corpus.summary));
    switch (fixture.report) {
      case 'small': {
        fs.seed(abs('/repo/ci/report.html'), 'small');

        break;
      }
      case 'directory': {
        fs.seed(abs('/repo/ci/report.html/child'), 'child');

        break;
      }
      case 'unreadable':
      case 'realpath-failure': {
        fs.seed(abs('/repo/ci/report.html'), REPORT);
        if (fixture.report === 'unreadable') {
          const read = fs.readFileBytes.bind(fs);
          fs.readFileBytes = (file) => path.resolve(file) === abs('/repo/ci/report.html')
            ? Promise.reject(new Error('EACCES'))
            : read(file);
        } else {
          const realpath = fs.realpath.bind(fs);
          fs.realpath = (file) => path.resolve(file) === abs('/repo/ci/report.html')
            ? Promise.reject(new Error('EACCES'))
            : realpath(file);
        }

        break;
      }
    // No default
    }
    if (fixture.outcome === 'reject') {
      await expect(prepareReleaseEvalInputs(createOptions(fs))).rejects.toMatchObject({
        message: expect.stringContaining(fixture.message)
      });
    } else {
      const result = await prepareReleaseEvalInputs(createOptions(fs));
      expect(fixture.expectedSummary).toBeDefined();
      expect(result.summary).toStrictEqual(fixture.expectedSummary);
      expect(result.warnings.join('\n')).toContain(fixture.message);
    }
  });
  it('accepts a full summary document and rejects one missing the requested item', async () => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, { schemaVersion: 1, collections: { example: { 'skill-a': { summary: 'summary.json' } } } });
    const file = abs('/repo/ci/summary.json');
    fs.seed(file, JSON.stringify({ schemaVersion: 1, items: { 'skill-a': summaryItem(CASES_HASH) } }));
    expect((await prepareReleaseEvalInputs(createOptions(fs))).summary?.items['skill-a'].kind).toBe('skill');
    fs.seed(file, JSON.stringify({ schemaVersion: 1, items: { other: summaryItem(CASES_HASH) } }));
    await expect(prepareReleaseEvalInputs(createOptions(fs))).rejects.toMatchObject({
      code: 'EVAL.INVALID_INPUTS', message: expect.stringContaining('skill-a')
    });
    fs.seed(file, JSON.stringify({ schemaVersion: 2, items: { 'skill-a': summaryItem(CASES_HASH) } }));
    await expect(prepareReleaseEvalInputs(createOptions(fs))).rejects.toMatchObject({ code: 'EVAL.INVALID_INPUTS' });
  });

  it('warns when no inputs match the collection', async () => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, { schemaVersion: 1, collections: { typo: {} } });
    expect((await prepareReleaseEvalInputs({ ...createOptions(fs), knownCollectionIds: ['example'] })).warnings.join(' ')).toContain('typo');
  });

  it('warns about other collection inputs even when the current collection matches', async () => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, { schemaVersion: 1, collections: { example: {}, typo: {} } });
    expect((await prepareReleaseEvalInputs({ ...createOptions(fs), knownCollectionIds: ['example'] })).warnings.join(' ')).toContain('typo');
  });

  it('does not warn about unknown ids when collection discovery was not supplied', async () => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, { schemaVersion: 1, collections: { example: {}, other: {} } });
    expect((await prepareReleaseEvalInputs(createOptions(fs))).warnings).toEqual([]);
  });

  it('only warns about collection ids absent from the known repository collections', async () => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, { schemaVersion: 1, collections: { example: {}, other: {}, typo: {} } });
    const result = await prepareReleaseEvalInputs({ ...createOptions(fs), knownCollectionIds: ['example', 'other'] });
    expect(result.warnings.join(' ')).toContain('typo');
    expect(result.warnings.join(' ')).not.toContain('other');
  });

  it('warns when an emitted report has no release URL', async () => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, { schemaVersion: 1, collections: { example: { 'skill-a': { summary: 'summary.json', report: 'report.html' } } } });
    fs.seed(abs('/repo/ci/summary.json'), JSON.stringify(summaryItem(CASES_HASH)));
    fs.seed(abs('/repo/ci/report.html'), REPORT);
    const result = await prepareReleaseEvalInputs(createOptions(fs));
    expect(result.reportAssets).toHaveLength(1);
    expect(result.summary?.items['skill-a'].latest.reportUrl).toBeNull();
    expect(result.warnings.join(' ')).toContain('reportUrl');
  });

  it('loads a summary and report relative to the inputs file and builds a release URL', async () => {
    const fs = new InMemoryFileSystem();
    const item = summaryItem(CASES_HASH);
    seedInput(fs, {
      schemaVersion: 1,
      collections: {
        example: {
          'skill-a': { summary: 'summaries/skill-a.json', report: 'reports/skill-a.html' }
        }
      }
    });
    fs.seed(abs('/repo/ci/summaries/skill-a.json'), JSON.stringify(item));
    fs.seed(abs('/repo/ci/reports/skill-a.html'), REPORT);
    fs.seed(CASES_ABSOLUTE_FILE, CASES);

    const result = await prepareReleaseEvalInputs({
      ...createOptions(fs),
      repositoryUrl: 'https://github.com/example/example.git',
      releaseTag: 'release/v1'
    });

    expect(result.summary?.items['skill-a']).toMatchObject({
      suite: { path: 'metadata/evals/skill-a/cases.json', sourcePath: CASES_FILE },
      latest: {
        reportUrl: 'https://github.com/example/example/releases/download/release%2Fv1/example.skill-a.eval-report.html'
      }
    });
    expect(result.reportAssets).toEqual([{
      fileName: 'example.skill-a.eval-report.html',
      bytes: new TextEncoder().encode(REPORT)
    }]);
    expect(result.warnings).toEqual([]);
  });

  it('converts skill-eval workspace inputs and omits the bundle path for legacy items', async () => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, {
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
    });
    fs.seed(CASES_ABSOLUTE_FILE, CASES);
    fs.seed(abs('/repo/ci/workspace/iteration-1/benchmark.json'), JSON.stringify({
      metadata: { timestamp: '2026-12-01T00:00:00Z', evals_run: ['case-1'] },
      runs: [{ configuration: 'current_skill' }],
      run_summary: { current_skill: { pass_rate: { mean: 1 } }, models: ['model-a'] },
      comparisons: {}
    }));

    const result = await prepareReleaseEvalInputs({
      ...createOptions(fs),
      items: [{
        id: 'skill-a',
        kind: 'skill',
        evals: { sourcePath: CASES_FILE, framework: 'skill-eval' }
      }]
    });

    expect(result.summary?.items['skill-a']).toMatchObject({
      framework: { name: 'skill-eval', version: '1.4.0' },
      suite: { sourcePath: CASES_FILE }
    });
    expect(result.summary?.items['skill-a']?.suite).not.toHaveProperty('path');
  });

  it('removes a stale bundle path from legacy summary input', async () => {
    const fs = new InMemoryFileSystem();
    const item = summaryItem(CASES_HASH);
    seedInput(fs, {
      schemaVersion: 1,
      collections: {
        example: { 'skill-a': { summary: 'summaries/skill-a.json' } }
      }
    });
    fs.seed(abs('/repo/ci/summaries/skill-a.json'), JSON.stringify({
      ...item,
      suite: { ...item.suite, path: 'old/metadata/evals/cases.json' }
    }));

    const result = await prepareReleaseEvalInputs({
      ...createOptions(fs),
      items: [{
        id: 'skill-a',
        kind: 'skill',
        evals: { sourcePath: CASES_FILE, framework: 'promptfoo' }
      }]
    });

    expect(result.summary?.items['skill-a']?.suite).not.toHaveProperty('path');
  });

  it('summarizes using the cases bytes pinned in the release plan', async () => {
    const fs = new InMemoryFileSystem();
    const workingCases = JSON.stringify({
      evals: [
        { id: 'working-1', expectations: ['answer'] },
        { id: 'working-2', expectations: ['answer'] }
      ]
    });
    seedInput(fs, {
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
    });
    fs.seed(CASES_ABSOLUTE_FILE, workingCases);
    fs.seed(abs('/repo/ci/workspace/iteration-1/benchmark.json'), JSON.stringify({
      metadata: { timestamp: '2026-12-01T00:00:00Z', evals_run: ['case-1'] },
      runs: [{ configuration: 'current_skill' }],
      run_summary: { current_skill: { pass_rate: { mean: 1 } }, models: ['model-a'] },
      comparisons: {}
    }));

    const result = await prepareReleaseEvalInputs({
      ...createOptions(fs),
      caseFiles: new Map([['skill-a', new TextEncoder().encode(CASES)]]),
      items: [{
        id: 'skill-a',
        kind: 'skill',
        evals: { sourcePath: CASES_FILE, framework: 'skill-eval' }
      }]
    });

    expect(result.summary?.items['skill-a']?.suite).toMatchObject({
      evalCount: 1,
      sha256: CASES_HASH
    });
    expect(result.warnings).toEqual([]);
  });

  it('clears a stale report URL and warns when the optional report is missing', async () => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, {
      schemaVersion: 1,
      collections: {
        example: {
          'skill-a': { summary: 'summaries/skill-a.json', report: 'reports/missing.html' }
        }
      }
    });
    fs.seed(abs('/repo/ci/summaries/skill-a.json'), JSON.stringify(summaryItem(CASES_HASH)));
    fs.seed(CASES_ABSOLUTE_FILE, CASES);

    const result = await prepareReleaseEvalInputs(createOptions(fs));

    expect(result.reportAssets).toEqual([]);
    expect(result.summary?.items['skill-a']?.latest.reportUrl).toBeNull();
    expect(result.warnings).toEqual([expect.stringContaining('report')]);
  });

  it('clears the report URL and warns when an optional report cannot be read', async () => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, {
      schemaVersion: 1,
      collections: {
        example: {
          'skill-a': { summary: 'summaries/skill-a.json', report: 'reports/skill-a.html' }
        }
      }
    });

    fs.seed(abs('/repo/ci/summaries/skill-a.json'), JSON.stringify(summaryItem(CASES_HASH)));
    fs.seed(abs('/repo/ci/reports/skill-a.html'), REPORT);
    const readFileBytes = fs.readFileBytes.bind(fs);
    fs.readFileBytes = async (file) => {
      if (path.resolve(file) === abs('/repo/ci/reports/skill-a.html')) {
        throw new Error('EACCES: permission denied');
      }
      return readFileBytes(file);
    };

    const result = await prepareReleaseEvalInputs(createOptions(fs));

    expect(result.reportAssets).toEqual([]);
    expect(result.summary?.items['skill-a']?.latest.reportUrl).toBeNull();
    expect(result.warnings).toEqual([expect.stringContaining('EACCES')]);
  });

  it.each([
    [new Error('EACCES: denied'), 'EACCES: denied'],
    [undefined, 'undefined']
  ])('warns when report realpath fails: %s', async (failure, message) => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, {
      schemaVersion: 1,
      collections: { example: { 'skill-a': { summary: 'summary.json', report: 'report.html' } } }
    });
    fs.seed(abs('/repo/ci/summary.json'), JSON.stringify(summaryItem(CASES_HASH)));
    fs.seed(abs('/repo/ci/report.html'), REPORT);
    const realpath = fs.realpath.bind(fs);
    fs.realpath = (file) => path.resolve(file) === abs('/repo/ci/report.html')
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Exercise external filesystem rejection without an Error.
      ? Promise.reject(failure)
      : realpath(file);

    const result = await prepareReleaseEvalInputs(createOptions(fs));
    expect(result.reportAssets).toEqual([]);
    expect(result.warnings).toEqual([
      `Eval report for "skill-a" could not be resolved: ${message}; reportUrl was cleared`
    ]);
  });

  it('uses the size threshold until the pipeline stub marker is specified', async () => {
    const fs = new InMemoryFileSystem();
    const report = `placeholder text ${'x'.repeat(1024)}`;
    seedInput(fs, {
      schemaVersion: 1,
      collections: {
        example: {
          'skill-a': { summary: 'summaries/skill-a.json', report: 'reports/skill-a.html' }
        }
      }
    });
    fs.seed(abs('/repo/ci/summaries/skill-a.json'), JSON.stringify(summaryItem(CASES_HASH)));
    fs.seed(abs('/repo/ci/reports/skill-a.html'), report);
    fs.seed(CASES_ABSOLUTE_FILE, CASES);

    const result = await prepareReleaseEvalInputs(createOptions(fs));

    expect(result.reportAssets).toHaveLength(1);
    expect(result.summary?.items['skill-a']?.latest.reportUrl).toBeNull();
    expect(result.warnings.join(' ')).toContain('reportUrl');
  });

  it('warns when the summary was measured against different cases bytes', async () => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, {
      schemaVersion: 1,
      collections: { example: { 'skill-a': { summary: 'summaries/skill-a.json' } } }
    });
    fs.seed(abs('/repo/ci/summaries/skill-a.json'), JSON.stringify(summaryItem()));
    fs.seed(CASES_ABSOLUTE_FILE, CASES);

    const result = await prepareReleaseEvalInputs(createOptions(fs));

    expect(result.warnings).toEqual([
      'eval results for "skill-a" were measured on a different cases file'
    ]);
  });

  it('rejects inputs paths that escape the inputs file directory', async () => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, {
      schemaVersion: 1,
      collections: {
        example: {
          'skill-a': { summary: '../../outside.json' }
        }
      }
    });
    fs.seed(CASES_ABSOLUTE_FILE, CASES);
    fs.seed(abs('/outside.json'), JSON.stringify(summaryItem(CASES_HASH)));

    await expect(prepareReleaseEvalInputs(createOptions(fs))).rejects.toMatchObject({
      code: 'EVAL.INVALID_INPUTS', message: expect.stringContaining('escapes')
    });
  });

  it('rejects a report symlink that resolves outside the inputs directory', async () => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, {
      schemaVersion: 1,
      collections: {
        example: {
          'skill-a': { summary: 'summaries/skill-a.json', report: 'reports/skill-a.html' }
        }
      }
    });
    fs.seed(abs('/repo/ci/summaries/skill-a.json'), JSON.stringify(summaryItem(CASES_HASH)));
    fs.seed(abs('/repo/ci/reports/skill-a.html'), REPORT);
    fs.seed(abs('/outside/skill-a.html'), REPORT);
    fs.seed(CASES_ABSOLUTE_FILE, CASES);
    const realpath = fs.realpath.bind(fs);
    fs.realpath = async (file) => path.resolve(file) === abs('/repo/ci/reports/skill-a.html')
      ? abs('/outside/skill-a.html')
      : realpath(file);

    await expect(prepareReleaseEvalInputs(createOptions(fs))).rejects.toThrow(/outside|escape/i);
  });

  it('rejects a workspace benchmark symlink that resolves outside the inputs directory', async () => {
    const fs = new InMemoryFileSystem();
    seedInput(fs, {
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
    });
    const benchmarkPath = abs('/repo/ci/workspace/iteration-1/benchmark.json');
    fs.seed(CASES_ABSOLUTE_FILE, CASES);
    fs.seed(benchmarkPath, JSON.stringify({
      metadata: { timestamp: '2026-12-01T00:00:00Z', evals_run: ['case-1'] },
      runs: [{ configuration: 'current_skill' }],
      run_summary: { current_skill: { pass_rate: { mean: 1 } }, models: ['model-a'] },
      comparisons: {}
    }));
    fs.seed(abs('/outside/benchmark.json'), JSON.stringify({
      metadata: { timestamp: '2026-12-01T00:00:00Z', evals_run: ['case-1'] },
      runs: [{ configuration: 'current_skill' }],
      run_summary: { current_skill: { pass_rate: { mean: 1 } }, models: ['model-a'] },
      comparisons: {}
    }));
    const realpath = fs.realpath.bind(fs);
    fs.realpath = async (file) => path.resolve(file) === benchmarkPath
      ? abs('/outside/benchmark.json')
      : realpath(file);

    await expect(prepareReleaseEvalInputs({
      ...createOptions(fs),
      items: [{
        id: 'skill-a',
        kind: 'skill',
        evals: { sourcePath: CASES_FILE, framework: 'skill-eval' }
      }]
    })).rejects.toMatchObject({ code: 'EVAL.INVALID_INPUTS', message: expect.stringContaining('escapes') });
  });

  it('rejects malformed, ambiguous, unknown, and framework-mismatched inputs', async () => {
    const invalidInputs = [
      [null, 'EVAL.INVALID_INPUTS', 'schemaVersion'],
      [{ schemaVersion: 1, collections: { example: { missing: { summary: 'summary.json' } } } }, 'EVAL.UNKNOWN_ITEM', 'unknown item "missing"'],
      [{ schemaVersion: 1, collections: { example: { 'skill-a': { summary: 'summary.json', format: 'skill-eval' } } } }, 'EVAL.INVALID_INPUTS', 'cannot combine summary and format inputs'],
      [{ schemaVersion: 1, collections: { example: { 'skill-a': {} } } }, 'EVAL.INVALID_INPUTS', 'must specify summary or format'],
      [{ schemaVersion: 1, collections: { example: { 'skill-a': { format: 'unknown', workspace: 'workspace' } } } }, 'EVAL.INVALID_INPUTS', 'must specify summary or format']
    ];

    for (const [input, code, message] of invalidInputs) {
      const testFs = new InMemoryFileSystem();
      seedInput(testFs, input);
      testFs.seed(abs('/repo/ci/summary.json'), JSON.stringify(summaryItem(CASES_HASH)));
      await expect(prepareReleaseEvalInputs(createOptions(testFs))).rejects.toMatchObject({
        code, message: expect.stringContaining(message)
      });
    }

    const fsWithoutCollection = new InMemoryFileSystem();
    seedInput(fsWithoutCollection, { schemaVersion: 1, collections: {} });
    await expect(prepareReleaseEvalInputs(createOptions(fsWithoutCollection))).resolves.toMatchObject({
      reportAssets: [],
      warnings: []
    });

    const fs = new InMemoryFileSystem();
    seedInput(fs, {
      schemaVersion: 1,
      collections: { example: { 'skill-a': { summary: 'summary.json' } } }
    });
    fs.seed(CASES_ABSOLUTE_FILE, CASES);
    fs.seed(abs('/repo/ci/summary.json'), JSON.stringify({ ...summaryItem(), framework: { name: 'other', version: '1' } }));
    await expect(prepareReleaseEvalInputs(createOptions(fs))).rejects.toThrow(/framework/i);
  });
});
