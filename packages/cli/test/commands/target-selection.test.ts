/**
 * Contract tests for target selection without `target-state.json`, run with
 * real commands in a temp git repository and home folder.
 */
import {
  realpathSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import {
  cp,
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
  resolveUserConfigPaths,
} from '@ai-primitives-hub/app';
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
  InitCommand,
} from '../../src/commands/init';
import {
  InstallCommand,
} from '../../src/commands/install';
import {
  StatusCommand,
} from '../../src/commands/status';
import {
  TargetAddCommand,
} from '../../src/commands/target-add';
import {
  TargetRemoveCommand,
} from '../../src/commands/target-remove';
import {
  UninstallCommand,
} from '../../src/commands/uninstall';
import {
  UpdateCommand,
} from '../../src/commands/update';
import {
  createTestContext,
  prepareRecordSelection,
  runCommand,
  targetAtLockedDirectory,
  withInstallRecordLock,
  withInstallRecordLocks,
} from '../../src/framework';
import {
  createLegacyReleaseArchive,
  writeReleaseArchive,
} from '../fixtures/release-archives';
import {
  initGitRoot,
  readInstallRecord,
  userRecordPath,
  writeLocalFooBundle,
  writeOldLockfile,
} from '../helpers/install-record-fixtures';

const COMMAND_CLASSES = [TargetAddCommand, TargetRemoveCommand, InstallCommand, UninstallCommand, UpdateCommand, StatusCommand, InitCommand];
const OLD_STATE_LINE = 'The last used target (.ai-primitives-hub/target-state.json) is no longer used; pass --target.';
const OLD_STATE_TEXT = '{"targets":{"copilot":{"targetName":"copilot","lastInstalledBundles":[],"lastUsedAt":"2026-01-01T00:00:00Z"}}}\n';

interface Envelope<T> {
  status: string;
  data: T;
  warnings?: string[];
  errors?: { code: string; message: string; hint?: string }[];
}

