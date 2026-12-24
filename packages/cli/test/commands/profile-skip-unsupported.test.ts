/**
 * `profile activate --skip-unsupported` and `profile install --skip-unsupported`:
 * the opt-in partial install of `install --skip-unsupported`, for each bundle
 * of a profile (#745).
 *
 * A `kiro` target has no route for hooks, so a bundle with a prompt and a
 * hook cannot fully install there. Without the flag the bundle fails on that
 * target; with it, the prompt installs, the hook is listed as skipped, and
 * the record lists only the prompt.
 */
import {
  mkdir,
  mkdtemp,
  readdir,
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
  dump,
  load,
} from 'js-yaml';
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
  readRecord,
} from '../helpers/install-record-fixtures';

const MANIFEST = `id: sample-mixed
version: 1.0.0
name: Sample Mixed
prompts:
  - id: hello
    name: Hello
    file: prompts/hello.prompt.md
    type: prompt
`;
const REASON = 'target "kiro-ws" (kiro) cannot install this content';
const HOOK_SKIP = { bundleId: 'sample-mixed', target: 'kiro-ws', path: 'hooks/pre-commit.hook.json', code: 'BUNDLE.UNSUPPORTED_CONTENT', reason: REASON };

interface ProfileOutput {
  status: string;
  data: { skipped?: unknown[] } | null;
  warnings: string[];
  errors: { code: string; message: string; hint?: string }[];
}

