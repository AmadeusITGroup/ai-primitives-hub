import * as path from 'node:path';
import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  summarizeEvalWorkspace,
} from '../../src/evals/summarize-eval-workspace';
import {
  InMemoryFileSystem,
} from '../helpers/in-memory-filesystem';

const abs = (posix: string): string => path.resolve(posix);

const cases = {
  evals: [
    { id: 'quality-1', prompt: 'A', expectations: ['expected A'] },
    { id: 'quality-2', prompt: 'B', expectations: ['expected B'] },
    { id: 'trigger-only', prompt: 'C', should_trigger: true }
  ]
};

const benchmark = {
  metadata: {
    timestamp: '2026-12-16T00:00:00Z',
    evals_run: ['quality-1', 'quality-2']
  },
  runs: [{ configuration: 'current_skill', result: { pass_rate: 0.75 } }],
  run_summary: {
    current_skill: { pass_rate: { mean: 0.75 } },
    models: ['model-a']
  },
  comparisons: {}
};

const createFileSystem = (): InMemoryFileSystem => {
  const fs = new InMemoryFileSystem();
  fs.seed(abs('/repo/evals/sample/evals.json'), JSON.stringify(cases));
  fs.seed(abs('/repo/workspace/iteration-1/benchmark.json'), JSON.stringify(benchmark));
  return fs;
};

