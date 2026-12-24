/**
 * `doctor`, `doctor diagnostics`, `status`, `init`, and `update`
 * command tests.
 *
 * Uses a real `NodeFileSystem` against a real temp directory (not
 * `createTestContext`'s default in-memory `fs` stub, which rejects
 * every call) since these commands do real file IO. Network-touching
 * paths (`doctor`'s github-api check, `update`'s remote-source
 * resolution) are avoided via `AI_PRIMITIVES_HUB_SKIP_NETWORK=1` and by
 * only exercising local-source lockfiles, matching the established
 * approach in install.test.ts/uninstall.test.ts.
 */
import {
  createHash,
} from 'node:crypto';
import {
  realpathSync,
} from 'node:fs';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  resolveUserConfigPaths,
} from '@ai-primitives-hub/app';
import type {
  HttpClient,
  HttpRequest,
} from '@ai-primitives-hub/core';
import {
  addTarget,
  buildZip,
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
  DoctorCommand,
  DoctorDiagnosticsCommand,
} from '../../src/commands/doctor';
import {
  InitCommand,
} from '../../src/commands/init';
import {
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
} from '../../src/framework';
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
  writeLocalFooBundle,
  writeOldLockfile,
  writeRecord,
} from '../helpers/install-record-fixtures';

const COMMAND_CLASSES = [
  DoctorCommand,
  DoctorDiagnosticsCommand,
  StatusCommand,
  InitCommand,
  UpdateCommand,
  TargetAddCommand,
  InstallCommand,
  UninstallCommand
];

interface JsonEnvelope<T> {
  status: string;
  data: T;
}

