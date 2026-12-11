/**
 * `install --skip-unsupported`: a partial install the user opts into.
 *
 * Without the flag a bundle the target cannot fully hold is rejected and
 * nothing is written (unchanged). With it, the supported items install,
 * the rest are listed in the output, the lockfile records only what was
 * installed, and uninstall removes exactly that. User-scope targets record
 * in the shared user record.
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
import type {
  HttpClient,
  HttpRequest,
  HttpResponse,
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
} from 'vitest';
import {
  InstallCommand,
} from '../../src/commands/install';
import {
  TargetAddCommand,
} from '../../src/commands/target-add';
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
  readInstallRecord,
  userRecordPath,
} from '../helpers/install-record-fixtures';

const MIXED_FILES: Record<string, string> = {
  'deployment-manifest.yml': `id: sample-mixed
version: 1.0.0
name: Sample Mixed
prompts:
  - id: hello
    name: Hello
    file: prompts/hello.prompt.md
    type: prompt
`,
  'prompts/hello.prompt.md': '# Hello\n',
  'hooks/pre-commit.hook.json': '{"hooks":{}}\n'
};
const PROMPT_ONLY_FILES: Record<string, string> = {
  'deployment-manifest.yml': MIXED_FILES['deployment-manifest.yml'],
  'prompts/hello.prompt.md': MIXED_FILES['prompts/hello.prompt.md']
};
const REPO_FILES: Record<string, string> = {
  'deployment-manifest.yml': `id: sample-repo
version: 1.0.0
name: Sample Repo
prompts:
  - id: hello
    file: prompts/hello.prompt.md
    type: prompt
agents:
  - id: hello-agent
    file: agents/hello.agent.md
    type: agent
`,
  'prompts/hello.prompt.md': '# Hello Prompt\n',
  'agents/hello.agent.md': '# Hello Agent\n'
};
const KIRO_REASON = 'target "kiro-ide" (kiro) cannot install this content';
const HOOK_SKIP = { path: 'hooks/pre-commit.hook.json', code: 'BUNDLE.UNSUPPORTED_CONTENT', reason: KIRO_REASON };

interface JsonEnvelope<T> {
  status: string;
  data: T;
  warnings: string[];
}
interface InstallData {
  written: string[];
  skipped: { path: string; code: string; reason: string }[];
  lockfile: string;
}

const parseJson = <T>(stdout: string): JsonEnvelope<T> => JSON.parse(stdout) as JsonEnvelope<T>;

/**
 * List every file below a directory, relative to it, `/`-separated.
 * @param root Directory to list.
 * @returns Sorted relative file paths (empty when the directory is missing).
 */
const listFiles = async (root: string): Promise<string[]> => {
  try {
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
      .toSorted();
  } catch {
    return [];
  }
};

const writeBundle = async (dir: string, files: Record<string, string>): Promise<void> => {
  for (const [filePath, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, filePath)), { recursive: true });
    await writeFile(path.join(dir, filePath), content);
  }
};

