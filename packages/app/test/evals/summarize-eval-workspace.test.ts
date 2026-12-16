import * as path from 'node:path';
import type {
  DirEntry,
  FileSystem,
} from '@ai-primitives-hub/core';
import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  summarizeEvalWorkspace,
} from '../../src/evals/summarize-eval-workspace';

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

const createFileSystem = (): FileSystem => {
  const contents = new Map<string, string>([
    [abs('/repo/evals/sample/evals.json'), JSON.stringify(cases)],
    [abs('/repo/workspace/iteration-1/benchmark.json'), JSON.stringify(benchmark)]
  ]);
  const directories = new Map<string, DirEntry[]>([
    [abs('/repo/workspace'), [{ name: 'iteration-1', isDirectory: true }]]
  ]);
  return {
    readFile: async (file) => contents.get(file) ?? '',
    writeFile: async () => {},
    readFileBytes: async (file) => new TextEncoder().encode(contents.get(file) ?? ''),
    writeFileBytes: async () => {},
    readJson: async <T>(file: string): Promise<T> => JSON.parse(contents.get(file) ?? '{}') as T,
    writeJson: async () => {},
    exists: async (file) => contents.has(file),
    mkdir: async () => {},
    readDir: async (directory) => (directories.get(directory) ?? []).map((entry) => entry.name),
    readDirEntries: async (directory) => directories.get(directory) ?? [],
    stat: async () => ({ isDirectory: false, isFile: true, size: 0, mtimeMs: 0 }),
    remove: async () => {}
  };
};

describe('summarizeEvalWorkspace', () => {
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