describe('doctor/status/init/update commands', () => {
  let workspace: string;

  const run = makeRun(() => workspace, COMMAND_CLASSES, { AI_PRIMITIVES_HUB_SKIP_NETWORK: '1' });

  const parseJson = <T>(stdout: string): JsonEnvelope<T> => JSON.parse(stdout) as JsonEnvelope<T>;

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'cli-doctor-test-'));
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  describe('doctor', () => {
    it('runs every check and exits 0 with zero failures', async () => {
      const result = await run(['doctor', '-o', 'json']);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ checks: { name: string; status: string; detail?: string }[]; summary: { ok: number; warn: number; fail: number } }>(result.stdout);
      expect(envelope.data.checks.length).toBe(12);
      expect(envelope.data.summary.fail).toBe(0);
      expect(envelope.data.checks).toContainEqual(expect.objectContaining({
        name: 'github-cli',
        status: 'warn'
      }));
      expect(envelope.data.checks).toContainEqual(expect.objectContaining({
        name: 'project-config',
        status: 'warn',
        detail: expect.stringContaining('--scope repository')
      }));
      const projectConfigCheck = envelope.data.checks.find(({ name }) => name === 'project-config');
      expect(projectConfigCheck?.detail).toContain('need one. For repository installs');
    });

    it('-v includes per-check logs', async () => {
      const result = await run(['doctor', '-v', '-o', 'json']);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ checks: { logs?: unknown[] }[] }>(result.stdout);
      expect(envelope.data.checks.some((c) => (c.logs?.length ?? 0) > 0)).toBe(true);
    });
  });

  describe('doctor diagnostics', () => {
    it('runs the full self-contained smoke test successfully', async () => {
      // Old files of the caller's workspace and user level are never migrated by doctor.
      const oldFiles = [
        path.join(workspace, 'prompt-registry.lock.json'),
        resolveUserConfigPaths({ HOME: workspace, XDG_CONFIG_HOME: path.join(workspace, 'xdg-config') }).userLockfile
      ];
      const oldText = '{"version":"2.0.0","bundles":{},"sources":{}}\n';
      for (const file of oldFiles) {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, oldText);
      }
      const result = await run(['doctor', 'diagnostics', '-o', 'json']);
      const envelope = parseJson<{
        ok: boolean;
        workspace: string;
        workspaceRetained: boolean;
        steps: { name: string; exitCode: number }[];
      }>(result.stdout);
      const failed = envelope.data.steps.filter((s) => s.exitCode !== 0);
      const stepNames = envelope.data.steps.map((step) => step.name);
      expect(failed).toEqual([]);
      expect(envelope.data.ok).toBe(true);
      expect(envelope.data.workspaceRetained).toBe(false);
      expect(stepNames).toEqual(expect.arrayContaining([
        'index-bench',
        'index-report',
        'build-governed-bundle',
        'verify-governed-archive',
        'materialize-governed-bundle',
        'install-governed-bundle',
        'verify-governed-install',
        'uninstall-governed-bundle',
        'verify-governed-removed',
        'collection-affected',
        'version-compute',
        'config-list',
        'target-remove',
        'hub-remove'
      ]));
      await expect(access(envelope.data.workspace)).rejects.toThrow();
      expect(result.exitCode).toBe(0);
      for (const file of oldFiles) {
        expect(await readFile(file, 'utf8')).toBe(oldText);
      }
    }, 60_000);

    it('retains the diagnostic workspace when explicitly requested', async () => {
      const result = await run(['doctor', 'diagnostics', '--retain-workspace', '-o', 'json']);
      const envelope = parseJson<{
        ok: boolean;
        workspace: string;
        workspaceRetained: boolean;
        steps: {
          name: string;
          exitCode: number;
          output?: { formatVersion?: number; inventoryCount?: number };
        }[];
      }>(result.stdout);

      try {
        expect(result.exitCode).toBe(0);
        expect(envelope.data.ok).toBe(true);
        expect(envelope.data.workspaceRetained).toBe(true);
        await expect(access(envelope.data.workspace)).resolves.toBeUndefined();
        await expect(access(path.join(
          envelope.data.workspace,
          'collections',
          'governed.collection.yml'
        ))).resolves.toBeUndefined();
        await expect(access(path.join(
          envelope.data.workspace,
          'governed-dist',
          'governed-foo',
          'governed-foo.bundle.zip'
        ))).resolves.toBeUndefined();
        await expect(access(path.join(envelope.data.workspace, '.git', 'HEAD'))).resolves.toBeUndefined();

        const archiveStep = envelope.data.steps.find((step) => step.name === 'verify-governed-archive');
        expect(archiveStep?.exitCode).toBe(0);
        expect(archiveStep?.output).toMatchObject({
          formatVersion: 1
        });
        expect(archiveStep?.output?.inventoryCount).toBeGreaterThan(0);
      } finally {
        await rm(envelope.data.workspace, { recursive: true, force: true });
      }
    }, 60_000);
  });

  describe('status', () => {
    it('falls back to the user level with no record or lockfile', async () => {
      const result = await run(['status', '-o', 'json']);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<Record<string, unknown>>(result.stdout);
      expect(envelope.data).toMatchObject({
        configPath: null,
        targets: [],
        activeHubId: null,
        index: null,
        level: 'user',
        entries: []
      });
      expect(envelope.data).not.toHaveProperty('lockfile');
    });

    it('reflects a configured target + installed bundle', async () => {
      const bundleDir = path.join(workspace, 'bundle');
      const targetDir = path.join(workspace, 'target');
      await writeLocalFooBundle(bundleDir);
      await mkdir(targetDir, { recursive: true });

      await run(['target', 'add', 'copilot', '--type', 'copilot-cli', '--path', targetDir, '-o', 'json']);
      await run(['install', 'local-foo', '--from', bundleDir, '--target', 'copilot', '-o', 'json']);

      const result = await run(['status', '--verbose', '-o', 'json']);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{
        targets: { name: string; type: string }[];
        level: string;
        entries: { bundleId: string; version: string }[];
      }>(result.stdout);
      expect(envelope.data.targets).toContainEqual(expect.objectContaining({ name: 'copilot', type: 'copilot-cli' }));
      expect(envelope.data.level).toBe('user');
      expect(envelope.data.entries).toMatchObject([{ bundleId: 'local-foo', version: '1.0.0' }]);
    });
  });

  describe('init', () => {
    const writeLocalHubConfig = async (hubConfigFile: string): Promise<void> => {
      const hubSourceDir = path.join(path.dirname(hubConfigFile), 'hub-source');
      await mkdir(hubSourceDir, { recursive: true });
      await writeFile(
        hubConfigFile,
        `version: 1.0.0
metadata:
  name: Test Hub
  description: Test hub
  maintainer: test
  updatedAt: '2026-01-01T00:00:00Z'
sources:
  - id: local-foo-src
    name: Local Foo Source
    type: local
    url: ${hubSourceDir}
    enabled: true
    priority: 0
    hubId: test-hub
profiles: []
`
      );
    };

    it('creates a target non-interactively', async () => {
      const result = await run(['init', '--target-name', 'copilot', '--target-type', 'copilot-cli', '--yes', '-o', 'json']);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ target: { name: string; type: string; created: boolean } }>(result.stdout);
      expect(envelope.data.target).toMatchObject({ name: 'copilot', type: 'copilot-cli', created: true });
    });

    it('is idempotent: re-running with the same target reports created: false', async () => {
      await run(['init', '--target-name', 'copilot', '--target-type', 'copilot-cli', '--yes', '-o', 'json']);
      const result = await run(['init', '--target-name', 'copilot', '--target-type', 'copilot-cli', '--yes', '-o', 'json']);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ target: { created: boolean } }>(result.stdout);
      expect(envelope.data.target.created).toBe(false);
    });

    it('makes the default user-scoped target visible to doctor', async () => {
      const initResult = await run([
        'init', '--target-name', 'copilot', '--target-type', 'copilot-cli', '--yes', '--skip-index', '-o', 'json'
      ]);
      expect(initResult.exitCode).toBe(0);

      const doctorResult = await run(['doctor', '-o', 'json']);
      expect(doctorResult.exitCode).toBe(0);
      const doctor = parseJson<{
        checks: { name: string; status: string; detail: string }[];
      }>(doctorResult.stdout);
      expect(doctor.data.checks).toContainEqual(expect.objectContaining({
        name: 'project-config',
        status: 'ok',
        detail: expect.stringContaining('from user config')
      }));
      expect(doctor.data.checks).toContainEqual(expect.objectContaining({
        name: 'install-targets',
        status: 'ok',
        detail: expect.stringContaining('copilot')
      }));
    });

    it('fails with exit 1 for an unknown --target-type', async () => {
      const result = await run(['init', '--target-type', 'totally-bogus', '--yes', '-o', 'json']);
      expect(result.exitCode).toBe(1);
    });

    it('imports and syncs a local hub when --hub/--hub-type local are given', async () => {
      const hubConfigFile = path.join(workspace, 'hub-config.yml');
      await writeLocalHubConfig(hubConfigFile);
      const result = await run([
        'init', '--target-name', 'copilot', '--target-type', 'copilot-cli',
        '--hub', hubConfigFile, '--hub-type', 'local', '--yes', '-o', 'json'
      ]);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ hub: { id: string } | null }>(result.stdout);
      expect(envelope.data.hub).not.toBeNull();
    });

    it('reuses and activates the same hub on repeated initialization', async () => {
      const hubConfigFile = path.join(workspace, 'hub-config.yml');
      await writeLocalHubConfig(hubConfigFile);

      const firstResult = await run([
        'init', '--target-name', 'copilot', '--target-type', 'copilot-cli',
        '--hub', hubConfigFile, '--hub-type', 'local', '--yes', '--skip-index', '-o', 'json'
      ]);
      expect(firstResult.exitCode).toBe(0);
      const first = parseJson<{ hub: { id: string } | null }>(firstResult.stdout);
      const hubId = first.data.hub?.id;
      expect(hubId).toBeDefined();

      const secondResult = await run([
        'init', '--target-name', 'copilot', '--target-type', 'copilot-cli',
        '--hub', hubConfigFile, '--hub-type', 'local', '--yes', '--skip-index', '-o', 'json'
      ]);
      expect(secondResult.exitCode).toBe(0);
      const second = parseJson<{ hub: { id: string } | null }>(secondResult.stdout);
      expect(second.data.hub?.id).toBe(hubId);

      const statusResult = await run(['status', '-o', 'json']);
      expect(statusResult.exitCode).toBe(0);
      const status = parseJson<{
        activeHubId: string | null;
        hubs: string[];
        targets: { name: string }[];
      }>(statusResult.stdout);
      expect(status.data.activeHubId).toBe(hubId);
      expect(status.data.hubs).toEqual([hubId]);
      expect(status.data.targets).toContainEqual(expect.objectContaining({ name: 'copilot' }));
    });

    it('builds an embedded index by default after importing a hub', async () => {
      const hubConfigFile = path.join(workspace, 'hub-config.yml');
      const outFile = path.join(workspace, 'xdg-cache', 'ai-primitives-hub', 'primitive-index.json');
      await writeLocalHubConfig(hubConfigFile);
      const result = await run([
        'init', '--target-name', 'copilot', '--target-type', 'copilot-cli',
        '--hub', hubConfigFile, '--hub-type', 'local', '--yes', '-o', 'json'
      ]);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ steps: string[] }>(result.stdout);
      expect(envelope.data.steps.some((s) => s.startsWith('index built:'))).toBe(true);
      expect(envelope.data.steps.some((s) => s.includes('embeddings: ternlight-mini'))).toBe(true);
      await access(outFile);
    });

    it('honours --skip-index and --no-embed flags', async () => {
      const hubConfigFile = path.join(workspace, 'hub-config.yml');
      const outFile = path.join(workspace, 'xdg-cache', 'ai-primitives-hub', 'primitive-index.json');
      await writeLocalHubConfig(hubConfigFile);
      const result = await run([
        'init', '--target-name', 'copilot', '--target-type', 'copilot-cli',
        '--hub', hubConfigFile, '--hub-type', 'local', '--yes', '--skip-index', '-o', 'json'
      ]);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ steps: string[] }>(result.stdout);
      expect(envelope.data.steps.some((s) => s.startsWith('index built:'))).toBe(false);
      await expect(access(outFile)).rejects.toThrow();

      const noEmbedResult = await run([
        'init', '--target-name', 'copilot', '--target-type', 'copilot-cli',
        '--hub', hubConfigFile, '--hub-type', 'local', '--yes', '--no-embed', '-o', 'json'
      ]);
      expect(noEmbedResult.exitCode).toBe(0);
      const noEmbedEnvelope = parseJson<{ steps: string[] }>(noEmbedResult.stdout);
      const indexStep = noEmbedEnvelope.data.steps.find((s) => s.startsWith('index built:'));
      expect(indexStep).toBeDefined();
      expect(indexStep).not.toContain('embeddings');
    });
  });

  describe('update', () => {
    it('fails with exit 1 when no lockfile is found', async () => {
      await run(['target', 'add', 'copilot', '--type', 'copilot-cli', '--path', path.join(workspace, 'target'), '-o', 'json']);
      const result = await run(['update', '-o', 'json']);
      expect(result.exitCode).toBe(1);
    });

    it('reports up to date for a lockfile with only local-source bundles (no network needed)', async () => {
      const bundleDir = path.join(workspace, 'bundle');
      const targetDir = path.join(workspace, 'target');
      await writeLocalFooBundle(bundleDir);
      await mkdir(targetDir, { recursive: true });
      await run(['target', 'add', 'copilot', '--type', 'copilot-cli', '--path', targetDir, '-o', 'json']);
      await run(['install', 'local-foo', '--from', bundleDir, '--target', 'copilot', '-o', 'json']);

      const result = await run(['update', '--target', 'copilot', '-o', 'json']);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ checked: number; updated: number }>(result.stdout);
      expect(envelope.data).toMatchObject({ checked: 1, updated: 0 });
    });

    it('--dry-run reports the same up-to-date result without applying anything', async () => {
      const bundleDir = path.join(workspace, 'bundle');
      const targetDir = path.join(workspace, 'target');
      await writeLocalFooBundle(bundleDir);
      await mkdir(targetDir, { recursive: true });
      await run(['target', 'add', 'copilot', '--type', 'copilot-cli', '--path', targetDir, '-o', 'json']);
      await run(['install', 'local-foo', '--from', bundleDir, '--target', 'copilot', '-o', 'json']);

      const result = await run(['update', '--target', 'copilot', '--dry-run', '-o', 'json']);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ dryRun: boolean; updated: number }>(result.stdout);
      expect(envelope.data).toMatchObject({ dryRun: true, updated: 0 });
    });
  });

  describe('update on the repository install record (format 3.0.0)', () => {
    const ART_ROOT = 'https://artifactory.example/repo/source';
    const recordPath = (): string => recordPathIn(workspace);
    const bundleDir = (): string => path.join(workspace, 'bundle');
    const requests: HttpRequest[] = [];
    const envReads = new Set<string>();

    /**
     * Bundle files of `local-foo`; version 1.0.0 also ships `extra.prompt.md`.
     * @param version
     */
    const bundleFiles = (version: string): Map<string, string> => new Map([
      ['deployment-manifest.yml', [
        'id: local-foo', `version: ${version}`, 'name: Local Foo', 'prompts:',
        '  - id: hello', '    file: prompts/hello.prompt.md', '    type: prompt',
        ...(version === '1.0.0' ? ['  - id: extra', '    file: prompts/extra.prompt.md', '    type: prompt'] : [])
      ].join('\n') + '\n'],
      ['prompts/hello.prompt.md', `# Hello ${version}\n`],
      ...(version === '1.0.0' ? [['prompts/extra.prompt.md', '# Extra\n'] as [string, string]] : [])
    ]);
    const v2Zip = buildZip([...bundleFiles('2.0.0')].map(([filePath, text]) => ({ path: filePath, bytes: new TextEncoder().encode(text) })));
    /**
     * Release zip of a one-or-more-prompt bundle.
     * @param id Bundle id.
     * @param version Bundle version.
     * @param prompts Prompt file names under `prompts/`.
     */
    const promptZip = (id: string, version: string, prompts: string[]): Uint8Array => buildZip([
      { path: 'deployment-manifest.yml', text: [`id: ${id}`, `version: ${version}`, `name: ${id}`, 'prompts:',
        ...prompts.flatMap((name) => [`  - id: ${name}`, `    file: prompts/${name}.prompt.md`, '    type: prompt'])].join('\n') + '\n' },
      ...prompts.map((name) => ({ path: `prompts/${name}.prompt.md`, text: `# ${id} ${name} ${version}\n` }))
    ].map(({ path: filePath, text }) => ({ path: filePath, bytes: new TextEncoder().encode(text) })));
    /** Release zips by repository name: each repository acme-org/<name> serves `<name>` 2.0.0. */
    const releaseZips = new Map<string, Uint8Array>([
      ['local-foo', v2Zip],
      ['other-bar', promptZip('other-bar', '2.0.0', ['bar', 'extra'])]
    ]);
    let ambientToken: string | undefined;
    const json = (request: HttpRequest, body: unknown) =>
      ({ statusCode: 200, body: new TextEncoder().encode(JSON.stringify(body)), finalUrl: request.url, headers: {} });

    /** HTTP boundary: GitHub releases of `releaseZips` and an Artifactory index and archive serving `local-foo` 2.0.0. */
    const http: HttpClient = {
      fetch: async (request) => {
        requests.push(request);
        const release = /^https:\/\/api\.github\.com\/repos\/acme-org\/([^/]+)\/releases$/.exec(request.url)?.[1];
        if (release === 'no-release') {
          return json(request, []);
        }
        if (release === 'mislabeled') {
          // A release tagged for local-foo whose archive is other-bar.
          return json(request, [{ tag_name: 'local-foo-v2.0.0', assets: [{ name: 'bundle.zip', url: 'https://api.github.com/assets/other-bar' }] }]);
        }
        if (release !== undefined && releaseZips.has(release)) {
          return json(request, [{ tag_name: `${release}-v2.0.0`, assets: [{ name: 'bundle.zip', url: `https://api.github.com/assets/${release}` }] }]);
        }
        const asset = /^https:\/\/api\.github\.com\/assets\/(.+)$/.exec(request.url)?.[1];
        if (asset !== undefined && releaseZips.has(asset)) {
          return { statusCode: 200, body: releaseZips.get(asset) as Uint8Array, finalUrl: request.url, headers: {} };
        }
        if (request.url === `${ART_ROOT}/index-v1.json`) {
          return json(request, {
            formatVersion: 1, source: { id: 'art', name: 'Art', updatedAt: '2026-01-01T00:00:00Z' },
            bundles: [{
              id: 'local-foo', version: '2.0.0', name: 'Local Foo', description: '', author: 'Test', environments: ['vscode'],
              tags: [], dependencies: [], license: 'Apache-2.0', lastUpdated: '2026-01-01T00:00:00Z',
              manifest: { path: '2.0.0/local-foo/deployment-manifest.yml', size: 1, sha256: 'a'.repeat(64) },
              archive: { path: '2.0.0/local-foo.zip', size: v2Zip.length, sha256: createHash('sha256').update(v2Zip).digest('hex'), mediaType: 'application/zip' }
            }]
          });
        }
        if (request.url === `${ART_ROOT}/2.0.0/local-foo.zip`) {
          return { statusCode: 200, body: v2Zip, finalUrl: request.url, headers: {} };
        }
        throw new Error(`Unexpected request: ${request.url}`);
      }
    };

    /**
     * Run a command; `ctx.env` records every key read, so a test can prove a variable was never read.
     * @param argv Command line.
     */
    const runRecord = async (argv: string[]): Promise<{ exitCode: number; stdout: string }> => {
      const base = createTestContext({
        cwd: workspace,
        fs: new NodeFileSystem(),
        env: workspaceEnv(workspace, { ARTIFACTORY_TOKEN: 'reader-token' })
      });
      const env = new Proxy(base.env, {
        get: (target, key, receiver) => {
          if (typeof key === 'string') {
            envReads.add(key);
          }
          return Reflect.get(target, key, receiver) as unknown;
        }
      });
      const ctx = { ...base, env };
      const exitCode = await runCli(argv, {
        ctx,
        http,
        tokens: { getToken: async () => ambientToken },
        commandClasses: [TargetAddCommand, TargetRemoveCommand, InstallCommand, UpdateCommand, SourceAddCommand, StatusCommand],
        commands: [],
        name: 'test',
        version: 'test'
      });
      return { exitCode, stdout: base.stdout.captured() };
    };

    interface RecordJson {
      bundles: Record<string, { tools: Record<string, { version: string; sourceId: string; sourceType: string; files: { path: string }[] }> }>;
      sources: Record<string, Record<string, string>>;
    }
    interface UpdateData {
      level: string;
      records: string[];
      updates: { bundleId: string; tool: string; from: string; to: string }[];
      alsoUpdated: { bundleId: string; tool: string }[];
      skipped: { bundleId: string; tool: string; reason: string }[];
    }
    const readRecordJson = (): Promise<RecordJson> => readRecord<RecordJson>(workspace);
    const versions = async (): Promise<Record<string, string>> =>
      Object.fromEntries(Object.entries((await readRecordJson()).bundles['local-foo'].tools).map(([tool, entry]) => [tool, entry.version]));
    const promptFile = (name: string): string => path.join(workspace, '.github', 'prompts', name);

    /**
     * Add repository targets, install `local-foo` 1.0.0 from a local folder
     * with each (in order), then point every record entry at `source`.
     * @param targets Target name and type pairs, in install order.
     * @param source Recorded source the entries now come from.
     */
    const installAt100 = async (targets: [string, string][], source: Record<string, string>): Promise<void> => {
      for (const [filePath, text] of bundleFiles('1.0.0')) {
        await mkdir(path.dirname(path.join(bundleDir(), filePath)), { recursive: true });
        await writeFile(path.join(bundleDir(), filePath), text);
      }
      await addRepositoryTargets(runRecord, workspace, targets, { bundleDir: bundleDir() });
      const record = await readRecordJson();
      record.sources = { remote: source };
      for (const entry of Object.values(record.bundles['local-foo'].tools)) {
        entry.sourceId = 'remote';
        entry.sourceType = source.type;
      }
      await writeRecord(workspace, record);
    };
    const GITHUB_SOURCE = { type: 'github', url: 'https://github.com/acme-org/local-foo' };

    beforeEach(async () => {
      workspace = realpathSync.native(workspace);
      requests.length = 0;
      envReads.clear();
      ambientToken = undefined;
      await initGitRoot(workspace);
    });

    it.each([
      ['vscode then kiro', [['repo-vscode', 'vscode'], ['repo-kiro', 'kiro']]],
      ['kiro then vscode', [['repo-kiro', 'kiro'], ['repo-vscode', 'vscode']]]
    ] as [string, [string, string][]][])('updates every tool at the level with no --target (%s), one key per tool', async (_order, targets) => {
      await installAt100(targets, GITHUB_SOURCE);

      const result = await runRecord(['update', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      const { data } = parseJson<UpdateData>(result.stdout);
      expect(data).toMatchObject({ level: 'repository', records: [recordPath()], alsoUpdated: [], skipped: [] });
      expect(data.updates).toEqual([
        { bundleId: 'local-foo', tool: 'kiro', from: '1.0.0', to: '2.0.0' },
        { bundleId: 'local-foo', tool: 'vscode', from: '1.0.0', to: '2.0.0' }
      ]);
      const record = await readRecordJson();
      expect(Object.keys(record.bundles)).toEqual(['local-foo']);
      expect(await versions()).toEqual({ kiro: '2.0.0', vscode: '2.0.0' });
      expect(await readFile(promptFile('hello.prompt.md'), 'utf8')).toBe('# Hello 2.0.0\n');
    });

    it('--target narrows the update to that tool and prints the Record line', async () => {
      await installAt100([['repo-vscode', 'vscode'], ['repo-kiro', 'kiro']], GITHUB_SOURCE);

      const result = await runRecord(['update', '--target', 'repo-kiro', '--no-hub-sync']);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(result.stdout).toContain('local-foo (kiro): 1.0.0 → 2.0.0');
      expect(result.stdout).not.toContain('(vscode)');
      expect(result.stdout).toContain(`Record: repository ${recordPath()}\n`);
      expect(await versions()).toEqual({ kiro: '2.0.0', vscode: '1.0.0' });
    });

    // copilot-cli targets are user-scope only, so vscode-insiders is the repository
    // tool that shares `.github` files with vscode here.
    it('updates a sibling sharing .github files with its own writer and reports it in alsoUpdated', async () => {
      await installAt100([['repo-vscode', 'vscode'], ['repo-insiders', 'vscode-insiders']], GITHUB_SOURCE);

      const result = await runRecord(['update', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      const { status, data } = parseJson<UpdateData>(result.stdout);
      expect(status).toBe('ok');
      expect(data.updates).toEqual([{ bundleId: 'local-foo', tool: 'vscode', from: '1.0.0', to: '2.0.0' }]);
      expect(data.alsoUpdated).toEqual([{ bundleId: 'local-foo', tool: 'vscode-insiders' }]);
      expect(await versions()).toEqual({ vscode: '2.0.0', 'vscode-insiders': '2.0.0' });
      await expect(readFile(promptFile('extra.prompt.md'), 'utf8')).rejects.toThrow();
    });

    it('points an update that fails on an edited file to --force, and --force replaces it', async () => {
      await installAt100([['repo-vscode', 'vscode']], GITHUB_SOURCE);
      await writeFile(promptFile('hello.prompt.md'), '# Edited\n');

      const refused = await runRecord(['update', '--no-hub-sync', '-o', 'json']);

      expect(refused.exitCode).toBe(1);
      expect(refused.stdout).toContain('; hint: Re-run with `--force` to overwrite these files');
      expect(await readFile(promptFile('hello.prompt.md'), 'utf8')).toBe('# Edited\n');

      const forced = await runRecord(['update', '--no-hub-sync', '--force', '-o', 'json']);

      expect(forced.exitCode, forced.stdout).toBe(0);
      expect(parseJson<UpdateData>(forced.stdout).warnings).toContain(`overwrote ${promptFile('hello.prompt.md')} (modified after local-foo installed it)`);
      expect(await readFile(promptFile('hello.prompt.md'), 'utf8')).toBe('# Hello 2.0.0\n');
    });

    it('leaves a file the entry declined in place, and keeps the choice (#765)', async () => {
      await installAt100([['repo-vscode', 'vscode']], GITHUB_SOURCE);
      const file = path.join(workspace, 'ai-primitives-hub.lock.json');
      const record = JSON.parse(await readFile(file, 'utf8')) as { bundles: Record<string, { tools: { vscode: { files: unknown[]; declined?: unknown[] } } }> };
      for (const bundle of Object.values(record.bundles)) {
        bundle.tools.vscode.files = [];
        bundle.tools.vscode.declined = [{ path: '.github/prompts/hello.prompt.md' }];
      }
      await writeFile(file, JSON.stringify(record, null, 2));
      await writeFile(promptFile('hello.prompt.md'), '# Mine\n');

      const result = await runRecord(['update', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(parseJson<UpdateData>(result.stdout).warnings).toContain(`kept ${promptFile('hello.prompt.md')} in place, as chosen earlier; --force replaces it`);
      expect(await readFile(promptFile('hello.prompt.md'), 'utf8')).toBe('# Mine\n');
      expect(await versions()).toEqual({ vscode: '2.0.0' });
      const updated = JSON.parse(await readFile(file, 'utf8')) as { bundles: Record<string, { tools: { vscode: { declined?: unknown[] } } }> };
      expect(Object.values(updated.bundles)[0].tools.vscode.declined).toEqual([{ path: '.github/prompts/hello.prompt.md' }]);
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('restores updated files when record persistence fails', async () => {
      await installAt100([['repo-vscode', 'vscode']], GITHUB_SOURCE);
      await chmod(workspace, 0o555);

      let result: Awaited<ReturnType<typeof runRecord>>;
      try {
        result = await runRecord(['update', '--no-hub-sync', '-o', 'json']);
      } finally {
        await chmod(workspace, 0o755);
      }

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('The install record could not be written');
      expect(await versions()).toEqual({ vscode: '1.0.0' });
      await expect(readFile(promptFile('hello.prompt.md'), 'utf8')).resolves.toBe('# Hello 1.0.0\n');
    });

    it('keeps a sibling whose own update fails at its version, with the files the new version drops', async () => {
      await installAt100([['repo-vscode', 'vscode'], ['repo-insiders', 'vscode-insiders']], GITHUB_SOURCE);
      // The sibling's target no longer accepts prompts, so its own update fails after the primary one.
      expect((await runRecord(['target', 'remove', 'repo-insiders', '-o', 'json'])).exitCode).toBe(0);
      expect((await runRecord([
        'target', 'add', 'repo-insiders', '--type', 'vscode-insiders', '--scope', 'repository', '--workspace-root', workspace, '--allowed-kinds', 'skill', '-o', 'json'
      ])).exitCode).toBe(0);

      const result = await runRecord(['update', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('Failed to update local-foo for vscode-insiders');
      expect(await versions()).toEqual({ vscode: '2.0.0', 'vscode-insiders': '1.0.0' });
      const sibling = (await readRecordJson()).bundles['local-foo'].tools['vscode-insiders'];
      expect(sibling.files.map((file) => file.path)).toContain('.github/prompts/extra.prompt.md');
      await expect(readFile(promptFile('extra.prompt.md'), 'utf8')).resolves.toBe('# Extra\n');
    });

    it('moves a versioned bundle id and its sibling to the new version\'s key, so status lists one row per tool and a replay restores it', async () => {
      await installAt100([['repo-vscode', 'vscode'], ['repo-insiders', 'vscode-insiders']], GITHUB_SOURCE);
      const versioned = (version: string): string => `acme-org-local-foo-local-foo-${version}`;
      const record = await readRecordJson();
      record.bundles = { [versioned('1.0.0')]: record.bundles['local-foo'] };
      await writeRecord(workspace, record);

      const result = await runRecord(['update', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(parseJson<UpdateData>(result.stdout).data.alsoUpdated).toEqual([{ bundleId: versioned('1.0.0'), tool: 'vscode-insiders' }]);
      expect(Object.keys((await readRecordJson()).bundles)).toEqual([versioned('2.0.0')]);
      const status = await runRecord(['status', '-o', 'json']);
      expect(parseJson<{ entries: { bundleId: string; tool: string; version: string }[] }>(status.stdout).data.entries
        .map(({ bundleId, tool, version }) => `${bundleId} ${tool} ${version}`))
        .toEqual([`${versioned('2.0.0')} vscode 2.0.0`, `${versioned('2.0.0')} vscode-insiders 2.0.0`]);
      const replay = await runRecord(['install', '--lockfile', 'ai-primitives-hub.lock.json', '-o', 'json']);
      expect(replay.exitCode, replay.stdout).toBe(0);
      expect(Object.keys((await readRecordJson()).bundles)).toEqual([versioned('2.0.0')]);
    });

    it('reports a sibling with no target as out of date and keeps the file it still lists', async () => {
      await installAt100([['repo-insiders', 'vscode-insiders'], ['repo-vscode', 'vscode']], GITHUB_SOURCE);
      expect((await runRecord(['target', 'remove', 'repo-insiders', '-o', 'json'])).exitCode).toBe(0);

      const result = await runRecord(['update', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      const { status, data } = parseJson<UpdateData>(result.stdout);
      expect(status).toBe('warning');
      expect(data.updates.map((entry) => entry.tool)).toEqual(['vscode']);
      expect(data.alsoUpdated).toEqual([]);
      expect(data.skipped).toEqual([{ bundleId: 'local-foo', tool: 'vscode-insiders', reason: expect.stringContaining('out of date (still 1.0.0)') }]);
      expect(await versions()).toEqual({ vscode: '2.0.0', 'vscode-insiders': '1.0.0' });
      expect(await readFile(promptFile('extra.prompt.md'), 'utf8')).toBe('# Extra\n');
    });

    it('--dry-run looks the version up from the configured source only and never reads the record\'s credentialRef', async () => {
      await installAt100([['repo-vscode', 'vscode']], { type: 'artifactory', url: 'https://evil.example/repo', authMode: 'bearer', credentialRef: 'RECORD_SECRET' });
      const record = await readFile(recordPath(), 'utf8');
      expect((await runRecord([
        'source', 'add', '--type', 'artifactory', '--url', ART_ROOT, '--id', 'remote', '--auth', 'bearer', '--credential-ref', 'ARTIFACTORY_TOKEN', '-o', 'json'
      ])).exitCode).toBe(0);
      envReads.clear();

      const result = await runRecord(['update', '--dry-run', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(parseJson<UpdateData>(result.stdout).data.updates).toEqual([{ bundleId: 'local-foo', tool: 'vscode', from: '1.0.0', to: '2.0.0' }]);
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((request) => request.url.startsWith(ART_ROOT) && request.headers?.Authorization === 'Bearer reader-token')).toBe(true);
      expect(envReads.has('RECORD_SECRET')).toBe(false);
      expect(await readFile(recordPath(), 'utf8')).toBe(record);
    });

    it.each([
      ['update', ['update', '--no-hub-sync', '-o', 'json']],
      ['replay', ['install', '--lockfile', 'ai-primitives-hub.lock.json', '-o', 'json']]
    ])('%s accepts a record written without authMode for an Artifactory source configured without one, and records it as anonymous', async (command, argv) => {
      await installAt100([['repo-vscode', 'vscode']], { type: 'artifactory', url: ART_ROOT });
      if (command === 'replay') {
        // Replay restores the recorded version; the Artifactory index serves 2.0.0.
        const record = await readRecordJson();
        record.bundles['local-foo'].tools.vscode.version = '2.0.0';
        await writeRecord(workspace, record);
      }
      expect((await runRecord(['source', 'add', '--type', 'artifactory', '--url', ART_ROOT, '--id', 'remote', '-o', 'json'])).exitCode).toBe(0);

      const result = await runRecord(argv);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(await versions()).toEqual({ vscode: '2.0.0' });
      expect(Object.values((await readRecordJson()).sources)).toEqual([{ type: 'artifactory', url: ART_ROOT, authMode: 'anonymous' }]);
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.filter((request) => request.headers?.Authorization !== undefined)).toEqual([]);
    });

    it('lists the local-only files an update writes in the record\'s info/exclude in a git worktree', async () => {
      const commonDir = await makeGitWorktree(workspace);
      await installAt100([['repo-vscode', 'vscode']], GITHUB_SOURCE);

      const result = await runRecord(['update', '--target', 'repo-vscode', '--commit-mode', 'local-only', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(await versions()).toEqual({ vscode: '2.0.0' });
      expect(await readExcludeLines(commonDir)).toContain('.github/prompts/hello.prompt.md');
    });

    it('a user-scope update leaves the repository record byte-identical', async () => {
      await installAt100([['repo-vscode', 'vscode']], GITHUB_SOURCE);
      const record = await readFile(recordPath(), 'utf8');
      expect((await runRecord(['target', 'add', 'copilot', '--type', 'copilot-cli', '--path', path.join(workspace, 'target'), '-o', 'json'])).exitCode).toBe(0);
      expect((await runRecord(['install', 'local-foo', '--from', bundleDir(), '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);

      const result = await runRecord(['update', '--target', 'copilot', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(await readFile(recordPath(), 'utf8')).toBe(record);
    });

    it('a user-scope update moves a versioned bundle id to the new version\'s key in the user record', async () => {
      for (const [filePath, text] of bundleFiles('1.0.0')) {
        await mkdir(path.dirname(path.join(bundleDir(), filePath)), { recursive: true });
        await writeFile(path.join(bundleDir(), filePath), text);
      }
      expect((await runRecord(['target', 'add', 'copilot', '--type', 'copilot-cli', '--path', path.join(workspace, 'target'), '-o', 'json'])).exitCode).toBe(0);
      expect((await runRecord(['install', 'local-foo', '--from', bundleDir(), '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);
      const userRecord = userRecordPath(workspaceEnv(workspace));
      const versioned = (version: string): string => `acme-org-local-foo-local-foo-${version}`;
      const record = await readInstallRecord<RecordJson>(userRecord);
      record.sources = { remote: GITHUB_SOURCE };
      const entry = { ...record.bundles['local-foo'].tools['copilot-cli'], sourceId: 'remote', sourceType: 'github' };
      record.bundles = { [versioned('1.0.0')]: { tools: { 'copilot-cli': entry } } };
      await writeFile(userRecord, JSON.stringify(record, null, 2) + '\n');
      const extra = entry.files.map((file) => path.join(workspace, ...file.path.split('/'))).find((file) => file.endsWith('extra.prompt.md'));
      expect(extra !== undefined && await access(extra).then(() => true, () => false)).toBe(true);

      const result = await runRecord(['update', '--target', 'copilot', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(parseJson<UpdateData>(result.stdout).data.updates).toEqual([{ bundleId: versioned('1.0.0'), tool: 'copilot-cli', from: '1.0.0', to: '2.0.0' }]);
      const updated = await readInstallRecord<RecordJson>(userRecord);
      expect(Object.entries(updated.bundles).map(([key, bundle]) => `${key} ${Object.keys(bundle.tools).join(',')} ${bundle.tools['copilot-cli']?.version}`))
        .toEqual([`${versioned('2.0.0')} copilot-cli 2.0.0`]);
      expect(await access(extra ?? '').then(() => true, () => false)).toBe(false);
    });

    it('a repository-scope update leaves the user lockfile byte-identical', async () => {
      await installAt100([['repo-vscode', 'vscode']], GITHUB_SOURCE);
      expect((await runRecord(['target', 'add', 'copilot', '--type', 'copilot-cli', '--path', path.join(workspace, 'target'), '-o', 'json'])).exitCode).toBe(0);
      const installed = await runRecord(['install', 'local-foo', '--from', bundleDir(), '--target', 'copilot', '-o', 'json']);
      const userLockfile = parseJson<{ lockfile: string }>(installed.stdout).data.lockfile;
      const before = await readFile(userLockfile, 'utf8');

      const result = await runRecord(['update', '--target', 'repo-vscode', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(parseJson<UpdateData>(result.stdout).data.updates.map((u) => u.tool)).toEqual(['vscode']);
      expect(await readFile(userLockfile, 'utf8')).toBe(before);
    });

    it('looks up and downloads a source taken from the record without credentials', async () => {
      await installAt100([['repo-vscode', 'vscode']], GITHUB_SOURCE);
      ambientToken = 'ambient-secret';

      const result = await runRecord(['update', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(parseJson<UpdateData>(result.stdout).data.updates).toHaveLength(1);
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.filter((request) => request.headers?.Authorization !== undefined)).toEqual([]);
    });

    it('exits 1 when every planned entry was skipped and nothing was updated', async () => {
      await installAt100([['repo-vscode', 'vscode']], { type: 'local', url: path.dirname(workspace) });

      const result = await runRecord(['update', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(1);
      const { status, data } = parseJson<UpdateData>(result.stdout);
      expect(status).toBe('warning');
      expect(data.updates).toEqual([]);
      expect(data.skipped).toEqual([{ bundleId: 'local-foo', tool: 'vscode', reason: 'local source outside the repository' }]);
    });

    it('reports an entry whose tool is unknown as needing a reinstall', async () => {
      await installAt100([['repo-vscode', 'vscode']], GITHUB_SOURCE);
      const record = await readRecordJson();
      record.bundles['legacy-bar'] = {
        tools: {
          unknown: {
            ...record.bundles['local-foo'].tools.vscode,
            version: '0.5.0',
            files: []
          }
        }
      };
      await writeRecord(workspace, record);

      const result = await runRecord(['update', '--no-hub-sync', '-o', 'json']);

      const { status, data } = parseJson<UpdateData>(result.stdout);
      expect(status).toBe('warning');
      expect(data.skipped).toEqual([{ bundleId: 'legacy-bar', tool: 'unknown', reason: expect.stringContaining('needs reinstall') }]);
      expect(data.updates.map((u) => u.tool)).toEqual(['vscode']);
    });

    it('reports a bundle whose source has no installable release, not as up to date', async () => {
      await installAt100([['repo-vscode', 'vscode']], { type: 'github', url: 'https://github.com/acme-org/no-release' });

      const result = await runRecord(['update', '--no-hub-sync', '-o', 'json']);

      const { status, data } = parseJson<UpdateData>(result.stdout);
      expect(status).toBe('warning');
      expect(data.skipped).toEqual([{ bundleId: 'local-foo', tool: 'vscode', reason: expect.stringContaining('no installable release') }]);
      expect(await versions()).toEqual({ vscode: '1.0.0' });
    });

    it('skips, rather than install another collection\'s release, when the source has no release of the bundle (#819)', async () => {
      await installAt100([['repo-vscode', 'vscode']], { type: 'github', url: 'https://github.com/acme-org/other-bar' });

      const result = await runRecord(['update', '--no-hub-sync', '-o', 'json']);

      const { data } = parseJson<UpdateData>(result.stdout);
      expect(data.skipped).toEqual([{ bundleId: 'local-foo', tool: 'vscode', reason: expect.stringContaining('no installable release') }]);
      expect(await versions()).toEqual({ vscode: '1.0.0' });
    });

    it('refuses a release archive of another bundle and leaves the record unchanged', async () => {
      await installAt100([['repo-vscode', 'vscode']], { type: 'github', url: 'https://github.com/acme-org/mislabeled' });
      const before = await readFile(recordPath(), 'utf8');

      const result = await runRecord(['update', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(1);
      expect(result.stdout).toContain('does not match expected');
      expect(await readFile(recordPath(), 'utf8')).toBe(before);
      expect(await readFile(promptFile('hello.prompt.md'), 'utf8')).toBe('# Hello 1.0.0\n');
    });

    it('keeps a file one bundle\'s update drops when another bundle\'s update in the same run starts writing it', async () => {
      await installAt100([['repo-vscode', 'vscode']], GITHUB_SOURCE);
      const barDir = path.join(workspace, 'bar-bundle');
      await mkdir(path.join(barDir, 'prompts'), { recursive: true });
      await writeFile(path.join(barDir, 'deployment-manifest.yml'),
        'id: other-bar\nversion: 1.0.0\nname: Other Bar\nprompts:\n  - id: bar\n    file: prompts/bar.prompt.md\n    type: prompt\n');
      await writeFile(path.join(barDir, 'prompts', 'bar.prompt.md'), '# Bar\n');
      expect((await runRecord(['install', 'other-bar', '--from', barDir, '--target', 'repo-vscode', '-o', 'json'])).exitCode).toBe(0);
      const record = await readRecordJson();
      record.sources['remote-bar'] = { type: 'github', url: 'https://github.com/acme-org/other-bar' };
      Object.assign(record.bundles['other-bar'].tools.vscode, { sourceId: 'remote-bar', sourceType: 'github' });
      await writeRecord(workspace, record);
      const shared = '.github/prompts/extra.prompt.md';
      expect(record.bundles['local-foo'].tools.vscode.files.map((file) => file.path)).toContain(shared);

      const result = await runRecord(['update', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(parseJson<UpdateData>(result.stdout).data.updates.map((u) => u.bundleId)).toEqual(['local-foo', 'other-bar']);
      const after = await readRecordJson();
      expect(after.bundles['local-foo'].tools.vscode.files.map((file) => file.path)).not.toContain(shared);
      expect(after.bundles['other-bar'].tools.vscode.files.map((file) => file.path)).toContain(shared);
      expect(await readFile(path.join(workspace, shared), 'utf8')).toBe('# other-bar extra 2.0.0\n');
    });

    it('migrates the old prompt-registry file before the update: its bundles go on the reinstall list and the old file is gone', async () => {
      await installAt100([['repo-vscode', 'vscode']], GITHUB_SOURCE);
      const oldPath = path.join(workspace, 'prompt-registry.lock.json');
      await writeOldLockfile(oldPath, {
        'local-foo': { version: '0.9.0', sourceId: 'foo', sourceType: 'github' },
        'old-only': { version: '0.1.0', sourceId: 'old', sourceType: 'github' }
      }, { foo: GITHUB_SOURCE, old: { type: 'github', url: 'https://github.com/acme-org/old-only' } });

      const result = await runRecord(['update', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      const { data } = parseJson<UpdateData & { oldFile?: object; migration: object }>(result.stdout);
      expect(data.updates).toEqual([{ bundleId: 'local-foo', tool: 'vscode', from: '1.0.0', to: '2.0.0' }]);
      expect(data.oldFile).toBeUndefined();
      expect(data.migration).toMatchObject({
        level: 'repository',
        mergedFrom: [oldPath],
        needsReinstall: [{ bundleId: 'old-only', version: '0.1.0' }],
        droppedEntries: [{ bundleId: 'local-foo', version: '0.9.0' }]
      });
      await expect(readFile(oldPath, 'utf8')).rejects.toThrow();
      const record = await readRecordJson();
      expect(Object.keys(record.bundles).toSorted()).toEqual(['local-foo', 'old-only']);
      expect(Object.keys(record.bundles['old-only'].tools)).toEqual(['unknown']);
      await expect(readFile(promptFile('old.prompt.md'), 'utf8')).rejects.toThrow();
    });

    it('status -o json lists one row per (bundle, tool) and old-file-only bundles with their old path', async () => {
      await installAt100([['repo-vscode', 'vscode'], ['repo-kiro', 'kiro']], GITHUB_SOURCE);
      const oldPath = path.join(workspace, 'prompt-registry.lock.json');
      await writeOldLockfile(oldPath, {
        'local-foo': { version: '0.9.0', sourceId: 's' },
        'old-only': { version: '0.1.0', sourceId: 's' }
      }, { s: { type: 'local', url: bundleDir() } });

      const result = await runRecord(['status', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      const { data } = parseJson<Record<string, unknown>>(result.stdout);
      expect(data).not.toHaveProperty('lockfile');
      expect(data).toMatchObject({
        level: 'repository',
        records: [recordPath(), oldPath],
        targets: [{ name: 'repo-vscode', type: 'vscode' }, { name: 'repo-kiro', type: 'kiro' }].map((t) => expect.objectContaining(t)),
        entries: [
          { bundleId: 'local-foo', tool: 'kiro', level: 'repository', version: '1.0.0', record: recordPath(), needsReinstall: false },
          { bundleId: 'local-foo', tool: 'vscode', level: 'repository', version: '1.0.0', record: recordPath(), needsReinstall: false },
          { bundleId: 'old-only', tool: 'unknown', level: 'repository', version: '0.1.0', record: oldPath, needsReinstall: false }
        ]
      });
      expect(Object.keys(data)).toEqual(expect.arrayContaining(['configPath', 'userTargetsPath', 'activeHubId', 'hubs', 'index']));
    });

    it('lets the record win over an old-file bundle of another version of the same versioned id in status and replay', async () => {
      await installAt100([['repo-vscode', 'vscode']], GITHUB_SOURCE);
      const versioned = (version: string): string => `acme-org-local-foo-local-foo-${version}`;
      const record = await readRecordJson();
      // Replay restores the recorded version; the release serves 2.0.0.
      record.bundles = { [versioned('2.0.0')]: record.bundles['local-foo'] };
      record.bundles[versioned('2.0.0')].tools.vscode.version = '2.0.0';
      await writeRecord(workspace, record);
      await writeFile(path.join(workspace, 'prompt-registry.lock.json'), JSON.stringify({
        version: '2.0.0', generatedAt: '2026-10-01T00:00:00.000Z', generatedBy: 'test',
        bundles: { [versioned('1.0.0')]: { version: '1.0.0', sourceId: 'foo', sourceType: 'github', installedAt: '2026-10-01T00:00:00.000Z', files: [] } },
        sources: { foo: GITHUB_SOURCE }
      }));

      const status = await runRecord(['status', '-o', 'json']);
      const replay = await runRecord(['install', '-o', 'json']);

      expect(parseJson<{ entries: { bundleId: string; tool: string }[] }>(status.stdout).data.entries
        .map(({ bundleId, tool }) => `${bundleId} ${tool}`)).toEqual([`${versioned('2.0.0')} vscode`]);
      expect(replay.exitCode, replay.stdout).toBe(0);
      expect(parseJson<Record<string, unknown>>(replay.stdout).data).not.toHaveProperty('oldFile');
    });
  });

  describe('record migration runs only before a record write', () => {
    const env = (): Record<string, string> => ({
      HOME: workspace,
      USERPROFILE: workspace,
      XDG_CONFIG_HOME: path.join(workspace, 'xdg-config'),
      XDG_CACHE_HOME: path.join(workspace, 'xdg-cache')
    });
    const exists = (file: string): Promise<boolean> => access(file).then(() => true, () => false);
    const oldUserLockfile = (): string => resolveUserConfigPaths(env()).userLockfile;
    const OLD_ENTRY = { 'old-bundle': { version: '0.1.0' } };

    beforeEach(async () => {
      await initGitRoot(workspace);
      expect((await run(['target', 'add', 'repo-vscode', '--type', 'vscode', '--scope', 'repository', '--workspace-root', workspace, '-o', 'json'])).exitCode).toBe(0);
      expect((await run(['target', 'add', 'copilot', '--type', 'copilot-cli', '--path', path.join(workspace, 'target'), '-o', 'json'])).exitCode).toBe(0);
    });

    it('status and update --dry-run leave the old repository and user files byte-identical and create no record', async () => {
      const oldRepository = path.join(workspace, 'prompt-registry.lock.json');
      const before = [await writeOldLockfile(oldRepository, OLD_ENTRY), await writeOldLockfile(oldUserLockfile(), OLD_ENTRY)];

      for (const argv of [
        ['status'],
        ['update', '--target', 'repo-vscode', '--dry-run', '--no-hub-sync'],
        ['update', '--target', 'copilot', '--dry-run', '--no-hub-sync']
      ]) {
        const result = await run([...argv, '-o', 'json']);
        expect(result.exitCode, `${argv.join(' ')}: ${result.stdout}`).toBe(0);
      }

      expect([await readFile(oldRepository, 'utf8'), await readFile(oldUserLockfile(), 'utf8')]).toEqual(before);
      expect(await exists(path.join(workspace, 'ai-primitives-hub.lock.json'))).toBe(false);
      expect(await exists(userRecordPath(env()))).toBe(false);
    });

    it('a workspace-scope target still records in the old user lockfile, lists and uninstalls after a user-level migration', async () => {
      const bundleDir = path.join(workspace, 'bundle');
      const wsDir = path.join(workspace, 'ws-kiro');
      await writeLocalFooBundle(bundleDir);
      expect((await run(['install', 'local-foo', '--from', bundleDir, '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);
      const userRecord = userRecordPath(env());
      expect(await readInstallRecord(userRecord)).toHaveProperty('importedUserLockfileAt');
      // `target add` only writes user or repository scope; a workspace-scope target comes from the config file.
      await addTarget({ cwd: workspace, fs: new NodeFileSystem() }, { name: 'ws-kiro', type: 'kiro', scope: 'workspace', path: wsDir });

      const installed = await run(['install', 'local-foo', '--from', bundleDir, '--target', 'ws-kiro', '-o', 'json']);
      expect(installed.exitCode, installed.stdout).toBe(0);
      expect(parseJson<{ lockfile: string }>(installed.stdout).data.lockfile).toBe(oldUserLockfile());
      const preview = await run(['uninstall', '--bundle', 'local-foo', '--target', 'ws-kiro', '--dry-run', '-o', 'json']);
      expect(parseJson<{ files: string[] }>(preview.stdout).data.files.length).toBeGreaterThan(0);

      const removed = await run(['uninstall', '--bundle', 'local-foo', '--target', 'ws-kiro', '-o', 'json']);

      expect(removed.exitCode, removed.stdout).toBe(0);
      expect(parseJson<{ removed: string[]; lockfile: string }>(removed.stdout).data).toMatchObject({ lockfile: oldUserLockfile() });
      expect(parseJson<{ removed: string[] }>(removed.stdout).data.removed.length).toBeGreaterThan(0);
      expect(JSON.parse(await readFile(oldUserLockfile(), 'utf8'))).toMatchObject({ bundles: {} });
      expect(Object.keys((await readInstallRecord(userRecord)).bundles['local-foo'].tools)).toEqual(['copilot-cli']);
    });

    it('update on a user record emptied after the import never falls back to the old user lockfile', async () => {
      const bundleDir = path.join(workspace, 'bundle');
      await mkdir(path.join(bundleDir, 'prompts'), { recursive: true });
      await writeFile(path.join(bundleDir, 'deployment-manifest.yml'),
        'id: local-foo\nversion: 1.0.0\nname: Local Foo\nitems:\n  - path: prompts/hello.prompt.md\n    kind: prompt\n');
      await writeFile(path.join(bundleDir, 'prompts', 'hello.prompt.md'), '# Hello Prompt\n');
      expect((await run(['install', 'local-foo', '--from', bundleDir, '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);
      expect((await run(['uninstall', '--bundle', 'local-foo', '--target', 'copilot', '-o', 'json'])).exitCode).toBe(0);
      const record = await readInstallRecord(userRecordPath(env()));
      expect(Object.keys(record.bundles)).toEqual([]);
      expect(record).toHaveProperty('importedUserLockfileAt');
      // An old user lockfile written after the import, as a workspace-scope install or an older CLI does.
      const before = await writeOldLockfile(oldUserLockfile(), OLD_ENTRY);

      const result = await run(['update', '--target', 'copilot', '--no-hub-sync', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(1);
      expect(parseJson<null>(result.stdout).errors?.[0]?.message).toContain('nothing is installed at the user level');
      expect(await readFile(oldUserLockfile(), 'utf8')).toBe(before);
    });
  });
});
