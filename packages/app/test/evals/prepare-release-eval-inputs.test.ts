import {
  createHash,
} from 'node:crypto';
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
    passRate: { withSkill: 1, withoutSkill: null, previous: null },
    blindComparison: null,
    usage: { totalTokens: null, durationSeconds: null },
    reportUrl
  },
  history: [{
    iteration: 1,
    date: '2026-12-01T00:00:00Z',
    skillVersion: null,
    evalsRun: 1,
    passRateWithSkill: 1,
    passRateWithoutSkill: null,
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
    expect(result.warnings).toEqual([]);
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

    await expect(prepareReleaseEvalInputs(createOptions(fs))).rejects.toThrow(/outside|escape/i);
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
    })).rejects.toThrow(/outside|escape/i);
  });

  it('rejects malformed, ambiguous, unknown, and framework-mismatched inputs', async () => {
    const invalidInputs = [
      null,
      { schemaVersion: 1, collections: { example: { missing: { summary: 'summary.json' } } } },
      { schemaVersion: 1, collections: { example: { 'skill-a': { summary: 'summary.json', format: 'skill-eval' } } } },
      { schemaVersion: 1, collections: { example: { 'skill-a': {} } } },
      { schemaVersion: 1, collections: { example: { 'skill-a': { format: 'unknown', workspace: 'workspace' } } } }
    ];

    for (const input of invalidInputs) {
      const testFs = new InMemoryFileSystem();
      seedInput(testFs, input);
      await expect(prepareReleaseEvalInputs(createOptions(testFs))).rejects.toThrow();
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