describe('target selection without target-state.json', () => {
  let root: string;
  let repo: string;
  let home: string;
  let bundle: string;

  const env = (): Record<string, string> => ({
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    AI_PRIMITIVES_HUB_SKIP_NETWORK: '1'
  });
  const run = (argv: string[]): ReturnType<typeof runCommand> =>
    runCommand(argv, { commandClasses: COMMAND_CLASSES, context: { cwd: repo, fs: new NodeFileSystem(), env: env() } });
  const ok = async (argv: string[]): Promise<void> => {
    const result = await run(argv);
    expect(result.exitCode, `${argv.join(' ')}\n${result.stdout}${result.stderr}`).toBe(0);
  };
  const json = <T>(stdout: string): Envelope<T> => JSON.parse(stdout) as Envelope<T>;

  const userRecord = (): string => userRecordPath(env());
  const repoRecord = (): string => path.join(repo, 'ai-primitives-hub.lock.json');
  const oldRepoLock = (): string => path.join(repo, 'prompt-registry.lock.json');
  const userTargetDir = (): string => path.join(home, 'target');
  const statePath = (): string => path.join(repo, '.ai-primitives-hub', 'target-state.json');
  const exists = (file: string): Promise<boolean> => readFile(file).then(() => true, () => false);

  /**
   * Every file under a folder, by relative path, as base64.
   * @param dir Folder to read.
   */
  const tree = async (dir: string): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) {
        if (entry.name === '.aiph.sqlite') {
          continue;
        }
        const file = path.join(entry.parentPath, entry.name);
        out[path.relative(dir, file)] = (await readFile(file)).toString('base64');
      }
    }
    return out;
  };

  /**
   * Configure targets: `copilot-cli` at user level, other types at repository scope.
   * @param targets Target name and type pairs.
   */
  const addTargets = async (targets: [string, string][]): Promise<void> => {
    for (const [name, type] of targets) {
      await ok(type === 'copilot-cli'
        ? ['target', 'add', name, '--type', type, '--path', userTargetDir(), '-o', 'json']
        : ['target', 'add', name, '--type', type, '--scope', 'repository', '--workspace-root', repo, '-o', 'json']);
    }
  };

  /**
   * Write a 2.0.0 lockfile.
   * @param file Absolute path.
   * @param bundles Bundle id → its single root-relative file.
   */
  const writeOldLock = async (file: string, bundles: Record<string, string>): Promise<void> => {
    await writeOldLockfile(
      file,
      Object.fromEntries(Object.entries(bundles).map(([id, filePath]) => [id, { version: '1.0.0', files: [filePath], sourceId: 'local-bundle' }])),
      Object.keys(bundles).length === 0 ? {} : { 'local-bundle': { type: 'local', url: bundle } }
    );
  };

  beforeEach(async () => {
    root = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'cli-target-selection-')));
    repo = path.join(root, 'repo');
    home = path.join(root, 'home');
    // Inside home, so the user level's source trust gate accepts the local source.
    bundle = path.join(home, 'bundle');
    await initGitRoot(repo);
    await mkdir(userTargetDir(), { recursive: true });
    await writeLocalFooBundle(bundle);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')('keeps a repository target on its locked root when the workspace symlink is retargeted', async () => {
    const replacement = path.join(root, 'replacement');
    const workspace = path.join(root, 'workspace');
    await initGitRoot(replacement);
    await mkdir(path.join(repo, 'nested'), { recursive: true });
    await mkdir(path.join(replacement, 'nested'), { recursive: true });
    symlinkSync(repo, workspace, 'dir');

    const workspaceDirectory = path.join(workspace, 'nested');
    const ctx = createTestContext({ cwd: workspaceDirectory, env: env() });
    const target = { name: 'repo', type: 'vscode', scope: 'repository', rootPath: workspaceDirectory } as const;
    const lockedTarget = await withInstallRecordLock(ctx, target, async (lockedDirectories) => {
      unlinkSync(workspace);
      symlinkSync(replacement, workspace, 'dir');
      return targetAtLockedDirectory(ctx, target, lockedDirectories);
    });

    expect(lockedTarget.rootPath).toBe(path.join(repo, 'nested'));
  });

  it.skipIf(process.platform === 'win32')('acquires aliased multi-target roots in canonical order and retains both spellings', async () => {
    const first = path.join(root, 'a-repo');
    const second = path.join(root, 'b-repo');
    await initGitRoot(first);
    await initGitRoot(second);
    const firstAlias = path.join(root, 'a-alias');
    const secondAlias = path.join(root, 'b-alias');
    symlinkSync(second, firstAlias, 'dir');
    symlinkSync(first, secondAlias, 'dir');
    const targets = [
      { name: 'one', type: 'vscode', scope: 'repository', rootPath: firstAlias },
      { name: 'two', type: 'kiro', scope: 'repository', rootPath: secondAlias },
      { name: 'duplicate', type: 'vscode', scope: 'repository', rootPath: second }
    ] as const;

    await withInstallRecordLocks(createTestContext({ cwd: repo, env: env() }), targets, async (directories) => {
      expect([...new Set(directories.values())]).toEqual([first, second]);
      expect(directories.get(firstAlias)).toBe(second);
      expect(directories.get(secondAlias)).toBe(first);
      expect(directories.get(first)).toBe(first);
      expect(directories.get(second)).toBe(second);
    });
  });

  it.skipIf(process.platform === 'win32')('reads an absolute lockfile through its held directory after its alias is retargeted', async () => {
    await addTargets([['repo-vscode', 'vscode']]);
    await ok(['install', 'local-foo', '--from', bundle, '--target', 'repo-vscode', '-o', 'json']);
    const replacement = path.join(root, 'replacement');
    await initGitRoot(replacement);
    await writeFile(path.join(replacement, 'ai-primitives-hub.lock.json'), 'not a record');
    const alias = path.join(root, 'record-alias');
    symlinkSync(repo, alias, 'dir');
    const ctx = createTestContext({ cwd: repo, env: env() });
    const target = { name: 'aliased', type: 'vscode', scope: 'repository', rootPath: alias } as const;

    await withInstallRecordLock(ctx, target, async (directories) => {
      unlinkSync(alias);
      symlinkSync(replacement, alias, 'dir');
      const prepared = await prepareRecordSelection(ctx, {
        command: 'install', lockfile: path.join(alias, 'ai-primitives-hub.lock.json')
      }, undefined, undefined, directories);
      expect(prepared.selection.root).toBe(repo);
      expect((await prepared.service.listEntries(prepared.selection.locations)).map((row) => row.bundleId)).toEqual(['local-foo']);
    });
  });

  it.skipIf(process.platform === 'win32').each([
    { command: 'install', legacy: false },
    { command: 'install', legacy: true },
    { command: 'update', legacy: false },
    { command: 'update', legacy: true }
  ])('keeps invocation-relative --lockfile identity from a symlink CWD ($command, legacy: $legacy)', async ({ command, legacy }) => {
    await addTargets([['repo-vscode', 'vscode']]);
    await ok(['install', 'local-foo', '--from', bundle, '--target', 'repo-vscode', '-o', 'json']);
    const aliases = path.join(root, 'aliases');
    await mkdir(aliases);
    const workspace = path.join(aliases, 'project');
    symlinkSync(repo, workspace, 'dir');
    await ok(['target', 'remove', 'repo-vscode', '-o', 'json']);
    await ok(['target', 'add', 'repo-vscode', '--type', 'vscode', '--scope', 'repository', '--workspace-root', workspace, '-o', 'json']);
    const requested = path.join(aliases, 'inputs');
    const other = path.join(root, 'inputs');
    await initGitRoot(requested);
    await initGitRoot(other);
    const filename = legacy ? 'prompt-registry.lock.json' : 'ai-primitives-hub.lock.json';
    const requestedFile = path.join(requested, filename);
    const otherFile = path.join(other, filename);
    if (legacy) {
      await writeOldLock(requestedFile, {});
      await writeOldLock(otherFile, { 'wrong-bundle': '.github/prompts/wrong.prompt.md' });
    } else {
      const record = await readInstallRecord(repoRecord());
      await cp(repoRecord(), otherFile);
      record.bundles = {};
      await writeFile(requestedFile, `${JSON.stringify(record, null, 2)}\n`);
    }
    const requestedBefore = await readFile(requestedFile, 'utf8');
    const otherBefore = await tree(other);

    const result = await runCommand([
      command, '--lockfile', `../inputs/${filename}`,
      ...(command === 'update' ? ['--no-hub-sync'] : []), '-o', 'json'
    ], { commandClasses: COMMAND_CLASSES, context: { cwd: workspace, fs: new NodeFileSystem(), env: env() } });

    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    const data = json<{ records?: string[]; lockfile?: string; replayPlanned?: number; checked?: number }>(result.stdout).data;
    if (command === 'update') {
      expect(data.checked).toBe(0);
    } else if (legacy) {
      expect(data.lockfile).toBe(requestedFile);
      expect(data.replayPlanned).toBe(0);
    } else {
      expect(data.records).toEqual([requestedFile]);
    }
    expect(await readFile(requestedFile, 'utf8')).toBe(requestedBefore);
    expect(await tree(other)).toEqual(otherBefore);
    expect(await exists(path.join(other, '.aiph.sqlite'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('imports the user legacy file from its held directory after its config alias is retargeted', async () => {
    await addTargets([['copilot', 'copilot-cli']]);
    await ok(['install', 'local-foo', '--from', bundle, '--target', 'copilot', '-o', 'json']);
    const record = await readInstallRecord<Record<string, unknown>>(userRecord());
    delete record.importedUserLockfileAt;
    await writeFile(userRecord(), `${JSON.stringify(record, null, 2)}\n`);
    const originalLegacy = resolveUserConfigPaths(env()).userLockfile;
    await writeOldLock(originalLegacy, { 'expected-old': 'prompts/expected.prompt.md' });
    const replacement = path.join(root, 'replacement-config');
    const alias = path.join(root, 'config-alias');
    await mkdir(path.join(replacement, 'ai-primitives-hub'), { recursive: true });
    const runtimeEnv = { ...env(), XDG_CONFIG_HOME: alias };
    symlinkSync(path.join(home, '.config'), alias, 'dir');
    const replacementLegacy = path.join(replacement, 'ai-primitives-hub', path.basename(originalLegacy));
    await writeOldLock(replacementLegacy, { 'wrong-old': 'prompts/wrong.prompt.md' });
    const replacementBefore = await tree(replacement);
    const ctx = createTestContext({ cwd: repo, env: runtimeEnv, fs: new NodeFileSystem() });

    await withInstallRecordLock(ctx, { name: 'copilot', type: 'copilot-cli', scope: 'user', rootPath: userTargetDir() }, async (directories) => {
      unlinkSync(alias);
      symlinkSync(replacement, alias, 'dir');
      const prepared = await prepareRecordSelection(ctx, { command: 'install', scope: 'user', write: true }, undefined, undefined, directories);
      expect((await prepared.service.listEntries(prepared.selection.locations)).map((row) => row.bundleId).toSorted())
        .toEqual(['expected-old', 'local-foo']);
    });

    expect(await tree(replacement)).toEqual(replacementBefore);
    expect((await readInstallRecord(userRecord())).importedUserLockfileAt).toEqual(expect.any(String));
  });

  it.each([false, true])('locks an external --lockfile root before migrating it (explicit target: %s)', async (explicitTarget) => {
    await addTargets([['repo-vscode', 'vscode']]);
    await ok(['install', 'local-foo', '--from', bundle, '--target', 'repo-vscode', '-o', 'json']);
    const external = path.join(root, 'external');
    await initGitRoot(external);
    const record = path.join(external, 'ai-primitives-hub.lock.json');
    await cp(repoRecord(), record);
    const old = path.join(external, 'prompt-registry.lock.json');
    await writeOldLock(old, { 'old-bundle': '.github/prompts/old.prompt.md' });
    const before = await readFile(record, 'utf8');
    const oldBefore = await readFile(old, 'utf8');
    await mkdir(path.join(external, '.aiph.sqlite'));

    const targetFlags = explicitTarget ? ['--target', 'repo-vscode'] : [];
    const result = await run(['install', '--lockfile', record, ...targetFlags, '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(1);
    expect(result.stdout).toContain('RECORD.LOCK_FAILED');
    expect(await exists(old), 'legacy file must not be deleted before its root is locked').toBe(true);
    expect(await readFile(old, 'utf8')).toBe(oldBefore);
    expect(await readFile(record, 'utf8')).toBe(before);
  });

  it.each(['repository', 'user'] as const)('locks the inferred %s replay root before typed-target migration', async (level) => {
    const seedTarget = level === 'repository' ? 'repo-vscode' : 'copilot';
    await addTargets([[seedTarget, level === 'repository' ? 'vscode' : 'copilot-cli']]);
    await ok(['install', 'local-foo', '--from', bundle, '--target', seedTarget, '-o', 'json']);
    const record = level === 'repository' ? repoRecord() : userRecord();
    const old = level === 'repository' ? oldRepoLock() : resolveUserConfigPaths(env()).userLockfile;
    await writeOldLock(old, { 'old-bundle': '.github/prompts/old.prompt.md' });
    const before = await readFile(record, 'utf8');
    const oldBefore = await readFile(old, 'utf8');
    const external = path.join(root, 'external');
    await initGitRoot(external);
    await ok(['target', 'add', 'external', '--type', 'vscode', '--scope', 'repository', '--workspace-root', external, '-o', 'json']);
    const sidecar = path.join(path.dirname(record), '.aiph.sqlite');
    await rm(sidecar);
    await mkdir(sidecar);

    const result = await run(['install', '--target', 'external', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(1);
    expect(result.stdout).toContain('RECORD.LOCK_FAILED');
    expect(await readFile(record, 'utf8')).toBe(before);
    expect(await readFile(old, 'utf8')).toBe(oldBefore);
    expect(await exists(path.join(external, 'ai-primitives-hub.lock.json'))).toBe(false);
  });

  it.each([
    { blocked: false, explicitTarget: false },
    { blocked: false, explicitTarget: true },
    { blocked: true, explicitTarget: false },
    { blocked: true, explicitTarget: true }
  ])('locks an external legacy uninstall through cleanup ($blocked, $explicitTarget)', async ({ blocked, explicitTarget }) => {
    await addTargets([['repo-vscode', 'vscode']]);
    const external = path.join(root, 'external');
    await initGitRoot(external);
    const legacy = path.join(external, 'prompt-registry.lock.json');
    const payload = path.join(repo, '.github', 'prompts', 'old.prompt.md');
    await mkdir(path.dirname(payload), { recursive: true });
    await writeFile(payload, '# Old\n');
    await writeOldLock(legacy, { 'old-bundle': '.github/prompts/old.prompt.md' });
    const before = await tree(root);
    const sidecar = path.join(external, '.aiph.sqlite');
    if (blocked) {
      await mkdir(sidecar);
    }

    const result = await run([
      'uninstall', '--lockfile', legacy,
      ...(explicitTarget ? ['--target', 'repo-vscode'] : []), '-o', 'json'
    ]);

    if (blocked) {
      expect(result.exitCode, result.stdout).toBe(1);
      expect(json<null>(result.stdout).errors?.[0]?.code).toBe('RECORD.LOCK_FAILED');
      expect(await tree(root)).toEqual(before);
      expect(await readdir(sidecar)).toEqual([]);
    } else {
      expect(result.exitCode, result.stdout).toBe(0);
      expect(json<{ uninstalled: number }>(result.stdout).data.uninstalled).toBe(1);
      expect(await exists(payload)).toBe(false);
      expect(await exists(legacy)).toBe(false);
    }
  });

  it('locks the sole inferred update target outside the current repository before migration', async () => {
    const external = path.join(root, 'external');
    await initGitRoot(external);
    await ok(['target', 'add', 'external', '--type', 'vscode', '--scope', 'repository', '--workspace-root', external, '-o', 'json']);
    await ok(['install', 'local-foo', '--from', bundle, '--target', 'external', '-o', 'json']);
    const record = path.join(external, 'ai-primitives-hub.lock.json');
    const old = path.join(external, 'prompt-registry.lock.json');
    await writeOldLock(old, { 'old-bundle': '.github/prompts/old.prompt.md' });
    const before = await readFile(record, 'utf8');
    await rm(path.join(external, '.aiph.sqlite'));
    await mkdir(path.join(external, '.aiph.sqlite'));

    const result = await run(['update', '--no-hub-sync', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(1);
    expect(result.stdout).toContain('RECORD.LOCK_FAILED');
    expect(await exists(old)).toBe(true);
    expect(await readFile(record, 'utf8')).toBe(before);
  });

  it.each([
    { blocked: false, explicitTarget: false },
    { blocked: false, explicitTarget: true },
    { blocked: true, explicitTarget: false },
    { blocked: true, explicitTarget: true }
  ])('previews an update without touching the lifecycle sidecar ($blocked, $explicitTarget)', async ({ blocked, explicitTarget }) => {
    await addTargets([['repo-vscode', 'vscode']]);
    const localBundle = path.join(repo, 'bundle');
    await cp(bundle, localBundle, { recursive: true });
    await ok(['install', 'local-foo', '--from', localBundle, '--target', 'repo-vscode', '-o', 'json']);
    const sidecars = [repo, path.dirname(userRecord())].map((directory) => path.join(directory, '.aiph.sqlite'));
    for (const sidecar of sidecars) {
      await rm(sidecar, { force: true });
      if (blocked) {
        await mkdir(sidecar, { recursive: true });
      }
    }
    const before = await tree(root);

    const result = await run([
      'update', '--dry-run', '--no-hub-sync',
      ...(explicitTarget ? ['--target', 'repo-vscode'] : []), '-o', 'json'
    ]);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(await tree(root)).toEqual(before);
    for (const sidecar of sidecars) {
      if (blocked) {
        expect(await readdir(sidecar)).toEqual([]);
      } else {
        expect(await exists(sidecar)).toBe(false);
      }
    }
  });

  it.each([false, true])('rejects a legacy replay preview before touching files or sidecars (blocked: %s)', async (blocked) => {
    await addTargets([['repo-vscode', 'vscode']]);
    await ok(['install', 'local-foo', '--from', bundle, '--target', 'repo-vscode', '-o', 'json']);
    const legacy = path.join(root, 'legacy.lock.json');
    await writeOldLock(legacy, { 'local-foo': '.github/prompts/hello.prompt.md' });
    const sidecars = [repo, path.dirname(userRecord()), root].map((directory) => path.join(directory, '.aiph.sqlite'));
    for (const sidecar of sidecars) {
      await rm(sidecar, { force: true });
      if (blocked) {
        await mkdir(sidecar, { recursive: true });
      }
    }
    const before = await tree(root);

    const result = await run(['install', '--lockfile', legacy, '--target', 'repo-vscode', '--dry-run', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(1);
    expect(json<null>(result.stdout).errors?.[0]?.code).toBe('USAGE.INVALID_FLAG');
    expect(await tree(root)).toEqual(before);
    for (const sidecar of sidecars) {
      if (blocked) {
        expect(await readdir(sidecar)).toEqual([]);
      } else {
        expect(await exists(sidecar)).toBe(false);
      }
    }
  });

  it.each(['user', 'repository'] as const)('locks only the inferred local install target (blocked level: %s)', async (blockedLevel) => {
    await addTargets([['repo-vscode', 'vscode']]);
    const sidecar = path.join(blockedLevel === 'user' ? path.dirname(userRecord()) : repo, '.aiph.sqlite');
    await mkdir(sidecar, { recursive: true });

    const result = await run(['install', '--from', bundle, '-o', 'json']);

    if (blockedLevel === 'user') {
      expect(result.exitCode, result.stdout).toBe(0);
      expect((await readInstallRecord(repoRecord())).bundles).toHaveProperty('local-foo');
      expect(await readFile(path.join(repo, '.github', 'prompts', 'hello.prompt.md'), 'utf8')).toBe('# Hello Prompt\n');
    } else {
      expect(result.exitCode, result.stdout).toBe(1);
      expect(json<null>(result.stdout).errors?.[0]?.code).toBe('RECORD.LOCK_FAILED');
      expect(await exists(repoRecord())).toBe(false);
      expect(await exists(path.join(repo, '.github', 'prompts', 'hello.prompt.md'))).toBe(false);
    }
    expect(await readdir(sidecar)).toEqual([]);
    expect(await exists(userRecord())).toBe(false);
  });

  it.each([false, true])('previews a local install without touching the lifecycle sidecar (blocked: %s)', async (blocked) => {
    await addTargets([['repo-vscode', 'vscode']]);
    if (blocked) {
      await mkdir(path.join(repo, '.aiph.sqlite'));
    }

    const result = await run(['install', '--from', bundle, '--target', 'repo-vscode', '--dry-run', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(json<{ dryRun: boolean }>(result.stdout).data.dryRun).toBe(true);
    expect((await readdir(repo)).includes('.aiph.sqlite')).toBe(blocked);
    expect(await exists(repoRecord())).toBe(false);
    expect(await exists(path.join(repo, '.github', 'prompts', 'hello.prompt.md'))).toBe(false);
  });

  describe('two targets and no --target', () => {
    beforeEach(async () => {
      await addTargets([['copilot', 'copilot-cli'], ['repo-kiro', 'kiro']]);
      // Older files a failing command must leave as they are.
      await ok(['install', 'local-foo', '--from', bundle, '--target', 'copilot', '-o', 'json']);
      const record = await readInstallRecord<Record<string, unknown>>(userRecord());
      delete record.importedUserLockfileAt;
      await writeFile(userRecord(), `${JSON.stringify(record, null, 2)}\n`);
      await writeOldLock(resolveUserConfigPaths(env()).userLockfile, { 'old-user': 'prompts/old.prompt.md' });
      await writeOldLock(oldRepoLock(), {});
      await mkdir(path.dirname(statePath()), { recursive: true });
      await writeFile(statePath(), OLD_STATE_TEXT);
    });

    it.each([
      ['install <bundle-id>', ['install', 'local-foo']],
      ['install --from', ['install', 'local-foo', '--from', '<bundle>']],
      ['install --source', ['install', '--source', 'some-hub']],
      ['install --lockfile <2.0.0 file>', ['install', '--lockfile', 'prompt-registry.lock.json']],
      ['uninstall --all', ['uninstall', '--all']],
      ['uninstall --lockfile', ['uninstall', '--lockfile', 'prompt-registry.lock.json']],
      ['old-format update', ['update', '--no-hub-sync']],
      ['old-format uninstall', ['uninstall', '--bundle', 'old-user']]
    ])('%s fails with USAGE.MISSING_FLAG listing both targets and changes nothing', async (_name, argv) => {
      const before = await tree(root);

      const result = await run([...argv.map((arg) => (arg === '<bundle>' ? bundle : arg)), '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(1);
      const [error] = json<null>(result.stdout).errors ?? [];
      expect(error).toMatchObject({ code: 'USAGE.MISSING_FLAG', message: expect.stringContaining('--target <name> is required') });
      expect(error.hint).toContain('Multiple targets configured: copilot, repo-kiro.');
      expect(error.hint).toContain(OLD_STATE_LINE);
      expect(await tree(root)).toEqual(before);
    });
  });

  it('uses the only configured target when no --target is given', async () => {
    await addTargets([['copilot', 'copilot-cli']]);

    const result = await run(['install', 'local-foo', '--from', bundle, '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(json<{ target: string }>(result.stdout).data.target).toBe('copilot');
    expect(await readFile(path.join(userTargetDir(), 'prompts', 'hello.prompt.md'), 'utf8')).toBe('# Hello Prompt\n');
  });

  it.each([true, false])('install, update and uninstall never mention, change or create target-state.json (file present: %s)', async (present) => {
    await addTargets([['copilot', 'copilot-cli'], ['repo-kiro', 'kiro']]);
    if (present) {
      await mkdir(path.dirname(statePath()), { recursive: true });
      await writeFile(statePath(), OLD_STATE_TEXT);
    }

    for (const argv of [
      ['install', 'local-foo', '--from', bundle, '--target', 'copilot'],
      ['update', '--target', 'copilot', '--no-hub-sync'],
      ['uninstall', '--bundle', 'local-foo', '--target', 'copilot']
    ]) {
      const result = await run(argv);
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      expect(result.stdout + result.stderr).not.toContain('target-state');
    }

    expect(present ? await readFile(statePath(), 'utf8') : await exists(statePath())).toBe(present ? OLD_STATE_TEXT : false);
  });

  describe('record-driven uninstall and update with two repository targets', () => {
    const vscodePrompt = (): string => path.join(repo, '.github', 'prompts', 'hello.prompt.md');

    it('uninstalls a bundle recorded for one tool through the target mapped to it', async () => {
      await addTargets([['repo-vscode', 'vscode'], ['repo-kiro', 'kiro']]);
      await ok(['install', 'local-foo', '--from', bundle, '--target', 'repo-vscode', '-o', 'json']);

      const result = await run(['uninstall', '--bundle', 'local-foo', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(json<{ target: string; level: string }>(result.stdout).data).toMatchObject({ target: 'repo-vscode', level: 'repository' });
      expect(await exists(vscodePrompt())).toBe(false);
      expect(await exists(repoRecord())).toBe(false);
    });

    it('fails with USAGE.MISSING_FLAG and removes nothing when no target matches the recorded tool', async () => {
      await addTargets([['repo-vscode', 'vscode'], ['repo-kiro', 'kiro'], ['copilot', 'copilot-cli']]);
      await ok(['install', 'local-foo', '--from', bundle, '--target', 'repo-vscode', '-o', 'json']);
      await ok(['target', 'remove', 'repo-vscode', '-o', 'json']);
      const before = await tree(root);

      const result = await run(['uninstall', '--bundle', 'local-foo', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(1);
      expect(json<null>(result.stdout).errors?.[0]).toMatchObject({
        code: 'USAGE.MISSING_FLAG',
        message: 'uninstall: no vscode target configured; add one with target add, or pass --target'
      });
      expect(await tree(root)).toEqual(before);
    });

    it('uses the first matching target by name and puts the note in warnings', async () => {
      await addTargets([['vscode-b', 'vscode'], ['vscode-a', 'vscode']]);
      await ok(['install', 'local-foo', '--from', bundle, '--target', 'vscode-b', '-o', 'json']);

      const result = await run(['uninstall', '--bundle', 'local-foo', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      const envelope = json<{ target: string }>(result.stdout);
      expect(envelope.data.target).toBe('vscode-a');
      expect(envelope.warnings).toContain('several vscode targets match; using vscode-a');
      expect(await exists(vscodePrompt())).toBe(false);
    });

    it.each([
      ['without --target', []],
      ['with --target', ['--target', 'repo-vscode']],
      ['as a dry run', ['--dry-run']]
    ])('uninstall of the listed versioned id %s also takes the older key of it the record still holds for that tool', async (name, extra) => {
      await addTargets([['repo-vscode', 'vscode'], ['repo-kiro', 'kiro']]);
      const versioned = path.join(home, 'versioned');
      const install = async (version: string, target: string): Promise<void> => {
        await writeReleaseArchive(versioned, createLegacyReleaseArchive({ id: `acme-tools-coll-${version}`, version }));
        await ok(['install', '--from', versioned, '--target', target, '-o', 'json']);
      };
      await install('1.0.0', 'repo-kiro');
      await install('1.0.0', 'repo-vscode');
      const older = (await readInstallRecord(repoRecord())).bundles['acme-tools-coll-1.0.0'].tools.vscode;
      await install('2.0.0', 'repo-vscode');
      // A merge brings vscode's older key back next to the newer one, with a file of its own.
      const oldPrompt = path.join(repo, '.github', 'prompts', 'old.prompt.md');
      await writeFile(oldPrompt, '# Hello Prompt\n');
      older.files = older.files.map((file) => ({ ...file, path: '.github/prompts/old.prompt.md' }));
      const record = await readInstallRecord(repoRecord());
      record.bundles['acme-tools-coll-1.0.0'].tools.vscode = older;
      await writeFile(repoRecord(), `${JSON.stringify(record, null, 2)}\n`);

      const result = await run(['uninstall', '--bundle', 'acme-tools-coll-2.0.0', ...extra, '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      const after = await readInstallRecord(repoRecord());
      if (name === 'as a dry run') {
        expect(json<{ files: string[] }>(result.stdout).data.files).toEqual(['.github/prompts/hello.prompt.md', '.github/prompts/old.prompt.md']);
        expect(after).toEqual(record);
        return;
      }
      expect(Object.entries(after.bundles).map(([key, entry]) => `${key} ${Object.keys(entry.tools).join(',')}`))
        .toEqual(['acme-tools-coll-1.0.0 kiro']);
      expect(await exists(vscodePrompt())).toBe(false);
      expect(await exists(oldPrompt)).toBe(false);
    });

    it('update --dry-run reports old-file-only bundles as per-bundle failures and checks the recorded ones', async () => {
      await addTargets([['repo-vscode', 'vscode'], ['repo-kiro', 'kiro']]);
      await ok(['install', 'local-foo', '--from', bundle, '--target', 'repo-vscode', '-o', 'json']);
      await writeOldLock(oldRepoLock(), { 'old-only': '.github/prompts/old.prompt.md' });
      const before = await tree(root);

      const result = await run(['update', '--dry-run', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(1);
      const { data } = json<{ checked: number; records: string[]; oldFile: { failures: string[] } }>(result.stdout);
      expect(data).toMatchObject({ checked: 1, records: [repoRecord()] });
      expect(data.oldFile.failures).toEqual(['Failed to update old-only: update: --target <name> is required']);
      expect(await tree(root)).toEqual(before);
    });

    it('update --dry-run --commit-mode local-only with one configured target checks the old-file-only bundles with that target', async () => {
      await addTargets([['repo-vscode', 'vscode']]);
      await ok(['install', 'local-foo', '--from', bundle, '--target', 'repo-vscode', '-o', 'json']);
      await writeOldLock(oldRepoLock(), { 'old-only': '.github/prompts/old.prompt.md' });
      const before = await tree(root);

      const result = await run(['update', '--dry-run', '--commit-mode', 'local-only', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      const { data } = json<{ checked: number; oldFile: { lockfile: string; checked: number; failures: string[] } }>(result.stdout);
      expect(data).toMatchObject({ checked: 1, oldFile: { lockfile: oldRepoLock(), checked: 1, failures: [] } });
      expect(await tree(root)).toEqual(before);
    });

    it('removes a lone unknown entry, keeps its files and names the record instead of a target', async () => {
      await addTargets([['repo-vscode', 'vscode'], ['repo-kiro', 'kiro']]);
      const oldPrompt = path.join(repo, '.github', 'prompts', 'old.prompt.md');
      await mkdir(path.dirname(oldPrompt), { recursive: true });
      await writeFile(oldPrompt, '# Old\n');
      await writeOldLock(oldRepoLock(), { 'old-only': '.github/prompts/old.prompt.md' });
      // The install migrates the old file: old-only becomes a lone unknown entry.
      await ok(['install', 'local-foo', '--from', bundle, '--target', 'repo-vscode', '-o', 'json']);

      const result = await run(['uninstall', '--bundle', 'old-only', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      const { data } = json<Record<string, unknown>>(result.stdout);
      expect(data).toMatchObject({ level: 'repository', records: [repoRecord()], tool: 'unknown', kept: ['.github/prompts/old.prompt.md'] });
      expect(data).not.toHaveProperty('target');
      expect(await readFile(oldPrompt, 'utf8')).toBe('# Old\n');
      expect(Object.keys((await readInstallRecord(repoRecord())).bundles)).toEqual(['local-foo']);
    });

    it.each(['text', 'json'])('uninstall --dry-run (%s) of a lone unknown entry names the level and record, no target, and leaves an older file unmigrated', async (format) => {
      await addTargets([['repo-vscode', 'vscode'], ['repo-kiro', 'kiro']]);
      const oldPrompt = path.join(repo, '.github', 'prompts', 'old.prompt.md');
      await mkdir(path.dirname(oldPrompt), { recursive: true });
      await writeFile(oldPrompt, '# Old\n');
      await writeOldLock(oldRepoLock(), { 'old-only': '.github/prompts/old.prompt.md' });
      // The install migrates the old file: old-only becomes a lone unknown entry.
      await ok(['install', 'local-foo', '--from', bundle, '--target', 'repo-vscode', '-o', 'json']);
      // An older release writes the old file again, so a real run would migrate it.
      await writeOldLock(oldRepoLock(), { 'old-later': '.github/prompts/later.prompt.md' });
      const before = await tree(root);
      const argv = ['uninstall', '--bundle', 'old-only', '--dry-run'];

      const result = await run(format === 'json' ? [...argv, '-o', 'json'] : argv);

      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      if (format === 'json') {
        const { data } = json<Record<string, unknown>>(result.stdout);
        expect(data).toMatchObject({ dryRun: true, level: 'repository', records: [repoRecord()], bundle: 'old-only' });
        expect(data).not.toHaveProperty('target');
      } else {
        expect(result.stdout).toContain(`Record: repository ${repoRecord()}\n`);
        expect(result.stdout).not.toContain('Target');
      }
      expect(await tree(root)).toEqual(before);
    });
  });

  describe('the default rule picks the level for update and uninstall without --target', () => {
    beforeEach(async () => {
      await addTargets([['copilot', 'copilot-cli'], ['repo-kiro', 'kiro']]);
      await ok(['install', 'local-foo', '--from', bundle, '--target', 'copilot', '-o', 'json']);
    });

    it.each([
      ['uninstall', 'text'], ['uninstall', 'json'], ['update', 'text'], ['update', 'json']
    ])('%s (%s) in a repository with no record acts on the user level only', async (command, format) => {
      const repoBefore = await tree(repo);
      const argv = command === 'uninstall' ? ['uninstall', '--bundle', 'local-foo'] : ['update', '--no-hub-sync'];

      const result = await run(format === 'json' ? [...argv, '-o', 'json'] : argv);

      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      if (format === 'json') {
        expect(json<{ level: string; records: string[] }>(result.stdout).data).toMatchObject({ level: 'user', records: [userRecord()] });
      } else {
        expect(result.stdout).toContain(`Record: user ${userRecord()}\n`);
      }
      expect(await tree(repo)).toEqual(repoBefore);
      expect(await exists(path.join(userTargetDir(), 'prompts', 'hello.prompt.md'))).toBe(command === 'update');
    });

    it.each(['text', 'json'])('uninstall --dry-run (%s) names the level and record it would change and changes nothing', async (format) => {
      const before = await tree(root);
      const argv = ['uninstall', '--bundle', 'local-foo', '--dry-run'];

      const result = await run(format === 'json' ? [...argv, '-o', 'json'] : argv);

      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      if (format === 'json') {
        expect(json<Record<string, unknown>>(result.stdout).data).toMatchObject({ dryRun: true, level: 'user', records: [userRecord()], target: 'copilot', bundle: 'local-foo' });
      } else {
        expect(result.stdout).toContain(`Record: user ${userRecord()}\n`);
      }
      expect(await tree(root)).toEqual(before);
    });

    it.each([
      ['uninstall --scope repository', ['uninstall', '--bundle', 'local-foo', '--scope', 'repository']],
      ['update --scope repository', ['update', '--scope', 'repository', '--no-hub-sync']],
      ['update --lockfile <repository record>', ['update', '--lockfile', 'ai-primitives-hub.lock.json', '--no-hub-sync']]
    ])('%s acts on the repository record only when the user record holds the bundle too', async (_name, argv) => {
      // The repository level only trusts a local source inside the repository.
      const repoBundle = path.join(repo, 'bundles', 'local-foo');
      await cp(bundle, repoBundle, { recursive: true });
      const repoBaseline = await tree(repo);
      // The repository record holds local-foo for another tool (kiro) than the user record (copilot-cli).
      await ok(['install', 'local-foo', '--from', repoBundle, '--target', 'repo-kiro', '-o', 'json']);
      const homeBefore = await tree(home);

      const result = await run([...argv, '-o', 'json']);

      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      expect(json<{ level: string; records: string[] }>(result.stdout).data).toMatchObject({ level: 'repository', records: [repoRecord()] });
      // The user record and the user target's files stay byte-identical.
      expect(await tree(home)).toEqual(homeBefore);
      if (argv[0] === 'uninstall') {
        expect(await tree(repo)).toEqual(repoBaseline);
      } else {
        const record = await readInstallRecord(repoRecord());
        expect(Object.keys(record.bundles['local-foo'].tools)).toEqual(['kiro']);
      }
    });

    it.each([['uninstall', '--bundle', 'local-foo'], ['update', '--no-hub-sync']])('%s selects the repository level when only an older prompt-registry.lock.json is there', async (...argv) => {
      await writeOldLock(oldRepoLock(), {});
      const before = await tree(root);

      const result = await run([...argv, '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(1);
      expect(json<null>(result.stdout).errors?.[0].code).toBe('USAGE.MISSING_FLAG');
      expect(await tree(root)).toEqual(before);
    });
  });

  describe('init at repository scope', () => {
    const initRepo = ['init', '--target-name', 'repo-vscode', '--target-type', 'vscode', '--scope', 'repository', '--yes', '--skip-index', '-o', 'json'];

    it('creates no record, does not report a lockfile step, and status then uses the user record', async () => {
      const result = await run(initRepo);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(result.stdout).not.toContain('lockfile initialized');
      expect(await exists(repoRecord())).toBe(false);
      expect(await exists(oldRepoLock())).toBe(false);
      const status = await run(['status']);
      expect(status.stdout).toContain(`Record: user ${userRecord()}\n`);
    });

    it('leaves existing records and older files byte-identical', async () => {
      const other = path.join(home, 'other');
      await mkdir(path.join(other, 'prompts'), { recursive: true });
      await writeFile(path.join(other, 'deployment-manifest.yml'),
        'id: other-foo\nversion: 1.0.0\nname: Other Foo\nitems:\n  - path: prompts/other.prompt.md\n    kind: prompt\n');
      await writeFile(path.join(other, 'prompts', 'other.prompt.md'), '# Other\n');
      await ok(['target', 'add', 'repo-vscode', '--type', 'vscode', '--scope', 'repository', '--workspace-root', repo, '-o', 'json']);
      await ok(['install', 'local-foo', '--from', bundle, '--target', 'repo-vscode', '-o', 'json']);
      await ok(['install', 'other-foo', '--from', other, '--target', 'repo-vscode', '--commit-mode', 'local-only', '-o', 'json']);
      await writeOldLock(oldRepoLock(), {});
      const files = [repoRecord(), path.join(repo, 'ai-primitives-hub.local.lock.json'), oldRepoLock()];
      const before = await Promise.all(files.map((file) => readFile(file, 'utf8')));

      const result = await run(initRepo);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(await Promise.all(files.map((file) => readFile(file, 'utf8')))).toEqual(before);
    });
  });
});