describe.each(['install', 'activate'] as const)('profile %s --skip-unsupported', (command) => {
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
  const json = (stdout: string): ProfileOutput => JSON.parse(stdout) as ProfileOutput;
  const kiroFiles = async (): Promise<string[]> => {
    try {
      return (await readdir(path.join(repoRoot, '.kiro'), { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(repoRoot, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
        .toSorted();
    } catch {
      return [];
    }
  };
  const recordedFiles = async (): Promise<string[]> => {
    const record = await readRecord<{ bundles: Record<string, { tools: Record<string, { files: { path: string }[] }> }> }>(repoRoot);
    return record.bundles['sample-mixed'].tools.kiro.files.map((file) => file.path);
  };

  const useHub = async (bundleFiles: Record<string, string>): Promise<void> => {
    const bundleDir = path.join(workspace, 'bundle');
    for (const [file, content] of Object.entries(bundleFiles)) {
      await mkdir(path.dirname(path.join(bundleDir, file)), { recursive: true });
      await writeFile(path.join(bundleDir, file), content);
    }
    const hubConfigFile = path.join(workspace, 'hub-config.yml');
    await writeFile(hubConfigFile, `version: 1.0.0
metadata:
  name: Local Hub
  description: Hub with a local bundle
  maintainer: test
  updatedAt: '2026-01-01T00:00:00Z'
sources:
  - id: local-src
    name: Local Source
    type: local
    url: ${bundleDir}
    enabled: true
    priority: 0
profiles:
  - id: mixed-profile
    name: Mixed
    description: A bundle with a prompt and a hook
    bundles:
      - id: sample-mixed
        version: latest
        source: local-src
        required: true
`);
    expect((await run(['hub', 'add', '--type', 'local', '--location', hubConfigFile, '--id', 'local-hub', '-o', 'json'])).exitCode).toBe(0);
  };

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'cli-profile-skip-unsupported-'));
    repoRoot = path.join(workspace, 'repo');
    await mkdir(repoRoot, { recursive: true });
    await initGitRoot(repoRoot);
    await useHub({
      'deployment-manifest.yml': MANIFEST,
      'prompts/hello.prompt.md': '# Hello\n',
      'hooks/pre-commit.hook.json': '{"hooks":{}}\n'
    });
    expect((await run(['target', 'add', 'kiro-ws', '--type', 'kiro', '--scope', 'repository', '--workspace-root', repoRoot, '-o', 'json'])).exitCode).toBe(0);
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('fails the bundle, writes nothing and points to the flag without it', async () => {
    const result = await run(['profile', command, 'mixed-profile', '--target', 'kiro-ws', '-o', 'json']);

    expect(result.exitCode).toBe(1);
    const error = json(result.stdout).errors[0];
    expect(error).toMatchObject({ code: 'HUB.REQUIRED_BUNDLE_MISSING' });
    expect(error.message).toContain('hooks/pre-commit.hook.json');
    expect(error.hint).toContain('--skip-unsupported');
    expect(await kiroFiles()).toEqual([]);
  });

  it('installs the supported items, lists the skipped ones in JSON and records only what it wrote', async () => {
    const result = await run(['profile', command, 'mixed-profile', '--target', 'kiro-ws', '--skip-unsupported', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    const output = json(result.stdout);
    expect(output.status).toBe('warning');
    expect(output.data?.skipped).toEqual([HOOK_SKIP]);
    expect(output.warnings).toContain(`skipped hooks/pre-commit.hook.json from sample-mixed (kiro-ws): ${REASON}`);
    expect(await kiroFiles()).toEqual(['.kiro/steering/hello.prompt.md']);
    expect(await recordedFiles()).toEqual(['.kiro/steering/hello.prompt.md']);
  });

  it('lists the skipped items in text output and warns on stderr', async () => {
    const result = await run(['profile', command, 'mixed-profile', '--target', 'kiro-ws', '--skip-unsupported']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.stdout).toContain(`  Skipped:\n    - sample-mixed (kiro-ws): hooks/pre-commit.hook.json: ${REASON}\n`);
    expect(result.stderr).toContain(`warning: skipped hooks/pre-commit.hook.json from sample-mixed (kiro-ws): ${REASON}\n`);
  });

  it('still fails a bundle the target supports none of', async () => {
    await rm(path.join(workspace, 'bundle'), { recursive: true });
    await useHub({
      'deployment-manifest.yml': 'id: sample-mixed\nversion: 1.0.0\nname: Sample Mixed\n',
      'hooks/pre-commit.hook.json': '{"hooks":{}}\n'
    });

    const result = await run(['profile', command, 'mixed-profile', '--target', 'kiro-ws', '--skip-unsupported', '-o', 'json']);

    expect(result.exitCode).toBe(1);
    const error = json(result.stdout).errors[0];
    expect(error).toMatchObject({ code: 'HUB.REQUIRED_BUNDLE_MISSING' });
    expect(error.hint).not.toContain('--skip-unsupported');
    expect(await kiroFiles()).toEqual([]);
  });

  it('records the skipped items, and a replay without the flag leaves them out again (#772)', async () => {
    expect((await run(['profile', command, 'mixed-profile', '--target', 'kiro-ws', '--skip-unsupported', '-o', 'json'])).exitCode).toBe(0);
    const record = await readRecord<{ bundles: Record<string, { tools: Record<string, { skipped?: unknown }> }> }>(repoRoot);
    await rm(path.join(repoRoot, '.kiro'), { recursive: true });

    const replay = await run(['install', '-o', 'json']);

    expect(record.bundles['sample-mixed'].tools.kiro.skipped).toEqual([{ path: 'hooks/pre-commit.hook.json', code: 'BUNDLE.UNSUPPORTED_CONTENT' }]);
    expect(replay.exitCode, replay.stdout).toBe(0);
    expect((JSON.parse(replay.stdout) as { data: { failures: unknown[] } }).data.failures).toEqual([]);
    expect(await kiroFiles()).toEqual(['.kiro/steering/hello.prompt.md']);
  });

  it('leaves the recorded items out again when run a second time without the flag, and keeps them recorded (#772)', async () => {
    expect((await run(['profile', command, 'mixed-profile', '--target', 'kiro-ws', '--skip-unsupported', '-o', 'json'])).exitCode).toBe(0);

    const again = await run(['profile', command, 'mixed-profile', '--target', 'kiro-ws', '-o', 'json']);

    expect(again.exitCode, again.stdout).toBe(0);
    const record = await readRecord<{ bundles: Record<string, { tools: Record<string, { skipped?: unknown }> }> }>(repoRoot);
    expect(record.bundles['sample-mixed'].tools.kiro.skipped).toEqual([{ path: 'hooks/pre-commit.hook.json', code: 'BUNDLE.UNSUPPORTED_CONTENT' }]);
    expect(await kiroFiles()).toEqual(['.kiro/steering/hello.prompt.md']);
  });

  it('saves a longer skip list from a same-version run, so a replay leaves those items out too (#772)', async () => {
    await rm(path.join(workspace, 'bundle'), { recursive: true });
    await useHub({
      'deployment-manifest.yml': `${MANIFEST}  - id: style\n    name: Style\n    file: instructions/style.instructions.md\n    type: instructions\n`,
      'prompts/hello.prompt.md': '# Hello\n',
      'instructions/style.instructions.md': '# Style\n',
      'hooks/pre-commit.hook.json': '{"hooks":{}}\n'
    });
    expect((await run(['profile', command, 'mixed-profile', '--target', 'kiro-ws', '--skip-unsupported', '-o', 'json'])).exitCode).toBe(0);
    const configFile = path.join(repoRoot, 'ai-primitives-hub.yml');
    const config = load(await readFile(configFile, 'utf8')) as { targets: { allowedKinds?: string[] }[] };
    for (const target of config.targets) {
      target.allowedKinds = ['prompt'];
    }
    await writeFile(configFile, dump(config));
    expect((await run(['profile', command, 'mixed-profile', '--target', 'kiro-ws', '--skip-unsupported', '-o', 'json'])).exitCode).toBe(0);
    const record = await readRecord<{ bundles: Record<string, { tools: Record<string, { skipped?: { path: string }[] }> }> }>(repoRoot);
    await rm(path.join(repoRoot, '.kiro'), { recursive: true });

    const replay = await run(['install', '-o', 'json']);

    expect(record.bundles['sample-mixed'].tools.kiro.skipped?.map((item) => item.path)).toEqual(['hooks/pre-commit.hook.json', 'instructions/style.instructions.md']);
    expect((JSON.parse(replay.stdout) as { data: { failures: unknown[] } }).data.failures).toEqual([]);
  });

  it('a replay still fails on another item the target cannot hold (#772)', async () => {
    expect((await run(['profile', command, 'mixed-profile', '--target', 'kiro-ws', '--skip-unsupported', '-o', 'json'])).exitCode).toBe(0);
    await writeFile(path.join(workspace, 'bundle', 'hooks', 'post-commit.hook.json'), '{"hooks":{}}\n');
    await rm(path.join(repoRoot, '.kiro'), { recursive: true });

    const replay = await run(['install', '-o', 'json']);

    const failures = (JSON.parse(replay.stdout) as { data: { failures: { bundleId: string; reason: string }[] } }).data.failures;
    expect(failures).toEqual([expect.objectContaining({ bundleId: 'sample-mixed', reason: 'target cannot install bundle content: hooks/post-commit.hook.json' })]);
    expect(await kiroFiles()).toEqual([]);
  });

  it('records the files a same-version run adds once the target holds more of the bundle', async () => {
    await rm(path.join(workspace, 'bundle'), { recursive: true });
    await useHub({
      'deployment-manifest.yml': `${MANIFEST}  - id: style\n    name: Style\n    file: instructions/style.instructions.md\n    type: instructions\n`,
      'prompts/hello.prompt.md': '# Hello\n',
      'instructions/style.instructions.md': '# Style\n'
    });
    const configFile = path.join(repoRoot, 'ai-primitives-hub.yml');
    const withKinds = async (allowedKinds: string[] | undefined): Promise<void> => {
      const config = load(await readFile(configFile, 'utf8')) as { targets: { name: string; allowedKinds?: string[] }[] };
      for (const target of config.targets) {
        if (allowedKinds === undefined) {
          delete target.allowedKinds;
        } else {
          target.allowedKinds = allowedKinds;
        }
      }
      await writeFile(configFile, dump(config));
    };
    await withKinds(['prompt']);
    expect((await run(['profile', command, 'mixed-profile', '--target', 'kiro-ws', '--skip-unsupported', '-o', 'json'])).exitCode).toBe(0);
    expect(await recordedFiles()).toEqual(['.kiro/steering/hello.prompt.md']);

    await withKinds(undefined);
    const again = await run(['profile', command, 'mixed-profile', '--target', 'kiro-ws', '--skip-unsupported', '-o', 'json']);

    expect(again.exitCode, again.stdout).toBe(0);
    expect((await recordedFiles()).toSorted()).toEqual(['.kiro/steering/hello.prompt.md', '.kiro/steering/style.instructions.md']);
  });

  it('keeps an edited file that a later same-version run skips, with its record entry', async () => {
    await rm(path.join(workspace, 'bundle'), { recursive: true });
    await useHub({
      'deployment-manifest.yml': `${MANIFEST}  - id: style\n    name: Style\n    file: instructions/style.instructions.md\n    type: instructions\n`,
      'prompts/hello.prompt.md': '# Hello\n',
      'instructions/style.instructions.md': '# Style\n'
    });
    expect((await run(['profile', command, 'mixed-profile', '--target', 'kiro-ws', '-o', 'json'])).exitCode).toBe(0);
    const style = path.join(repoRoot, '.kiro', 'steering', 'style.instructions.md');
    await writeFile(style, '# My edited style\n');
    const configFile = path.join(repoRoot, 'ai-primitives-hub.yml');
    const config = load(await readFile(configFile, 'utf8')) as { targets: { allowedKinds?: string[] }[] };
    for (const target of config.targets) {
      target.allowedKinds = ['prompt'];
    }
    await writeFile(configFile, dump(config));

    const again = await run(['profile', command, 'mixed-profile', '--target', 'kiro-ws', '--skip-unsupported', '-o', 'json']);

    expect(again.exitCode, again.stdout).toBe(0);
    expect(await readFile(style, 'utf8')).toBe('# My edited style\n');
    if (command === 'install') {
      expect((await recordedFiles()).toSorted()).toEqual(['.kiro/steering/hello.prompt.md', '.kiro/steering/style.instructions.md']);
    }
  });

  it('records files a same-version run adds while it skips others, keeping the skipped ones recorded', async () => {
    await rm(path.join(workspace, 'bundle'), { recursive: true });
    await useHub({
      'deployment-manifest.yml': `${MANIFEST}  - id: style\n    name: Style\n    file: instructions/style.instructions.md\n    type: instructions\n`
        + '  - id: helper\n    name: Helper\n    file: agents/helper.agent.md\n    type: agent\n',
      'prompts/hello.prompt.md': '# Hello\n',
      'instructions/style.instructions.md': '# Style\n',
      'agents/helper.agent.md': '# Helper\n'
    });
    const configFile = path.join(repoRoot, 'ai-primitives-hub.yml');
    const withKinds = async (allowedKinds: string[]): Promise<void> => {
      const config = load(await readFile(configFile, 'utf8')) as { targets: { allowedKinds?: string[] }[] };
      for (const target of config.targets) {
        target.allowedKinds = allowedKinds;
      }
      await writeFile(configFile, dump(config));
    };
    await withKinds(['prompt', 'instructions']);
    expect((await run(['profile', command, 'mixed-profile', '--target', 'kiro-ws', '--skip-unsupported', '-o', 'json'])).exitCode).toBe(0);

    await withKinds(['prompt', 'agent']);
    const again = await run(['profile', command, 'mixed-profile', '--target', 'kiro-ws', '--skip-unsupported', '-o', 'json']);

    expect(again.exitCode, again.stdout).toBe(0);
    const recorded = await recordedFiles();
    expect(recorded).toContain('.kiro/steering/hello.prompt.md');
    expect(recorded.some((file) => file.startsWith('.kiro/agents/'))).toBe(true);
    if (command === 'install') {
      expect(recorded).toContain('.kiro/steering/style.instructions.md');
      expect(await readFile(path.join(repoRoot, '.kiro', 'steering', 'style.instructions.md'), 'utf8')).toBe('# Style\n');
    }
  });
});
