/**
 * `profile activate`/`profile deactivate` end-to-end tests.
 *
 * Uses a real `NodeFileSystem` against a real temp directory (not
 * `createTestContext`'s default in-memory `fs` stub, which rejects every
 * call — see `framework/test-context.ts`'s module doc) because
 * activate/deactivate exercise real file writes/removals across a hub
 * config, a target directory, and the user-scope profile-activation
 * store. Mirrors the fixture/command-sequence already proven correct by
 * `doctor diagnostics`' steps 1-9 and 20-21.
 */
import {
  createHash,
} from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  resolveUserConfigPaths,
} from '@ai-primitives-hub/app';
import {
  LOCAL_RECORD_FILE_NAME,
  RECORD_FILE_NAME,
} from '@ai-primitives-hub/core';
import type {
  ArtifactorySourceIndex,
  HttpClient,
  HttpRequest,
  HttpResponse,
  InstallRecord,
  ProfileActivationState,
  RegistrySource,
  Target,
} from '@ai-primitives-hub/core';
import {
  buildZip,
  NodeFileSystem,
  NodeRecordFs,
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
  vi,
} from 'vitest';
import {
  HubAddCommand,
  HubSyncCommand,
  HubUseCommand,
} from '../../src/commands/hub';
import {
  installBundleWithSource,
  InstallCommand,
} from '../../src/commands/install';
import {
  ProfileActivateCommand,
  ProfileCurrentCommand,
  ProfileDeactivateCommand,
  ProfileInstallCommand,
  ProfileListCommand,
  ProfilePublishCommand,
  ProfileShowCommand,
} from '../../src/commands/profile';
import {
  TargetAddCommand,
} from '../../src/commands/target-add';
import {
  createTestContext,
  runCli,
} from '../../src/framework';
import {
  createGovernedReleaseArchive,
  createLegacyReleaseArchive,
  writeReleaseArchive,
} from '../fixtures/release-archives';
import {
  addRepositoryTargets,
  initGitRoot,
  makeRun,
  readInstallRecord,
  recordPathIn,
  userRecordPath,
  workspaceEnv,
  writeOldLockfile,
} from '../helpers/install-record-fixtures';

const COMMAND_CLASSES = [
  TargetAddCommand,
  HubAddCommand,
  HubUseCommand,
  HubSyncCommand,
  ProfileListCommand,
  ProfileShowCommand,
  ProfileCurrentCommand,
  ProfileActivateCommand,
  ProfileDeactivateCommand,
  ProfileInstallCommand,
  ProfilePublishCommand
];

interface JsonEnvelope<T> {
  status: string;
  data: T;
}

interface ErrorEnvelope {
  errors: {
    code: string;
    message: string;
    hint?: string;
    context?: { conflictingFiles?: { path: string; reason: string; owner?: string }[] };
  }[];
}

