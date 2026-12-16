import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  NodeFileSystem,
} from '@ai-primitives-hub/infra';
import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  ALL_COMMAND_CLASSES,
} from '../../src/commands/registry';
import {
  runCommand,
} from '../../src/framework';

describe('eval summarize command', () => {
  it('continues to create a summary file from a skill-eval workspace', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'eval-summarize-test-'));
    try {
      await mkdir(path.join(workspace, 'workspace', 'iteration-1'), { recursive: true });
      await writeFile(path.join(workspace, 'evals.json'), JSON.stringify({
        evals: [{ id: 'case-1', expectations: ['answer'] }]
      }));
      await writeFile(path.join(workspace, 'workspace', 'iteration-1', 'benchmark.json'), JSON.stringify({
        metadata: { timestamp: '2026-12-01T00:00:00Z', evals_run: ['case-1'] },
        runs: [{ configuration: 'current_skill' }],
        run_summary: { current_skill: { pass_rate: { mean: 1 } }, models: ['model-a'] },
        comparisons: {}
      }));

      const result = await runCommand([
        'eval', 'summarize',
        '--workspace', 'workspace',
        '--evals-file', path.join(workspace, 'evals.json'),
        '--item-id', 'demo',
        '--harness', 'test-harness',
        '--framework-version', '1.4.0',
        '--out-file', 'summary.json',
        '-o', 'json'
      ], {
        commandClasses: ALL_COMMAND_CLASSES,
        context: { cwd: workspace, fs: new NodeFileSystem(), env: {} }
      });

      expect(result.exitCode).toBe(0);
      const summary = JSON.parse(await readFile(path.join(workspace, 'summary.json'), 'utf8'));
      expect(summary.items.demo.framework).toMatchObject({ name: 'skill-eval', version: '1.4.0' });
      expect(summary.items.demo.suite.sourcePath).toBe('evals.json');
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});
