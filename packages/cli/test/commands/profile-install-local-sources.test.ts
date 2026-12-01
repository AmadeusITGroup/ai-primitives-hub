/**
 * `profile install` and record replay fetch bundle files through
 * `fetchFilesForSource`: a `local-awesome-copilot` source installs its
 * collection, and a source type it cannot install from is named in the
 * error (#739).
 */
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
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import {
  HubAddCommand,
} from '../../src/commands/hub';
import {
  InstallCommand,
} from '../../src/commands/install';
import {
  ProfileInstallCommand,
} from '../../src/commands/profile';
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

describe('profile install from local source types (#739)', () => {
  let workspace: string;
  let repoRoot: string;
  let collections: string;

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
      commandClasses: [TargetAddCommand, HubAddCommand, InstallCommand, ProfileInstallCommand],
      commands: [],
      name: 'test',
      version: 'test'
    });
    return { exitCode, stdout: ctx.stdout.captured() };
  };

  const useHub = async (sourceType: string): Promise<void> => {
    const hubConfigFile = path.join(workspace, 'hub-config.yml');
    await writeFile(hubConfigFile, `version: 1.0.0
metadata:
  name: Local Hub
  description: Hub with a local source
  maintainer: test
  updatedAt: '2026-01-01T00:00:00Z'
sources:
  - id: local-src
    name: Local Source
    type: ${sourceType}
    url: ${collections}
    enabled: true
    priority: 0
    config:
      collectionsPath: collections
profiles:
  - id: demo-profile
    name: Demo
    description: Demo profile
    bundles:
      - id: demo
        version: latest
        source: local-src
        required: true
`);
    expect((await run(['hub', 'add', '--type', 'local', '--location', hubConfigFile, '--id', 'local-hub', '-o', 'json'])).exitCode).toBe(0);
    expect((await run(['target', 'add', 'ws', '--type', 'vscode', '--scope', 'repository', '--workspace-root', repoRoot, '-o', 'json'])).exitCode).toBe(0);
  };

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'cli-profile-local-sources-'));
    repoRoot = path.join(workspace, 'repo');
    collections = path.join(workspace, 'collections-repo');
    await mkdir(repoRoot, { recursive: true });
    await initGitRoot(repoRoot);
    await mkdir(path.join(collections, 'collections'), { recursive: true });
    await mkdir(path.join(collections, 'prompts'), { recursive: true });
    await writeFile(path.join(collections, 'collections', 'demo.collection.yml'),
      'id: demo\nname: Demo\ndescription: Demo collection\nversion: 1.0.0\nitems:\n  - path: prompts/demo.prompt.md\n    kind: prompt\n');
    await writeFile(path.join(collections, 'prompts', 'demo.prompt.md'), '# Demo prompt\n');
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('installs a local-awesome-copilot collection, and record replay restores it', async () => {
    await useHub('local-awesome-copilot');
    const installed = path.join(repoRoot, '.github', 'prompts', 'demo.prompt.md');

    const result = await run(['profile', 'install', 'demo-profile', '--target', 'ws', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(await readFile(installed, 'utf8')).toBe('# Demo prompt\n');

    await rm(installed);
    const replay = await run(['install', '-o', 'json']);

    expect(replay.exitCode, replay.stdout).toBe(0);
    expect(await readFile(installed, 'utf8')).toBe('# Demo prompt\n');
  });

  it('names a source type it cannot install from', async () => {
    await useHub('local-skills');

    const result = await run(['profile', 'install', 'demo-profile', '--target', 'ws', '-o', 'json']);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('bundles from \\"local-skills\\" sources cannot be installed by profile install');
  });
});
