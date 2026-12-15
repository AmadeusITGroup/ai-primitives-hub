/**
 * `install --dry-run` plans the write the install would make and reports
 * what the install would do, without writing: the files it would write,
 * and the same failure for files in the way or content the target cannot
 * hold (#768).
 */
import {
  realpathSync,
} from 'node:fs';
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
  addRepositoryTargets,
  initGitRoot,
  makeRun,
  recordPathIn,
  writeLocalFooBundle,
  writeOldLockfile,
} from '../helpers/install-record-fixtures';

interface Envelope {
  status: string;
  data: {
    dryRun?: boolean;
    files?: string[];
    skipped?: { path: string; code: string; reason: string }[];
    overwritten?: { path: string; reason: string; previousOwner?: string }[];
  } | null;
  errors: { code: string; message: string; hint?: string }[];
}

describe('install --dry-run', () => {
  let workspace = '';
  let fooDir = '';
  let otherDir = '';
  const run = makeRun(() => workspace, [InstallCommand, TargetAddCommand]);
  const prompt = (): string => path.join(workspace, '.github', 'prompts', 'hello.prompt.md');
  const json = (stdout: string): Envelope => JSON.parse(stdout) as Envelope;

  beforeEach(async () => {
    workspace = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'cli-install-dry-run-')));
    await initGitRoot(workspace);
    fooDir = path.join(workspace, 'foo');
    otherDir = path.join(workspace, 'other');
    await writeLocalFooBundle(fooDir);
    await mkdir(path.join(otherDir, 'prompts'), { recursive: true });
    await writeFile(path.join(otherDir, 'deployment-manifest.yml'),
      'id: other\nversion: 1.0.0\nname: Other\nitems:\n  - path: prompts/hello.prompt.md\n    kind: prompt\n');
    await writeFile(path.join(otherDir, 'prompts', 'hello.prompt.md'), '# Other\n');
    await addRepositoryTargets(run, workspace, [['repo-vscode', 'vscode']]);
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('lists the destinations it would write, not the bundle paths, and writes nothing', async () => {
    const result = await run(['install', 'local-foo', '--from', fooDir, '--target', 'repo-vscode', '--dry-run', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(json(result.stdout)).toMatchObject({ status: 'ok', data: { dryRun: true, files: [prompt()], skipped: [] } });
    await expect(readFile(prompt(), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(recordPathIn(workspace), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    {
      name: 'a file another bundle owns',
      setUp: async (): Promise<void> => {
        expect((await run(['install', 'local-foo', '--from', fooDir, '--target', 'repo-vscode', '-o', 'json'])).exitCode).toBe(0);
      },
      bundle: (): string => otherDir,
      bundleId: 'other'
    },
    {
      name: 'a file edited after install',
      setUp: async (): Promise<void> => {
        expect((await run(['install', 'local-foo', '--from', fooDir, '--target', 'repo-vscode', '-o', 'json'])).exitCode).toBe(0);
        await writeFile(prompt(), '# Edited\n');
      },
      bundle: (): string => fooDir,
      bundleId: 'local-foo'
    },
    {
      name: 'a file no bundle installed',
      setUp: async (): Promise<void> => {
        await mkdir(path.dirname(prompt()), { recursive: true });
        await writeFile(prompt(), '# Mine\n');
      },
      bundle: (): string => fooDir,
      bundleId: 'local-foo'
    }
  ])('fails on $name with the error the install gives, and changes nothing', async ({ setUp, bundle, bundleId }) => {
    await setUp();
    const before = await readFile(prompt(), 'utf8');
    const recordBefore = await readFile(recordPathIn(workspace), 'utf8').catch(() => null);

    const dryRun = await run(['install', bundleId, '--from', bundle(), '--target', 'repo-vscode', '--dry-run', '-o', 'json']);
    const real = await run(['install', bundleId, '--from', bundle(), '--target', 'repo-vscode', '-o', 'json']);

    expect(dryRun.exitCode).toBe(1);
    expect(json(dryRun.stdout).errors).toEqual(json(real.stdout).errors);
    expect(json(dryRun.stdout).errors[0]).toMatchObject({
      code: 'BUNDLE.DESTINATION_CONFLICT',
      hint: expect.stringContaining('--force'),
      context: { conflictingFiles: [expect.objectContaining({ path: prompt(), reason: expect.any(String) })] }
    });
    expect(await readFile(prompt(), 'utf8')).toBe(before);
    expect(await readFile(recordPathIn(workspace), 'utf8').catch(() => null)).toBe(recordBefore);
  });

  it('treats the files an older lockfile lists for the bundle as the install does, and migrates nothing', async () => {
    await mkdir(path.dirname(prompt()), { recursive: true });
    await writeFile(prompt(), '# From an earlier release\n');
    const oldLock = path.join(workspace, 'prompt-registry.lock.json');
    const oldText = await writeOldLockfile(oldLock, { 'local-foo': { version: '0.9.0', files: ['.github/prompts/hello.prompt.md'] } });

    const dryRun = await run(['install', 'local-foo', '--from', fooDir, '--target', 'repo-vscode', '--dry-run', '-o', 'json']);

    expect(dryRun.exitCode, dryRun.stdout).toBe(0);
    expect(json(dryRun.stdout).data?.files).toContain(prompt());
    expect(await readFile(oldLock, 'utf8')).toBe(oldText);
    expect(await readFile(recordPathIn(workspace), 'utf8').catch(() => null)).toBeNull();
    expect(await readFile(prompt(), 'utf8')).toBe('# From an earlier release\n');
    expect((await run(['install', 'local-foo', '--from', fooDir, '--target', 'repo-vscode', '-o', 'json'])).exitCode).toBe(0);
  });

  it('with --force, lists the files it would replace and changes nothing', async () => {
    expect((await run(['install', 'local-foo', '--from', fooDir, '--target', 'repo-vscode', '-o', 'json'])).exitCode).toBe(0);
    const recordBefore = await readFile(recordPathIn(workspace), 'utf8');

    const result = await run(['install', 'other', '--from', otherDir, '--target', 'repo-vscode', '--dry-run', '--force', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(json(result.stdout)).toMatchObject({
      status: 'warning',
      data: { files: [prompt()], overwritten: [{ path: prompt(), reason: 'owned-by-another-bundle', previousOwner: 'local-foo' }] }
    });
    expect(await readFile(prompt(), 'utf8')).toBe('# Hello Prompt\n');
    expect(await readFile(recordPathIn(workspace), 'utf8')).toBe(recordBefore);
  });

  it('prints the files it would replace and skip in text output', async () => {
    expect((await run(['install', 'local-foo', '--from', fooDir, '--target', 'repo-vscode', '-o', 'json'])).exitCode).toBe(0);

    const result = await run(['install', 'other', '--from', otherDir, '--target', 'repo-vscode', '--dry-run', '--force']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('Dry run: would install other@1.0.0 (1 file) into target "repo-vscode".\n'
      + 'Would replace:\n'
      + `  - ${prompt()} (owned by local-foo)\n`);
  });
});

describe('install --dry-run on content the target cannot hold', () => {
  let workspace = '';
  let bundleDir = '';
  const run = makeRun(() => workspace, [InstallCommand, TargetAddCommand]);
  const json = (stdout: string): Envelope => JSON.parse(stdout) as Envelope;
  const reason = 'target "kiro-ws" (kiro) cannot install this content';

  beforeEach(async () => {
    workspace = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'cli-install-dry-run-kiro-')));
    await initGitRoot(workspace);
    bundleDir = path.join(workspace, 'bundle');
    await mkdir(path.join(bundleDir, 'prompts'), { recursive: true });
    await mkdir(path.join(bundleDir, 'hooks'), { recursive: true });
    await writeFile(path.join(bundleDir, 'deployment-manifest.yml'),
      'id: sample-mixed\nversion: 1.0.0\nname: Sample Mixed\nprompts:\n  - id: hello\n    name: Hello\n    file: prompts/hello.prompt.md\n    type: prompt\n');
    await writeFile(path.join(bundleDir, 'prompts', 'hello.prompt.md'), '# Hello\n');
    await writeFile(path.join(bundleDir, 'hooks', 'pre-commit.hook.json'), '{"hooks":{}}\n');
    await addRepositoryTargets(run, workspace, [['kiro-ws', 'kiro']]);
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('fails as the install does without --skip-unsupported', async () => {
    const dryRun = await run(['install', '--from', bundleDir, '--target', 'kiro-ws', '--dry-run', '-o', 'json']);
    const real = await run(['install', '--from', bundleDir, '--target', 'kiro-ws', '-o', 'json']);

    expect(dryRun.exitCode).toBe(1);
    expect(json(dryRun.stdout).errors).toEqual(json(real.stdout).errors);
    expect(json(dryRun.stdout).errors[0]).toMatchObject({ code: 'BUNDLE.UNSUPPORTED_CONTENT' });
  });

  it('lists what it would skip with --skip-unsupported', async () => {
    const result = await run(['install', '--from', bundleDir, '--target', 'kiro-ws', '--dry-run', '--skip-unsupported', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(json(result.stdout)).toMatchObject({
      status: 'warning',
      data: {
        files: [path.join(workspace, '.kiro', 'steering', 'hello.prompt.md')],
        skipped: [{ path: 'hooks/pre-commit.hook.json', code: 'BUNDLE.UNSUPPORTED_CONTENT', reason }]
      }
    });
  });
});
