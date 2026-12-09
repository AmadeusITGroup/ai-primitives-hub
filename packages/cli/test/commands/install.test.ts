/**
 * `install` command tests (local `--from` mode — no network required).
 *
 * Uses a real `NodeFileSystem` against a real temp directory (not
 * `createTestContext`'s default in-memory `fs` stub, which rejects
 * every call) since install does real file writes + lockfile IO.
 */
import {
  createHash,
} from 'node:crypto';
import {
  realpathSync,
} from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type Lockfile,
  recordHubIdOf,
  resolveUserConfigPaths,
} from '@ai-primitives-hub/app';
import type {
  HttpClient,
  HttpRequest,
  HttpResponse,
  InstallRecord,
  RegistrySource,
  Target,
} from '@ai-primitives-hub/core';
import {
  parseBundleId,
} from '@ai-primitives-hub/core';
import {
  buildZip,
  NodeFileSystem,
} from '@ai-primitives-hub/infra';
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
  HubUseCommand,
} from '../../src/commands/hub';
import {
  createSourceAwareInstallDependencyCache,
  installBundleWithSource,
  InstallCommand,
} from '../../src/commands/install';
import {
  SourceAddCommand,
} from '../../src/commands/source';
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
  runCli,
  runCommand,
} from '../../src/framework';
import {
  createGovernedReleaseArchive,
  createLegacyReleaseArchive,
  writeReleaseArchive,
} from '../fixtures/release-archives';
import {
  addRepositoryTargets,
  initGitRoot,
  makeGitWorktree,
  makeRun,
  readExcludeLines,
  readInstallRecord,
  readRecord,
  recordPathIn,
  userRecordPath,
  workspaceEnv,
  writeOldLockfile,
  writeRecord,
} from '../helpers/install-record-fixtures';

const COMMAND_CLASSES = [
  TargetAddCommand,
  InstallCommand
];

interface JsonEnvelope<T> {
  status: string;
  data: T;
  errors?: { code: string; hint?: string; context?: Record<string, unknown> }[];
  warnings?: string[];
}