describe('summarizeEvalWorkspace', () => {
  it.each([
    ['ENOENT', 'FS.NOT_FOUND'],
    ['EACCES', 'FS.READ_FAILED']
  ])('reports a benchmark read failure %s as %s', async (failure, code) => {
    const fs = createFileSystem();
    const file = abs('/repo/workspace/iteration-1/benchmark.json');
    const exists = fs.exists.bind(fs);
    fs.exists = (candidate) => candidate === file ? Promise.resolve(false) : exists(candidate);
    const readFile = fs.readFile.bind(fs);
    fs.readFile = (candidate) => candidate === file
      ? Promise.reject(Object.assign(new Error('benchmark read failed'), { code: failure }))
      : readFile(candidate);
    await expect(summarizeEvalWorkspace({
      fs, workspaceDir: abs('/repo/workspace'), evalsFile: abs('/repo/evals/sample/evals.json'),
      itemId: 'sample', harness: 'test', frameworkVersion: '1'
    })).rejects.toMatchObject({ code, message: expect.stringContaining(file) });
  });

  it('requires the same case id set in each historical iteration of repeated trials', async () => {
    const fs = new InMemoryFileSystem();
    const dirs = [0, 1].map((index) => {
      const dir = abs(`/repo/trial-${index}`);
      for (const iteration of [1, 2]) {
        const ids = index === 1 && iteration === 1 ? [1, 3] : [1, 2];
        fs.seed(path.join(dir, `iteration-${iteration}/benchmark.json`), JSON.stringify({
          ...benchmark, metadata: { ...benchmark.metadata, evals_run: ids }
        }));
      }
      return dir;
    });

    const options = { fs, workspaceDirs: dirs, casesBytes: new TextEncoder().encode(JSON.stringify(cases)),
      itemId: 'sample', harness: 'test', frameworkVersion: '1' };
    await expect(summarizeEvalWorkspace(options)).rejects.toMatchObject({ code: 'EVAL.INVALID_WORKSPACE' });
    fs.seed(path.join(dirs[1], 'iteration-1/benchmark.json'), JSON.stringify({
      ...benchmark, metadata: { ...benchmark.metadata, evals_run: [2, 1] }
    }));
    await expect(summarizeEvalWorkspace(options)).resolves.toBeDefined();
  });

  it('rejects malformed model lists instead of discarding them', async () => {
    const fs = createFileSystem();
    fs.seed(abs('/repo/workspace/iteration-1/benchmark.json'), JSON.stringify({
      ...benchmark, run_summary: { ...benchmark.run_summary, models: '' }
    }));
    await expect(summarizeEvalWorkspace({
      fs, workspaceDir: abs('/repo/workspace'), casesBytes: new TextEncoder().encode(JSON.stringify(cases)),
      itemId: 'sample', harness: 'test', frameworkVersion: '1'
    })).rejects.toMatchObject({ code: 'EVAL.INVALID_WORKSPACE' });
  });

  it.each([
    ['ENOENT', 'FS.NOT_FOUND'],
    ['EACCES', 'FS.READ_FAILED']
  ])('reports %s while reading activation JSON as %s', async (failure, code) => {
    const fs = createFileSystem();
    const originalRead = fs.readFile.bind(fs);
    const activation = abs('/repo/activation.json');
    fs.readFile = (file) => file === activation
      ? Promise.reject(Object.assign(new Error('read failed'), { code: failure }))
      : originalRead(file);
    await expect(summarizeEvalWorkspace({
      fs, workspaceDir: abs('/repo/workspace'), evalsFile: abs('/repo/evals/sample/evals.json'),
      itemId: 'sample', harness: 'test', frameworkVersion: '1', activationFile: activation
    })).rejects.toMatchObject({ code, message: expect.stringContaining(activation) });
  });

  it('averages unrounded rates across workspaces before producing a summary', async () => {
    const fs = new InMemoryFileSystem();
    const dirs = [0.100_049, 0.100_049, 0.100_149].map((rate, index) => {
      const dir = abs(`/repo/trial-${index}`);
      fs.seed(path.join(dir, 'iteration-1/benchmark.json'), JSON.stringify({
        ...benchmark,
        run_summary: { current_skill: { pass_rate: { mean: rate } } }
      }));
      return dir;
    });
    const result = await summarizeEvalWorkspace({
      fs, workspaceDirs: dirs, casesBytes: new TextEncoder().encode(JSON.stringify(cases)),
      itemId: 'sample', harness: 'test', frameworkVersion: '1'
    });
    expect(result.summary.items.sample.latest.passRate.withItem).toBe(0.1001);
    expect(result.summary.items.sample.history[0].passRateWithItem).toBe(0.1001);
  });

  it.each([
    ['negative tokens', { session: { total_tokens: -1 } }, {}],
    ['negative duration', { session: { total_api_duration_ms: -1 } }, {}],
    ['negative comparison', {}, { current_wins: -1, previous_wins: 0, regression_ties: 0 }]
  ])('rejects %s in an individual trial before aggregation', async (_label, usage, comparisons) => {
    const fs = new InMemoryFileSystem();
    const dirs = [0, 1].map((index) => {
      const dir = abs(`/repo/trial-${index}`);
      fs.seed(path.join(dir, 'iteration-1/benchmark.json'), JSON.stringify({
        ...benchmark, comparisons: index === 0
          ? comparisons
          : (Object.keys(comparisons).length === 0
            ? {}
            : { current_wins: 2, previous_wins: 0, regression_ties: 0 })
      }));
      fs.seed(path.join(dir, 'iteration-1/usage_summary.json'), JSON.stringify(index === 0
        ? usage
        : {
          session: { total_tokens: 2, total_api_duration_ms: 2000 }
        }));
      return dir;
    });
    await expect(summarizeEvalWorkspace({
      fs, workspaceDirs: dirs, casesBytes: new TextEncoder().encode(JSON.stringify(cases)),
      itemId: 'sample', harness: 'test', frameworkVersion: '1'
    })).rejects.toMatchObject({ code: 'EVAL.INVALID_WORKSPACE' });
  });
  it('ignores noncanonical iteration names', async () => {
    const fs = new InMemoryFileSystem();
    fs.seed(abs('/repo/workspace/iteration-1/benchmark.json'), JSON.stringify(benchmark));
    fs.seed(abs('/repo/workspace/iteration-01/benchmark.json'), JSON.stringify(benchmark));
    const result = await summarizeEvalWorkspace({
      fs, workspaceDir: abs('/repo/workspace'), casesBytes: new TextEncoder().encode(JSON.stringify(cases)),
      itemId: 'sample', harness: 'test', frameworkVersion: '1'
    });
    expect(result.summary.items.sample.history).toHaveLength(1);
  });

  it.each([
    ['ENOENT', 'FS.NOT_FOUND'],
    ['ENOTDIR', 'FS.READ_FAILED']
  ])('classifies a workspace directory read failure %s as %s', async (failure, code) => {
    const fs = createFileSystem();
    const workspace = abs('/repo/workspace');
    fs.readDirEntries = () => Promise.reject(Object.assign(new Error('cannot list directory'), { code: failure }));
    await expect(summarizeEvalWorkspace({
      fs, workspaceDir: workspace, evalsFile: abs('/repo/evals/sample/evals.json'),
      itemId: 'sample', harness: 'test', frameworkVersion: '1'
    })).rejects.toMatchObject({ code, message: expect.stringContaining(workspace) });
  });

  it.each(['iteration_config.json', 'usage_summary.json'])(
    'does not treat an unresolvable optional %s as absent', async (name) => {
      const fs = createFileSystem();
      const file = abs(`/repo/workspace/iteration-1/${name}`);
      fs.seed(file, '{}');
      // NodeFileSystem.exists() is false for every access error, so a looping symlink looks missing.
      const exists = fs.exists.bind(fs);
      fs.exists = (candidate) => candidate === file ? Promise.resolve(false) : exists(candidate);
      const realpath = fs.realpath.bind(fs);
      fs.realpath = (candidate) => candidate === file
        ? Promise.reject(Object.assign(new Error('too many symbolic links'), { code: 'ELOOP' }))
        : realpath(candidate);
      await expect(summarizeEvalWorkspace({
        fs, workspaceDir: abs('/repo/workspace'), allowedDirectory: abs('/repo'),
        evalsFile: abs('/repo/evals/sample/evals.json'),
        itemId: 'sample', harness: 'test', frameworkVersion: '1'
      })).rejects.toMatchObject({ code: 'FS.READ_FAILED', message: expect.stringContaining(file) });
    }
  );

  it.each(['benchmark.json', 'iteration_config.json', 'usage_summary.json', 'activation.json'])(
    'names malformed %s in a workspace error', async (name) => {
      const fs = new InMemoryFileSystem();
      const dir = abs('/repo/workspace/iteration-1');
      fs.seed(path.join(dir, 'benchmark.json'), JSON.stringify(benchmark));
      const file = name === 'activation.json' ? abs('/repo/activation.json') : path.join(dir, name);
      fs.seed(file, '{');
      await expect(summarizeEvalWorkspace({
        fs, workspaceDir: abs('/repo/workspace'), casesBytes: new TextEncoder().encode(JSON.stringify(cases)),
        itemId: 'sample', harness: 'test', frameworkVersion: '1',
        ...(name === 'activation.json' ? { activationFile: file } : {})
      })).rejects.toMatchObject({ code: 'EVAL.INVALID_WORKSPACE', message: expect.stringContaining(file) });
    }
  );
  it('counts quality cases and keeps the bundle and source paths distinct', async () => {
    const result = await summarizeEvalWorkspace({
      fs: createFileSystem(),
      workspaceDir: abs('/repo/workspace'),
      evalsFile: abs('/repo/evals/sample/evals.json'),
      itemId: 'sample',
      harness: 'test-harness',
      frameworkVersion: '1.4.0',
      bundlePath: 'metadata/evals/sample/evals.json',
      sourcePath: 'evals/sample/evals.json'
    });

    const item = result.summary.items.sample;
    expect(item.suite.evalCount).toBe(2);
    expect(item.suite.sha256).toBe('5a5381471d1935379b2ace6ccdcc3b1b53547eaaa43d6a9ee372b2671c3c7216');
    expect(item.suite.path).toBe('metadata/evals/sample/evals.json');
    expect(item.suite.sourcePath).toBe('evals/sample/evals.json');
    expect(item.framework).toEqual({
      name: 'skill-eval',
      version: '1.4.0',
      url: 'https://github.com/AmadeusITGroup/community-collections'
    });
  });

  it('rejects a non-skill evaluation summary request', async () => {
    await expect(summarizeEvalWorkspace({
      fs: createFileSystem(),
      workspaceDir: abs('/repo/workspace'),
      evalsFile: abs('/repo/evals/sample/evals.json'),
      itemId: 'sample',
      kind: 'agent',
      harness: 'test-harness',
      frameworkVersion: '1.4.0'
    })).rejects.toThrow('skill-eval summaries are supported for skills only');
  });
});