describe('install --skip-unsupported', () => {
  let workspace: string;
  let bundleDir: string;
  let kiroDir: string;
  const zipOf = (files: Record<string, string>): Uint8Array => buildZip(Object.entries(files)
    .map(([filePath, content]) => ({ path: filePath, bytes: new TextEncoder().encode(content) })));
  const mixedZip = zipOf(MIXED_FILES);
  /** The release GitHub serves; a test may publish another. */
  let release = { version: '1.0.0', zip: mixedZip };
  const http: HttpClient = {
    fetch: async (request: HttpRequest): Promise<HttpResponse> => {
      if (request.url === 'https://api.github.com/repos/acme-org/sample-mixed/releases') {
        return {
          statusCode: 200,
          body: new TextEncoder().encode(JSON.stringify([{
            tag_name: `sample-mixed-v${release.version}`,
            assets: [{ name: 'bundle.zip', url: 'https://api.github.com/assets/sample-mixed' }]
          }])),
          finalUrl: request.url,
          headers: {}
        };
      }
      if (request.url === 'https://api.github.com/assets/sample-mixed') {
        return { statusCode: 200, body: release.zip, finalUrl: request.url, headers: {} };
      }
      throw new Error(`Unexpected request: ${request.url}`);
    }
  };
  const env = (): Record<string, string> => ({
    HOME: workspace,
    USERPROFILE: workspace,
    XDG_CONFIG_HOME: path.join(workspace, 'xdg-config'),
    XDG_CACHE_HOME: path.join(workspace, 'xdg-cache')
  });
  const run = (argv: string[]): ReturnType<typeof runCommand> => runCommand(argv, {
    commandClasses: [TargetAddCommand, InstallCommand, UninstallCommand],
    context: { cwd: workspace, fs: new NodeFileSystem(), env: env() }
  });
  const runRemote = async (argv: string[]): Promise<{ exitCode: number; stdout: string }> => {
    const ctx = createTestContext({ cwd: workspace, fs: new NodeFileSystem(), env: env() });
    const exitCode = await runCli(argv, {
      ctx,
      http,
      tokens: { getToken: async () => undefined },
      commandClasses: [TargetAddCommand, InstallCommand, UninstallCommand, UpdateCommand],
      commands: [],
      name: 'test',
      version: 'test'
    });
    return { exitCode, stdout: ctx.stdout.captured() };
  };

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'cli-skip-unsupported-test-'));
    bundleDir = path.join(workspace, 'bundle');
    kiroDir = path.join(workspace, '.kiro');
    await writeBundle(bundleDir, MIXED_FILES);
    expect((await run(['target', 'add', 'kiro-ide', '--type', 'kiro', '-o', 'json'])).exitCode).toBe(0);
  });

  afterEach(async () => {
    release = { version: '1.0.0', zip: mixedZip };
    await rm(workspace, { recursive: true, force: true });
  });

  describe('without the flag (unchanged default)', () => {
    it('rejects a bundle with unsupported content and writes nothing', async () => {
      const result = await run(['install', '--from', bundleDir, '--target', 'kiro-ide', '-o', 'json']);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('BUNDLE.UNSUPPORTED_CONTENT');
      expect(result.stdout).toContain('hooks/pre-commit.hook.json');
      expect(await listFiles(kiroDir)).toEqual([]);
      // Only the user-level import ran before the refusal: no bundle is recorded.
      expect((await readInstallRecord(userRecordPath(env()))).bundles).toEqual({});
    });

    it('keeps the JSON envelope of a fully supported install', async () => {
      const promptDir = path.join(workspace, 'prompt-bundle');
      await writeBundle(promptDir, PROMPT_ONLY_FILES);

      const result = await run(['install', '--from', promptDir, '--target', 'kiro-ide', '-o', 'json']);

      expect(result.exitCode, result.stdout).toBe(0);
      const envelope = parseJson<InstallData>(result.stdout);
      expect(envelope.status).toBe('ok');
      expect(envelope.warnings).toEqual([]);
      expect(envelope.data.skipped).toEqual([]);
    });

    it('keeps the text output of a fully supported install', async () => {
      const promptDir = path.join(workspace, 'prompt-bundle');
      await writeBundle(promptDir, PROMPT_ONLY_FILES);

      const result = await run(['install', '--from', promptDir, '--target', 'kiro-ide']);

      expect(result.exitCode, result.stdout).toBe(0);
      expect(result.stdout).toBe(
        `Installed sample-mixed@1.0.0 into target "kiro-ide" (1 written, 0 skipped). Updated ${userRecordPath(env())}.\n`
      );
      expect(result.stderr).toBe('');
    });
  });

  it('installs the supported items and reports the skipped ones in JSON', async () => {
    const result = await run([
      'install', '--from', bundleDir, '--target', 'kiro-ide', '--skip-unsupported', '-o', 'json'
    ]);

    expect(result.exitCode, result.stdout).toBe(0);
    const envelope = parseJson<InstallData>(result.stdout);
    expect(envelope.status).toBe('warning');
    expect(envelope.data.written).toEqual([path.join(kiroDir, 'steering', 'hello.prompt.md')]);
    expect(envelope.data.skipped).toEqual([HOOK_SKIP]);
    expect(envelope.warnings).toEqual([`skipped hooks/pre-commit.hook.json: ${KIRO_REASON}`]);
    expect(await listFiles(kiroDir)).toEqual(['steering/hello.prompt.md']);
    const entry = (await readInstallRecord(envelope.data.lockfile)).bundles['sample-mixed'].tools.kiro;
    expect(entry.files.map((f) => f.path)).toEqual(['.kiro/steering/hello.prompt.md']);
  });

  it('lists the skipped items in text output and warns on stderr', async () => {
    const result = await run(['install', '--from', bundleDir, '--target', 'kiro-ide', '--skip-unsupported']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.stdout).toBe(
      `Installed sample-mixed@1.0.0 into target "kiro-ide" (1 written, 1 skipped). Updated ${userRecordPath(env())}.\n`
      + 'Skipped:\n'
      + `  - hooks/pre-commit.hook.json: ${KIRO_REASON}\n`
    );
    expect(result.stderr).toBe(`warning: skipped hooks/pre-commit.hook.json: ${KIRO_REASON}\n`);
  });

  it('uninstalls exactly what a partial install wrote', async () => {
    expect((await run([
      'install', '--from', bundleDir, '--target', 'kiro-ide', '--skip-unsupported', '-o', 'json'
    ])).exitCode).toBe(0);

    const removed = await run(['uninstall', '--bundle', 'sample-mixed', '--target', 'kiro-ide', '-o', 'json']);

    expect(removed.exitCode, removed.stdout).toBe(0);
    expect(parseJson<{ removed: string[] }>(removed.stdout).data.removed).toEqual(['.kiro/steering/hello.prompt.md']);
    expect(await listFiles(kiroDir)).toEqual([]);
    // The user record is kept empty, with its import marker.
    expect(await readInstallRecord(userRecordPath(env()))).toMatchObject({ bundles: {}, importedUserLockfileAt: expect.any(String) });
  });

  it('applies to a remote install', async () => {
    const result = await runRemote([
      'install', 'sample-mixed', '--source', 'acme-org/sample-mixed', '--target', 'kiro-ide',
      '--skip-unsupported', '-o', 'json'
    ]);

    expect(result.exitCode, result.stdout).toBe(0);
    const envelope = parseJson<InstallData>(result.stdout);
    expect(envelope.status).toBe('warning');
    expect(envelope.data.skipped).toEqual([HOOK_SKIP]);
    const entry = (await readInstallRecord(envelope.data.lockfile)).bundles['sample-mixed'].tools.kiro;
    expect(entry.files.map((f) => f.path)).toEqual(['.kiro/steering/hello.prompt.md']);
  });

  describe('the skipped items are recorded and left out again without the flag (#772)', () => {
    const publish = (version: string, extra: Record<string, string> = {}): void => {
      release = {
        version,
        zip: zipOf({
          ...MIXED_FILES,
          'deployment-manifest.yml': MIXED_FILES['deployment-manifest.yml'].replace('version: 1.0.0', `version: ${version}`),
          'prompts/hello.prompt.md': `# Hello ${version}\n`,
          ...extra
        })
      };
    };
    const install = (): ReturnType<typeof runRemote> => runRemote([
      'install', 'sample-mixed', '--source', 'acme-org/sample-mixed', '--target', 'kiro-ide', '--skip-unsupported', '-o', 'json'
    ]);
    const entryOf = async (): Promise<{ version: string; skipped?: unknown }> =>
      (await readInstallRecord(userRecordPath(env()))).bundles['sample-mixed'].tools.kiro;

    it('records the skipped items, and installs the bundle again without the flag', async () => {
      expect((await install()).exitCode).toBe(0);
      const recorded = (await entryOf()).skipped;

      const again = await run(['install', '--from', bundleDir, '--target', 'kiro-ide', '-o', 'json']);

      expect(recorded).toEqual([{ path: 'hooks/pre-commit.hook.json', code: 'BUNDLE.UNSUPPORTED_CONTENT' }]);
      expect(again.exitCode, again.stdout).toBe(0);
      expect(parseJson<InstallData>(again.stdout).data.skipped).toEqual([HOOK_SKIP]);
      expect(await listFiles(kiroDir)).toEqual(['steering/hello.prompt.md']);
    });

    it('install --dry-run leaves out the recorded items without the flag, as the install does', async () => {
      expect((await install()).exitCode).toBe(0);

      const preview = await run(['install', '--from', bundleDir, '--target', 'kiro-ide', '--dry-run', '-o', 'json']);

      expect(preview.exitCode, preview.stdout).toBe(0);
      expect(parseJson<{ skipped: unknown[] }>(preview.stdout).data.skipped).toEqual([HOOK_SKIP]);
    });

    it('install --dry-run agrees with the install when every other file is declined', async () => {
      expect((await install()).exitCode).toBe(0);
      // The user kept their own version of the one file the target can hold.
      const recordFile = userRecordPath(env());
      const record = JSON.parse(await readFile(recordFile, 'utf8')) as {
        bundles: Record<string, { tools: { kiro: { files: { path: string }[]; declined?: { path: string }[] } } }>;
      };
      const entry = Object.values(record.bundles)[0].tools.kiro;
      entry.declined = entry.files.map((file) => ({ path: file.path }));
      entry.files = [];
      await writeFile(recordFile, JSON.stringify(record, null, 2));

      const preview = await run(['install', '--from', bundleDir, '--target', 'kiro-ide', '--dry-run', '-o', 'json']);
      const installed = await run(['install', '--from', bundleDir, '--target', 'kiro-ide', '-o', 'json']);

      expect(installed.exitCode, installed.stdout).toBe(0);
      expect(preview.exitCode, preview.stdout).toBe(0);
      expect(parseJson<{ files: string[] }>(preview.stdout).data.files).toEqual([]);
    });

    it('update installs a new version leaving out the same items', async () => {
      expect((await install()).exitCode).toBe(0);
      publish('1.1.0');

      const update = await runRemote(['update', '-o', 'json']);

      expect(update.exitCode, update.stdout).toBe(0);
      expect(parseJson<{ updated: number }>(update.stdout).data.updated).toBe(1);
      expect(await readFile(path.join(kiroDir, 'steering', 'hello.prompt.md'), 'utf8')).toBe('# Hello 1.1.0\n');
      expect(await entryOf()).toMatchObject({ version: '1.1.0', skipped: [{ path: 'hooks/pre-commit.hook.json', code: 'BUNDLE.UNSUPPORTED_CONTENT' }] });
    });

    it('update fails, and changes nothing, when the new version adds another item the target cannot hold', async () => {
      expect((await install()).exitCode).toBe(0);
      publish('1.1.0', { 'hooks/post-commit.hook.json': '{"hooks":{}}\n' });

      const update = await runRemote(['update', '-o', 'json']);

      expect(update.stdout).toContain('target cannot install bundle content: hooks/post-commit.hook.json');
      expect(update.stdout).not.toContain('hooks/pre-commit.hook.json');
      expect(await readFile(path.join(kiroDir, 'steering', 'hello.prompt.md'), 'utf8')).toBe('# Hello\n');
      expect((await entryOf()).version).toBe('1.0.0');
    });
  });

  it('skips content a repository-scope target excludes and uninstalls only the rest', async () => {
    const repoBundle = path.join(workspace, 'repo-bundle');
    await writeBundle(repoBundle, REPO_FILES);
    expect((await run([
      'target', 'add', 'repo-prompts', '--type', 'vscode', '--scope', 'repository',
      '--workspace-root', workspace, '--allowed-kinds', 'prompt', '-o', 'json'
    ])).exitCode).toBe(0);

    const result = await run([
      'install', '--from', repoBundle, '--target', 'repo-prompts',
      '--skip-unsupported', '--commit-mode', 'local-only', '-o', 'json'
    ]);

    expect(result.exitCode, result.stdout).toBe(0);
    const envelope = parseJson<InstallData>(result.stdout);
    expect(envelope.data.skipped.map((s) => s.path)).toEqual(['agents/hello.agent.md']);
    await expect(readFile(path.join(workspace, '.github', 'prompts', 'hello.prompt.md'), 'utf8'))
      .resolves.toContain('Hello Prompt');
    await expect(readFile(path.join(workspace, '.github', 'agents', 'hello.agent.md'), 'utf8')).rejects.toThrow();
    // Repository scope records root-relative paths under `bundles.<id>.tools.<type>`.
    expect(envelope.data.lockfile).toBe(path.join(workspace, 'ai-primitives-hub.local.lock.json'));
    const record = await readInstallRecord(envelope.data.lockfile);
    expect(record.bundles['sample-repo'].tools.vscode.files.map((f) => f.path))
      .toEqual(['.github/prompts/hello.prompt.md']);

    const removed = await run(['uninstall', '--bundle', 'sample-repo', '--target', 'repo-prompts', '-o', 'json']);

    expect(removed.exitCode, removed.stdout).toBe(0);
    expect(parseJson<{ removed: string[] }>(removed.stdout).data.removed).toEqual(['.github/prompts/hello.prompt.md']);
    await expect(readFile(path.join(workspace, '.github', 'prompts', 'hello.prompt.md'), 'utf8')).rejects.toThrow();
  });

  it('refuses the flag with --lockfile before writing anything', async () => {
    const result = await run([
      'install', '--lockfile', path.join(workspace, 'prompt-registry.lock.json'), '--target', 'kiro-ide',
      '--skip-unsupported', '-o', 'json'
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('USAGE.INVALID_FLAG');
    expect(await listFiles(kiroDir)).toEqual([]);
  });

  it('still fails when the target supports none of the bundle', async () => {
    const promptDir = path.join(workspace, 'prompt-bundle');
    await writeBundle(promptDir, PROMPT_ONLY_FILES);
    expect((await run([
      'target', 'add', 'kiro-skills', '--type', 'kiro', '--allowed-kinds', 'skill', '-o', 'json'
    ])).exitCode).toBe(0);

    const result = await run([
      'install', '--from', promptDir, '--target', 'kiro-skills', '--skip-unsupported', '-o', 'json'
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('BUNDLE.UNSUPPORTED_CONTENT');
    expect(await listFiles(kiroDir)).toEqual([]);
    // Only the user-level import ran before the refusal: no bundle is recorded.
    expect((await readInstallRecord(userRecordPath(env()))).bundles).toEqual({});
  });
});
