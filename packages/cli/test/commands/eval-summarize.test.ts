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
  it('distinguishes missing and unreadable inputs from output write failures', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'eval-io-test-'));
    try {
      const args = ['eval', 'summarize', '--workspace', 'workspace', '--evals-file', 'evals.json',
        '--item-id', 'demo', '--harness', 'test', '--framework-version', '1', '--out-file', 'out.json', '-o', 'json'];
      const run = (fs: NodeFileSystem, extra: string[] = []) => runCommand([...args, ...extra], {
        commandClasses: ALL_COMMAND_CLASSES, context: { cwd: root, fs, env: {} }
      });
      const expectError = async (fs: NodeFileSystem, code: string, exitCode: number, extra: string[] = []): Promise<void> => {
        const result = await run(fs, extra);
        expect(result.exitCode).toBe(exitCode);
        expect(JSON.parse(result.stdout)).toMatchObject({ status: 'error', errors: [{ code }] });
      };

      await expectError(new NodeFileSystem(), 'FS.NOT_FOUND', 1);
      await writeFile(path.join(root, 'evals.json'), '{"evals":[]}');
      await expectError(new NodeFileSystem(), 'FS.NOT_FOUND', 1);
      const unreadable = new NodeFileSystem();
      unreadable.readFileBytes = () => Promise.reject(new Error('permission denied'));
      await expectError(unreadable, 'FS.READ_FAILED', 1);

      await mkdir(path.join(root, 'workspace/iteration-1'), { recursive: true });
      await expectError(new NodeFileSystem(), 'FS.NOT_FOUND', 1, ['--activation', 'missing.json']);
      await expectError(new NodeFileSystem(), 'FS.NOT_FOUND', 1);
      await writeFile(path.join(root, 'workspace/iteration-1/benchmark.json'), JSON.stringify({
        metadata: { timestamp: '2026-01-01', evals_run: [] },
        runs: [{ configuration: 'current_skill' }],
        run_summary: { current_skill: { pass_rate: { mean: 1 } } }
      }));
      const readFailure = new NodeFileSystem();
      readFailure.readFile = () => Promise.reject(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
      await expectError(readFailure, 'FS.READ_FAILED', 1);
      await expectError(readFailure, 'FS.READ_FAILED', 1, ['--activation', 'activation.json']);
      const unwritable = new NodeFileSystem();
      unwritable.writeFile = () => Promise.reject(new Error('disk full'));
      await expectError(unwritable, 'FS.WRITE_FAILED', 74);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('renders structured errors in text and JSON', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'eval-error-test-'));
    try {
      await writeFile(path.join(root, 'evals.json'), '{"evals":[]}');
      await mkdir(path.join(root, 'workspace/iteration-1'), { recursive: true });
      await writeFile(path.join(root, 'workspace/iteration-1/benchmark.json'), '{');
      const args = ['eval', 'summarize', '--workspace', 'workspace', '--evals-file', 'evals.json',
        '--item-id', 'demo', '--harness', 'test', '--framework-version', '1', '--out-file', 'out.json'];
      const run = (extra: string[]) => runCommand([...args, ...extra], {
        commandClasses: ALL_COMMAND_CLASSES, context: { cwd: root, fs: new NodeFileSystem(), env: {} }
      });
      const text = await run([]);
      expect(text.exitCode).toBe(65);
      expect(text.stderr).toContain('error[EVAL.INVALID_WORKSPACE]:');
      const json = await run(['-o', 'json']);
      expect(json.exitCode).toBe(65);
      expect(JSON.parse(json.stdout)).toMatchObject({ status: 'error', errors: [{ code: 'EVAL.INVALID_WORKSPACE' }] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('omits sourcePath for a cases file outside the working directory', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'eval-outside-test-'));
    try {
      const cwd = path.join(root, 'work');
      await mkdir(path.join(cwd, 'workspace/iteration-1'), { recursive: true });
      await writeFile(path.join(root, 'cases.json'), '{"evals":[]}');
      await writeFile(path.join(cwd, 'workspace/iteration-1/benchmark.json'), JSON.stringify({
        metadata: { timestamp: '2026-01-01', evals_run: [] },
        runs: [{ configuration: 'current_skill' }],
        run_summary: { current_skill: { pass_rate: { mean: 1 } } }
      }));
      const result = await runCommand(['eval', 'summarize', '--workspace', 'workspace',
        '--evals-file', path.join(root, 'cases.json'), '--item-id', 'demo', '--harness', 'test',
        '--framework-version', '1', '--out-file', 'summary.json'], {
        commandClasses: ALL_COMMAND_CLASSES, context: { cwd, fs: new NodeFileSystem(), env: {} }
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const summary = JSON.parse(await readFile(path.join(cwd, 'summary.json'), 'utf8'));
      expect(summary.items.demo.suite).not.toHaveProperty('sourcePath');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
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

  it('aggregates workspaces with filtering, activation, report URL and overwrite controls', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'eval-options-test-'));
    try {
      await writeFile(path.join(root, 'evals.json'), '{"evals":[]}');
      await writeFile(path.join(root, 'activation.json'), JSON.stringify({
        shouldTrigger: { total: 2, triggered: 1 }, shouldNotTrigger: { total: 1, triggered: 0 }
      }));
      for (const [workspace, rate] of [['one', 0.4], ['two', 0.8]] as const) {
        for (const iteration of [1, 2]) {
          const dir = path.join(root, workspace, `iteration-${iteration}`);
          await mkdir(dir, { recursive: true });
          await writeFile(path.join(dir, 'benchmark.json'), JSON.stringify({
            metadata: { timestamp: '2026-01-01', evals_run: [] },
            runs: [{ configuration: 'current_skill' }],
            run_summary: { current_skill: { pass_rate: { mean: iteration === 1 ? rate : 1 } } }
          }));
        }
      }
      const args = ['eval', 'summarize', '--workspace', 'one', '--workspace', 'two',
        '--evals-file', 'evals.json', '--item-id', 'demo', '--harness', 'test',
        '--framework-version', '1', '--out-file', 'summary.json', '--up-to-iteration', '1',
        '--activation', 'activation.json', '--report-url', 'https://example.com/report'];
      const run = (extra: string[] = []) => runCommand([...args, ...extra], {
        commandClasses: ALL_COMMAND_CLASSES, context: { cwd: root, fs: new NodeFileSystem(), env: {} }
      });
      expect((await run()).exitCode).toBe(0);
      const outputPath = path.join(root, 'summary.json');
      const expectedSummary = await readFile(outputPath, 'utf8');
      const item = JSON.parse(expectedSummary).items.demo;
      expect(item.latest).toMatchObject({
        iteration: 1, passRate: { withItem: 0.6 }, trials: { count: 2 },
        activation: { shouldTrigger: { total: 2, triggered: 1 } },
        reportUrl: 'https://example.com/report'
      });
      const previousContents = '{"previous":"summary"}\n';
      await writeFile(outputPath, previousContents);
      expect((await run()).exitCode).toBe(74);
      expect(await readFile(outputPath, 'utf8')).toBe(previousContents);
      expect((await run(['--overwrite'])).exitCode).toBe(0);
      expect(await readFile(outputPath, 'utf8')).toBe(expectedSummary);
      expect((await run(['--overwrite', '--up-to-iteration', '0'])).exitCode).toBe(64);
      expect((await run(['--overwrite', '--report-url', 'http://example.com'])).exitCode).toBe(64);
      await writeFile(path.join(root, 'activation.json'), '{}');
      expect((await run(['--overwrite'])).exitCode).toBe(65);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