describe('profile activate/deactivate', () => {
  let workspace: string;
  let bundleDir: string;
  let targetDir: string;
  let hubConfigFile: string;

  const run = makeRun(() => workspace, COMMAND_CLASSES);

  const parseJson = <T>(stdout: string): JsonEnvelope<T> => JSON.parse(stdout) as JsonEnvelope<T>;

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'cli-profile-test-'));
    bundleDir = path.join(workspace, 'bundle');
    targetDir = path.join(workspace, 'target');
    hubConfigFile = path.join(workspace, 'hub-config.yml');

    await mkdir(targetDir, { recursive: true });
    await writeReleaseArchive(bundleDir, createLegacyReleaseArchive({ id: 'local-foo' }));
    await writeFile(
      hubConfigFile,
      `version: 1.0.0
metadata:
  name: Test Hub
  description: Test hub for profile activate/deactivate
  maintainer: test
  updatedAt: '2026-01-01T00:00:00Z'
sources:
  - id: local-foo-src
    name: Local Foo Source
    type: local
    url: ${bundleDir}
    enabled: true
    priority: 0
    hubId: test-hub
profiles:
  - id: backend
    name: Backend Developer
    description: Test profile
    bundles:
      - id: local-foo
        version: 1.0.0
        source: local-foo-src
        required: true
`
    );

    expect((await run([
      'target', 'add', 'copilot', '--type', 'copilot-cli', '--path', targetDir, '-o', 'json'
    ])).exitCode).toBe(0);
    expect((await run([
      'hub', 'add', '--type', 'local', '--location', hubConfigFile, '--id', 'test-hub', '-o', 'json'
    ])).exitCode).toBe(0);
    expect((await run(['hub', 'use', 'test-hub', '-o', 'json'])).exitCode).toBe(0);
    expect((await run(['hub', 'sync', 'test-hub', '-o', 'json'])).exitCode).toBe(0);
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  describe('profile publish with an unusable profile file (#704)', () => {
    const publish = async (file: string, contents: string, hubId = 'test-hub') => {
      const profileFile = path.join(workspace, file);
      await writeFile(profileFile, contents);
      return run(['profile', 'publish', 'my-profile', '--hub', hubId, '--file', profileFile, '-o', 'json']);
    };

    it('reports an empty profile file instead of crashing', async () => {
      const result = await publish('empty.profile.yml', '');

      expect(result.exitCode, result.stdout).toBe(1);
      const envelope = JSON.parse(result.stdout) as { status: string; errors: { code: string; message: string }[] };
      expect(envelope.status).toBe('error');
      expect(envelope.errors[0].code).toBe('CONFIG.INVALID_PROFILE_YAML');
      expect(envelope.errors[0].message).toContain('empty.profile.yml');
    });

    it('reports a YAML sequence as unusable before looking up the hub', async () => {
      // The hub does not exist: the file error must win over `HUB.NOT_FOUND`.
      const result = await publish('list.profile.yml', '[]\n', 'no-such-hub');

      expect(result.exitCode, result.stdout).toBe(1);
      const envelope = JSON.parse(result.stdout) as { errors: { code: string; message: string }[] };
      expect(envelope.errors[0].code).toBe('CONFIG.INVALID_PROFILE_YAML');
      expect(envelope.errors[0].message).toContain('list.profile.yml');
    });

    it('reports a scalar that YAML turns into an object (a timestamp) as unusable', async () => {
      const result = await publish('date.profile.yml', '2026-11-18\n', 'no-such-hub');

      expect(result.exitCode, result.stdout).toBe(1);
      const envelope = JSON.parse(result.stdout) as { errors: { code: string }[] };
      expect(envelope.errors[0].code).toBe('CONFIG.INVALID_PROFILE_YAML');
    });

    it('still accepts a profile mapping and reaches the hub lookup', async () => {
      const result = await publish('ok.profile.yml', 'id: my-profile\nname: My profile\n', 'no-such-hub');

      expect(result.exitCode).toBe(1);
      const envelope = JSON.parse(result.stdout) as { errors: { code: string }[] };
      expect(envelope.errors[0].code).toBe('HUB.NOT_FOUND');
    });

    it('reports malformed YAML instead of crashing', async () => {
      const result = await publish('bad.profile.yml', 'id: [unclosed\n');

      expect(result.exitCode, result.stdout).toBe(1);
      const envelope = JSON.parse(result.stdout) as { status: string; errors: { code: string; message: string }[] };
      expect(envelope.errors[0].code).toBe('CONFIG.INVALID_PROFILE_YAML');
      expect(envelope.errors[0].message).toContain('bad.profile.yml');
      expect(envelope.errors[0].message).toContain('unexpected end of the stream');
    });
  });

  it('lists the seeded profile', async () => {
    const result = await run(['profile', 'list', '-o', 'json']);
    expect(result.exitCode).toBe(0);
    const envelope = parseJson<{ profiles: { id: string; name: string }[] }>(result.stdout);
    expect(envelope.data.profiles.map((p) => p.id)).toContain('backend');
  });

  it('shows profile details', async () => {
    const result = await run(['profile', 'show', 'backend', '-o', 'json']);
    expect(result.exitCode).toBe(0);
    const envelope = parseJson<{ profile: { id: string; bundles: { id: string }[] } }>(result.stdout);
    expect(envelope.data.profile.id).toBe('backend');
    expect(envelope.data.profile.bundles.map((b) => b.id)).toContain('local-foo');
  });

  it('reports no active profile before activation', async () => {
    const result = await run(['profile', 'current', '-o', 'json']);
    expect(result.exitCode).toBe(0);
    const envelope = parseJson<{ active: null }>(result.stdout);
    expect(envelope.data.active).toBeNull();
  });

  it('activates a profile: installs bundle files to the target and records it as current', async () => {
    const activateResult = await run(['profile', 'activate', 'backend', '--target', 'copilot', '-o', 'json']);
    expect(activateResult.exitCode).toBe(0);
    const activateEnvelope = parseJson<{ hubId: string; profileId: string }>(activateResult.stdout);
    expect(activateEnvelope.data.profileId).toBe('backend');
    expect(activateEnvelope.data.hubId).toBe('test-hub');

    const installed = await readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8');
    expect(installed).toContain('Hello Prompt');

    const currentResult = await run(['profile', 'current', '-o', 'json']);
    expect(currentResult.exitCode).toBe(0);
    const currentEnvelope = parseJson<{ active: { hubId: string; profileId: string } }>(currentResult.stdout);
    expect(currentEnvelope.data.active).toEqual({ hubId: 'test-hub', profileId: 'backend' });
  });

  it('requires --force before profile activation replaces an unrecorded destination', async () => {
    const prompt = path.join(targetDir, 'prompts', 'hello.prompt.md');
    await mkdir(path.dirname(prompt), { recursive: true });
    await writeFile(prompt, '# Personal prompt\n');

    const refused = await run(['profile', 'activate', 'backend', '--target', 'copilot', '-o', 'json']);

    expect(refused.exitCode).toBe(1);
    const error = (JSON.parse(refused.stdout) as ErrorEnvelope).errors[0];
    expect(error.code).toBe('HUB.REQUIRED_BUNDLE_MISSING');
    expect(error.message).toContain(`1 file is in the way: local-foo (copilot): install destination conflict: ${prompt} already exists and is not recorded`);
    expect(error.hint).toContain('Re-run with `--force`');
    expect(error.hint).toContain('earlier CLI or extension release');
    expect(error.hint).not.toContain('required: false');
    expect(error.context?.conflictingFiles).toEqual([{ path: prompt, reason: 'unrecorded-file' }]);
    expect(await readFile(prompt, 'utf8')).toBe('# Personal prompt\n');

    const forced = await run(['profile', 'activate', 'backend', '--target', 'copilot', '--force', '-o', 'json']);

    expect(forced.exitCode, forced.stdout).toBe(0);
    expect(await readFile(prompt, 'utf8')).toContain('Hello Prompt');
  });

  it('lets --force activation take a file another bundle owns and moves it to the profile bundle (#758)', async () => {
    const runWithInstall = makeRun(() => workspace, [...COMMAND_CLASSES, InstallCommand]);
    const otherDir = path.join(workspace, 'other-bundle');
    await writeReleaseArchive(otherDir, createLegacyReleaseArchive({ id: 'other-bundle' }));
    const prompt = path.join(targetDir, 'prompts', 'hello.prompt.md');
    expect((await runWithInstall(['install', 'other-bundle', '--from', otherDir, '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);

    const refused = await run(['profile', 'activate', 'backend', '--target', 'copilot', '-o', 'json']);

    expect(refused.exitCode).toBe(1);
    expect(refused.stdout).toContain('is owned by bundle other-bundle');
    const error = (JSON.parse(refused.stdout) as ErrorEnvelope).errors[0];
    expect(error.code).toBe('HUB.REQUIRED_BUNDLE_MISSING');
    expect(error.hint).toContain('Re-run with `--force`');
    expect(error.hint).not.toContain('earlier CLI or extension release');
    expect(error.context?.conflictingFiles).toEqual([{ path: prompt, reason: 'owned-by-another-bundle', owner: 'other-bundle' }]);

    const forced = await run(['profile', 'activate', 'backend', '--target', 'copilot', '--force', '-o', 'json']);

    expect(forced.exitCode, forced.stdout).toBe(0);
    expect((JSON.parse(forced.stdout) as { warnings?: string[] }).warnings)
      .toContain(`overwrote ${prompt} (was owned by other-bundle)`);
    const record = await readInstallRecord(userRecordPath(workspaceEnv(workspace)));
    expect(record.bundles['other-bundle'].tools['copilot-cli'].files).toEqual([]);
    expect(record.bundles['local-foo'].tools['copilot-cli'].files.map((file) => file.path)).toEqual(['target/prompts/hello.prompt.md']);
  });

  it.skipIf(process.platform === 'win32')('activates a profile with the bundle\'s executable bits (#577)', async () => {
    const script = path.join(bundleDir, 'skills', 'demo', 'scripts', 'run.sh');
    await mkdir(path.dirname(script), { recursive: true });
    await writeFile(script, '#!/bin/sh\necho ok\n');
    await chmod(script, 0o755);
    expect((await run(['hub', 'sync', 'test-hub', '-o', 'json'])).exitCode).toBe(0);

    const activateResult = await run(['profile', 'activate', 'backend', '--target', 'copilot', '-o', 'json']);
    expect(activateResult.exitCode, activateResult.stdout).toBe(0);

    // eslint-disable-next-line no-bitwise -- test reads the POSIX execute bits
    const executable = async (filePath: string): Promise<boolean> => ((await stat(filePath)).mode & 0o111) !== 0;
    expect(await executable(path.join(targetDir, 'skills', 'demo', 'scripts', 'run.sh'))).toBe(true);
    expect(await executable(path.join(targetDir, 'prompts', 'hello.prompt.md'))).toBe(false);
  });

  it('activates a governed profile without writing archive metadata or ignored files', async () => {
    await writeReleaseArchive(bundleDir, createGovernedReleaseArchive({ id: 'local-foo' }));
    expect((await run(['hub', 'sync', 'test-hub', '-o', 'json'])).exitCode).toBe(0);

    const activateResult = await run(['profile', 'activate', 'backend', '--target', 'copilot', '-o', 'json']);
    expect(activateResult.exitCode).toBe(0);

    await expect(readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8'))
      .resolves.toContain('Hello Prompt');
    await expect(readFile(path.join(targetDir, 'README.md'), 'utf8')).rejects.toThrow();
    await expect(readFile(path.join(targetDir, 'LICENSE'), 'utf8')).rejects.toThrow();
    await expect(readFile(path.join(targetDir, 'ignored', 'build', 'cache.pyc'), 'utf8'))
      .rejects.toThrow();

    const env = workspaceEnv(workspace);
    const record = await readInstallRecord(userRecordPath(env));
    expect(record.bundles['local-foo'].tools['copilot-cli'].files.map((file) => file.path)).toEqual([
      'target/prompts/hello.prompt.md'
    ]);
    await expect(readFile(resolveUserConfigPaths(env).userLockfile, 'utf8')).rejects.toThrow();
  });

  it('deactivates a profile: removes installed files and clears the active profile', async () => {
    expect((await run(['profile', 'activate', 'backend', '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);

    const deactivateResult = await run(['profile', 'deactivate', '-o', 'json']);
    expect(deactivateResult.exitCode).toBe(0);
    const deactivateEnvelope = parseJson<{ deactivated: { hubId: string; profileId: string } }>(deactivateResult.stdout);
    expect(deactivateEnvelope.data.deactivated).toEqual({ hubId: 'test-hub', profileId: 'backend' });

    await expect(readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8')).rejects.toThrow();

    const currentResult = await run(['profile', 'current', '-o', 'json']);
    const currentEnvelope = parseJson<{ active: null }>(currentResult.stdout);
    expect(currentEnvelope.data.active).toBeNull();
  });

  it('deactivating with no active profile is a no-op that succeeds', async () => {
    const result = await run(['profile', 'deactivate', '-o', 'json']);
    expect(result.exitCode).toBe(0);
    const envelope = parseJson<{ deactivated: null }>(result.stdout);
    expect(envelope.data.deactivated).toBeNull();
  });

  it('is idempotent across repeated activate/deactivate cycles: leaves no residue', async () => {
    for (let i = 0; i < 2; i += 1) {
      expect((await run(['profile', 'activate', 'backend', '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);
      expect((await run(['profile', 'deactivate', '-o', 'json'])).exitCode).toBe(0);
    }

    await expect(readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8')).rejects.toThrow();
  });

  describe('install record', () => {
    const project = (): string => path.join(workspace, 'project');
    const recordPath = (): string => recordPathIn(project());
    const oldLockPath = (): string => path.join(project(), 'prompt-registry.lock.json');
    const repoPrompt = (): string => path.join(project(), '.github', 'prompts', 'hello.prompt.md');
    const userRecord = (): string => userRecordPath(workspaceEnv(workspace));
    const exists = (file: string): Promise<boolean> => readFile(file).then(() => true, () => false);
    const toolsOf = (record: InstallRecord, bundleId: string): string[] => Object.keys(record.bundles[bundleId]?.tools ?? {});
    // An older 2.0.0 file, as a profile activated with an older release leaves it.
    const writeOldLock = (bundles: Record<string, string>): Promise<string> => writeOldLockfile(
      oldLockPath(),
      Object.fromEntries(Object.entries(bundles).map(([id, file]) => [id, { version: '1.0.0', files: [file], sourceId: 'local-foo-src' }])),
      { 'local-foo-src': { type: 'local', url: bundleDir } }
    );

    beforeEach(async () => {
      await initGitRoot(project());
      await addRepositoryTargets(run, project(), [['repo', 'vscode']]);
    });

    it('records a repository activation in ai-primitives-hub.lock.json and deactivate removes it, never writing prompt-registry.lock.json', async () => {
      const activated = await run(['profile', 'activate', 'backend', '--target', 'repo', '-o', 'json']);

      expect(activated.exitCode, activated.stdout).toBe(0);
      expect(parseJson<{ records: unknown[] }>(activated.stdout).data.records)
        .toEqual([{ target: 'repo', level: 'repository', path: recordPath() }]);
      expect((await readInstallRecord(recordPath())).bundles['local-foo'].tools.vscode.files.map((file) => file.path))
        .toEqual(['.github/prompts/hello.prompt.md']);
      expect(await exists(repoPrompt())).toBe(true);

      const deactivated = await run(['profile', 'deactivate']);

      expect(deactivated.exitCode, deactivated.stdout).toBe(0);
      expect(deactivated.stdout).toContain(`Record: repository ${recordPath()}\n`);
      expect(await exists(repoPrompt())).toBe(false);
      expect(await exists(recordPath()) ? toolsOf(await readInstallRecord(recordPath()), 'local-foo') : []).toEqual([]);
      expect(await exists(oldLockPath())).toBe(false);
    });

    it('records a user activation in the user record and deactivate removes it, never writing the old user lockfile', async () => {
      const activated = await run(['profile', 'activate', 'backend', '--target', 'copilot']);

      expect(activated.exitCode, activated.stdout).toBe(0);
      expect(activated.stdout).toContain(`Record: user ${userRecord()}\n`);
      expect((await readInstallRecord(userRecord())).bundles['local-foo'].tools['copilot-cli'].files.map((file) => file.path))
        .toEqual(['target/prompts/hello.prompt.md']);

      const deactivated = await run(['profile', 'deactivate', '-o', 'json']);

      expect(deactivated.exitCode, deactivated.stdout).toBe(0);
      expect(parseJson<{ records: unknown[] }>(deactivated.stdout).data.records)
        .toEqual([{ target: 'copilot', level: 'user', path: userRecord() }]);
      expect(await exists(path.join(targetDir, 'prompts', 'hello.prompt.md'))).toBe(false);
      expect(toolsOf(await readInstallRecord(userRecord()), 'local-foo')).toEqual([]);
      expect(await exists(resolveUserConfigPaths(workspaceEnv(workspace)).userLockfile)).toBe(false);
    });

    it('migrates an older prompt-registry.lock.json before activating', async () => {
      await writeOldLock({ 'old-only': '.github/prompts/old.prompt.md' });

      const activated = await run(['profile', 'activate', 'backend', '--target', 'repo', '-o', 'json']);

      expect(activated.exitCode, activated.stdout).toBe(0);
      const { migrations } = parseJson<{ migrations: { needsReinstall: unknown[] }[] }>(activated.stdout).data;
      expect(migrations.map((migration) => migration.needsReinstall)).toEqual([[{ bundleId: 'old-only', version: '1.0.0' }]]);
      expect(await exists(oldLockPath())).toBe(false);
      const record = await readInstallRecord(recordPath());
      expect(toolsOf(record, 'old-only')).toEqual(['unknown']);
      expect(toolsOf(record, 'local-foo')).toEqual(['vscode']);
    });

    it('deactivate keeps a profile bundle only an older file lists: entry and files kept, reported as unknown', async () => {
      expect((await run(['profile', 'activate', 'backend', '--target', 'repo', '-o', 'json'])).exitCode).toBe(0);
      // As a profile activated before the record would have left it.
      await rm(recordPath());
      await writeOldLock({ 'local-foo': '.github/prompts/hello.prompt.md' });

      const deactivated = await run(['profile', 'deactivate', '-o', 'json']);

      expect(deactivated.exitCode, deactivated.stdout).toBe(0);
      const envelope = parseJson<{ unknown: unknown[] }>(deactivated.stdout);
      expect(envelope.status).toBe('warning');
      expect(envelope.data.unknown).toEqual([{ bundleId: 'local-foo', target: 'repo', lockfile: recordPath() }]);
      expect(await exists(repoPrompt())).toBe(true);
      expect(toolsOf(await readInstallRecord(recordPath()), 'local-foo')).toEqual(['unknown']);
      expect(await exists(oldLockPath())).toBe(false);
      const current = await run(['profile', 'current', '-o', 'json']);
      expect(parseJson<{ active: null }>(current.stdout).data.active).toBeNull();

      // Activating again records the bundle for the target's tool.
      expect((await run(['profile', 'activate', 'backend', '--target', 'repo', '-o', 'json'])).exitCode).toBe(0);
      expect(toolsOf(await readInstallRecord(recordPath()), 'local-foo')).toEqual(['vscode']);
    });

    it('a record that cannot be read stops the activation before any file is written', async () => {
      await writeFile(recordPath(), 'not json\n');

      const activated = await run(['profile', 'activate', 'backend', '--target', 'repo', '-o', 'json']);

      expect(activated.exitCode).toBe(1);
      expect(activated.stdout).toContain('RECORD.MALFORMED');
      expect(activated.stdout).toContain('profile activate:');
      expect(await exists(repoPrompt())).toBe(false);
      expect(await readFile(recordPath(), 'utf8')).toBe('not json\n');
      const current = await run(['profile', 'current', '-o', 'json']);
      expect(parseJson<{ active: null }>(current.stdout).data.active).toBeNull();
    });

    it('refuses two targets that record the same tool at one level, writing nothing', async () => {
      const otherDir = path.join(workspace, 'other-target');
      await mkdir(otherDir, { recursive: true });
      expect((await run(['target', 'add', 'copilot-2', '--type', 'copilot-cli', '--path', otherDir, '-o', 'json'])).exitCode).toBe(0);

      const activated = await run(['profile', 'activate', 'backend', '--target', 'copilot,copilot-2', '-o', 'json']);

      expect(activated.exitCode).toBe(1);
      expect(activated.stdout).toContain('USAGE.INVALID_FLAG');
      expect(await exists(path.join(targetDir, 'prompts', 'hello.prompt.md'))).toBe(false);
      expect(await exists(path.join(otherDir, 'prompts', 'hello.prompt.md'))).toBe(false);
    });

    it('refuses two same-tool targets before it cleans up the active profile', async () => {
      expect((await run(['profile', 'activate', 'backend', '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);
      const installed = path.join(targetDir, 'prompts', 'hello.prompt.md');
      expect(await exists(installed)).toBe(true);
      const otherDir = path.join(workspace, 'other-target');
      await mkdir(otherDir, { recursive: true });
      expect((await run(['target', 'add', 'copilot-2', '--type', 'copilot-cli', '--path', otherDir, '-o', 'json'])).exitCode).toBe(0);

      const activated = await run(['profile', 'activate', 'backend', '--target', 'copilot,copilot-2', '-o', 'json']);

      expect(activated.exitCode).toBe(1);
      expect(activated.stdout).toContain('USAGE.INVALID_FLAG');
      expect(await exists(installed)).toBe(true);
    });

    it('keeps one entry per bundle and tool when a profile pins another version of a versioned id', async () => {
      const keys = async (): Promise<string[]> => Object.entries((await readInstallRecord(recordPath())).bundles)
        .map(([key, bundle]) => `${key} ${Object.keys(bundle.tools).join(',')} ${bundle.tools.vscode?.version}`);
      // The profile pins acme-tools-coll-<version>, served by the local source.
      const pin = async (version: string): Promise<void> => {
        await writeReleaseArchive(bundleDir, createLegacyReleaseArchive({ id: `acme-tools-coll-${version}`, version }));
        const hub = await readFile(hubConfigFile, 'utf8');
        await writeFile(hubConfigFile, hub.replace(/- id: \S+\n {8}version: \S+/, `- id: acme-tools-coll-${version}\n        version: ${version}`));
        expect((await run(['hub', 'sync', 'test-hub', '-o', 'json'])).exitCode).toBe(0);
      };
      const runInstall = makeRun(() => workspace, [...COMMAND_CLASSES, InstallCommand]);
      await pin('1.0.0');
      const installed = await runInstall(['install', '--from', bundleDir, '--target', 'repo', '-o', 'json']);
      expect(installed.exitCode, installed.stdout).toBe(0);
      await pin('2.0.0');

      const activated = await run(['profile', 'activate', 'backend', '--target', 'repo', '-o', 'json']);

      expect(activated.exitCode, activated.stdout).toBe(0);
      expect(await keys()).toEqual(['acme-tools-coll-2.0.0 vscode 2.0.0']);

      // An install of another version replaces the profile's entry, and deactivate still removes it.
      await writeReleaseArchive(bundleDir, createLegacyReleaseArchive({ id: 'acme-tools-coll-3.0.0', version: '3.0.0' }));
      expect((await runInstall(['install', '--from', bundleDir, '--target', 'repo', '-o', 'json'])).exitCode).toBe(0);
      expect(await keys()).toEqual(['acme-tools-coll-3.0.0 vscode 3.0.0']);

      const deactivated = await run(['profile', 'deactivate', '-o', 'json']);

      expect(deactivated.exitCode, deactivated.stdout).toBe(0);
      expect(await exists(repoPrompt())).toBe(false);
      expect(await exists(recordPath())).toBe(false);
    });
  });
});

describe('profile activate with a GitHub hub source and {owner}-{repo}-{manifestId} bundle ids', () => {
  let workspace: string;
  let targetDir: string;

  const env = (): Record<string, string> => workspaceEnv(workspace);

  // Fake GitHub: a release of the `sample-skills` bundle (manifest id `sample-skills`), and a release
  // tagged for `other-bundle` whose archive is that same `sample-skills` bundle.
  const bundleZip = buildZip([...createLegacyReleaseArchive({ id: 'sample-skills', version: '1.8.1' })]
    .map(([filePath, bytes]) => ({ path: filePath, bytes })));
  const http: HttpClient = {
    fetch: async (request: HttpRequest): Promise<HttpResponse> => {
      if (request.url === 'https://api.github.com/repos/acme-org/sample-skills/releases') {
        return {
          statusCode: 200,
          body: new TextEncoder().encode(JSON.stringify([
            { tag_name: 'sample-skills-v1.8.1', assets: [{ name: 'bundle.zip', url: 'https://api.github.com/assets/sample' }] },
            { tag_name: 'other-bundle-v1.0.0', assets: [{ name: 'bundle.zip', url: 'https://api.github.com/assets/sample' }] }
          ])),
          finalUrl: request.url,
          headers: {}
        };
      }
      if (request.url === 'https://api.github.com/assets/sample') {
        return { statusCode: 200, body: bundleZip, finalUrl: request.url, headers: {} };
      }
      throw new Error(`Unexpected request: ${request.url}`);
    }
  };

  const run = async (argv: string[], fs = new NodeFileSystem()): Promise<{ exitCode: number; stdout: string }> => {
    const ctx = createTestContext({ cwd: workspace, fs, env: env() });
    const exitCode = await runCli(argv, {
      ctx,
      http,
      tokens: { getToken: async () => undefined },
      commandClasses: [...COMMAND_CLASSES, InstallCommand],
      commands: [],
      name: 'test',
      version: 'test'
    });
    return { exitCode, stdout: ctx.stdout.captured() };
  };

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'cli-profile-github-test-'));
    targetDir = path.join(workspace, 'target');
    await mkdir(targetDir, { recursive: true });
    const hubConfigFile = path.join(workspace, 'hub-config.yml');
    await writeFile(hubConfigFile, `version: 1.0.0
metadata:
  name: Sample Hub
  description: Hub with a GitHub source
  maintainer: test
  updatedAt: '2026-01-01T00:00:00Z'
sources:
  - id: sample-collections
    name: Sample Collections
    type: github
    url: https://github.com/acme-org/sample-skills
    enabled: true
    priority: 0
    hubId: sample-hub
profiles:
  - id: organization-sample-developer
    name: Sample Developer
    description: Versionless hub id
    bundles:
      - id: acme-org-sample-skills-sample-skills
        version: latest
        source: sample-collections
        required: true
  - id: wrong-bundle
    name: Wrong bundle
    description: Hub id naming another bundle of the same repo
    bundles:
      - id: acme-org-sample-skills-other-bundle
        version: latest
        source: sample-collections
        required: true
  - id: missing-bundle
    name: Missing bundle
    description: Hub id naming a collection the repo has no release of
    bundles:
      - id: acme-org-sample-skills-missing-bundle
        version: latest
        source: sample-collections
        required: true
  - id: install-only
    name: Install only
    description: Pinned to the released version
    bundles:
      - id: acme-org-sample-skills-sample-skills
        version: 1.8.1
        source: sample-collections
        required: true
  - id: partial-required
    name: Partially installable
    description: One required bundle installs, the other does not
    bundles:
      - id: acme-org-sample-skills-sample-skills
        version: latest
        source: sample-collections
        required: true
      - id: acme-org-sample-skills-other-bundle
        version: latest
        source: sample-collections
        required: true
`);
    expect((await run(['target', 'add', 'copilot', '--type', 'copilot-cli', '--path', targetDir, '-o', 'json'])).exitCode).toBe(0);
    expect((await run(['hub', 'add', '--type', 'local', '--location', hubConfigFile, '--id', 'sample-hub', '-o', 'json'])).exitCode).toBe(0);
    expect((await run(['hub', 'use', 'sample-hub', '-o', 'json'])).exitCode).toBe(0);
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('activates a profile whose bundle id is the versionless {owner}-{repo}-{manifestId}', async () => {
    const result = await run(['profile', 'activate', 'organization-sample-developer', '--target', 'copilot', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    await expect(readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8'))
      .resolves.toContain('Hello Prompt');
  });

  it('switching to a profile whose required bundle fails to install reports it and leaves no profile active', async () => {
    const first = await run(['profile', 'activate', 'organization-sample-developer', '--target', 'copilot', '-o', 'json']);
    expect(first.exitCode, first.stdout).toBe(0);
    const firstState = (JSON.parse(first.stdout) as JsonEnvelope<{ state: ProfileActivationState }>).data.state;
    // The installed manifest version is recorded, not the profile's `latest`.
    expect(firstState.syncedBundleVersions).toEqual({ 'acme-org-sample-skills-sample-skills': '1.8.1' });

    const second = await run(['profile', 'activate', 'wrong-bundle', '--target', 'copilot', '-o', 'json']);
    expect(second.exitCode).toBe(1);
    expect(second.stdout).toContain('HUB.REQUIRED_BUNDLE_MISSING');
    expect(second.stdout).toContain('acme-org-sample-skills-other-bundle');

    // The previous profile was deactivated, and the failed one is not left active.
    await expect(readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8')).rejects.toThrow();
    const current = await run(['profile', 'current', '-o', 'json']);
    expect((JSON.parse(current.stdout) as JsonEnvelope<{ active: unknown }>).data.active).toBeNull();
    const failed = await run(['profile', 'show', 'wrong-bundle', '-o', 'json']);
    expect((JSON.parse(failed.stdout) as JsonEnvelope<{ profile: { active?: boolean } }>).data.profile.active).toBe(false);
    const shown = await run(['profile', 'show', 'organization-sample-developer', '-o', 'json']);
    expect((JSON.parse(shown.stdout) as JsonEnvelope<{ profile: { active?: boolean } }>).data.profile.active).toBe(false);
  });

  it('removes the bundles a failed activation installed when another required bundle is missing', async () => {
    const prompt = path.join(targetDir, 'prompts', 'hello.prompt.md');
    await mkdir(path.dirname(prompt), { recursive: true });
    await writeFile(prompt, '# Personal prompt\n');

    const result = await run(['profile', 'activate', 'partial-required', '--target', 'copilot', '--force', '-o', 'json']);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('HUB.REQUIRED_BUNDLE_MISSING');
    expect(result.stdout).toContain('acme-org-sample-skills-other-bundle');
    // The bundle that did install is rolled back: its files and user record entry are gone.
    expect(await readFile(prompt, 'utf8')).toBe('# Personal prompt\n');
    const record = await readInstallRecord<{ bundles?: object }>(userRecordPath(env())).catch(() => ({ bundles: {} }));
    expect(Object.keys(record.bundles ?? {})).not.toContain('acme-org-sample-skills-sample-skills');
    const current = await run(['profile', 'current', '-o', 'json']);
    expect((JSON.parse(current.stdout) as JsonEnvelope<{ active: unknown }>).data.active).toBeNull();
  });

  it('gives a file taken with --force back to its owner when the activation rolls back', async () => {
    const otherDir = path.join(workspace, 'other-bundle');
    await writeReleaseArchive(otherDir, createLegacyReleaseArchive({ id: 'other-bundle' }));
    expect((await run(['install', 'other-bundle', '--from', otherDir, '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);
    const prompt = path.join(targetDir, 'prompts', 'hello.prompt.md');
    const ownerBytes = await readFile(prompt);

    const result = await run(['profile', 'activate', 'partial-required', '--target', 'copilot', '--force', '-o', 'json']);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('HUB.REQUIRED_BUNDLE_MISSING');
    expect(await readFile(prompt)).toEqual(ownerBytes);
    const record = await readInstallRecord(userRecordPath(env()));
    expect(Object.keys(record.bundles)).toEqual(['other-bundle']);
    expect(record.bundles['other-bundle'].tools['copilot-cli'].files.map((file) => file.path)).toEqual(['target/prompts/hello.prompt.md']);
    // Still its own file: reinstalling the owner needs no --force.
    expect((await run(['install', 'other-bundle', '--from', otherDir, '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);
  });

  it('keeps the source hint when a required bundle fails for another reason than an unrecorded file', async () => {
    const prompt = path.join(targetDir, 'prompts', 'hello.prompt.md');
    await mkdir(path.dirname(prompt), { recursive: true });
    await writeFile(prompt, '# Personal prompt\n');

    const result = await run(['profile', 'activate', 'partial-required', '--target', 'copilot', '-o', 'json']);

    expect(result.exitCode).toBe(1);
    const error = (JSON.parse(result.stdout) as ErrorEnvelope).errors[0];
    expect(error.code).toBe('HUB.REQUIRED_BUNDLE_MISSING');
    expect(error.message).toContain('already exists and is not recorded');
    expect(error.hint).toContain('required: false');
    expect(error.hint).not.toContain('--force');
  });

  describe('profile install', () => {
    const bundleId = 'acme-org-sample-skills-sample-skills';
    type RecordFile = { bundles?: Record<string, { name?: string; tools: Record<string, { version: string; files: { path: string; checksum: string }[] }> }> };
    const readRecordFile = (file: string): Promise<RecordFile> => readInstallRecord<RecordFile>(file).catch(() => ({ bundles: {} }));
    // Bundle id to version, for one tool's entries in a record file.
    const versionsIn = async (file: string, tool: string): Promise<Record<string, string>> =>
      Object.fromEntries(Object.entries((await readRecordFile(file)).bundles ?? {})
        .flatMap(([id, bundle]) => (bundle.tools[tool] === undefined ? [] : [[id, bundle.tools[tool].version]])));
    const recordedBundleIds = async (): Promise<string[]> => Object.keys(await versionsIn(userRecordPath(env()), 'copilot-cli'));
    const editRecord = async (file: string, edit: (record: RecordFile) => void): Promise<void> => {
      const record = await readRecordFile(file);
      edit(record);
      await writeFile(file, JSON.stringify(record, null, 2) + '\n');
    };
    const addRepoTargets = async (root: string, names: readonly string[], localOnly: readonly string[] = []): Promise<void> => {
      await mkdir(root, { recursive: true });
      await initGitRoot(root);
      for (const name of names) {
        expect((await run(['target', 'add', name, '--type', 'vscode', '--scope', 'repository', '--workspace-root', root, '-o', 'json'])).exitCode).toBe(0);
      }
      // `target add` has no commit-mode flag: mark targets local-only in the project config.
      const configFile = path.join(workspace, 'ai-primitives-hub.yml');
      const config = load(await readFile(configFile, 'utf8')) as { targets: { name: string; commitMode?: string }[] };
      for (const target of config.targets.filter((t) => localOnly.includes(t.name))) {
        target.commitMode = 'local-only';
      }
      await writeFile(configFile, dump(config));
    };
    const repoVersions = (root: string, file: string = RECORD_FILE_NAME): Promise<Record<string, string>> =>
      versionsIn(recordPathIn(root, file), 'vscode');

    it('installs the profile bundles as ordinary installs in the user record without activating the profile', async () => {
      const result = await run(['profile', 'install', 'organization-sample-developer', '--target', 'copilot', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      const data = (JSON.parse(result.stdout) as JsonEnvelope<{ installed: unknown[]; records: unknown[] }>).data;
      expect(data.installed).toEqual([{ bundleId, version: '1.8.1' }]);
      expect(data.records).toEqual([{ target: 'copilot', level: 'user', path: userRecordPath(env()) }]);
      await expect(readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8')).resolves.toContain('Hello Prompt');
      expect(await recordedBundleIds()).toEqual([bundleId]);
      await expect(readFile(resolveUserConfigPaths(env()).userLockfile, 'utf8')).rejects.toThrow();
      const current = await run(['profile', 'current', '-o', 'json']);
      expect((JSON.parse(current.stdout) as JsonEnvelope<{ active: unknown }>).data.active).toBeNull();
    });

    it('requires --force before profile install replaces an unrecorded destination', async () => {
      const prompt = path.join(targetDir, 'prompts', 'hello.prompt.md');
      await mkdir(path.dirname(prompt), { recursive: true });
      await writeFile(prompt, '# Personal prompt\n');

      const refused = await run(['profile', 'install', 'organization-sample-developer', '--target', 'copilot', '-o', 'json']);

      expect(refused.exitCode).toBe(1);
      const error = (JSON.parse(refused.stdout) as ErrorEnvelope).errors[0];
      expect(error.code).toBe('HUB.REQUIRED_BUNDLE_MISSING');
      expect(error.message).toContain('1 file is in the way');
      expect(error.hint).toContain('Re-run with `--force`');
      expect(error.hint).not.toContain('required: false');
      expect(await readFile(prompt, 'utf8')).toBe('# Personal prompt\n');

      const forced = await run([
        'profile', 'install', 'organization-sample-developer', '--target', 'copilot', '--force', '-o', 'json'
      ]);

      expect(forced.exitCode, forced.stdout).toBe(0);
      expect(await readFile(prompt, 'utf8')).toContain('Hello Prompt');
    });

    it('keeps the active profile active and reports bundles already installed at the pinned version', async () => {
      expect((await run(['profile', 'activate', 'organization-sample-developer', '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);

      const result = await run(['profile', 'install', 'install-only', '--target', 'copilot', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      const data = (JSON.parse(result.stdout) as JsonEnvelope<{ installed: unknown[]; alreadyInstalled: unknown[] }>).data;
      expect(data.installed).toEqual([]);
      expect(data.alreadyInstalled).toEqual([{ bundleId, version: '1.8.1' }]);
      const current = await run(['profile', 'current', '-o', 'json']);
      expect((JSON.parse(current.stdout) as JsonEnvelope<{ active: unknown }>).data.active)
        .toEqual({ hubId: 'sample-hub', profileId: 'organization-sample-developer' });
    });

    it('removes what it installed when a required bundle is missing', async () => {
      const prompt = path.join(targetDir, 'prompts', 'hello.prompt.md');
      await mkdir(path.dirname(prompt), { recursive: true });
      await writeFile(prompt, '# Personal prompt\n');

      const result = await run(['profile', 'install', 'partial-required', '--target', 'copilot', '--force', '-o', 'json']);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('HUB.REQUIRED_BUNDLE_MISSING');
      expect(result.stdout).toContain('acme-org-sample-skills-other-bundle');
      expect(await readFile(prompt, 'utf8')).toBe('# Personal prompt\n');
      expect(await recordedBundleIds()).toEqual([]);
    });

    it('gives a file taken with --force back to its owner when the batch rolls back', async () => {
      const otherDir = path.join(workspace, 'other-bundle');
      await writeReleaseArchive(otherDir, createLegacyReleaseArchive({ id: 'other-bundle' }));
      expect((await run(['install', 'other-bundle', '--from', otherDir, '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);
      const prompt = path.join(targetDir, 'prompts', 'hello.prompt.md');
      const ownerBytes = await readFile(prompt);

      const result = await run(['profile', 'install', 'partial-required', '--target', 'copilot', '--force', '-o', 'json']);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('HUB.REQUIRED_BUNDLE_MISSING');
      expect(await readFile(prompt)).toEqual(ownerBytes);
      expect(await recordedBundleIds()).toEqual(['other-bundle']);
      const record = await readRecordFile(userRecordPath(env()));
      expect(record.bundles?.['other-bundle'].tools['copilot-cli'].files.map((file) => file.path)).toEqual(['target/prompts/hello.prompt.md']);
      expect((await run(['install', 'other-bundle', '--from', otherDir, '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);
    });

    it('records a file an already installed bundle takes back with --force', async () => {
      expect((await run(['profile', 'install', 'install-only', '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);
      const otherDir = path.join(workspace, 'other-bundle');
      await writeReleaseArchive(otherDir, createLegacyReleaseArchive({ id: 'other-bundle' }));
      expect((await run(['install', 'other-bundle', '--from', otherDir, '--target', 'copilot', '--force', '-o', 'json'])).exitCode).toBe(0);
      const prompt = path.join(targetDir, 'prompts', 'hello.prompt.md');

      const result = await run(['profile', 'install', 'install-only', '--target', 'copilot', '--force', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      const envelope = JSON.parse(result.stdout) as JsonEnvelope<{ alreadyInstalled: unknown[] }> & { warnings?: string[] };
      expect(envelope.data.alreadyInstalled).toEqual([{ bundleId, version: '1.8.1' }]);
      expect(envelope.warnings).toContain(`overwrote ${prompt} (was owned by other-bundle)`);
      const record = await readRecordFile(userRecordPath(env()));
      expect(record.bundles?.[bundleId].tools['copilot-cli'].files.map((file) => file.path)).toContain('target/prompts/hello.prompt.md');
      expect(record.bundles?.['other-bundle'].tools['copilot-cli'].files.map((file) => file.path)).not.toContain('target/prompts/hello.prompt.md');
    });

    it('keeps a restored original file when its bytes match the installed bundle', async () => {
      expect((await run(['profile', 'install', 'install-only', '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);
      const prompt = path.join(targetDir, 'prompts', 'hello.prompt.md');
      const originalBytes = await readFile(prompt);
      const userRecord = userRecordPath(env());
      const record = await readInstallRecord(userRecord);
      delete record.bundles?.[bundleId];
      await writeFile(userRecord, JSON.stringify(record, null, 2));

      const result = await run(['profile', 'install', 'partial-required', '--target', 'copilot', '--force', '-o', 'json']);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('HUB.REQUIRED_BUNDLE_MISSING');
      expect(await readFile(prompt)).toEqual(originalBytes);
      expect(await recordedBundleIds()).toEqual([]);
    });

    it('refuses two targets that record the same tool at one level, writing nothing', async () => {
      const secondDir = path.join(workspace, 'second-target');
      await mkdir(secondDir, { recursive: true });
      expect((await run(['target', 'add', 'second', '--type', 'copilot-cli', '--path', secondDir, '-o', 'json'])).exitCode).toBe(0);

      const result = await run(['profile', 'install', 'install-only', '--target', 'copilot,second', '-o', 'json']);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('USAGE.INVALID_FLAG');
      expect(result.stdout).toContain('profile install:');
      for (const dir of [targetDir, secondDir]) {
        await expect(readFile(path.join(dir, 'prompts', 'hello.prompt.md'), 'utf8')).rejects.toThrow();
      }
      expect(await recordedBundleIds()).toEqual([]);
    });

    it('reports a version change as installed, not as already installed', async () => {
      expect((await run(['profile', 'install', 'organization-sample-developer', '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);
      await editRecord(userRecordPath(env()), (record) => {
        record.bundles![bundleId].tools['copilot-cli'].version = '1.0.0';
      });

      const result = await run(['profile', 'install', 'organization-sample-developer', '--target', 'copilot', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      const data = (JSON.parse(result.stdout) as JsonEnvelope<{ installed: unknown[]; alreadyInstalled: unknown[] }>).data;
      expect(data.installed).toEqual([{ bundleId, version: '1.8.1' }]);
      expect(data.alreadyInstalled).toEqual([]);
      expect(await versionsIn(userRecordPath(env()), 'copilot-cli')).toEqual({ [bundleId]: '1.8.1' });
    });

    it('keeps a bundle tracked and reports its path when the rollback cannot remove a file', async () => {
      class FailingRemoveFs extends NodeFileSystem {
        public override async remove(filePath: string, opts?: { recursive?: boolean }): Promise<void> {
          if (filePath.endsWith('hello.prompt.md')) {
            throw new Error('EBUSY: resource busy');
          }
          await super.remove(filePath, opts);
        }
      }

      const result = await run(['profile', 'install', 'partial-required', '--target', 'copilot', '-o', 'json'], new FailingRemoveFs());

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('HUB.REQUIRED_BUNDLE_MISSING');
      expect(result.stdout).toContain('hello.prompt.md');
      expect(await recordedBundleIds()).toEqual([bundleId]);
    });

    it('reports both errors when the record cannot be written and undoing the install fails too', async () => {
      // Leave a valid, empty user record, then make it and its folder read-only.
      expect((await run(['profile', 'activate', 'organization-sample-developer', '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);
      expect((await run(['profile', 'deactivate', '-o', 'json'])).exitCode).toBe(0);
      const recordFile = userRecordPath(env());
      class FailingRemoveFs extends NodeFileSystem {
        public override async remove(filePath: string, opts?: { recursive?: boolean }): Promise<void> {
          if (filePath.endsWith('hello.prompt.md')) {
            throw new Error('EBUSY: resource busy');
          }
          await super.remove(filePath, opts);
        }
      }
      await chmod(recordFile, 0o444);
      await chmod(path.dirname(recordFile), 0o555);
      try {
        const result = await run(['profile', 'install', 'install-only', '--target', 'copilot', '-o', 'json'], new FailingRemoveFs());

        expect(result.exitCode, result.stdout).toBe(1);
        expect(result.stdout).toContain('profile install:');
        expect(result.stdout).toContain('undoing this install also failed');
        expect(result.stdout).toContain('hello.prompt.md');
      } finally {
        await chmod(path.dirname(recordFile), 0o755);
        await chmod(recordFile, 0o644);
      }
      expect(await recordedBundleIds()).toEqual([]);
    });

    it('removes files the previous install recorded that the new one no longer ships', async () => {
      expect((await run(['profile', 'install', 'install-only', '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);
      // Pretend the installed version also shipped a prompt the current one no longer has.
      const oldPrompt = path.join(targetDir, 'prompts', 'old.prompt.md');
      await writeFile(oldPrompt, 'old');
      await editRecord(userRecordPath(env()), (record) => {
        record.bundles![bundleId].tools['copilot-cli'].version = '1.0.0';
        record.bundles![bundleId].tools['copilot-cli'].files.push({
          path: 'target/prompts/old.prompt.md',
          checksum: `sha256:${createHash('sha256').update('old').digest('hex')}`
        });
      });

      expect((await run(['profile', 'install', 'install-only', '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);

      await expect(readFile(oldPrompt, 'utf8')).rejects.toThrow();
      await expect(readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8')).resolves.toContain('Hello Prompt');
    });

    it('records repository installs in the record file of the target\'s commit mode', async () => {
      const repoDir = path.join(workspace, 'repo');
      await addRepoTargets(repoDir, ['repo-local'], ['repo-local']);

      const result = await run(['profile', 'install', 'organization-sample-developer', '--target', 'repo-local', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(await repoVersions(repoDir, LOCAL_RECORD_FILE_NAME)).toEqual({ [bundleId]: '1.8.1' });
      expect(await repoVersions(repoDir)).toEqual({});
      await expect(readFile(path.join(repoDir, 'prompt-registry.local.lock.json'), 'utf8')).rejects.toThrow();
    });

    it('keeps an entry already installed at the version in its record file when a required bundle is missing', async () => {
      const repoDir = path.join(workspace, 'repo');
      await addRepoTargets(repoDir, ['repo-commit', 'repo-local'], ['repo-local']);
      const seeded = await run(['profile', 'install', 'organization-sample-developer', '--target', 'repo-commit', '-o', 'json']);
      expect(seeded.exitCode, seeded.stdout).toBe(0);

      const result = await run(['profile', 'install', 'partial-required', '--target', 'repo-local', '-o', 'json']);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('HUB.REQUIRED_BUNDLE_MISSING');
      expect(await repoVersions(repoDir)).toEqual({ [bundleId]: '1.8.1' });
      expect(await repoVersions(repoDir, LOCAL_RECORD_FILE_NAME)).toEqual({});
      await expect(readFile(path.join(repoDir, '.github', 'prompts', 'hello.prompt.md'), 'utf8')).resolves.toContain('Hello Prompt');
    });

    it('keeps the entry for files it updated when a required bundle is missing', async () => {
      const repoDir = path.join(workspace, 'repo');
      await addRepoTargets(repoDir, ['repo-commit', 'repo-local'], ['repo-local']);
      const seeded = await run(['profile', 'install', 'organization-sample-developer', '--target', 'repo-commit', '-o', 'json']);
      expect(seeded.exitCode, seeded.stdout).toBe(0);
      // The committed record names an older version than the one the install writes.
      await editRecord(recordPathIn(repoDir), (record) => {
        record.bundles![bundleId].tools.vscode.version = '1.0.0';
      });

      const result = await run(['profile', 'install', 'partial-required', '--target', 'repo-local', '-o', 'json']);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('HUB.REQUIRED_BUNDLE_MISSING');
      // The updated files stay, and the one entry describing them moved to the local-only record.
      expect(await repoVersions(repoDir)).toEqual({});
      expect(await repoVersions(repoDir, LOCAL_RECORD_FILE_NAME)).toEqual({ [bundleId]: '1.8.1' });
      await expect(readFile(path.join(repoDir, '.github', 'prompts', 'hello.prompt.md'), 'utf8')).resolves.toContain('Hello Prompt');
    });

    it('keeps an updated entry in one repository while removing the bundle it added to another', async () => {
      const repo1 = path.join(workspace, 'repo1');
      const repo2 = path.join(workspace, 'repo2');
      await addRepoTargets(repo1, ['repo1-commit', 'repo1-local'], ['repo1-local']);
      await addRepoTargets(repo2, ['repo2']);
      const seeded = await run(['profile', 'install', 'organization-sample-developer', '--target', 'repo1-commit', '-o', 'json']);
      expect(seeded.exitCode, seeded.stdout).toBe(0);
      await editRecord(recordPathIn(repo1), (record) => {
        record.bundles![bundleId].tools.vscode.version = '1.0.0';
      });

      const result = await run(['profile', 'install', 'partial-required', '--target', 'repo1-local,repo2', '-o', 'json']);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('HUB.REQUIRED_BUNDLE_MISSING');
      // repo1: the update stays, and so does the entry describing it.
      expect(await repoVersions(repo1, LOCAL_RECORD_FILE_NAME)).toEqual({ [bundleId]: '1.8.1' });
      await expect(readFile(path.join(repo1, '.github', 'prompts', 'hello.prompt.md'), 'utf8')).resolves.toContain('Hello Prompt');
      // repo2: the bundle was new there, so it is removed.
      expect(await repoVersions(repo2)).toEqual({});
      await expect(readFile(path.join(repo2, '.github', 'prompts', 'hello.prompt.md'), 'utf8')).rejects.toThrow();
    });

    it.each([
      { command: 'install', description: 'an existing personal file', original: '# Personal prompt\n' },
      { command: 'install', description: 'an initially absent file', original: undefined },
      { command: 'activate', description: 'an existing personal file', original: '# Personal prompt\n' },
      { command: 'activate', description: 'an initially absent file', original: undefined }
    ])('restores $description shared by repository targets after failed $command', async ({ command, original }) => {
      const repoDir = path.join(workspace, 'shared-repo');
      await addRepoTargets(repoDir, ['repo-vscode']);
      expect((await run([
        'target', 'add', 'repo-insiders', '--type', 'vscode-insiders', '--scope', 'repository',
        '--workspace-root', repoDir, '-o', 'json'
      ])).exitCode).toBe(0);

      const prompt = path.join(repoDir, '.github', 'prompts', 'hello.prompt.md');
      class TrackingFileSystem extends NodeFileSystem {
        public bundleWrites = 0;

        public override async writeFileBytes(filePath: string, bytes: Uint8Array): Promise<void> {
          if (filePath === prompt && new TextDecoder().decode(bytes) === '# Hello Prompt\n') {
            this.bundleWrites += 1;
          }
          await super.writeFileBytes(filePath, bytes);
        }
      }
      const fs = new TrackingFileSystem();
      if (original !== undefined) {
        await mkdir(path.dirname(prompt), { recursive: true });
        await writeFile(prompt, original);
      }

      const result = await run(
        ['profile', command, 'partial-required', '--target', 'repo-vscode,repo-insiders', '--force', '-o', 'json'],
        fs
      );

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('HUB.REQUIRED_BUNDLE_MISSING');
      expect(fs.bundleWrites).toBeGreaterThanOrEqual(2);
      await (original === undefined ? expect(readFile(prompt, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' }) : expect(readFile(prompt, 'utf8')).resolves.toBe(original));
    });

    it.each([
      { command: 'install', targets: 'repo-commit,repo-local' },
      { command: 'install', targets: 'repo-local,repo-commit' },
      { command: 'activate', targets: 'repo-commit,repo-local' },
      { command: 'activate', targets: 'repo-local,repo-commit' }
    ])('keeps a personal exclusion after failed $command on $targets', async ({ command, targets }) => {
      const repoDir = path.join(workspace, 'shared-repo');
      await addRepoTargets(repoDir, ['repo-commit']);
      expect((await run([
        'target', 'add', 'repo-local', '--type', 'vscode-insiders', '--scope', 'repository',
        '--workspace-root', repoDir, '-o', 'json'
      ])).exitCode).toBe(0);
      const configFile = path.join(workspace, 'ai-primitives-hub.yml');
      const config = load(await readFile(configFile, 'utf8')) as { targets: { name: string; commitMode?: string }[] };
      for (const configured of config.targets.filter((target) => target.name === 'repo-local')) {
        configured.commitMode = 'local-only';
      }
      await writeFile(configFile, dump(config));
      const prompt = path.join(repoDir, '.github', 'prompts', 'hello.prompt.md');
      await mkdir(path.dirname(prompt), { recursive: true });
      await writeFile(prompt, '# Personal prompt\n');
      const exclude = path.join(repoDir, '.git', 'info', 'exclude');
      await mkdir(path.dirname(exclude), { recursive: true });
      await writeFile(exclude, '# Prompt Registry (local)\n.github/prompts/hello.prompt.md\n');

      const result = await run(['profile', command, 'partial-required', '--target', targets, '--force', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(1);
      await expect(readFile(prompt, 'utf8')).resolves.toBe('# Personal prompt\n');
      await expect(readFile(exclude, 'utf8')).resolves.toContain('.github/prompts/hello.prompt.md');
    });

    it('keeps an updated shared destination when removing a newly added target entry', async () => {
      const repoDir = path.join(workspace, 'shared-repo');
      await addRepoTargets(repoDir, ['repo-vscode']);
      expect((await run([
        'target', 'add', 'repo-insiders', '--type', 'vscode-insiders', '--scope', 'repository',
        '--workspace-root', repoDir, '-o', 'json'
      ])).exitCode).toBe(0);
      const seeded = await run(['profile', 'install', 'organization-sample-developer', '--target', 'repo-insiders', '-o', 'json']);
      expect(seeded.exitCode, seeded.stdout).toBe(0);
      const prompt = path.join(repoDir, '.github', 'prompts', 'hello.prompt.md');
      const original = '# Older prompt\n';
      await writeFile(prompt, original);
      await editRecord(recordPathIn(repoDir), (record) => {
        const entry = record.bundles![bundleId].tools['vscode-insiders'];
        entry.version = '1.0.0';
        entry.files[0].checksum = `sha256:${createHash('sha256').update(original).digest('hex')}`;
      });

      const result = await run(['profile', 'install', 'partial-required', '--target', 'repo-vscode,repo-insiders', '-o', 'json']);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('HUB.REQUIRED_BUNDLE_MISSING');
      await expect(readFile(prompt, 'utf8')).resolves.toBe('# Hello Prompt\n');
      expect(await repoVersions(repoDir)).toEqual({});
      expect(await versionsIn(recordPathIn(repoDir), 'vscode-insiders')).toEqual({ [bundleId]: '1.8.1' });
    });

    it('leaves a file taken with --force with the updated bundle that keeps it on rollback', async () => {
      const repoDir = path.join(workspace, 'shared-repo');
      await addRepoTargets(repoDir, ['repo-vscode']);
      expect((await run([
        'target', 'add', 'repo-insiders', '--type', 'vscode-insiders', '--scope', 'repository',
        '--workspace-root', repoDir, '-o', 'json'
      ])).exitCode).toBe(0);
      expect((await run(['profile', 'install', 'organization-sample-developer', '--target', 'repo-insiders', '-o', 'json'])).exitCode).toBe(0);
      // An older version of the bundle on one tool, and another bundle that records the shared prompt for the other.
      await editRecord(recordPathIn(repoDir), (edited) => {
        const bundle = edited.bundles![bundleId];
        bundle.tools['vscode-insiders'].version = '1.0.0';
        edited.bundles!['other-bundle'] = { ...structuredClone(bundle), name: 'other-bundle', tools: { vscode: structuredClone(bundle.tools['vscode-insiders']) } };
      });

      const result = await run(['profile', 'install', 'partial-required', '--target', 'repo-vscode,repo-insiders', '--force', '-o', 'json']);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('HUB.REQUIRED_BUNDLE_MISSING');
      const record = await readRecordFile(recordPathIn(repoDir));
      expect(record.bundles?.['other-bundle'].tools.vscode.files).toEqual([]);
      expect(record.bundles?.[bundleId].tools['vscode-insiders'].files.map((file) => file.path)).toEqual(['.github/prompts/hello.prompt.md']);
    });

    it.each(['install', 'activate'])('retains the saved payload when record recovery fails during %s', async (command) => {
      const repoDir = path.join(workspace, 'shared-repo');
      await addRepoTargets(repoDir, ['repo-vscode']);
      expect((await run([
        'target', 'add', 'repo-insiders', '--type', 'vscode-insiders', '--scope', 'repository',
        '--workspace-root', repoDir, '-o', 'json'
      ])).exitCode).toBe(0);
      const configFile = path.join(workspace, 'ai-primitives-hub.yml');
      const config = load(await readFile(configFile, 'utf8')) as { targets: { name: string; commitMode?: string }[] };
      for (const configured of config.targets.filter((target) => target.name === 'repo-insiders')) {
        configured.commitMode = 'local-only';
      }
      await writeFile(configFile, dump(config));
      const seeded = await run(['profile', 'install', 'organization-sample-developer', '--target', 'repo-insiders', '-o', 'json']);
      expect(seeded.exitCode, seeded.stdout).toBe(0);
      const prompt = path.join(repoDir, '.github', 'prompts', 'hello.prompt.md');
      await writeFile(prompt, '# Older prompt\n');
      await editRecord(recordPathIn(repoDir, LOCAL_RECORD_FILE_NAME), (record) => {
        const entry = record.bundles![bundleId].tools['vscode-insiders'];
        entry.version = '1.0.0';
        entry.files[0].checksum = `sha256:${createHash('sha256').update('# Older prompt\n').digest('hex')}`;
      });
      const existing = JSON.parse(await readFile(recordPathIn(repoDir, LOCAL_RECORD_FILE_NAME), 'utf8')) as InstallRecord;
      await writeFile(recordPathIn(repoDir), JSON.stringify({ ...existing, bundles: {}, sources: {} }));
      const fs = new NodeRecordFs();
      const rename = fs.rename.bind(fs);
      let saves = 0;
      let payloadWritten = false;
      class TrackingPayloadFs extends NodeFileSystem {
        public override async writeFileBytes(file: string, bytes: Uint8Array): Promise<void> {
          await super.writeFileBytes(file, bytes);
          if (file === prompt && new TextDecoder().decode(bytes) === '# Hello Prompt\n') {
            payloadWritten = true;
          }
        }
      }
      const failure = vi.spyOn(NodeRecordFs.prototype, 'rename').mockImplementation((from, to) => {
        if (payloadWritten && to.endsWith('.lock.json') && ++saves >= 2) {
          return Promise.reject(new Error('record save and recovery denied'));
        }
        return rename(from, to);
      });
      let result: { exitCode: number; stdout: string };
      try {
        result = await run(['profile', command, 'organization-sample-developer', '--target', 'repo-vscode', '-o', 'json'], new TrackingPayloadFs());
      } finally {
        failure.mockRestore();
      }

      expect(result.exitCode).toBe(1);
      await expect(readFile(prompt, 'utf8')).resolves.toBe('# Hello Prompt\n');
      expect(await repoVersions(repoDir)).toEqual({ [bundleId]: '1.8.1' });
      expect(result.stdout).toContain('Repair the record files');
    });

    it('leaves bundles installed before the batch in place when a required bundle is missing', async () => {
      expect((await run(['profile', 'activate', 'organization-sample-developer', '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);

      const result = await run(['profile', 'install', 'partial-required', '--target', 'copilot', '-o', 'json']);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('HUB.REQUIRED_BUNDLE_MISSING');
      await expect(readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8')).resolves.toContain('Hello Prompt');
      expect(await recordedBundleIds()).toEqual([bundleId]);
    });
  });

  it('replays the activated profile\'s user record into a clean target', async () => {
    const activated = await run(['profile', 'activate', 'organization-sample-developer', '--target', 'copilot', '-o', 'json']);
    expect(activated.exitCode, activated.stdout).toBe(0);
    const userRecord = userRecordPath(env());
    // The record keeps the hub's versionless bundle id as its key.
    expect(Object.keys((await readInstallRecord(userRecord)).bundles))
      .toEqual(['acme-org-sample-skills-sample-skills']);
    const cleanDir = path.join(workspace, 'clean-target');
    await mkdir(cleanDir, { recursive: true });
    expect((await run(['target', 'add', 'clean', '--type', 'copilot-cli', '--path', cleanDir, '-o', 'json'])).exitCode).toBe(0);

    const replay = await run(['install', '--lockfile', userRecord, '--target', 'clean', '-o', 'json']);

    expect(replay.exitCode, replay.stdout).toBe(0);
    await expect(readFile(path.join(cleanDir, 'prompts', 'hello.prompt.md'), 'utf8'))
      .resolves.toContain('Hello Prompt');
  });

  it('fails when the activation state cannot be saved after the install', async () => {
    // Fault-inject the activation store's files: the pre-install save
    // succeeds, the save of the installed outcome fails.
    let activationWrites = 0;
    class FailingActivationFs extends NodeFileSystem {
      public override async writeJson(filePath: string, value: unknown): Promise<void> {
        if (filePath.includes('profile-activations')) {
          activationWrites += 1;
          if (activationWrites === 2) {
            throw new Error('EACCES: permission denied');
          }
        }
        await super.writeJson(filePath, value);
      }
    }

    const result = await run(
      ['profile', 'activate', 'organization-sample-developer', '--target', 'copilot', '-o', 'json'],
      new FailingActivationFs()
    );

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('HUB.ACTIVATION_FAILED');
    expect(result.stdout).toContain('EACCES: permission denied');
    // The failed activation is rolled back, not left half-active.
    const current = await run(['profile', 'current', '-o', 'json']);
    expect((JSON.parse(current.stdout) as JsonEnvelope<{ active: unknown }>).data.active).toBeNull();
    await expect(readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8')).rejects.toThrow();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('rolls the activation back when recording fails after the bundle is written', async () => {
    // A read-only record folder: files and activation state are written before the record write fails.
    const userRecord = userRecordPath(env());
    const recordDir = path.dirname(userRecord);
    await mkdir(path.join(recordDir, 'hubs', 'profile-activations'), { recursive: true });
    await chmod(recordDir, 0o555);
    let result: { exitCode: number; stdout: string };
    try {
      result = await run(['profile', 'activate', 'organization-sample-developer', '--target', 'copilot', '-o', 'json']);
    } finally {
      await chmod(recordDir, 0o755);
    }

    // The record error is reported under the profile command after the rollback.
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('RECORD.WRITE_FAILED');
    expect(result.stdout).toContain('profile activate:');
    const current = await run(['profile', 'current', '-o', 'json']);
    expect((JSON.parse(current.stdout) as JsonEnvelope<{ active: unknown }>).data.active).toBeNull();
    const shown = await run(['profile', 'show', 'organization-sample-developer', '-o', 'json']);
    expect((JSON.parse(shown.stdout) as JsonEnvelope<{ profile: { active?: boolean } }>).data.profile.active).not.toBe(true);
    expect(await readdir(targetDir, { recursive: true }).then((entries) => entries.filter((e) => e.endsWith('.md'))))
      .toEqual([]);
    await expect(readFile(userRecord, 'utf8')).rejects.toThrow();
  });

  it('still rejects a manifest whose id is not the bundle named by the profile', async () => {
    const result = await run(['profile', 'activate', 'wrong-bundle', '--target', 'copilot', '-o', 'json']);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('manifest id \\"sample-skills\\" does not match expected');
  });

  it('fails on a collection the repository has no release of, without trying another collection\'s release (#819)', async () => {
    const result = await run(['profile', 'activate', 'missing-bundle', '--target', 'copilot', '-o', 'json']);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('required bundles were not installed: acme-org-sample-skills-missing-bundle');
    expect(result.stdout).not.toContain('manifest id');
  });
});

describe('profile activate with an authenticated Artifactory hub source', () => {
  let workspace: string;
  let targetDir: string;

  const bundleId = 'example-repo-artifactory-bundle';
  const manifestId = 'artifactory-bundle';
  const sourceRoot = 'https://artifactory.example/repo';
  const archivePath = 'bundles/artifactory-bundle/1.0.0/bundle.zip';
  const bundleFiles = createLegacyReleaseArchive({ id: manifestId, version: '1.0.0' });
  const duplicatePrompt = bundleFiles.get('prompts/hello.prompt.md');
  if (duplicatePrompt === undefined) {
    throw new Error('Legacy release fixture is missing its expected prompt');
  }
  bundleFiles.set('apm.yml', new TextEncoder().encode(`name: ${manifestId}\nversion: 1.0.0\n`));
  bundleFiles.set('.apm/prompts/hello.prompt.md', duplicatePrompt);
  const bundleZip = buildZip([...bundleFiles]
    .map(([filePath, bytes]) => ({ path: filePath, bytes })));
  const index: ArtifactorySourceIndex = {
    formatVersion: 1,
    source: { id: 'replicated', name: 'Replicated', updatedAt: '2026-01-01T00:00:00Z' },
    bundles: [{
      id: bundleId,
      version: '1.0.0',
      name: 'Artifactory Bundle',
      description: 'Bundle served from an authenticated Artifactory source',
      author: 'Test',
      environments: ['vscode'],
      tags: [],
      lastUpdated: '2026-01-01T00:00:00Z',
      dependencies: [],
      canonicalSource: 'https://github.com/example/repo',
      license: 'Apache-2.0',
      manifest: {
        path: 'bundles/artifactory-bundle/1.0.0/deployment-manifest.yml',
        size: 1,
        sha256: 'a'.repeat(64),
        mediaType: 'application/yaml'
      },
      archive: {
        path: archivePath,
        size: bundleZip.byteLength,
        sha256: createHash('sha256').update(bundleZip).digest('hex'),
        mediaType: 'application/zip'
      }
    }]
  };
  let servedZip = bundleZip;
  let servedIndex = index;

  const requests: HttpRequest[] = [];
  const http: HttpClient = {
    fetch: (request: HttpRequest): Promise<HttpResponse> => {
      requests.push(request);
      if (request.headers?.Authorization !== 'Bearer test-artifactory-token') {
        return Promise.resolve({ statusCode: 401, body: new Uint8Array(), finalUrl: request.url, headers: {} });
      }
      if (request.url === `${sourceRoot}/index-v1.json`) {
        return Promise.resolve({
          statusCode: 200,
          body: new TextEncoder().encode(JSON.stringify(servedIndex)),
          finalUrl: request.url,
          headers: {}
        });
      }
      if (request.url === `${sourceRoot}/${archivePath}`) {
        return Promise.resolve({ statusCode: 200, body: servedZip, finalUrl: request.url, headers: {} });
      }
      return Promise.reject(new Error(`Unexpected request: ${request.url}`));
    }
  };

  const run = async (argv: string[]): Promise<{ exitCode: number; stdout: string }> => {
    const ctx = createTestContext({
      cwd: workspace,
      fs: new NodeFileSystem(),
      env: {
        HOME: workspace,
        USERPROFILE: workspace,
        XDG_CONFIG_HOME: path.join(workspace, 'xdg-config'),
        XDG_CACHE_HOME: path.join(workspace, 'xdg-cache'),
        ARTIFACTORY_READER_TOKEN: 'test-artifactory-token'
      }
    });
    const exitCode = await runCli(argv, {
      ctx,
      http,
      tokens: { getToken: () => Promise.resolve(undefined) },
      commandClasses: [...COMMAND_CLASSES, InstallCommand],
      commands: [],
      name: 'test',
      version: 'test'
    });
    return { exitCode, stdout: ctx.stdout.captured() };
  };

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'cli-profile-artifactory-test-'));
    targetDir = path.join(workspace, 'target');
    await mkdir(targetDir, { recursive: true });
    requests.length = 0;
    servedZip = bundleZip;
    servedIndex = structuredClone(index);
    const hubConfigFile = path.join(workspace, 'hub-config.yml');
    await writeFile(hubConfigFile, `version: 1.0.0
metadata:
  name: Artifactory Hub
  description: Hub with an authenticated Artifactory source
  maintainer: test
  updatedAt: '2026-01-01T00:00:00Z'
sources:
  - id: replicated
    name: Replicated
    type: artifactory
    url: ${sourceRoot}
    enabled: true
    priority: 0
    config:
      indexFile: index-v1.json
      authMode: bearer
      credentialRef: ARTIFACTORY_READER_TOKEN
profiles:
  - id: artifactory-profile
    name: Artifactory Profile
    description: Installs a bundle from the authenticated source
    bundles:
      - id: ${bundleId}
        version: 1.0.0
        source: replicated
        required: true
`);

    expect((await run(['target', 'add', 'copilot', '--type', 'copilot-cli', '--path', targetDir, '-o', 'json'])).exitCode).toBe(0);
    expect((await run(['hub', 'add', '--type', 'local', '--location', hubConfigFile, '--id', 'artifactory-hub', '-o', 'json'])).exitCode).toBe(0);
    expect((await run(['hub', 'use', 'artifactory-hub', '-o', 'json'])).exitCode).toBe(0);
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('authenticates and installs repository-qualified Artifactory bundle IDs', async () => {
    const result = await run(['profile', 'activate', 'artifactory-profile', '--target', 'copilot', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(requests).toHaveLength(2);
    expect(requests.every((request) => request.headers?.Authorization === 'Bearer test-artifactory-token')).toBe(true);
    await expect(readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8'))
      .resolves.toContain('Hello Prompt');

    const lockfilePath = userRecordPath({
      HOME: workspace,
      XDG_CONFIG_HOME: path.join(workspace, 'xdg-config'),
      XDG_CACHE_HOME: path.join(workspace, 'xdg-cache')
    });
    const persisted = await readInstallRecord<{ sources: Record<string, unknown> }>(lockfilePath);
    expect(Object.values(persisted.sources)[0]).toMatchObject({
      type: 'artifactory',
      url: sourceRoot,
      indexFile: 'index-v1.json',
      authMode: 'bearer',
      credentialRef: 'ARTIFACTORY_READER_TOKEN'
    });
    const replayDir = path.join(workspace, 'replay-target');
    await mkdir(replayDir);
    expect((await run(['target', 'add', 'replay', '--type', 'copilot-cli', '--path', replayDir, '-o', 'json'])).exitCode).toBe(0);
    requests.length = 0;
    const replay = await run(['install', '--lockfile', lockfilePath, '--target', 'replay', '-o', 'json']);

    expect(replay.exitCode, replay.stdout).toBe(0);
    expect(requests.map((request) => request.url)).toEqual([`${sourceRoot}/index-v1.json`, `${sourceRoot}/${archivePath}`]);
    expect(requests.every((request) => request.headers?.Authorization === 'Bearer test-artifactory-token')).toBe(true);
    await expect(readFile(path.join(replayDir, 'prompts', 'hello.prompt.md'), 'utf8')).resolves.toContain('Hello Prompt');
  });

  it.each(['profile', 'install'])('rejects a valid-checksum archive for another package through %s', async (entryPoint) => {
    const wrongFiles = createLegacyReleaseArchive({ id: 'unrelated-bundle', version: '1.0.0' });
    servedZip = buildZip([...wrongFiles].map(([filePath, bytes]) => ({ path: filePath, bytes })));
    servedIndex.bundles[0].archive = {
      ...servedIndex.bundles[0].archive,
      size: servedZip.byteLength,
      sha256: createHash('sha256').update(servedZip).digest('hex')
    };

    const result = await run(entryPoint === 'profile'
      ? ['profile', 'activate', 'artifactory-profile', '--target', 'copilot', '-o', 'json']
      : ['install', bundleId, '--source', 'replicated', '--target', 'copilot', '-o', 'json']);

    expect(result.exitCode, result.stdout).not.toBe(0);
    expect(result.stdout).toContain('does not match expected');
    await expect(stat(path.join(targetDir, 'prompts', 'hello.prompt.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('profile activate with an Artifactory hub source', () => {
  const ART_ROOT = 'https://artifactory.example/repo/source';
  /** Artifactory source configured without `authMode`, as in the hub config below. */
  const ART_SOURCE: RegistrySource = {
    id: 'art-src', name: 'Art Source', type: 'artifactory', url: ART_ROOT, enabled: true, priority: 0
  };
  let workspace: string;
  let targetDir: string;

  const env = (): Record<string, string> => workspaceEnv(workspace);
  // Fake anonymous Artifactory: an index and the archive of `art-bundle` 1.0.0.
  const bundleZip = buildZip([...createLegacyReleaseArchive({ id: 'art-bundle', version: '1.0.0' })]
    .map(([filePath, bytes]) => ({ path: filePath, bytes })));
  const requests: HttpRequest[] = [];
  const http: HttpClient = {
    fetch: (request: HttpRequest): Promise<HttpResponse> => {
      requests.push(request);
      if (request.url === `${ART_ROOT}/index-v1.json`) {
        return Promise.resolve({
          statusCode: 200,
          body: new TextEncoder().encode(JSON.stringify({
            formatVersion: 1, source: { id: ART_SOURCE.id, name: ART_SOURCE.name, updatedAt: '2026-01-01T00:00:00Z' },
            bundles: [{
              id: 'art-bundle', version: '1.0.0', name: 'Art Bundle', description: '', author: 'Test', environments: ['vscode'],
              tags: [], dependencies: [], license: 'Apache-2.0', lastUpdated: '2026-01-01T00:00:00Z',
              manifest: { path: '1.0.0/art-bundle/deployment-manifest.yml', size: 1, sha256: 'a'.repeat(64) },
              archive: { path: '1.0.0/art-bundle.zip', size: bundleZip.length,
                sha256: createHash('sha256').update(bundleZip).digest('hex'), mediaType: 'application/zip' }
            }]
          })),
          finalUrl: request.url,
          headers: {}
        });
      }
      if (request.url === `${ART_ROOT}/1.0.0/art-bundle.zip`) {
        return Promise.resolve({ statusCode: 200, body: bundleZip, finalUrl: request.url, headers: {} });
      }
      return Promise.reject(new Error(`Unexpected request: ${request.url}`));
    }
  };
  const tokens = { getToken: () => Promise.resolve(undefined) };

  const run = async (argv: string[]): Promise<{ exitCode: number; stdout: string }> => {
    const ctx = createTestContext({ cwd: workspace, fs: new NodeFileSystem(), env: env() });
    const exitCode = await runCli(argv, { ctx, http, tokens, commandClasses: COMMAND_CLASSES, commands: [], name: 'test', version: 'test' });
    return { exitCode, stdout: ctx.stdout.captured() };
  };
  const recordedSource = async (): Promise<unknown> =>
    // The one source the user record has, whatever its readable id.
    Object.values((await readInstallRecord(userRecordPath(env()))).sources)[0];

  beforeEach(async () => {
    requests.length = 0;
    workspace = await mkdtemp(path.join(os.tmpdir(), 'cli-profile-artifactory-test-'));
    targetDir = path.join(workspace, 'target');
    await mkdir(targetDir, { recursive: true });
    const hubConfigFile = path.join(workspace, 'hub-config.yml');
    await writeFile(hubConfigFile, `version: 1.0.0
metadata:
  name: Art Hub
  description: Hub with an Artifactory source
  maintainer: test
  updatedAt: '2026-01-01T00:00:00Z'
sources:
  - id: ${ART_SOURCE.id}
    name: ${ART_SOURCE.name}
    type: artifactory
    url: ${ART_ROOT}
    enabled: true
    priority: 0
    hubId: art-hub
profiles:
  - id: art
    name: Art Developer
    description: One Artifactory bundle
    bundles:
      - id: art-bundle
        version: 1.0.0
        source: ${ART_SOURCE.id}
        required: true
`);
    expect((await run(['target', 'add', 'copilot', '--type', 'copilot-cli', '--path', targetDir, '-o', 'json'])).exitCode).toBe(0);
    expect((await run(['hub', 'add', '--type', 'local', '--location', hubConfigFile, '--id', 'art-hub', '-o', 'json'])).exitCode).toBe(0);
    expect((await run(['hub', 'use', 'art-hub', '-o', 'json'])).exitCode).toBe(0);
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('records the same source as install for an Artifactory source configured without authMode', async () => {
    const activated = await run(['profile', 'activate', 'art', '--target', 'copilot', '-o', 'json']);
    expect(activated.exitCode, activated.stdout).toBe(0);
    const fromProfile = await recordedSource();
    expect((await run(['profile', 'deactivate', '-o', 'json'])).exitCode).toBe(0);
    await rm(userRecordPath(env()), { force: true });

    const ctx = createTestContext({ cwd: workspace, fs: new NodeFileSystem(), env: env() });
    const target: Target = { name: 'copilot', type: 'copilot-cli', scope: 'user', path: targetDir };
    const installed = await installBundleWithSource('art-bundle', ART_SOURCE, target, ctx, http, tokens, 'json');
    expect(installed, ctx.stdout.captured()).toBe(0);

    expect(fromProfile).toEqual({ type: 'artifactory', url: ART_ROOT, authMode: 'anonymous' });
    expect(await recordedSource()).toEqual(fromProfile);
    expect(requests.filter((request) => request.headers?.Authorization !== undefined)).toEqual([]);
  });
});

describe('profile install with an Artifactory hub source', () => {
  let workspace: string;
  let targetDir: string;
  const root = 'https://artifactory.example/repo/source';
  const env = (): Record<string, string> => ({
    HOME: workspace,
    USERPROFILE: workspace,
    XDG_CONFIG_HOME: path.join(workspace, 'xdg-config'),
    XDG_CACHE_HOME: path.join(workspace, 'xdg-cache'),
    ARTIFACTORY_TOKEN: 'reader-token'
  });
  const archive = buildZip([...createLegacyReleaseArchive({ id: 'bundle', version: '1.0.0' })]
    .map(([filePath, bytes]) => ({ path: filePath, bytes })));
  const requests: HttpRequest[] = [];
  const http: HttpClient = {
    fetch: (request: HttpRequest): Promise<HttpResponse> => {
      requests.push(request);
      if (request.url === `${root}/custom-index.json`) {
        const body = JSON.stringify({
          formatVersion: 1, source: { id: 'artifact-source', name: 'Artifact Source', updatedAt: '2026-01-01T00:00:00Z' },
          bundles: [{
            id: 'bundle', version: '1.0.0', name: 'Bundle', description: '', author: 'Test', environments: ['vscode'],
            tags: [], dependencies: [], license: 'Apache-2.0', lastUpdated: '2026-01-01T00:00:00Z',
            manifest: { path: '1.0.0/bundle/deployment-manifest.yml', size: 1, sha256: 'a'.repeat(64) },
            archive: { path: '1.0.0/bundle.zip', size: archive.length,
              sha256: createHash('sha256').update(archive).digest('hex'), mediaType: 'application/zip' }
          }]
        });
        return Promise.resolve({ statusCode: 200, body: new TextEncoder().encode(body), finalUrl: request.url, headers: {} });
      }
      if (request.url === `${root}/1.0.0/bundle.zip`) {
        return Promise.resolve({ statusCode: 200, body: archive, finalUrl: request.url, headers: {} });
      }
      return Promise.resolve({ statusCode: 404, body: new Uint8Array(), finalUrl: request.url, headers: {} });
    }
  };

  const run = async (argv: string[]): Promise<{ exitCode: number; stdout: string }> => {
    const ctx = createTestContext({ cwd: workspace, fs: new NodeFileSystem(), env: env() });
    const exitCode = await runCli(argv, {
      ctx,
      http,
      tokens: { getToken: () => Promise.resolve(undefined) },
      commandClasses: COMMAND_CLASSES,
      commands: [],
      name: 'test',
      version: 'test'
    });
    return { exitCode, stdout: ctx.stdout.captured() };
  };

  beforeEach(async () => {
    requests.length = 0;
    workspace = await mkdtemp(path.join(os.tmpdir(), 'cli-profile-artifactory-test-'));
    targetDir = path.join(workspace, 'target');
    await mkdir(targetDir, { recursive: true });
    const hubConfigFile = path.join(workspace, 'hub-config.yml');
    await writeFile(hubConfigFile, `version: 1.0.0
metadata:
  name: Artifactory Hub
  description: Hub with an Artifactory source
  maintainer: test
  updatedAt: '2026-01-01T00:00:00Z'
sources:
  - id: artifact-source
    name: Artifact Source
    type: artifactory
    url: ${root}
    enabled: true
    priority: 0
    config:
      indexFile: custom-index.json
      authMode: bearer
      credentialRef: ARTIFACTORY_TOKEN
profiles:
  - id: artifactory-profile
    name: Artifactory profile
    description: One Artifactory bundle
    bundles:
      - id: bundle
        version: 1.0.0
        source: artifact-source
        required: true
`);
    expect((await run(['target', 'add', 'copilot', '--type', 'copilot-cli', '--path', targetDir, '-o', 'json'])).exitCode).toBe(0);
    expect((await run(['hub', 'add', '--type', 'local', '--location', hubConfigFile, '--id', 'artifactory-hub', '-o', 'json'])).exitCode).toBe(0);
    expect((await run(['hub', 'use', 'artifactory-hub', '-o', 'json'])).exitCode).toBe(0);
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('uses the source\'s index file and bearer credentials', async () => {
    const result = await run(['profile', 'install', 'artifactory-profile', '--target', 'copilot', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    await expect(readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8')).resolves.toContain('Hello Prompt');
    const artifactoryRequests = requests.filter((r) => r.url.startsWith(root));
    expect(artifactoryRequests.map((r) => r.url)).toContain(`${root}/custom-index.json`);
    expect(artifactoryRequests.every((r) => r.headers?.Authorization === 'Bearer reader-token')).toBe(true);
  });
});