describe('install command (local --from mode)', () => {
  let workspace: string;
  let bundleDir: string;
  let targetDir: string;

  const run = makeRun(() => workspace, COMMAND_CLASSES);

  const parseJson = <T>(stdout: string): JsonEnvelope<T> => JSON.parse(stdout) as JsonEnvelope<T>;

  it('shares source-aware dependencies for repeated bundle requests', async () => {
    const target = { host: 'github.com', owner: 'owner', repository: 'repo' };
    const preflight = vi.fn(async () => ({
      valid: true,
      results: [{
        sourceId: 'source',
        target,
        category: 'public-generic' as const,
        operations: ['repository metadata'],
        credentialMode: 'generic' as const
      }],
      appRoutes: []
    }));
    const clientFor = vi.fn(() => ({}) as import('@ai-primitives-hub/core').GitHubApi);
    const tokenProviderFor = vi.fn(() => ({ getToken: async () => 'generic-token' }));
    const runtime = {
      preflight,
      clientFor,
      tokenProviderFor
    } as unknown as import('@ai-primitives-hub/infra').GitHubSourceAuthRuntime;
    const ctx = createTestContext({ cwd: workspace });
    const sourceConfig: RegistrySource = {
      id: 'source',
      name: 'Source',
      type: 'github',
      url: 'https://github.com/owner/repo',
      enabled: true,
      priority: 0
    };
    const cache = createSourceAwareInstallDependencyCache({} as HttpClient, ctx, runtime);

    const first = await cache.get('owner/repo', sourceConfig);
    const second = await cache.get('owner/repo', sourceConfig);

    expect(first).toBe(second);
    expect(preflight).toHaveBeenCalledTimes(1);
    expect(clientFor).toHaveBeenCalledTimes(1);
    expect(tokenProviderFor).toHaveBeenCalledTimes(1);
  });

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'cli-install-test-'));
    bundleDir = path.join(workspace, 'bundle');
    targetDir = path.join(workspace, 'target');

    await mkdir(targetDir, { recursive: true });
    await writeReleaseArchive(bundleDir, createLegacyReleaseArchive({ id: 'local-foo' }));

    expect((await run([
      'target', 'add', 'copilot', '--type', 'copilot-cli', '--path', targetDir, '-o', 'json'
    ])).exitCode).toBe(0);
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('restores overwritten files when install record persistence fails', async () => {
    const prompt = path.join(targetDir, 'prompts', 'hello.prompt.md');
    await mkdir(path.dirname(prompt), { recursive: true });
    await writeFile(prompt, '# Original prompt\n');
    const recordDirectory = path.dirname(userRecordPath(workspaceEnv(workspace)));
    await mkdir(recordDirectory, { recursive: true });
    class TrackingFileSystem extends NodeFileSystem {
      public targetWrites = 0;

      public override async writeFile(filePath: string, contents: string): Promise<void> {
        if (filePath === prompt) {
          this.targetWrites += 1;
        }
        await super.writeFile(filePath, contents);
        if (filePath === prompt) {
          await chmod(recordDirectory, 0o555);
        }
      }

      public override async writeFileBytes(filePath: string, contents: Uint8Array): Promise<void> {
        if (filePath === prompt) {
          this.targetWrites += 1;
        }
        await super.writeFileBytes(filePath, contents);
        if (filePath === prompt) {
          await chmod(recordDirectory, 0o555);
        }
      }
    }
    const fs = new TrackingFileSystem();
    let result: Awaited<ReturnType<typeof run>>;
    try {
      result = await runCommand([
        'install', 'local-foo', '--from', bundleDir, '--target', 'copilot', '--force', '-o', 'json'
      ], {
        commandClasses: COMMAND_CLASSES,
        context: { cwd: workspace, fs, env: workspaceEnv(workspace) }
      });
    } finally {
      await chmod(recordDirectory, 0o755);
    }

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('RECORD.WRITE_FAILED');
    expect(result.stdout).not.toContain('These files were written but are not recorded');
    expect(fs.targetWrites).toBeGreaterThan(0);
    expect(await readFile(prompt, 'utf8')).toBe('# Original prompt\n');
  });

  const artifactoryFixture = () => {
    const catalogId = 'owner-repo-bundle';
    const root = 'https://artifactory.example/repo/source';
    let version = '1.0.0';
    let manifestVersion = '1.0.0';
    const archives = new Map<string, Uint8Array>();
    const additionalCatalogIds: string[] = [];
    const extraEntries: { path: string; bytes: Uint8Array; mode?: number }[] = [];
    let indexFailuresRemaining = 0;
    let archiveFailureBundleId: string | undefined;
    const archiveFor = (bundleId = catalogId): Uint8Array => {
      const key = `${bundleId}:${version}:${manifestVersion}`;
      if (!archives.has(key)) {
        const files = createLegacyReleaseArchive({ id: parseBundleId(bundleId, 'owner/repo').name, version: manifestVersion });
        if (bundleId !== catalogId) {
          const promptPath = `prompts/${bundleId}.prompt.md`;
          const manifestBytes = files.get('deployment-manifest.yml');
          const promptBytes = files.get('prompts/hello.prompt.md');
          if (manifestBytes === undefined || promptBytes === undefined) {
            throw new Error(`Missing prompt fixture for ${bundleId}`);
          }
          files.set(
            'deployment-manifest.yml',
            new TextEncoder().encode(new TextDecoder().decode(manifestBytes)
              .replaceAll('prompts/hello.prompt.md', promptPath)
              .replace('id: hello', `id: ${bundleId}`))
          );
          files.delete('prompts/hello.prompt.md');
          files.set(promptPath, promptBytes);
        }
        archives.set(key, buildZip([...[...files].map(([filePath, bytes]) => ({ path: filePath, bytes })), ...extraEntries]));
      }
      return archives.get(key)!;
    };
    const source: RegistrySource = {
      id: 'artifact-source', name: 'Artifact Source', type: 'artifactory', url: root,
      enabled: true, priority: 0, config: { authMode: 'bearer', credentialRef: 'ARTIFACTORY_TOKEN' }
    };
    const env = {
      HOME: workspace, USERPROFILE: workspace, XDG_CONFIG_HOME: path.join(workspace, 'xdg-config'),
      XDG_CACHE_HOME: path.join(workspace, 'xdg-cache'), ARTIFACTORY_TOKEN: 'reader-token'
    };
    const requests: HttpRequest[] = [];
    const http: HttpClient = {
      fetch: (request) => {
        requests.push(request);
        expect(request.headers?.Authorization).toBe('Bearer reader-token');
        let body: Uint8Array;
        if (request.url === `${root}/index-v1.json`) {
          if (indexFailuresRemaining > 0) {
            if (Number.isFinite(indexFailuresRemaining)) {
              indexFailuresRemaining--;
            }
            return Promise.resolve({ statusCode: 403, body: new Uint8Array(), finalUrl: request.url, headers: {} });
          }
          body = new TextEncoder().encode(JSON.stringify({
            formatVersion: 1, source: { id: source.id, name: source.name, updatedAt: '2026-01-01T00:00:00Z' },
            bundles: [catalogId, ...additionalCatalogIds].map((id) => {
              const bytes = archiveFor(id);
              return {
                id, version, name: 'Bundle', description: '', author: 'Test', environments: ['vscode'],
                tags: [], dependencies: [], license: 'Apache-2.0', lastUpdated: '2026-01-01T00:00:00Z',
                canonicalSource: 'https://github.com/owner/repo',
                manifest: { path: `${version}/${id}/deployment-manifest.yml`, size: 1, sha256: 'a'.repeat(64) },
                archive: { path: `${version}/${id}.zip`, size: bytes.length,
                  sha256: createHash('sha256').update(bytes).digest('hex'), mediaType: 'application/zip' }
              };
            })
          }));
        } else if (request.url.startsWith(`${root}/${version}/`) && request.url.endsWith('.zip')) {
          if (archiveFailureBundleId !== undefined && request.url.endsWith(`/${archiveFailureBundleId}.zip`)) {
            return Promise.resolve({ statusCode: 403, body: new Uint8Array(), finalUrl: request.url, headers: {} });
          }
          const bundleId = [catalogId, ...additionalCatalogIds].find((id) => request.url.endsWith(`/${id}.zip`));
          if (bundleId === undefined) {
            throw new Error(`Unexpected Artifactory archive: ${request.url}`);
          }
          body = archiveFor(bundleId);
        } else {
          throw new Error(`Unexpected Artifactory request: ${request.url}`);
        }
        return Promise.resolve({ statusCode: 200, body, finalUrl: request.url, headers: {} });
      }
    };
    const tokens = { getToken: () => Promise.reject(new Error('GitHub credentials must not be used')) };
    const context = () => createTestContext({ cwd: workspace, fs: new NodeFileSystem(), env });
    const target: Target = { name: 'copilot', type: 'copilot-cli', scope: 'user', path: targetDir };
    // The source trust gate fetches only configured sources with credentials, so configure it first.
    let sourceConfigured = false;
    const configureSource = async () => {
      if (sourceConfigured) {
        return;
      }
      const added = await runCli([
        'source', 'add', '--type', 'artifactory', '--url', root, '--id', source.id,
        '--auth', 'bearer', '--credential-ref', 'ARTIFACTORY_TOKEN', '-o', 'json'
      ], { ctx: context(), http, tokens, commandClasses: [SourceAddCommand], commands: [], name: 'test', version: 'test' });
      expect(added).toBe(0);
      sourceConfigured = true;
    };
    const install = async (bundleId = catalogId) => {
      await configureSource();
      const ctx = context();
      const exitCode = await installBundleWithSource(bundleId, source, target, ctx, http, tokens, 'json');
      return { exitCode, ctx, lockPath: JSON.parse(ctx.stdout.captured()).data.lockfile as string };
    };
    const command = async (args: string[]) => {
      const ctx = context();
      const exitCode = await runCli(args, { ctx, http, tokens, commandClasses: [InstallCommand, UpdateCommand], commands: [], name: 'test', version: 'test' });
      return { exitCode, ctx };
    };
    return { catalogId, root, requests, install, command, context, source, target, http, tokens,
      addCatalogBundle: (id: string) => {
        additionalCatalogIds.push(id);
      },
      addArchiveEntry: (entry: { path: string; bytes: Uint8Array; mode?: number }) => {
        extraEntries.push(entry);
      },
      setVersion: (selected: string, embedded = selected) => {
        version = selected;
        manifestVersion = embedded;
      },
      setIndexFailure: () => {
        indexFailuresRemaining = Number.POSITIVE_INFINITY;
      },
      failNextIndexRequest: () => {
        indexFailuresRemaining = 1;
      },
      failArchiveFor: (bundleId: string) => {
        archiveFailureBundleId = bundleId;
      } };
  };

  it('persists the Artifactory catalog ID through install replay and update without GitHub access', async () => {
    const fixture = artifactoryFixture();
    const installed = await fixture.install();
    const installEnvelope = JSON.parse(installed.ctx.stdout.captured());
    expect(installEnvelope.data.bundle).toEqual({ id: fixture.catalogId, version: '1.0.0' });
    // User-scope installs are in the user record: one entry per tool, home-relative paths.
    const lock = await readInstallRecord(installed.lockPath);
    expect(Object.keys(lock.bundles)).toEqual([fixture.catalogId]);
    expect(lock.bundles[fixture.catalogId].tools['copilot-cli'].files.map((file) => file.path)).toContain('target/prompts/hello.prompt.md');
    expect(Object.values(lock.sources)).toMatchObject([{ type: 'artifactory', credentialRef: 'ARTIFACTORY_TOKEN' }]);
    expect(JSON.stringify(lock)).not.toContain('reader-token');
    await rm(path.join(targetDir, 'prompts', 'hello.prompt.md'));
    const replay = await fixture.command(['install', '--lockfile', installed.lockPath, '--target', 'copilot', '-o', 'json']);
    expect(replay.exitCode).toBe(0);
    expect(JSON.parse(replay.ctx.stdout.captured()).data.replayed)
      .toEqual([{ bundleId: fixture.catalogId, tool: 'copilot-cli', version: '1.0.0', target: 'copilot' }]);
    await expect(readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8')).resolves.toContain('Hello Prompt');
    fixture.setVersion('2.0.0');
    const updated = await fixture.command(['update', '--lockfile', installed.lockPath, '--target', 'copilot', '--no-hub-sync', '-o', 'json']);
    expect(updated.exitCode).toBe(0);
    expect(JSON.parse(updated.ctx.stdout.captured()).data.updated).toBe(1);
    const nextLock = await readInstallRecord<{ bundles: Record<string, { tools: Record<string, { version: string }> }> }>(installed.lockPath);
    expect(Object.keys(nextLock.bundles)).toEqual([fixture.catalogId]);
    expect(nextLock.bundles[fixture.catalogId].tools['copilot-cli'].version).toBe('2.0.0');
    const replayUpdated = await fixture.command(['install', '--lockfile', installed.lockPath, '--target', 'copilot', '-o', 'json']);
    expect(replayUpdated.exitCode).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('restores executable bits on install, lockfile replay and update (#577)', async () => {
    const fixture = artifactoryFixture();
    fixture.addArchiveEntry({ path: 'skills/demo/scripts/run.sh', bytes: new TextEncoder().encode('#!/bin/sh\necho ok\n'), mode: 0o755 });
    const script = path.join(targetDir, 'skills', 'demo', 'scripts', 'run.sh');
    // eslint-disable-next-line no-bitwise -- test reads the POSIX execute bits
    const executable = async (filePath = script): Promise<boolean> => ((await stat(filePath)).mode & 0o111) !== 0;

    const installed = await fixture.install();
    expect(await executable()).toBe(true);
    expect(await executable(path.join(targetDir, 'prompts', 'hello.prompt.md'))).toBe(false);

    await rm(script);
    const replay = await fixture.command(['install', '--lockfile', installed.lockPath, '--target', 'copilot', '-o', 'json']);
    expect(replay.exitCode).toBe(0);
    expect(await executable()).toBe(true);

    await chmod(script, 0o644);
    fixture.setVersion('2.0.0');
    const updated = await fixture.command(['update', '--lockfile', installed.lockPath, '--target', 'copilot', '--no-hub-sync', '-o', 'json']);
    expect(updated.exitCode).toBe(0);
    expect(JSON.parse(updated.ctx.stdout.captured()).data.updated).toBe(1);
    expect(await executable()).toBe(true);
  });

  it('reports Artifactory discovery failures instead of reporting no updates', async () => {
    const fixture = artifactoryFixture();
    const installed = await fixture.install();
    fixture.setIndexFailure();

    const result = await fixture.command([
      'update', '--lockfile', installed.lockPath, '--target', 'copilot', '--no-hub-sync', '-o', 'json'
    ]);
    const output = JSON.parse(result.ctx.stdout.captured());

    expect(result.exitCode).toBe(1);
    expect(output.status).toBe('warning');
    expect(output.warnings).toEqual(expect.arrayContaining([expect.stringContaining(fixture.catalogId)]));
    expect(output.data.failures).toEqual(output.warnings);
  });

  it('shows available updates alongside discovery failures in text dry-run output', async () => {
    const fixture = artifactoryFixture();
    const secondBundleId = 'owner-repo-second';
    fixture.addCatalogBundle(secondBundleId);
    const installed = await fixture.install();
    await fixture.install(secondBundleId);
    fixture.setVersion('2.0.0');
    fixture.failNextIndexRequest();

    const result = await fixture.command([
      'update', '--lockfile', installed.lockPath, '--target', 'copilot', '--no-hub-sync', '--dry-run', '-o', 'text'
    ]);
    const output = result.ctx.stdout.captured();

    expect(result.exitCode).toBe(1);
    // The user record update lists one line per (bundle, tool) entry.
    expect(output).toContain('Available updates (1):');
    expect(output).toContain(`${secondBundleId} (copilot-cli): 1.0.0 → 2.0.0`);
    expect(output).toContain('1 update check or installation failed.');
    expect(result.ctx.stderr.captured()).toContain(fixture.catalogId);
  });

  it('shows completed updates alongside installation failures in text output', async () => {
    const fixture = artifactoryFixture();
    const secondBundleId = 'owner-repo-second';
    fixture.addCatalogBundle(secondBundleId);
    const installed = await fixture.install();
    await fixture.install(secondBundleId);
    fixture.setVersion('2.0.0');
    fixture.failArchiveFor(fixture.catalogId);

    const result = await fixture.command([
      'update', '--lockfile', installed.lockPath, '--target', 'copilot', '--no-hub-sync', '-o', 'text'
    ]);
    const output = result.ctx.stdout.captured();

    expect(result.exitCode).toBe(1);
    // The user record update lists one line per (bundle, tool) entry.
    expect(output).toContain('Updated 1 entry:');
    expect(output).toContain(`${secondBundleId} (copilot-cli): 1.0.0 → 2.0.0`);
    expect(output).toContain('1 update check or installation failed.');
    expect(result.ctx.stderr.captured()).toContain(`Failed to update ${fixture.catalogId}`);
  });

  it('rejects an Artifactory latest install with a different embedded version before writing', async () => {
    const fixture = artifactoryFixture();
    fixture.setVersion('2.0.0', '3.0.0');
    await expect(installBundleWithSource(fixture.catalogId, fixture.source, fixture.target, fixture.context(), fixture.http, fixture.tokens, 'json'))
      .rejects.toThrow(/version/i);
    await expect(readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8')).rejects.toThrow();
  });

  it('rejects an Artifactory update version mismatch without changing files or lockfile', async () => {
    const fixture = artifactoryFixture();
    const installed = await fixture.install();
    const oldLock = await readFile(installed.lockPath, 'utf8');
    const oldContent = await readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8');
    fixture.setVersion('2.0.0', '3.0.0');
    const updated = await fixture.command(['update', '--lockfile', installed.lockPath, '--target', 'copilot', '--no-hub-sync', '-o', 'json']);
    expect(updated.exitCode).toBe(1);
    expect(JSON.parse(updated.ctx.stdout.captured())).toMatchObject({ status: 'warning', data: { updated: 0 } });
    expect(JSON.parse(updated.ctx.stdout.captured()).warnings[0]).toMatch(/version/i);
    const textUpdate = await fixture.command([
      'update', '--lockfile', installed.lockPath, '--target', 'copilot', '--no-hub-sync', '-o', 'text'
    ]);
    expect(textUpdate.exitCode).toBe(1);
    expect(textUpdate.ctx.stderr.captured().match(/Failed to update/g)).toHaveLength(1);
    expect(await readFile(installed.lockPath, 'utf8')).toBe(oldLock);
    expect(await readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8')).toBe(oldContent);
  });

  it('installs a local bundle: writes files and records a lockfile entry', async () => {
    const result = await run([
      'install', 'local-foo', '--from', bundleDir, '--target', 'copilot', '-o', 'json'
    ]);
    expect(result.exitCode).toBe(0);
    const envelope = parseJson<{
      bundle: { id: string; version: string };
      written: string[];
      lockfile: string;
    }>(result.stdout);
    expect(envelope.data.bundle).toEqual({ id: 'local-foo', version: '1.0.0' });
    expect(envelope.data.written.length).toBeGreaterThan(0);

    const installed = await readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8');
    expect(installed).toContain('Hello Prompt');

    const lockContent = await readFile(envelope.data.lockfile, 'utf8');
    expect(lockContent).toContain('local-foo');
  });

  it('does not write or lock governed archive metadata', async () => {
    await writeReleaseArchive(bundleDir, createGovernedReleaseArchive({ id: 'local-foo' }));

    const result = await run([
      'install', 'local-foo', '--from', bundleDir, '--target', 'copilot', '-o', 'json'
    ]);

    expect(result.exitCode).toBe(0);
    const envelope = parseJson<{ lockfile: string }>(result.stdout);
    await expect(readFile(path.join(targetDir, 'metadata', 'source-collection.yml'), 'utf8')).rejects.toThrow();
    await expect(readFile(path.join(targetDir, 'LICENSE'), 'utf8')).rejects.toThrow();
    await expect(readFile(path.join(targetDir, 'ignored', 'build', 'cache.pyc'), 'utf8')).rejects.toThrow();
    // User-scope installs go to the user record: per-tool entries, paths relative to home.
    const lockfile = await readInstallRecord(envelope.data.lockfile);
    expect(lockfile.bundles['local-foo'].tools['copilot-cli'].files.map((file) => file.path)).toEqual([
      'target/prompts/hello.prompt.md'
    ]);
  });

  it('preserves legacy archive compatibility while routing only target-supported files', async () => {
    const result = await run([
      'install', 'local-foo', '--from', bundleDir, '--target', 'copilot', '-o', 'json'
    ]);

    expect(result.exitCode).toBe(0);
    const envelope = parseJson<{ lockfile: string }>(result.stdout);
    await expect(readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8'))
      .resolves.toContain('Hello Prompt');
    const lockfile = await readInstallRecord(envelope.data.lockfile);
    expect(lockfile.bundles['local-foo'].tools['copilot-cli'].files.map((file) => file.path)).toEqual([
      'target/prompts/hello.prompt.md'
    ]);
  });

  it('replays a governed archive from its lockfile without restoring metadata evidence', async () => {
    await writeReleaseArchive(bundleDir, createGovernedReleaseArchive({ id: 'local-foo' }));
    const firstInstall = await run([
      'install', 'local-foo', '--from', bundleDir, '--target', 'copilot', '-o', 'json'
    ]);
    expect(firstInstall.exitCode).toBe(0);
    const firstEnvelope = parseJson<{ lockfile: string }>(firstInstall.stdout);

    await rm(path.join(targetDir, 'prompts', 'hello.prompt.md'));
    const replay = await run([
      'install', '--lockfile', firstEnvelope.data.lockfile, '--target', 'copilot', '-o', 'json'
    ]);

    expect(replay.exitCode).toBe(0);
    const replayEnvelope = parseJson<{ replayed: { bundleId: string }[]; failures: unknown[] }>(replay.stdout);
    expect(replayEnvelope.data.replayed.map((row) => row.bundleId)).toEqual(['local-foo']);
    expect(replayEnvelope.data.failures).toEqual([]);
    await expect(readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8'))
      .resolves.toContain('Hello Prompt');
    await expect(readFile(path.join(targetDir, 'README.md'), 'utf8')).rejects.toThrow();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('restores replayed files when record persistence fails', async () => {
    const firstInstall = await run([
      'install', 'local-foo', '--from', bundleDir, '--target', 'copilot', '-o', 'json'
    ]);
    expect(firstInstall.exitCode, firstInstall.stdout).toBe(0);
    const record = parseJson<{ lockfile: string }>(firstInstall.stdout).data.lockfile;
    const prompt = path.join(targetDir, 'prompts', 'hello.prompt.md');
    await rm(prompt);
    const recordDirectory = path.dirname(record);
    await chmod(recordDirectory, 0o555);

    let replay: Awaited<ReturnType<typeof run>>;
    try {
      replay = await run(['install', '--lockfile', record, '--target', 'copilot', '-o', 'json']);
    } finally {
      await chmod(recordDirectory, 0o755);
    }

    expect(replay.exitCode).toBe(1);
    expect(replay.stdout).toContain('RECORD.WRITE_FAILED');
    expect(replay.stdout).not.toContain('These files were written but are not recorded');
    await expect(readFile(prompt, 'utf8')).rejects.toThrow();
  });

  it('dry-run: reports the plan but writes nothing', async () => {
    const result = await run([
      'install', 'local-foo', '--from', bundleDir, '--target', 'copilot', '--dry-run', '-o', 'json'
    ]);
    expect(result.exitCode).toBe(0);
    const envelope = parseJson<{ dryRun: boolean; bundle: { id: string } }>(result.stdout);
    expect(envelope.data.dryRun).toBe(true);
    expect(envelope.data.bundle.id).toBe('local-foo');

    await expect(readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8')).rejects.toThrow();
  });

  it('is idempotent: installing the same bundle twice still exits 0 with one lockfile entry', async () => {
    await run(['install', 'local-foo', '--from', bundleDir, '--target', 'copilot', '-o', 'json']);
    const result = await run(['install', 'local-foo', '--from', bundleDir, '--target', 'copilot', '-o', 'json']);
    expect(result.exitCode).toBe(0);

    const envelope = parseJson<{ lockfile: string }>(result.stdout);
    const lockContent = await readInstallRecord<{ bundles: Record<string, unknown> }>(envelope.data.lockfile);
    expect(Object.keys(lockContent.bundles)).toEqual(['local-foo']);
  });

  it('installs --from <dir> without a bundle id, accepting the manifest id', async () => {
    const result = await run(['install', '--from', bundleDir, '--target', 'copilot', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(parseJson<{ bundle: { id: string } }>(result.stdout).data.bundle.id).toBe('local-foo');
  });

  it('still rejects --from <dir> with a bundle id that does not match the manifest', async () => {
    const result = await run(['install', 'wrong-id', '--from', bundleDir, '--target', 'copilot', '-o', 'json']);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('BUNDLE.ID_MISMATCH');
  });

  describe('--source resolved through the hub', () => {
    const SHARED_HUB_URL = 'https://hubs.example/hub-config.yml';
    /** The record's id of the shared hub, whatever id it is added under. */
    const SHARED_HUB_ID = recordHubIdOf({ type: 'url', location: SHARED_HUB_URL });
    const hubYaml = (name: string): string => [
      'version: 1.0.0',
      'metadata:',
      `  name: ${name}`,
      '  description: Hub with a GitHub source',
      '  maintainer: test',
      "  updatedAt: '2026-01-01T00:00:00Z'",
      'sources:',
      '  - id: sample-collections',
      '    name: Sample Collections',
      '    type: github',
      '    url: https://github.com/acme-org/sample-skills',
      '    enabled: true',
      '    priority: 0',
      'profiles: []',
      ''
    ].join('\n');
    const bundleZip = buildZip([...createLegacyReleaseArchive({ id: 'sample-skills', version: '1.8.1' })]
      .map(([filePath, bytes]) => ({ path: filePath, bytes })));
    const http: HttpClient = {
      fetch: async (request: HttpRequest): Promise<HttpResponse> => {
        if (request.url === 'https://api.github.com/repos/acme-org/sample-skills/releases') {
          return {
            statusCode: 200,
            body: new TextEncoder().encode(JSON.stringify([{
              tag_name: 'sample-skills-v1.8.1',
              assets: [{ name: 'bundle.zip', url: 'https://api.github.com/assets/sample' }]
            }])),
            finalUrl: request.url,
            headers: {}
          };
        }
        if (request.url === 'https://api.github.com/assets/sample') {
          return { statusCode: 200, body: bundleZip, finalUrl: request.url, headers: {} };
        }
        if (request.url === SHARED_HUB_URL) {
          return { statusCode: 200, body: new TextEncoder().encode(hubYaml('Shared Hub')), finalUrl: request.url, headers: {} };
        }
        throw new Error(`Unexpected request: ${request.url}`);
      }
    };
    const runWithHub = async (argv: string[]): Promise<{ exitCode: number; stdout: string }> => {
      const ctx = createTestContext({
        cwd: workspace,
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
        http,
        tokens: { getToken: async () => undefined },
        commandClasses: [...COMMAND_CLASSES, HubAddCommand, HubUseCommand, StatusCommand],
        commands: [],
        name: 'test',
        version: 'test'
      });
      return { exitCode, stdout: ctx.stdout.captured() };
    };

    beforeEach(async () => {
      const hubConfigFile = path.join(workspace, 'hub-config.yml');
      await writeFile(hubConfigFile, [
        'version: 1.0.0',
        'metadata:',
        '  name: Sample Hub',
        '  description: Hub with a GitHub source',
        '  maintainer: test',
        "  updatedAt: '2026-01-01T00:00:00Z'",
        'sources:',
        '  - id: sample-collections',
        '    name: Sample Collections',
        '    type: github',
        '    url: https://github.com/acme-org/sample-skills',
        '    enabled: true',
        '    priority: 0',
        '    hubId: sample-hub',
        'profiles: []',
        ''
      ].join('\n'));
      expect((await runWithHub(['hub', 'add', '--type', 'local', '--location', hubConfigFile, '--id', 'sample-hub', '-o', 'json'])).exitCode).toBe(0);
      expect((await runWithHub(['hub', 'use', 'sample-hub', '-o', 'json'])).exitCode).toBe(0);
    });

    it('installs <id> --source <source-id> using the active hub source', async () => {
      const result = await runWithHub([
        'install', 'acme-org-sample-skills-sample-skills',
        '--source', 'sample-collections', '--target', 'copilot', '-o', 'json'
      ]);

      expect(result.exitCode, result.stdout).toBe(0);
      await expect(readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8'))
        .resolves.toContain('Hello Prompt');
    });

    const installIntoRepository = async (): Promise<void> => {
      await initGitRoot(workspace);
      expect((await runWithHub(['target', 'add', 'repo-vscode', '--type', 'vscode', '--scope', 'repository', '--workspace-root', workspace, '-o', 'json'])).exitCode).toBe(0);
      const result = await runWithHub([
        'install', 'acme-org-sample-skills-sample-skills', '--source', 'sample-collections', '--target', 'repo-vscode', '-o', 'json'
      ]);
      expect(result.exitCode, result.stdout).toBe(0);
    };

    it('records the shared hub of the source in the repository record, and status shows it', async () => {
      expect((await runWithHub(['hub', 'add', '--type', 'url', '--location', SHARED_HUB_URL, '--id', 'shared-hub', '-o', 'json'])).exitCode).toBe(0);
      expect((await runWithHub(['hub', 'use', 'shared-hub', '-o', 'json'])).exitCode).toBe(0);

      await installIntoRepository();

      const record = await readRecord(workspace);
      expect(Object.values(record.sources)).toEqual([{ type: 'github', url: 'https://github.com/acme-org/sample-skills', hubId: SHARED_HUB_ID }]);
      expect(record.hubs).toEqual({ [SHARED_HUB_ID]: { name: 'Shared Hub', type: 'url', location: SHARED_HUB_URL } });
      const status = parseJson<{ entries: { bundleId: string; hubId?: string }[] }>((await runWithHub(['status', '-o', 'json'])).stdout);
      expect(status.data.entries).toEqual([expect.objectContaining({ bundleId: 'sample-skills', tool: 'vscode', hubId: SHARED_HUB_ID })]);
      expect((await runWithHub(['status'])).stdout).toContain(`(vscode)  hub ${SHARED_HUB_ID}`);
    });

    it('keeps the shared hub when the record is replayed', async () => {
      expect((await runWithHub(['hub', 'add', '--type', 'url', '--location', SHARED_HUB_URL, '--id', 'shared-hub', '-o', 'json'])).exitCode).toBe(0);
      expect((await runWithHub(['hub', 'use', 'shared-hub', '-o', 'json'])).exitCode).toBe(0);
      await installIntoRepository();
      const recorded = await readFile(recordPathIn(workspace), 'utf8');

      const replay = await runWithHub(['install', '--target', 'repo-vscode', '-o', 'json']);

      expect(replay.exitCode, replay.stdout).toBe(0);
      expect(parseJson<{ replayed: unknown[] }>(replay.stdout).data.replayed).toHaveLength(1);
      const record = await readRecord(workspace);
      expect(Object.values(record.sources).map((source) => source.hubId)).toEqual([SHARED_HUB_ID]);
      expect(record.hubs).toEqual(JSON.parse(recorded).hubs);
    });

    it('refuses, before writing any file, a source the record holds from another hub', async () => {
      expect((await runWithHub(['hub', 'add', '--type', 'url', '--location', SHARED_HUB_URL, '--id', 'shared-hub', '-o', 'json'])).exitCode).toBe(0);
      expect((await runWithHub(['hub', 'use', 'shared-hub', '-o', 'json'])).exitCode).toBe(0);
      await installIntoRepository();
      // The record now says the source came from another hub.
      const file = JSON.parse(await readFile(recordPathIn(workspace), 'utf8')) as { hubs: Record<string, { location: string }>; sources: Record<string, { hubId?: string }> };
      const otherHub = { name: 'Other Hub', type: 'url', location: 'https://hubs.example/other-hub.yml' };
      file.hubs = { [recordHubIdOf(otherHub)]: otherHub };
      for (const source of Object.values(file.sources)) {
        source.hubId = recordHubIdOf(otherHub);
      }
      await writeFile(recordPathIn(workspace), JSON.stringify(file));
      expect((await runWithHub(['target', 'add', 'repo-kiro', '--type', 'kiro', '--scope', 'repository', '--workspace-root', workspace, '-o', 'json'])).exitCode).toBe(0);

      const result = await runWithHub(['install', 'acme-org-sample-skills-sample-skills', '--source', 'sample-collections', '--target', 'repo-kiro', '-o', 'json']);

      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).toContain('RECORD.HUB_CONFLICT');
      expect(await stat(path.join(workspace, '.kiro')).then(() => true, () => false)).toBe(false);
    });

    it('does not record a hub that is only a local path', async () => {
      await installIntoRepository();

      const record = await readRecord(workspace);
      expect(Object.values(record.sources).map((source) => source.hubId)).toEqual([undefined]);
      expect(record.hubs).toBeUndefined();
    });

    it('installs <id> --source <hub-id> using that hub\'s source', async () => {
      const result = await runWithHub([
        'install', 'acme-org-sample-skills-sample-skills',
        '--source', 'sample-hub', '--target', 'copilot', '-o', 'json'
      ]);

      expect(result.exitCode, result.stdout).toBe(0);
    });

    it('reports every lookup it tried when --source matches nothing', async () => {
      const result = await runWithHub([
        'install', 'some-bundle', '--source', 'no-such-source', '--target', 'copilot', '-o', 'json'
      ]);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('BUNDLE.NOT_FOUND');
      expect(result.stdout).toContain('no-such-source');
      expect(result.stdout).toMatch(/source id.*hub id.*owner\/repo/);
    });

    it('reports why an interactive install from a hub fails instead of crashing (#700)', async () => {
      const result = await runWithHub([
        'install', '--source', 'no-such-hub', '--interactive', '--target', 'copilot', '-o', 'json'
      ]);

      expect(result.exitCode, result.stdout).toBe(1);
      const envelope = JSON.parse(result.stdout) as { status: string; errors: { code: string; message: string }[] };
      expect(envelope.status).toBe('error');
      expect(envelope.errors[0].code).toMatch(/^HUB\./);
      expect(envelope.errors[0].message).toContain('no-such-hub');
    });

    it('reports a malformed active hub configuration instead of BUNDLE.NOT_FOUND', async () => {
      const hubsDir = resolveUserConfigPaths({ XDG_CONFIG_HOME: path.join(workspace, 'xdg-config'), HOME: workspace }).hubs;
      await writeFile(path.join(hubsDir, 'sample-hub.yml'), 'sources:\n  - id: [unclosed\n');

      const result = await runWithHub([
        'install', 'some-bundle', '--source', 'demo', '--target', 'copilot', '-o', 'json'
      ]);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('HUB.LOAD_FAILED');
      expect(result.stdout).toContain('hub \\"sample-hub\\" configuration could not be loaded');
      expect(result.stdout).not.toContain('BUNDLE.NOT_FOUND');
    });
  });

  it('fails with exit 1 when neither <bundle>, --lockfile, --from, nor --source is given', async () => {
    const result = await run(['install', '--target', 'copilot', '-o', 'json']);
    expect(result.exitCode).toBe(1);
  });

  it('fails with exit 1 for an unknown --target', async () => {
    const result = await run([
      'install', 'local-foo', '--from', bundleDir, '--target', 'does-not-exist', '-o', 'json'
    ]);
    expect(result.exitCode).toBe(1);
  });

  it('fails without writing or locking content excluded by the target allowlist', async () => {
    const addTarget = await run([
      'target', 'add', 'skills-only', '--type', 'copilot-cli', '--path', targetDir,
      '--allowed-kinds', 'skill', '-o', 'json'
    ]);
    expect(addTarget.exitCode).toBe(0);

    const result = await run([
      'install', 'local-foo', '--from', bundleDir, '--target', 'skills-only', '-o', 'json'
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('BUNDLE.UNSUPPORTED_CONTENT');
    expect(result.stdout).toContain('prompts/hello.prompt.md');
    await expect(readFile(path.join(targetDir, 'prompts', 'hello.prompt.md'), 'utf8')).rejects.toThrow();
    await expect(readFile(path.join(workspace, 'prompt-registry.lock.json'), 'utf8')).rejects.toThrow();
    await expect(readFile(path.join(workspace, 'prompt-registry.local.lock.json'), 'utf8')).rejects.toThrow();
  });

  it('uses the effective repository scope for both writing and lockfile selection', async () => {
    await writeReleaseArchive(bundleDir, new Map([
      ['deployment-manifest.yml', new TextEncoder().encode(`id: local-foo
version: 1.0.0
name: Local Bundle
prompts:
  - id: hello
    file: prompts/hello.prompt.md
    type: prompt
agents:
  - id: hello-agent
    file: agents/hello.agent.md
    type: agent`)],
      ['prompts/hello.prompt.md', new TextEncoder().encode('# Hello Prompt\n')],
      ['agents/hello.agent.md', new TextEncoder().encode('# Hello Agent\n')]
    ]));

    const result = await run([
      'install', 'local-foo', '--from', bundleDir, '--target', 'copilot',
      '--scope', 'repository', '--commit-mode', 'local-only', '-o', 'json'
    ]);
    expect(result.exitCode).toBe(0);

    const envelope = parseJson<{ lockfile: string }>(result.stdout);
    expect(envelope.data.lockfile).toBe(path.join(workspace, 'ai-primitives-hub.local.lock.json'));
    await expect(
      readFile(path.join(workspace, '.github', 'prompts', 'hello.prompt.md'), 'utf8')
    ).resolves.toContain('Hello Prompt');
    await expect(
      readFile(path.join(workspace, '.github', 'agents', 'hello.agent.md'), 'utf8')
    ).resolves.toContain('Hello Agent');
    await expect(
      readFile(path.join(workspace, '.github', 'copilot', 'agents', 'hello.agent.md'), 'utf8')
    ).rejects.toThrow();
  });

  it('uses the effective user scope when it overrides a repository target', async () => {
    const addTarget = await run([
      'target', 'add', 'repository-vscode', '--type', 'vscode', '--scope', 'repository',
      '--workspace-root', workspace, '-o', 'json'
    ]);
    expect(addTarget.exitCode).toBe(0);

    const result = await run([
      'install', 'local-foo', '--from', bundleDir, '--target', 'repository-vscode',
      '--scope', 'user', '-o', 'json'
    ]);
    expect(result.exitCode).toBe(0);

    await expect(
      readFile(path.join(workspace, '.copilot', 'prompts', 'hello.prompt.md'), 'utf8')
    ).resolves.toContain('Hello Prompt');
    await expect(
      readFile(path.join(workspace, '.github', 'prompts', 'hello.prompt.md'), 'utf8')
    ).rejects.toThrow();
  });

  it('uses the repository-scope writer for remote installs', async () => {
    const zipBytes = buildZip([
      {
        path: 'deployment-manifest.yml',
        bytes: new TextEncoder().encode(
          'id: remote-foo\nversion: 1.0.0\nname: Remote Foo\nprompts:\n'
          + '  - id: hello\n    file: prompts/hello.prompt.md\n    type: prompt\n'
        )
      },
      {
        path: 'prompts/hello.prompt.md',
        bytes: new TextEncoder().encode('# Hello from a remote bundle\n')
      }
    ]);
    const http: HttpClient = {
      fetch: async (request: HttpRequest): Promise<HttpResponse> => {
        if (request.url === 'https://api.github.com/repos/owner/repo/releases') {
          return {
            statusCode: 200,
            body: new TextEncoder().encode(JSON.stringify([{
              tag_name: 'remote-foo-v1.0.0',
              assets: [{ name: 'bundle.zip', url: 'https://api.github.com/assets/remote-foo' }]
            }])),
            finalUrl: request.url,
            headers: {}
          };
        }
        if (request.url === 'https://api.github.com/assets/remote-foo') {
          return { statusCode: 200, body: zipBytes, finalUrl: request.url, headers: {} };
        }
        throw new Error(`Unexpected request: ${request.url}`);
      }
    };
    const source: RegistrySource = {
      id: 'github-source',
      name: 'GitHub source',
      type: 'github',
      url: 'https://github.com/owner/repo',
      enabled: true,
      priority: 0
    };
    const target: Target = {
      name: 'repository-copilot',
      type: 'copilot-cli',
      scope: 'repository',
      rootPath: workspace
    };
    const ctx = createTestContext({
      cwd: workspace,
      fs: new NodeFileSystem(),
      env: {
        HOME: workspace,
        USERPROFILE: workspace,
        XDG_CONFIG_HOME: path.join(workspace, 'xdg-config'),
        XDG_CACHE_HOME: path.join(workspace, 'xdg-cache')
      }
    });

    const result = await installBundleWithSource(
      'remote-foo',
      source,
      target,
      ctx,
      http,
      { getToken: async () => undefined },
      'json'
    );

    expect(result).toBe(0);
    await expect(
      readFile(path.join(workspace, '.github', 'prompts', 'hello.prompt.md'), 'utf8')
    ).resolves.toContain('Hello from a remote bundle');
    const envelope = JSON.parse(ctx.stdout.captured()) as JsonEnvelope<{ lockfile: string }>;
    expect(envelope.data.lockfile).toBe(path.join(workspace, 'ai-primitives-hub.lock.json'));
    await expect(
      readFile(path.join(workspace, '.github', 'copilot', 'prompts', 'hello.prompt.md'), 'utf8')
    ).rejects.toThrow();
  });

  it('installs a governed remote archive without writing its metadata evidence', async () => {
    const governedFiles = createGovernedReleaseArchive({ id: 'remote-governed' });
    const zipBytes = buildZip([...governedFiles.entries()].map(([filePath, content]) => ({
      path: filePath,
      bytes: content
    })));
    const http: HttpClient = {
      fetch: async (request: HttpRequest): Promise<HttpResponse> => {
        if (request.url === 'https://api.github.com/repos/owner/repo/releases') {
          return {
            statusCode: 200,
            body: new TextEncoder().encode(JSON.stringify([{
              tag_name: 'remote-governed-v1.0.0',
              assets: [{ name: 'bundle.zip', url: 'https://api.github.com/assets/remote-governed' }]
            }])),
            finalUrl: request.url,
            headers: {}
          };
        }
        if (request.url === 'https://api.github.com/assets/remote-governed') {
          return { statusCode: 200, body: zipBytes, finalUrl: request.url, headers: {} };
        }
        throw new Error(`Unexpected request: ${request.url}`);
      }
    };
    const source: RegistrySource = {
      id: 'github-source',
      name: 'GitHub source',
      type: 'github',
      url: 'https://github.com/owner/repo',
      enabled: true,
      priority: 0
    };
    const target: Target = {
      name: 'repository-copilot',
      type: 'copilot-cli',
      scope: 'repository',
      rootPath: workspace
    };
    const ctx = createTestContext({
      cwd: workspace,
      fs: new NodeFileSystem(),
      env: {
        HOME: workspace,
        USERPROFILE: workspace,
        XDG_CONFIG_HOME: path.join(workspace, 'xdg-config'),
        XDG_CACHE_HOME: path.join(workspace, 'xdg-cache')
      }
    });

    const result = await installBundleWithSource(
      'remote-governed',
      source,
      target,
      ctx,
      http,
      { getToken: async () => undefined },
      'json'
    );

    expect(result).toBe(0);
    await expect(
      readFile(path.join(workspace, '.github', 'prompts', 'hello.prompt.md'), 'utf8')
    ).resolves.toContain('Hello Prompt');
    await expect(readFile(path.join(workspace, '.github', 'README.md'), 'utf8')).rejects.toThrow();
    await expect(readFile(path.join(workspace, '.github', 'LICENSE'), 'utf8')).rejects.toThrow();
  });

  it('preflights a remote source before an opt-in authenticated install', async () => {
    const zipBytes = buildZip([
      {
        path: 'deployment-manifest.yml',
        bytes: new TextEncoder().encode(
          'id: remote-preflight\nversion: 1.0.0\nname: Remote Preflight\nprompts:\n'
          + '  - id: hello\n    file: prompts/hello.prompt.md\n    type: prompt\n'
        )
      },
      {
        path: 'prompts/hello.prompt.md',
        bytes: new TextEncoder().encode('# Hello from a preflighted bundle\n')
      }
    ]);
    const http: HttpClient = {
      fetch: async (request: HttpRequest): Promise<HttpResponse> => {
        if (request.url === 'https://api.github.com/repos/owner/repo') {
          return { statusCode: 200, body: new TextEncoder().encode('{"private":false}'), finalUrl: request.url, headers: {} };
        }
        if (request.url === 'https://api.github.com/repos/owner/repo/commits/main') {
          return { statusCode: 200, body: new TextEncoder().encode('{"sha":"preflight-sha"}'), finalUrl: request.url, headers: {} };
        }
        if (request.url === 'https://api.github.com/repos/owner/repo/git/trees/main?recursive=1') {
          return { statusCode: 200, body: new TextEncoder().encode('{"tree":[],"truncated":false}'), finalUrl: request.url, headers: {} };
        }
        if (request.url === 'https://api.github.com/repos/owner/repo/releases') {
          return {
            statusCode: 200,
            body: new TextEncoder().encode(JSON.stringify([{
              tag_name: 'remote-preflight-v1.0.0',
              assets: [{ name: 'bundle.zip', url: 'https://api.github.com/assets/remote-preflight' }]
            }])),
            finalUrl: request.url,
            headers: {}
          };
        }
        if (request.url === 'https://api.github.com/assets/remote-preflight') {
          return { statusCode: 200, body: zipBytes, finalUrl: request.url, headers: {} };
        }
        throw new Error(`Unexpected request: ${request.url}`);
      }
    };
    const source: RegistrySource = {
      id: 'github-source',
      name: 'GitHub source',
      type: 'github',
      url: 'https://github.com/owner/repo',
      enabled: true,
      priority: 0
    };
    const target: Target = {
      name: 'repository-copilot',
      type: 'copilot-cli',
      scope: 'repository',
      rootPath: workspace
    };
    const ctx = createTestContext({
      cwd: workspace,
      fs: new NodeFileSystem(),
      env: {
        HOME: workspace,
        USERPROFILE: workspace,
        XDG_CONFIG_HOME: path.join(workspace, 'xdg-config'),
        XDG_CACHE_HOME: path.join(workspace, 'xdg-cache'),
        AI_PRIMITIVES_HUB_GH_APP_AUTH_ENABLED: 'true',
        GH_TOKEN: 'generic-token'
      }
    });

    const result = await installBundleWithSource(
      'remote-preflight',
      source,
      target,
      ctx,
      http,
      { getToken: async () => 'must-not-be-used' },
      'json'
    );

    expect(result).toBe(0);
    await expect(
      readFile(path.join(workspace, '.github', 'prompts', 'hello.prompt.md'), 'utf8')
    ).resolves.toContain('preflighted bundle');
  });

  describe('executable bits (#577)', () => {
    const unixOnly = it.skipIf(process.platform === 'win32');
    const SCRIPT = '#!/bin/sh\necho ok\n';
    const SKILL = '---\nname: demo\ndescription: Demo skill with a helper script\n---\n# Demo\n';
    const MANIFEST = 'id: exec-demo\nversion: 1.0.0\nname: Exec Demo\nskills:\n'
      + '  - id: demo\n    file: skills/demo/SKILL.md\n    type: skill\n';
    const userTarget = (): Target => ({ name: 'copilot', type: 'copilot-cli', scope: 'user', path: targetDir });
    const repoTarget = (): Target => ({ name: 'repository-copilot', type: 'copilot-cli', scope: 'repository', rootPath: workspace });
    let execBundleDir: string;

    const isExecutable = async (filePath: string): Promise<boolean> =>
      // eslint-disable-next-line no-bitwise -- test reads the POSIX execute bits
      ((await stat(filePath)).mode & 0o111) !== 0;
    // User scope uses `bundles.<id>.files`; the repository record uses `bundles.<id>.tools.<type>.files`.
    const lockedFiles = async (lockfilePath: string): Promise<unknown> => {
      const parsed = await readInstallRecord<Lockfile | InstallRecord>(lockfilePath);
      const bundle = parsed.bundles['exec-demo'] as { files?: unknown; tools?: Record<string, { files: unknown }> };
      return bundle.tools === undefined ? bundle.files : bundle.tools['copilot-cli'].files;
    };
    // The record notes the executable mode of a file; nothing else of the entry changes.
    const withExecutableScript = (files: unknown): unknown => (files as { path: string }[])
      .map((file) => (file.path.endsWith('run.sh') ? { ...file, mode: '0755' } : file));
    const installFrom = async (extra: string[] = []): Promise<string> => {
      const result = await run(['install', 'exec-demo', '--from', execBundleDir, '--target', 'copilot', ...extra, '-o', 'json']);
      expect(result.exitCode, result.stdout).toBe(0);
      return parseJson<{ lockfile: string }>(result.stdout).data.lockfile;
    };
    const execZip = (scriptMode?: number): Uint8Array => buildZip([
      { path: 'deployment-manifest.yml', bytes: new TextEncoder().encode(MANIFEST) },
      { path: 'skills/demo/SKILL.md', bytes: new TextEncoder().encode(SKILL) },
      { path: 'skills/demo/scripts/run.sh', bytes: new TextEncoder().encode(SCRIPT), mode: scriptMode }
    ]);
    const installRemote = async (zipBytes: Uint8Array, target: Target): Promise<string> => {
      const http: HttpClient = {
        fetch: (request: HttpRequest): Promise<HttpResponse> => {
          if (request.url === 'https://api.github.com/repos/owner/repo/releases') {
            return Promise.resolve({
              statusCode: 200,
              body: new TextEncoder().encode(JSON.stringify([{
                tag_name: 'exec-demo-v1.0.0',
                assets: [{ name: 'bundle.zip', url: 'https://api.github.com/assets/exec-demo' }]
              }])),
              finalUrl: request.url,
              headers: {}
            });
          }
          if (request.url === 'https://api.github.com/assets/exec-demo') {
            return Promise.resolve({ statusCode: 200, body: zipBytes, finalUrl: request.url, headers: {} });
          }
          return Promise.reject(new Error(`Unexpected request: ${request.url}`));
        }
      };
      const source: RegistrySource = {
        id: 'github-source', name: 'GitHub source', type: 'github', url: 'https://github.com/owner/repo', enabled: true, priority: 0
      };
      const ctx = createTestContext({
        cwd: workspace,
        fs: new NodeFileSystem(),
        env: {
          HOME: workspace,
          USERPROFILE: workspace,
          XDG_CONFIG_HOME: path.join(workspace, 'xdg-config'),
          XDG_CACHE_HOME: path.join(workspace, 'xdg-cache')
        }
      });
      const exitCode = await installBundleWithSource('exec-demo', source, target, ctx, http, { getToken: () => Promise.resolve(undefined) }, 'json');
      expect(exitCode, ctx.stdout.captured()).toBe(0);
      return (JSON.parse(ctx.stdout.captured()) as JsonEnvelope<{ lockfile: string }>).data.lockfile;
    };

    beforeEach(async () => {
      execBundleDir = path.join(workspace, 'exec-bundle');
      await mkdir(path.join(execBundleDir, 'skills', 'demo', 'scripts'), { recursive: true });
      await writeFile(path.join(execBundleDir, 'deployment-manifest.yml'), MANIFEST);
      await writeFile(path.join(execBundleDir, 'skills', 'demo', 'SKILL.md'), SKILL);
      await writeFile(path.join(execBundleDir, 'skills', 'demo', 'scripts', 'run.sh'), SCRIPT);
      await chmod(path.join(execBundleDir, 'skills', 'demo', 'SKILL.md'), 0o644);
      await chmod(path.join(execBundleDir, 'skills', 'demo', 'scripts', 'run.sh'), 0o644);
    });

    unixOnly('install --from restores the exec bit on a user-scope target without changing bytes or lockfile', async () => {
      const baselineLock = await lockedFiles(await installFrom());
      const installedScript = path.join(targetDir, 'skills', 'demo', 'scripts', 'run.sh');
      expect(await isExecutable(installedScript)).toBe(false);

      await chmod(path.join(execBundleDir, 'skills', 'demo', 'scripts', 'run.sh'), 0o755);
      const lockfilePath = await installFrom();

      expect(await isExecutable(installedScript)).toBe(true);
      expect(await isExecutable(path.join(targetDir, 'skills', 'demo', 'SKILL.md'))).toBe(false);
      expect(await readFile(installedScript, 'utf8')).toBe(SCRIPT);
      expect(await lockedFiles(lockfilePath)).toEqual(withExecutableScript(baselineLock));
      expect(JSON.stringify(baselineLock)).not.toContain('mode');
    });

    unixOnly('install --from restores the exec bit on a repository-scope target', async () => {
      await chmod(path.join(execBundleDir, 'skills', 'demo', 'scripts', 'run.sh'), 0o755);
      await installFrom(['--scope', 'repository']);

      const skillDir = path.join(workspace, '.github', 'skills', 'demo');
      expect(await isExecutable(path.join(skillDir, 'scripts', 'run.sh'))).toBe(true);
      expect(await isExecutable(path.join(skillDir, 'SKILL.md'))).toBe(false);
      expect(await readFile(path.join(skillDir, 'scripts', 'run.sh'), 'utf8')).toBe(SCRIPT);
    });

    unixOnly('install --lockfile restores the exec bit when replaying a local bundle', async () => {
      await chmod(path.join(execBundleDir, 'skills', 'demo', 'scripts', 'run.sh'), 0o755);
      const lockfilePath = await installFrom();
      const installedScript = path.join(targetDir, 'skills', 'demo', 'scripts', 'run.sh');

      const replay = await run(['install', '--lockfile', lockfilePath, '--target', 'copilot', '-o', 'json']);

      expect(replay.exitCode, replay.stdout).toBe(0);
      expect(await isExecutable(installedScript)).toBe(true);
    });

    unixOnly.each([
      ['user', userTarget, (): string => path.join(targetDir, 'skills', 'demo')],
      ['repository', repoTarget, (): string => path.join(workspace, '.github', 'skills', 'demo')]
    ] as const)('installs a downloaded archive with the exec bit on %s scope', async (_scope, target, skillDir) => {
      const baselineLock = await lockedFiles(await installRemote(execZip(), target()));
      expect(await isExecutable(path.join(skillDir(), 'scripts', 'run.sh'))).toBe(false);

      const lockfilePath = await installRemote(execZip(0o755), target());

      expect(await isExecutable(path.join(skillDir(), 'scripts', 'run.sh'))).toBe(true);
      expect(await isExecutable(path.join(skillDir(), 'SKILL.md'))).toBe(false);
      expect(await readFile(path.join(skillDir(), 'scripts', 'run.sh'), 'utf8')).toBe(SCRIPT);
      expect(await lockedFiles(lockfilePath)).toEqual(withExecutableScript(baselineLock));
    });
  });

  describe('repository install record (ai-primitives-hub.lock.json, format 3.0.0)', () => {
    const recordPath = (): string => recordPathIn(workspace);
    const vscodePrompt = (): string => path.join(workspace, '.github', 'prompts', 'hello.prompt.md');
    const installTo = (targetName: string): ReturnType<typeof runCommand> =>
      run(['install', 'local-foo', '--from', bundleDir, '--target', targetName, '-o', 'json']);

    beforeEach(async () => {
      await initGitRoot(workspace);
      await addRepositoryTargets(run, workspace, [['repo-vscode', 'vscode'], ['repo-kiro', 'kiro']]);
    });

    it('records vscode then kiro installs of one bundle in one record', async () => {
      expect((await installTo('repo-vscode')).exitCode).toBe(0);
      const result = await installTo('repo-kiro');

      expect(result.exitCode, result.stdout).toBe(0);
      expect(parseJson<{ lockfile: string }>(result.stdout).data.lockfile).toBe(recordPath());
      expect(Object.keys((await readRecord(workspace)).bundles['local-foo'].tools).toSorted()).toEqual(['kiro', 'vscode']);
    });

    it('refuses to overwrite an existing prompt not owned by an install record', async () => {
      const personalPrompt = vscodePrompt();
      await mkdir(path.dirname(personalPrompt), { recursive: true });
      await writeFile(personalPrompt, '# My own prompt\n');

      const result = await installTo('repo-vscode');

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('BUNDLE.DESTINATION_CONFLICT');
      expect(await readFile(personalPrompt, 'utf8')).toBe('# My own prompt\n');
      await expect(readFile(recordPath(), 'utf8')).rejects.toThrow();
    });

    it('allows --force to replace an unrecorded prompt', async () => {
      const personalPrompt = vscodePrompt();
      await mkdir(path.dirname(personalPrompt), { recursive: true });
      await writeFile(personalPrompt, '# My own prompt\n');

      const result = await run([
        'install', 'local-foo', '--from', bundleDir, '--target', 'repo-vscode', '--force', '-o', 'json'
      ]);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(await readFile(personalPrompt, 'utf8')).toContain('Hello Prompt');
      expect((await readRecord(workspace)).bundles['local-foo'].tools.vscode.files).toHaveLength(1);
    });

    it('points to --force when a prompt is owned by another bundle', async () => {
      const first = await installTo('repo-vscode');
      expect(first.exitCode, first.stdout).toBe(0);
      const otherBundleDir = path.join(workspace, 'other-bundle');
      await writeReleaseArchive(otherBundleDir, createLegacyReleaseArchive({ id: 'other-bundle' }));

      const result = await run(['install', 'other-bundle', '--from', otherBundleDir, '--target', 'repo-vscode', '-o', 'json']);

      expect(result.exitCode).toBe(1);
      const [error] = parseJson<unknown>(result.stdout).errors ?? [];
      expect(error).toMatchObject({ code: 'BUNDLE.DESTINATION_CONFLICT' });
      expect(error.hint).toContain('Re-run with `--force`');
      expect(Object.keys((await readRecord(workspace)).bundles).toSorted()).toEqual(['local-foo']);
    });

    it('lets --force take a prompt owned by another bundle and moves it to the installed bundle (#758)', async () => {
      const runAll = makeRun(() => workspace, [...COMMAND_CLASSES, UninstallCommand]);
      const first = await installTo('repo-vscode');
      expect(first.exitCode, first.stdout).toBe(0);
      const otherBundleDir = path.join(workspace, 'other-bundle');
      await writeReleaseArchive(otherBundleDir, createLegacyReleaseArchive({ id: 'other-bundle' }));

      const result = await run([
        'install', 'other-bundle', '--from', otherBundleDir, '--target', 'repo-vscode', '--force', '-o', 'json'
      ]);

      expect(result.exitCode, result.stdout).toBe(0);
      const envelope = parseJson<{ overwritten?: unknown[] }>(result.stdout);
      expect(envelope.status).toBe('warning');
      expect(envelope.data.overwritten).toEqual([
        { path: vscodePrompt(), reason: 'owned-by-another-bundle', previousOwner: 'local-foo' }
      ]);
      expect(envelope.warnings).toContain(`overwrote ${vscodePrompt()} (was owned by local-foo)`);
      const filesOf = async (bundleId: string): Promise<string[]> =>
        Object.values((await readRecord(workspace)).bundles[bundleId].tools).flatMap((entry) => entry.files.map((file) => file.path));
      expect(await filesOf('local-foo')).not.toContain('.github/prompts/hello.prompt.md');
      expect(await filesOf('other-bundle')).toContain('.github/prompts/hello.prompt.md');

      const uninstall = await runAll(['uninstall', '--bundle', 'local-foo', '--target', 'repo-vscode', '-o', 'json']);

      expect(uninstall.exitCode, uninstall.stdout).toBe(0);
      expect(await readFile(vscodePrompt(), 'utf8')).toContain('Hello Prompt');
    });

    it('lets --force replace a managed prompt modified locally', async () => {
      const first = await installTo('repo-vscode');
      expect(first.exitCode, first.stdout).toBe(0);
      await writeFile(vscodePrompt(), '# Locally changed prompt\n');

      const result = await run(['install', 'local-foo', '--from', bundleDir, '--target', 'repo-vscode', '--force', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(parseJson<{ overwritten?: unknown[] }>(result.stdout).data.overwritten).toEqual([
        { path: vscodePrompt(), reason: 'modified-managed-file', previousOwner: 'local-foo' }
      ]);
      expect(await readFile(vscodePrompt(), 'utf8')).toContain('Hello Prompt');
    });

    it('points a replay of a migrated older lockfile to installing the bundle again (#756)', async () => {
      const oldPath = path.join(workspace, 'prompt-registry.lock.json');
      await writeOldLockfile(oldPath, { 'local-foo': { version: '1.0.0', files: ['prompts/hello.prompt.md'] } },
        { 'old-src': { type: 'local', url: bundleDir } });
      await mkdir(path.dirname(vscodePrompt()), { recursive: true });
      await writeFile(vscodePrompt(), '# Installed by an earlier release\n');

      const replay = await run(['install', '--lockfile', oldPath, '--target', 'repo-vscode', '-o', 'json']);

      expect(replay.exitCode, replay.stdout).toBe(1);
      const [failure] = parseJson<{ failures: { bundleId: string; hint?: string }[] }>(replay.stdout).data.failures;
      expect(failure.hint).toContain('prompt-registry.lock.json was moved into the install record');
      expect(failure.hint).toContain('`install local-foo --force`');

      const reinstall = await run(['install', 'local-foo', '--from', bundleDir, '--target', 'repo-vscode', '--force', '-o', 'json']);

      expect(reinstall.exitCode, reinstall.stdout).toBe(0);
      expect(await readFile(vscodePrompt(), 'utf8')).toContain('Hello Prompt');
    });

    it('refuses to replace a managed prompt after local modification', async () => {
      const first = await installTo('repo-vscode');
      expect(first.exitCode, first.stdout).toBe(0);
      await writeFile(vscodePrompt(), '# Locally changed prompt\n');

      const result = await installTo('repo-vscode');

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('BUNDLE.DESTINATION_CONFLICT');
      expect(await readFile(vscodePrompt(), 'utf8')).toBe('# Locally changed prompt\n');
    });

    it.each(['json', 'text'])('migrates prompt-registry.lock.json into the new record before the install (-o %s)', async (output) => {
      const oldPath = path.join(workspace, 'prompt-registry.lock.json');
      await writeOldLockfile(oldPath, { 'old-bundle': { version: '0.1.0', sourceType: 'github', files: ['.github/prompts/gone.prompt.md'] } },
        { 'old-src': { type: 'github', url: 'https://github.com/acme-org/old-bundle' } });

      const result = await run(['install', 'local-foo', '--from', bundleDir, '--target', 'repo-vscode', '-o', output]);

      expect(result.exitCode, result.stdout).toBe(0);
      const record = await readRecord(workspace);
      expect(Object.keys(record.bundles).toSorted()).toEqual(['local-foo', 'old-bundle']);
      expect(record.bundles['old-bundle'].tools.unknown).toMatchObject({ version: '0.1.0', needsReinstall: true, files: [] });
      await expect(readFile(oldPath, 'utf8')).rejects.toThrow();
      if (output === 'json') {
        expect(parseJson<{ migration: object }>(result.stdout).data.migration).toMatchObject({
          level: 'repository',
          renamed: [{ from: oldPath, to: recordPath() }],
          needsReinstall: [{ bundleId: 'old-bundle', version: '0.1.0' }],
          droppedFiles: [{ bundleId: 'old-bundle', path: '.github/prompts/gone.prompt.md' }]
        });
      } else {
        expect(result.stdout).toContain('Migrated repository record:\n'
          + `  renamed ${oldPath} → ${recordPath()}\n`
          + '  needs reinstall: old-bundle@0.1.0 (tool unknown)\n'
          + '  dropped 1 file path\n');
      }
    });

    it.each([
      ['RECORD.MALFORMED', '{ "version": "3.0.0", '],
      ['RECORD.NEWER_FORMAT', '{"version":"4.0.0","bundles":{}}\n']
    ])('exits 1 with %s and writes no file when the record is bad', async (code, text) => {
      await writeFile(recordPath(), text);

      const result = await installTo('repo-vscode');

      expect(result.exitCode).toBe(1);
      expect(parseJson<null>(result.stdout).errors?.[0]).toMatchObject({ code, context: { file: 'ai-primitives-hub.lock.json' } });
      await expect(readFile(vscodePrompt(), 'utf8')).rejects.toThrow();
      expect(await readFile(recordPath(), 'utf8')).toBe(text);
    });

    it('removes a file the reinstall no longer writes', async () => {
      const writeBundle = (withAgent: boolean): Promise<void> => writeReleaseArchive(bundleDir, new Map([
        ['deployment-manifest.yml', new TextEncoder().encode([
          'id: local-foo', 'version: 1.0.0', 'name: Local Bundle', 'prompts:',
          '  - id: hello', '    file: prompts/hello.prompt.md', '    type: prompt',
          ...(withAgent ? ['agents:', '  - id: hello-agent', '    file: agents/hello.agent.md', '    type: agent'] : [])
        ].join('\n'))],
        ['prompts/hello.prompt.md', new TextEncoder().encode('# Hello Prompt\n')],
        ...(withAgent ? [['agents/hello.agent.md', new TextEncoder().encode('# Hello Agent\n')] as [string, Uint8Array]] : [])
      ]));
      const agentFile = path.join(workspace, '.github', 'agents', 'hello.agent.md');
      await writeBundle(true);
      expect((await installTo('repo-vscode')).exitCode).toBe(0);
      await expect(readFile(agentFile, 'utf8')).resolves.toContain('Hello Agent');

      await writeBundle(false);
      expect((await installTo('repo-vscode')).exitCode).toBe(0);

      await expect(readFile(agentFile, 'utf8')).rejects.toThrow();
      await expect(readFile(vscodePrompt(), 'utf8')).resolves.toContain('Hello Prompt');
    });

    it.each([
      { target: 'repo-vscode', tool: 'vscode', read: () => readRecord(workspace) },
      { target: 'copilot', tool: 'copilot-cli', read: () => readInstallRecord(userRecordPath(workspaceEnv(workspace))) }
    ])('keeps one entry when a versioned bundle id is upgraded and downgraded for $target', async ({ target, tool, read }) => {
      for (const version of ['1.0.0', '2.0.0', '1.0.0']) {
        await writeReleaseArchive(bundleDir, createLegacyReleaseArchive({ id: `acme-tools-coll-${version}`, version }));
        const result = await run(['install', '--from', bundleDir, '--target', target, '-o', 'json']);
        expect(result.exitCode, result.stdout).toBe(0);

        const { bundles } = await read();
        expect(Object.entries(bundles).map(([key, bundle]) => `${key} ${Object.keys(bundle.tools).join(',')} ${bundle.tools[tool]?.version}`))
          .toEqual([`acme-tools-coll-${version} ${tool} ${version}`]);
      }
    });

    it('lists the local-only record and its installed files in one info/exclude in a git worktree', async () => {
      const commonDir = await makeGitWorktree(workspace);

      const result = await run([
        'install', 'local-foo', '--from', bundleDir, '--target', 'repo-vscode', '--commit-mode', 'local-only', '-o', 'json'
      ]);

      expect(result.exitCode, result.stdout).toBe(0);
      const lines = await readExcludeLines(commonDir);
      expect(lines).toContain('# Prompt Registry (local)');
      expect(lines).toContain('ai-primitives-hub.local.lock.json');
      expect(lines).toContain('.github/prompts/hello.prompt.md');
    });

    it('records user-scope installs in the user record, never the old user lockfile', async () => {
      const result = await run(['install', 'local-foo', '--from', bundleDir, '--target', 'copilot', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      const env = workspaceEnv(workspace);
      expect(parseJson<{ lockfile: string }>(result.stdout).data.lockfile).toBe(userRecordPath(env));
      await expect(readFile(resolveUserConfigPaths(env).userLockfile, 'utf8')).rejects.toThrow();
      await expect(readFile(recordPath(), 'utf8')).rejects.toThrow();
    });
  });

  describe('user install record (ai-primitives-hub.user.lock.json)', () => {
    let userEnv: Record<string, string>;
    const runUser = (argv: string[]): ReturnType<typeof runCommand> => makeRun(() => workspace, COMMAND_CLASSES, userEnv)(argv);
    const exists = (file: string): Promise<boolean> => stat(file).then(() => true, () => false);

    beforeEach(async () => {
      userEnv = {
        HOME: path.join(workspace, 'home'),
        USERPROFILE: path.join(workspace, 'profile'),
        XDG_CONFIG_HOME: path.join(workspace, 'user-xdg-config'),
        XDG_CACHE_HOME: path.join(workspace, 'user-xdg-cache')
      };
      await mkdir(userEnv.HOME, { recursive: true });
      await mkdir(userEnv.USERPROFILE, { recursive: true });
    });

    const MALFORMED_RECORD = '{ "version": "3.0.0", ';
    it.each([
      {
        name: 'a target folder outside home',
        targetFolder: (): string => path.join(workspace, 'outside', 'target'),
        seedRecord: undefined,
        error: (): object => ({
          code: 'RECORD.PATH_OUTSIDE_ROOT',
          hint: `Use a target under ${path.resolve(userEnv.HOME)} or a repository target.`
        })
      },
      {
        name: 'a malformed user record',
        targetFolder: (): string => path.join(userEnv.HOME, 'target'),
        seedRecord: MALFORMED_RECORD,
        error: (): object => ({ code: 'RECORD.MALFORMED', context: { file: userRecordPath(userEnv) } })
      }
    ])('refuses a user-scope install into $name: exit 1, nothing written', async ({ targetFolder, seedRecord, error }) => {
      if (seedRecord !== undefined) {
        await mkdir(path.dirname(userRecordPath(userEnv)), { recursive: true });
        await writeFile(userRecordPath(userEnv), seedRecord);
      }
      expect((await runUser([
        'target', 'add', 'user-copilot', '--type', 'copilot-cli', '--path', targetFolder(), '-o', 'json'
      ])).exitCode).toBe(0);

      const result = await runUser(['install', 'local-foo', '--from', bundleDir, '--target', 'user-copilot', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(1);
      expect(parseJson<null>(result.stdout).errors?.[0]).toMatchObject(error());
      expect(await exists(path.join(targetFolder(), 'prompts', 'hello.prompt.md'))).toBe(false);
      if (seedRecord === undefined) {
        expect(await exists(userRecordPath(userEnv))).toBe(false);
      } else {
        expect(await readFile(userRecordPath(userEnv), 'utf8')).toBe(seedRecord);
      }
    });

    it('writes a default user-scope target under USERPROFILE when HOME is empty and records home-relative paths', async () => {
      userEnv = {
        ...userEnv,
        HOME: '',
        XDG_DATA_HOME: path.join(workspace, 'user-xdg-data'),
        XDG_STATE_HOME: path.join(workspace, 'user-xdg-state')
      };
      // No --path: the copilot-cli layout's `${HOME}/.copilot` is expanded by the writer.
      expect((await runUser(['target', 'add', 'user-copilot', '--type', 'copilot-cli', '-o', 'json'])).exitCode).toBe(0);

      const result = await runUser(['install', 'local-foo', '--from', bundleDir, '--target', 'user-copilot', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      await expect(readFile(path.join(userEnv.USERPROFILE, '.copilot', 'prompts', 'hello.prompt.md'), 'utf8')).resolves.toContain('Hello Prompt');
      const record = await readInstallRecord(userRecordPath(userEnv));
      expect(record.bundles['local-foo'].tools['copilot-cli'].files.map((file) => file.path)).toContain('.copilot/prompts/hello.prompt.md');
    });
  });

  describe('replay of the repository install record (format 3.0.0)', () => {
    interface ReplayRecord {
      bundles: Record<string, { tools: Record<string, Record<string, unknown> & { sourceId: string }> }>;
      sources: Record<string, Record<string, unknown>>;
    }
    interface ReplayData {
      level: string;
      records: string[];
      replayed: { bundleId: string; tool: string }[];
      skipped: { bundleId: string; tool: string; reason: string }[];
      needsReinstall: { bundleId: string; version: string }[];
    }
    const recordPath = (): string => recordPathIn(workspace);
    const vscodePrompt = (): string => path.join(workspace, '.github', 'prompts', 'hello.prompt.md');
    const readReplayRecord = (): Promise<ReplayRecord> => readRecord<ReplayRecord>(workspace);
    const exists = (file: string): Promise<boolean> => readFile(file).then(() => true, () => false);
    const runWithRemove = makeRun(() => workspace, [...COMMAND_CLASSES, TargetRemoveCommand]);
    const runAll = makeRun(() => workspace, [...COMMAND_CLASSES, UpdateCommand, UninstallCommand]);

    beforeEach(async () => {
      // Real paths, so the record root and the local source agree (macOS /var → /private/var).
      workspace = realpathSync.native(workspace);
      bundleDir = path.join(workspace, 'bundle');
      await initGitRoot(workspace);
      await addRepositoryTargets(run, workspace, [['repo-vscode', 'vscode'], ['repo-kiro', 'kiro']], { bundleDir });
      // A migrated entry the replay cannot restore.
      const record = await readReplayRecord();
      record.bundles['legacy-bar'] = {
        tools: {
          unknown: {
            ...record.bundles['local-foo'].tools.vscode,
            version: '0.5.0',
            needsReinstall: true,
            files: []
          }
        }
      };
      await writeRecord(workspace, record);
      await rm(path.join(workspace, '.github'), { recursive: true, force: true });
      await rm(path.join(workspace, '.kiro'), { recursive: true, force: true });
    });

    it.each([
      ['install --lockfile <record>', ['install', '--lockfile', 'ai-primitives-hub.lock.json', '-o', 'json']],
      ['bare install finding the record', ['install', '-o', 'json']]
    ])('%s replays vscode and kiro, re-records them in the same file and lists unknown as needs reinstall', async (_name, argv) => {
      const result = await run(argv);

      expect(result.exitCode, result.stdout).toBe(0);
      const { data } = parseJson<ReplayData>(result.stdout);
      expect(data).toMatchObject({ level: 'repository', records: [recordPath()], skipped: [], needsReinstall: [{ bundleId: 'legacy-bar', version: '0.5.0' }] });
      expect(data.replayed.map((r) => r.tool)).toEqual(['kiro', 'vscode']);
      expect(await exists(vscodePrompt())).toBe(true);
      const kiroFiles = (await readReplayRecord()).bundles['local-foo'].tools.kiro.files as { path: string }[];
      expect(kiroFiles.length).toBeGreaterThan(0);
      for (const file of kiroFiles) {
        expect(await exists(path.join(workspace, file.path)), file.path).toBe(true);
      }
      expect(Object.keys((await readReplayRecord()).bundles['local-foo'].tools).toSorted()).toEqual(['kiro', 'vscode']);
      expect(await exists(path.join(workspace, 'ai-primitives-hub.local.lock.json'))).toBe(false);
    });

    it('points an entry that fails on an edited file to --force, and --force replaces the file (#756)', async () => {
      await mkdir(path.dirname(vscodePrompt()), { recursive: true });
      await writeFile(vscodePrompt(), '# Locally changed prompt\n');

      const refused = await run(['install', '--lockfile', recordPath(), '-o', 'json']);

      expect(refused.exitCode, refused.stdout).toBe(1);
      expect(parseJson<{ failures: unknown[] }>(refused.stdout).data.failures).toEqual([{
        bundleId: 'local-foo',
        tool: 'vscode',
        reason: expect.stringContaining('was modified after bundle local-foo installed it'),
        hint: expect.stringContaining('Re-run with `--force`')
      }]);
      expect(await readFile(vscodePrompt(), 'utf8')).toBe('# Locally changed prompt\n');

      const forced = await run(['install', '--lockfile', recordPath(), '--force', '-o', 'json']);

      expect(forced.exitCode, forced.stdout).toBe(0);
      expect(parseJson<unknown>(forced.stdout).warnings).toContain(`overwrote ${vscodePrompt()} (modified after local-foo installed it)`);
      expect(parseJson<{ overwritten?: unknown[] }>(forced.stdout).data.overwritten)
        .toEqual([{ path: vscodePrompt(), reason: 'modified-managed-file', previousOwner: 'local-foo' }]);
      expect(await readFile(vscodePrompt(), 'utf8')).toContain('Hello Prompt');
    });

    it('skips an entry with no mapped target and one whose local source is outside the repository; nothing processed, exit 1', async () => {
      expect((await runWithRemove(['target', 'remove', 'repo-kiro', '-o', 'json'])).exitCode).toBe(0);
      const record = await readReplayRecord();
      record.sources.outside = { type: 'local', url: path.dirname(workspace) };
      record.bundles['local-foo'].tools.vscode.sourceId = 'outside';
      await writeRecord(workspace, record);

      const result = await run(['install', '--lockfile', recordPath(), '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(1);
      const { status, data } = parseJson<ReplayData>(result.stdout);
      expect(status).toBe('warning');
      expect(data.replayed).toEqual([]);
      expect(data.skipped).toEqual([
        { bundleId: 'local-foo', tool: 'kiro', reason: expect.stringContaining('target add') },
        { bundleId: 'local-foo', tool: 'vscode', reason: 'local source outside the repository' }
      ]);
      expect(await exists(vscodePrompt())).toBe(false);
    });

    it.each([
      ['install --lockfile <record>', ['install', '--lockfile', 'ai-primitives-hub.lock.json', '-o', 'json']],
      ['bare install', ['install', '-o', 'json']],
      ['update', ['update', '--no-hub-sync', '-o', 'json']],
      ['uninstall --lockfile <record>', ['uninstall', '--lockfile', 'ai-primitives-hub.lock.json', '--target', 'repo-vscode', '-o', 'json']]
    ])('%s of a malformed record exits 1 with RECORD.MALFORMED and changes nothing', async (_name, argv) => {
      await mkdir(path.dirname(vscodePrompt()), { recursive: true });
      await writeFile(vscodePrompt(), '# Kept\n');
      const text = '{ "version": "3.0.0", ';
      await writeFile(recordPath(), text);

      const result = await runAll(argv);

      expect(result.exitCode).toBe(1);
      expect(parseJson<null>(result.stdout).errors?.[0]).toMatchObject({ code: 'RECORD.MALFORMED' });
      expect(await readFile(vscodePrompt(), 'utf8')).toBe('# Kept\n');
      expect(await readFile(recordPath(), 'utf8')).toBe(text);
    });

    it('--allow-target refuses a replay to a mapped target it does not list, before writing anything', async () => {
      const result = await run(['install', '--lockfile', recordPath(), '--allow-target', 'repo-vscode', '-o', 'json']);

      expect(result.exitCode).toBe(1);
      expect(parseJson<null>(result.stdout).errors?.[0]).toMatchObject({ code: 'USAGE.MISSING_FLAG' });
      expect(await exists(vscodePrompt())).toBe(false);
    });

    it('records the type of the configured source that replaces the recorded one', async () => {
      const record = await readReplayRecord();
      const { sourceId } = record.bundles['local-foo'].tools.vscode;
      record.sources[sourceId] = { type: 'github', url: 'https://github.com/acme/foo' };
      for (const entry of Object.values(record.bundles['local-foo'].tools)) {
        entry.sourceType = 'github';
      }
      delete record.bundles['legacy-bar'];
      await writeRecord(workspace, record);
      expect((await makeRun(() => workspace, [...COMMAND_CLASSES, SourceAddCommand])(
        ['source', 'add', '--type', 'local', '--url', bundleDir, '--id', sourceId, '-o', 'json']
      )).exitCode).toBe(0);

      const result = await run(['install', '--lockfile', recordPath(), '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      const replayed = await readReplayRecord();
      expect(replayed.bundles['local-foo'].tools.vscode.sourceType).toBe('local');
      expect(replayed.sources[sourceId]).toMatchObject({ type: 'local' });
    });

    describe('in a git worktree, with the bundle recorded local-only', () => {
      let commonDir: string;

      beforeEach(async () => {
        // No other entry lists the bundle's .github files, so uninstall removes them.
        const record = await readReplayRecord();
        delete record.bundles['legacy-bar'];
        await writeRecord(workspace, record);
        commonDir = await makeGitWorktree(workspace);
        const installed = await run(['install', 'local-foo', '--from', bundleDir, '--target', 'repo-vscode', '--commit-mode', 'local-only', '-o', 'json']);
        expect(installed.exitCode, installed.stdout).toBe(0);
      });

      it('replay lists the files it writes in the record\'s info/exclude', async () => {
        await writeFile(path.join(commonDir, 'info', 'exclude'), '');
        await rm(path.join(workspace, '.github'), { recursive: true, force: true });

        const result = await run(['install', '--lockfile', 'ai-primitives-hub.local.lock.json', '--commit-mode', 'local-only', '-o', 'json']);

        expect(result.exitCode, result.stdout).toBe(0);
        expect(parseJson<ReplayData>(result.stdout).data.replayed.map((r) => r.tool)).toEqual(['vscode']);
        expect(await readExcludeLines(commonDir)).toContain('.github/prompts/hello.prompt.md');
      });

      it('uninstall --lockfile drops the removed files from the record\'s info/exclude', async () => {
        expect(await readExcludeLines(commonDir)).toContain('.github/prompts/hello.prompt.md');

        const result = await runAll(['uninstall', '--lockfile', 'ai-primitives-hub.local.lock.json', '--target', 'repo-vscode', '-o', 'json']);

        expect(result.exitCode, result.stdout).toBe(0);
        expect((JSON.parse(result.stdout) as { warnings?: string[] }).warnings ?? []).toEqual([]);
        expect(await exists(vscodePrompt())).toBe(false);
        expect(await readExcludeLines(commonDir)).not.toContain('.github/prompts/hello.prompt.md');
      });
    });

    it('bare install migrates the old prompt-registry file first: its bundles are listed as needs reinstall and the old file is gone', async () => {
      const oldPath = path.join(workspace, 'prompt-registry.lock.json');
      await writeOldLockfile(oldPath, { 'local-foo': { version: '0.9.0' }, 'old-only': { version: '0.1.0' } },
        { 'old-src': { type: 'local', url: path.join(workspace, 'old-bundle') } });

      const result = await run(['install', '--target', 'repo-vscode', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      const { data } = parseJson<ReplayData & { oldFile?: object; migration: { mergedFrom: string[]; droppedEntries: { bundleId: string }[] } }>(result.stdout);
      expect(data.replayed.map((r) => `${r.bundleId}:${r.tool}`)).toEqual(['local-foo:vscode']);
      expect(data.needsReinstall).toEqual([{ bundleId: 'legacy-bar', version: '0.5.0' }, { bundleId: 'old-only', version: '0.1.0' }]);
      expect(data.oldFile).toBeUndefined();
      expect(data.migration).toMatchObject({ mergedFrom: [oldPath], droppedEntries: [{ bundleId: 'local-foo', version: '0.9.0' }] });
      expect(Object.keys((await readReplayRecord()).bundles).toSorted()).toEqual(['legacy-bar', 'local-foo', 'old-only']);
      expect(await exists(oldPath)).toBe(false);
    });

    it('bare install in a repository with only prompt-registry.lock.json migrates it, then lists its bundles as needs reinstall', async () => {
      await rm(recordPath());
      const oldPath = path.join(workspace, 'prompt-registry.lock.json');
      await writeOldLockfile(oldPath, { 'old-only': { version: '0.1.0' } }, { 'old-src': { type: 'local', url: path.join(workspace, 'old-bundle') } });

      const result = await run(['install', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      const { data } = parseJson<ReplayData & { oldFile?: object; migration: { renamed: { from: string; to: string }[] } }>(result.stdout);
      expect(data).toMatchObject({ level: 'repository', replayed: [], needsReinstall: [{ bundleId: 'old-only', version: '0.1.0' }] });
      expect(data.oldFile).toBeUndefined();
      expect(data.migration.renamed).toEqual([{ from: oldPath, to: recordPath() }]);
      expect(Object.keys((await readReplayRecord()).bundles['old-only'].tools)).toEqual(['unknown']);
      expect(await exists(oldPath)).toBe(false);
    });

    it('bare install with only an empty prompt-registry.lock.json stays at the repository level', async () => {
      await rm(recordPath());
      const oldPath = path.join(workspace, 'prompt-registry.lock.json');
      await writeOldLockfile(oldPath, {}, {});

      const result = await run(['install', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(parseJson<ReplayData>(result.stdout).data).toMatchObject({ level: 'repository', replayed: [] });
      expect(await exists(oldPath)).toBe(false);
    });

    it('bare install --dry-run with only prompt-registry.lock.json is refused and writes nothing', async () => {
      await rm(recordPath());
      const oldPath = path.join(workspace, 'prompt-registry.lock.json');
      const oldBytes = await writeOldLockfile(oldPath, { 'old-only': { version: '0.1.0' } }, { 'old-src': { type: 'local', url: path.join(workspace, 'old-bundle') } });

      const result = await run(['install', '--dry-run', '-o', 'json']);

      expect(result.exitCode, result.stdout).not.toBe(0);
      expect(result.stdout).toContain('USAGE.INVALID_FLAG');
      expect(await readFile(oldPath, 'utf8')).toBe(oldBytes);
      expect(await exists(recordPath())).toBe(false);
    });
  });
});
