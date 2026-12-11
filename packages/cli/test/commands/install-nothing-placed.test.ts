/**
 * An install that places no file still succeeds, but warns that the bundle
 * has nothing for the target (#778): `install` and the profile commands.
 */
import {
  mkdir,
  mkdtemp,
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
  ProfileActivateCommand,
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

const EMPTY_MANIFEST = 'id: empty-bundle\nversion: 1.0.0\nname: Empty Bundle\n';
const WARNING = 'empty-bundle@1.0.0 placed no file on target "ws": the bundle has no file this target installs. Check its deployment-manifest.yml.';

interface Output {
  status: string;
  data: { written?: string[] } | null;
  warnings: string[];
}

describe('an install that places no file (#778)', () => {
  let workspace: string;
  let repoRoot: string;

  const run = async (argv: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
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
      commandClasses: [TargetAddCommand, HubAddCommand, InstallCommand, ProfileActivateCommand, ProfileInstallCommand],
      commands: [],
      name: 'test',
      version: 'test'
    });
    return { exitCode, stdout: ctx.stdout.captured(), stderr: ctx.stderr.captured() };
  };
  const bundleDir = (): string => path.join(workspace, 'bundle');
  const writeBundle = async (files: Record<string, string>): Promise<void> => {
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(bundleDir(), file)), { recursive: true });
      await writeFile(path.join(bundleDir(), file), content);
    }
  };

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'cli-nothing-placed-'));
    repoRoot = path.join(workspace, 'repo');
    await mkdir(repoRoot, { recursive: true });
    await initGitRoot(repoRoot);
    expect((await run(['target', 'add', 'ws', '--type', 'vscode', '--scope', 'repository', '--workspace-root', repoRoot, '-o', 'json'])).exitCode).toBe(0);
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('install succeeds with status warning and says the bundle placed no file', async () => {
    await writeBundle({ 'deployment-manifest.yml': EMPTY_MANIFEST });

    const result = await run(['install', '--from', bundleDir(), '--target', 'ws', '-o', 'json']);
    const text = await run(['install', '--from', bundleDir(), '--target', 'ws']);

    expect(result.exitCode).toBe(0);
    const output = JSON.parse(result.stdout) as Output;
    expect(output.status).toBe('warning');
    expect(output.data?.written).toEqual([]);
    expect(output.warnings).toContain(WARNING);
    expect(text.exitCode).toBe(0);
    expect(text.stderr).toContain(WARNING);
  });

  it('install says nothing for a bundle that writes only MCP servers, or that writes a file', async () => {
    await writeBundle({ 'deployment-manifest.yml': `${EMPTY_MANIFEST}mcpServers:\n  docs:\n    command: node\n    args: [server.js]\n` });
    const mcpOnly = JSON.parse((await run(['install', '--from', bundleDir(), '--target', 'ws', '-o', 'json'])).stdout) as Output;

    await writeBundle({
      'deployment-manifest.yml': `${EMPTY_MANIFEST}prompts:\n  - { id: hello, name: Hello, file: prompts/hello.prompt.md, type: prompt }\n`,
      'prompts/hello.prompt.md': '# Hello\n'
    });
    const withFile = JSON.parse((await run(['install', '--from', bundleDir(), '--target', 'ws', '-o', 'json'])).stdout) as Output;

    expect(mcpOnly.status).toBe('ok');
    expect(mcpOnly.warnings.join('\n')).not.toContain('placed no file');
    expect(withFile.status).toBe('ok');
    expect(withFile.warnings.join('\n')).not.toContain('placed no file');
  });

  it.each(['install', 'activate'] as const)('profile %s succeeds with status warning for such a bundle', async (command) => {
    await writeBundle({ 'deployment-manifest.yml': EMPTY_MANIFEST });
    const hubConfigFile = path.join(workspace, 'hub-config.yml');
    await writeFile(hubConfigFile, `version: 1.0.0
metadata:
  name: Local Hub
  description: Hub with an empty bundle
  maintainer: test
  updatedAt: '2026-01-01T00:00:00Z'
sources:
  - id: local-src
    name: Local Source
    type: local
    url: ${bundleDir()}
    enabled: true
    priority: 0
profiles:
  - id: empty-profile
    name: Empty
    description: A bundle with no files
    bundles:
      - id: empty-bundle
        version: latest
        source: local-src
        required: true
`);
    expect((await run(['hub', 'add', '--type', 'local', '--location', hubConfigFile, '--id', 'local-hub', '-o', 'json'])).exitCode).toBe(0);

    const result = await run(['profile', command, 'empty-profile', '--target', 'ws', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    const output = JSON.parse(result.stdout) as Output;
    expect(output.status).toBe('warning');
    expect(output.warnings).toContain(WARNING);
  });
});
