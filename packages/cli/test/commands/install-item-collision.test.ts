/**
 * Two manifest items that would be installed as one file make the install
 * fail as an invalid manifest that names both (#779), in a real install and
 * in a dry run.
 */
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  NodeFileSystem,
} from '@ai-primitives-hub/infra';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import {
  InstallCommand,
} from '../../src/commands/install';
import {
  TargetAddCommand,
} from '../../src/commands/target-add';
import {
  createTestContext,
  runCli,
} from '../../src/framework';
import {
  initGitRoot,
} from '../helpers/install-record-fixtures';

const MANIFEST = `id: dup
version: 1.0.0
name: Dup
prompts:
  - { id: review, name: A, file: agents/first.md, type: agent }
  - { id: review.agent, name: B, file: agents/second.md, type: agent }
`;

interface Output {
  status: string;
  errors: { code: string; message: string; hint?: string }[];
}

describe('two manifest items on one file (#779)', () => {
  let workspace: string;
  let repoRoot: string;

  const run = async (argv: string[]): Promise<{ exitCode: number; stdout: string }> => {
    const ctx = createTestContext({
      cwd: repoRoot,
      fs: new NodeFileSystem(),
      env: {
        HOME: workspace,
        USERPROFILE: workspace,
        XDG_CONFIG_HOME: path.join(workspace, 'xdg-config'),
        XDG_CACHE_HOME: path.join(workspace, 'xdg-cache')
      }
    });
    const exitCode = await runCli(argv, {
      ctx,
      tokens: { getToken: () => Promise.resolve(undefined) },
      commandClasses: [TargetAddCommand, InstallCommand],
      commands: [],
      name: 'test',
      version: 'test'
    });
    return { exitCode, stdout: ctx.stdout.captured() };
  };

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'cli-item-collision-'));
    repoRoot = path.join(workspace, 'repo');
    await mkdir(repoRoot, { recursive: true });
    await initGitRoot(repoRoot);
    const bundle = path.join(workspace, 'bundle');
    await mkdir(path.join(bundle, 'agents'), { recursive: true });
    await writeFile(path.join(bundle, 'deployment-manifest.yml'), MANIFEST);
    await writeFile(path.join(bundle, 'agents', 'first.md'), 'FIRST\n');
    await writeFile(path.join(bundle, 'agents', 'second.md'), 'SECOND\n');
    expect((await run(['target', 'add', 'ws', '--type', 'claude-code', '--scope', 'repository', '--workspace-root', repoRoot, '-o', 'json'])).exitCode).toBe(0);
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it.each([[[]], [['--dry-run']]])('fails as an invalid manifest naming both items, and writes nothing (%j)', async (extra) => {
    const result = await run(['install', '--from', path.join(workspace, 'bundle'), '--target', 'ws', ...extra, '-o', 'json']);

    expect(result.exitCode).toBe(1);
    const [error] = (JSON.parse(result.stdout) as Output).errors;
    expect(error.code).toBe('BUNDLE.MANIFEST_INVALID');
    expect(error.message).toContain('items "agents/first.md" and "agents/second.md" would both be installed as agents/review.agent.md');
    expect(error.hint).toBe('Give the items ids that name different files, or remove one of them.');
    expect(await readdir(repoRoot)).not.toContain('.claude');
  });
});
