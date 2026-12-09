/**
 * Manifest-driven placement through the CLI: a bundle laid out for Copilot
 * (every file under `.github/`, each listed in the manifest's `prompts:`
 * with its type) installs onto Kiro and VS Code targets by item type, and
 * uninstall / profile deactivate / lockfile replay find the renamed files.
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
  emptyLockfile,
  type Lockfile,
  resolveUserConfigPaths,
  upsertBundleEntry,
  upsertSource,
  writeLockfile,
} from '@ai-primitives-hub/app';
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
  dump,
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
  HubUseCommand,
} from '../../src/commands/hub';
import {
  InstallCommand,
} from '../../src/commands/install';
import {
  ProfileActivateCommand,
  ProfileDeactivateCommand,
} from '../../src/commands/profile';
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
} from '../../src/framework';
import {
  readInstallRecord,
  userRecordPath,
} from '../helpers/install-record-fixtures';

const MANIFEST = `id: sample-skills
version: 1.8.1
name: Sample Skills
prompts:
  - id: sample-skill
    name: Sample Skill
    file: .github/skills/sample-skill/SKILL.md
    type: skill
  - id: sample-rules.instructions
    name: Sample Rules
    file: .github/instructions/sample-rules.instructions.md
    type: instructions
  - id: copilot-instructions
    name: Workspace Policy
    file: .github/copilot-instructions.md
    type: instructions
mcpServers:
  sample-server:
    type: http
    url: https://example.invalid/sse
`;

const BUNDLE_FILES: Record<string, string> = {
  'deployment-manifest.yml': MANIFEST,
  '.github/skills/sample-skill/SKILL.md': '---\nname: sample-skill\ndescription: Sample\n---\n# Sample Skill\n',
  '.github/skills/sample-skill/references/notes.md': '# Notes\n',
  '.github/instructions/sample-rules.instructions.md': '# Sample Rules\n',
  '.github/copilot-instructions.md': '# Workspace Policy\n'
};

/**
 * Version 2.0.0 of a prompt bundle whose manifest now places `prompts/x.md`
 * by type (as `x.prompt.md`); `prompts/keep.prompt.md` stays path-routed.
 */
const PROMPT_BUNDLE_FILES: Record<string, string> = {
  'deployment-manifest.yml': `id: sample-prompts
version: 2.0.0
name: Sample Prompts
prompts:
  - id: x
    name: X
    file: prompts/x.md
    type: prompt
`,
  'prompts/x.md': '# X v2\n',
  'prompts/keep.prompt.md': '# Keep v2\n'
};

/** Version 1.0.0 of the prompt bundle: no items listed, every file path-routed. */
const PROMPT_BUNDLE_V1_FILES: Record<string, string> = {
  'deployment-manifest.yml': `id: sample-prompts
version: 1.0.0
name: Sample Prompts
`,
  'prompts/x.md': '# X v1\n',
  'prompts/keep.prompt.md': '# Keep v1\n'
};

/** Kiro base-relative paths every install of the bundle must produce. */
const KIRO_PATHS = [
  'skills/sample-skill/SKILL.md',
  'skills/sample-skill/references/notes.md',
  'steering/sample-rules.instructions.md',
  'steering/copilot-instructions.instructions.md'
];
/** Kiro's MCP file, which gets the manifest's `mcpServers`. */
const KIRO_MCP = 'settings/mcp.json';
/** Everything an install of the bundle writes under `.kiro`. */
const KIRO_INSTALLED = [...KIRO_PATHS, KIRO_MCP].toSorted();
const SERVER_KEY = 'ai-primitives-hub:sample-skills:sample-server';

interface JsonEnvelope<T> {
  status: string;
  data: T;
}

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

describe('manifest-driven placement of a Copilot-layout bundle', () => {
  let workspace: string;
  let bundleDir: string;
  let kiroDir: string;

  const bundleZip = buildZip(Object.entries(BUNDLE_FILES)
    .map(([filePath, content]) => ({ path: filePath, bytes: new TextEncoder().encode(content) })));
  const promptBundleZip = buildZip(Object.entries(PROMPT_BUNDLE_FILES)
    .map(([filePath, content]) => ({ path: filePath, bytes: new TextEncoder().encode(content) })));
  const http: HttpClient = {
    fetch: async (request: HttpRequest): Promise<HttpResponse> => {
      if (request.url === 'https://api.github.com/repos/acme-org/sample-prompts/releases') {
        return {
          statusCode: 200,
          body: new TextEncoder().encode(JSON.stringify([{
            tag_name: 'sample-prompts-v2.0.0',
            assets: [{ name: 'bundle.zip', url: 'https://api.github.com/assets/sample-prompts' }]
          }])),
          finalUrl: request.url,
          headers: {}
        };
      }
      if (request.url === 'https://api.github.com/assets/sample-prompts') {
        return { statusCode: 200, body: promptBundleZip, finalUrl: request.url, headers: {} };
      }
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
      throw new Error(`Unexpected request: ${request.url}`);
    }
  };

  const env = (): Record<string, string> => ({
    HOME: workspace,
    USERPROFILE: workspace,
    XDG_CONFIG_HOME: path.join(workspace, 'xdg-config'),
    XDG_CACHE_HOME: path.join(workspace, 'xdg-cache')
  });

  const run = async (argv: string[], extraEnv: Record<string, string> = {}): Promise<{ exitCode: number; stdout: string }> => {
    const ctx = createTestContext({ cwd: workspace, fs: new NodeFileSystem(), env: { ...env(), ...extraEnv } });
    const exitCode = await runCli(argv, {
      ctx,
      http,
      tokens: { getToken: async () => undefined },
      commandClasses: [
        TargetAddCommand,
        InstallCommand,
        UninstallCommand,
        HubAddCommand,
        HubUseCommand,
        ProfileActivateCommand,
        ProfileDeactivateCommand,
        UpdateCommand
      ],
      commands: [],
      name: 'test',
      version: 'test'
    });
    return { exitCode, stdout: ctx.stdout.captured() };
  };

  const readUserLock = async (): Promise<Lockfile> =>
    JSON.parse(await readFile(resolveUserConfigPaths(env()).userLockfile, 'utf8')) as Lockfile;

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'cli-manifest-placement-test-'));
    bundleDir = path.join(workspace, 'bundle');
    kiroDir = path.join(workspace, '.kiro');
    for (const [filePath, content] of Object.entries(BUNDLE_FILES)) {
      await mkdir(path.dirname(path.join(bundleDir, filePath)), { recursive: true });
      await writeFile(path.join(bundleDir, filePath), content);
    }
    expect((await run(['target', 'add', 'kiro-ide', '--type', 'kiro', '-o', 'json'])).exitCode).toBe(0);
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('installs to a Kiro user target by item type and uninstall removes every file', async () => {
    const installed = await run(['install', '--from', bundleDir, '--target', 'kiro-ide', '-o', 'json']);

    expect(installed.exitCode, installed.stdout).toBe(0);
    expect(await listFiles(kiroDir)).toEqual(KIRO_INSTALLED);
    expect(await readFile(path.join(kiroDir, 'skills', 'sample-skill', 'references', 'notes.md'), 'utf8')).toBe('# Notes\n');
    expect(JSON.parse(await readFile(path.join(kiroDir, KIRO_MCP), 'utf8'))).toEqual({
      mcpServers: { [SERVER_KEY]: { type: 'http', url: 'https://example.invalid/sse' } }
    });
    // User scope records in the user record: one entry per tool, each file at
    // its install location relative to home.
    const recordPath = (JSON.parse(installed.stdout) as JsonEnvelope<{ lockfile: string }>).data.lockfile;
    expect(recordPath).toBe(userRecordPath(env()));
    const record = await readInstallRecord(recordPath);
    const entry = record.bundles['sample-skills'].tools.kiro;
    expect(entry.files.map((f) => f.path).toSorted()).toEqual(KIRO_PATHS.map((p) => `.kiro/${p}`).toSorted());
    expect(entry.files.every((f) => /^sha256:[a-f0-9]{64}$/.test(f.checksum))).toBe(true);
    // The MCP file is shared, so the entry owns its server, not the file.
    expect(entry.mcpServers).toEqual([{ config: `.kiro/${KIRO_MCP}`, name: SERVER_KEY, item: 'sample-server', checksum: expect.stringMatching(/^sha256:/) }]);

    const removed = await run(['uninstall', '--bundle', 'sample-skills', '--target', 'kiro-ide', '-o', 'json']);

    expect(removed.exitCode, removed.stdout).toBe(0);
    expect(await listFiles(kiroDir)).toEqual([]);
  });

  /**
   * Seed version 1.0.0 of `sample-prompts` as an earlier release installed
   * it: path-routed, so its lockfile entry has no `installedPath`.
   * @param source
   * @param source.type
   * @param source.url
   * @param version
   */
  const seedPathRoutedPrompts = async (
    source?: { type: 'github' | 'local'; url: string },
    version = '1.0.0'
  ): Promise<void> => {
    const selectedSource = source ?? { type: 'github', url: 'https://github.com/acme-org/sample-prompts' };
    await mkdir(path.join(kiroDir, 'steering'), { recursive: true });
    await writeFile(path.join(kiroDir, 'steering', 'x.md'), '# X v1\n');
    await writeFile(path.join(kiroDir, 'steering', 'keep.prompt.md'), '# Keep v1\n');
    let lock = upsertBundleEntry(emptyLockfile('test'), 'sample-prompts', {
      version,
      sourceId: 'sample-prompts-source',
      sourceType: selectedSource.type,
      installedAt: '2026-01-01T00:00:00Z',
      files: [
        { path: 'prompts/x.md', checksum: 'a'.repeat(64) },
        { path: 'prompts/keep.prompt.md', checksum: 'b'.repeat(64) }
      ]
    });
    lock = upsertSource(lock, 'sample-prompts-source', selectedSource);
    await writeLockfile(resolveUserConfigPaths(env()).userLockfile, lock, new NodeFileSystem());
  };

  const installPromptDestinationOwner = async (): Promise<void> => {
    const ownerDir = path.join(workspace, 'prompt-owner');
    const ownerFiles: Record<string, string> = {
      'deployment-manifest.yml': `id: prompt-owner
version: 1.0.0
name: Prompt Owner
prompts:
  - id: x
    name: X
    file: prompts/x.md
    type: prompt
`,
      'prompts/x.md': '# Owned prompt\n'
    };
    for (const [filePath, content] of Object.entries(ownerFiles)) {
      await mkdir(path.dirname(path.join(ownerDir, filePath)), { recursive: true });
      await writeFile(path.join(ownerDir, filePath), content);
    }

    const installed = await run(['install', '--from', ownerDir, '--target', 'kiro-ide', '-o', 'json']);
    expect(installed.exitCode, installed.stdout).toBe(0);
    expect(await readFile(path.join(kiroDir, 'steering', 'x.prompt.md'), 'utf8')).toBe('# Owned prompt\n');
  };

  it('lets --force install a bundle that shares an agent with an installed one, and moves the agent to it (#758)', async () => {
    expect((await run(['target', 'add', 'kiro-cli', '--type', 'kiro-cli', '-o', 'json'])).exitCode).toBe(0);
    const writeTeam = async (team: string, own: string): Promise<string> => {
      const dir = path.join(workspace, team);
      const files: Record<string, string> = {
        'deployment-manifest.yml': `id: ${team}\nversion: 1.0.0\nname: ${team}\nprompts:\n`
          + '  - id: shared-reviewer\n    name: Shared reviewer\n    file: agents/shared-reviewer.agent.md\n    type: agent\n'
          + `  - id: ${own}\n    name: ${own}\n    file: agents/${own}.agent.md\n    type: agent\n`,
        'agents/shared-reviewer.agent.md': '# Shared reviewer\n',
        [`agents/${own}.agent.md`]: `# ${own}\n`
      };
      for (const [filePath, content] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(dir, filePath)), { recursive: true });
        await writeFile(path.join(dir, filePath), content);
      }
      return dir;
    };
    const teamA = await writeTeam('team-a', 'people');
    const teamB = await writeTeam('team-b', 'org-owner');
    const agents = path.join(workspace, '.kiro', 'agents');
    expect((await run(['install', '--from', teamA, '--target', 'kiro-cli', '-o', 'json'])).exitCode).toBe(0);

    const refused = await run(['install', '--from', teamB, '--target', 'kiro-cli', '-o', 'json']);

    expect(refused.exitCode, refused.stdout).toBe(1);
    expect(refused.stdout).toContain('is owned by bundle team-a');
    expect(await listFiles(agents)).toEqual(['people.agent.md', 'shared-reviewer.agent.md']);

    const forced = await run(['install', '--from', teamB, '--target', 'kiro-cli', '--force', '-o', 'json']);

    expect(forced.exitCode, forced.stdout).toBe(0);
    expect((JSON.parse(forced.stdout) as JsonEnvelope<{ overwritten: unknown[] }>).data.overwritten).toEqual([
      { path: path.join(agents, 'shared-reviewer.agent.md'), reason: 'owned-by-another-bundle', previousOwner: 'team-a' }
    ]);
    expect(await listFiles(agents)).toEqual(['org-owner.agent.md', 'people.agent.md', 'shared-reviewer.agent.md']);

    const removed = await run(['uninstall', '--bundle', 'team-a', '--target', 'kiro-cli', '-o', 'json']);

    expect(removed.exitCode, removed.stdout).toBe(0);
    expect(await listFiles(agents)).toEqual(['org-owner.agent.md', 'shared-reviewer.agent.md']);
  });

  it('does not let --force legacy lockfile replay overwrite another recorded bundle', async () => {
    await installPromptDestinationOwner();
    const promptsDir = path.join(workspace, 'prompt-bundle');
    for (const [filePath, content] of Object.entries(PROMPT_BUNDLE_FILES)) {
      await mkdir(path.dirname(path.join(promptsDir, filePath)), { recursive: true });
      await writeFile(path.join(promptsDir, filePath), content);
    }
    await seedPathRoutedPrompts({ type: 'local', url: promptsDir }, '2.0.0');

    const result = await run([
      'install', '--lockfile', resolveUserConfigPaths(env()).userLockfile,
      '--target', 'kiro-ide', '--force', '-o', 'json'
    ]);

    expect(result.exitCode, result.stdout).toBe(1);
    expect(result.stdout).toContain('owned');
    // The old lockfile cannot take the file from its owner's record entry, so --force does not apply to it (#756).
    const [failure] = (JSON.parse(result.stdout) as JsonEnvelope<{ failures: { hint?: string }[] }>).data.failures;
    expect(failure.hint).toContain('Files owned by prompt-owner are not replaced by a replay of this lockfile, even with `--force`');
    expect(failure.hint).toContain('uninstall that bundle first');
    expect(await readFile(path.join(kiroDir, 'steering', 'x.prompt.md'), 'utf8')).toBe('# Owned prompt\n');
    expect(await readFile(path.join(kiroDir, 'steering', 'keep.prompt.md'), 'utf8')).toBe('# Keep v1\n');
    expect((await readUserLock()).bundles['sample-prompts'].version).toBe('2.0.0');
  });

  it('points a legacy lockfile replay that fails on an unrecorded file to --force (#756)', async () => {
    const promptsDir = path.join(workspace, 'prompt-bundle');
    for (const [filePath, content] of Object.entries(PROMPT_BUNDLE_FILES)) {
      await mkdir(path.dirname(path.join(promptsDir, filePath)), { recursive: true });
      await writeFile(path.join(promptsDir, filePath), content);
    }
    await seedPathRoutedPrompts({ type: 'local', url: promptsDir }, '2.0.0');
    const args = ['install', '--lockfile', resolveUserConfigPaths(env()).userLockfile, '--target', 'kiro-ide'];

    const text = await run(args);

    expect(text.exitCode, text.stdout).toBe(1);
    expect(text.stdout).toContain('already exists and is not recorded');
    expect(text.stdout).toContain('    hint: Re-run with `--force` to overwrite these files; save any local edits first.');

    const forced = await run([...args, '--force', '-o', 'json']);

    expect(forced.exitCode, forced.stdout).toBe(0);
    expect(await readFile(path.join(kiroDir, 'steering', 'keep.prompt.md'), 'utf8')).not.toBe('# Keep v1\n');
    const keep = path.join(kiroDir, 'steering', 'keep.prompt.md');
    const envelope = JSON.parse(forced.stdout) as { warnings?: string[]; data: { overwritten?: unknown[] } };
    expect(envelope.warnings).toContain(`overwrote ${keep} (not in the install record)`);
    expect(envelope.data.overwritten).toContainEqual({ path: keep, reason: 'unrecorded-file' });
  });

  it('does not let --force legacy update overwrite another recorded bundle', async () => {
    await installPromptDestinationOwner();
    await seedPathRoutedPrompts();

    const result = await run([
      'update', '--target', 'kiro-ide', '--lockfile', resolveUserConfigPaths(env()).userLockfile,
      '--no-hub-sync', '--force', '-o', 'json'
    ]);

    expect(result.exitCode, result.stdout).toBe(1);
    expect(result.stdout).toContain('owned');
    expect(result.stdout).toContain('hint: Files owned by prompt-owner are not replaced by an update from this lockfile, even with `--force`');
    expect(await readFile(path.join(kiroDir, 'steering', 'x.prompt.md'), 'utf8')).toBe('# Owned prompt\n');
    expect(await readFile(path.join(kiroDir, 'steering', 'keep.prompt.md'), 'utf8')).toBe('# Keep v1\n');
    expect((await readUserLock()).bundles['sample-prompts'].version).toBe('1.0.0');
  });

  it('update removes a path-routed file the new version places under a new name', async () => {
    await seedPathRoutedPrompts();

    // `--lockfile` naming the old user lockfile keeps today's path: no migration.
    const args = ['update', '--target', 'kiro-ide', '--lockfile', resolveUserConfigPaths(env()).userLockfile, '--no-hub-sync', '-o', 'json'];
    const refused = await run(args);

    expect(refused.exitCode, refused.stdout).toBe(1);
    expect(refused.stdout).toContain('already exists and is not recorded');
    expect(await listFiles(kiroDir)).toEqual(['steering/keep.prompt.md', 'steering/x.md']);

    const updated = await run([...args.slice(0, -2), '--force', ...args.slice(-2)]);

    expect(updated.exitCode, updated.stdout).toBe(0);
    const keep = path.join(kiroDir, 'steering', 'keep.prompt.md');
    const envelope = JSON.parse(updated.stdout) as { status: string; warnings?: string[]; data: { overwritten?: unknown[] } };
    expect(envelope.status).toBe('warning');
    expect(envelope.warnings).toContain(`overwrote ${keep} (not in the install record)`);
    expect(envelope.data.overwritten).toContainEqual({ path: keep, reason: 'unrecorded-file' });
    expect(await listFiles(kiroDir)).toEqual(['steering/keep.prompt.md', 'steering/x.prompt.md']);
    expect(await readFile(path.join(kiroDir, 'steering', 'x.prompt.md'), 'utf8')).toBe('# X v2\n');
    // A file written to the same place by both versions is kept (overwritten).
    expect(await readFile(path.join(kiroDir, 'steering', 'keep.prompt.md'), 'utf8')).toBe('# Keep v2\n');
    expect((await readUserLock()).bundles['sample-prompts'].version).toBe('2.0.0');
  });

  it('re-install removes a path-routed file the new version places under a new name', async () => {
    // Version 1.0.0 lists no items, so both prompts are placed by path.
    const v1Dir = path.join(workspace, 'prompt-bundle-v1');
    for (const [filePath, content] of Object.entries(PROMPT_BUNDLE_V1_FILES)) {
      await mkdir(path.dirname(path.join(v1Dir, filePath)), { recursive: true });
      await writeFile(path.join(v1Dir, filePath), content);
    }
    expect((await run(['install', '--from', v1Dir, '--target', 'kiro-ide', '-o', 'json'])).exitCode).toBe(0);
    expect(await listFiles(kiroDir)).toEqual(['steering/keep.prompt.md', 'steering/x.md']);
    const promptsDir = path.join(workspace, 'prompt-bundle');
    for (const [filePath, content] of Object.entries(PROMPT_BUNDLE_FILES)) {
      await mkdir(path.dirname(path.join(promptsDir, filePath)), { recursive: true });
      await writeFile(path.join(promptsDir, filePath), content);
    }

    const installed = await run(['install', '--from', promptsDir, '--target', 'kiro-ide', '-o', 'json']);

    expect(installed.exitCode, installed.stdout).toBe(0);
    expect(await listFiles(kiroDir)).toEqual(['steering/keep.prompt.md', 'steering/x.prompt.md']);
  });

  it('keeps the user\'s own MCP servers through install and uninstall, and refuses a server name it did not install', async () => {
    await mkdir(path.join(kiroDir, 'settings'), { recursive: true });
    const own = { mcpServers: { mine: { command: 'my-server' } }, other: true };
    await writeFile(path.join(kiroDir, KIRO_MCP), JSON.stringify(own));

    expect((await run(['install', '--from', bundleDir, '--target', 'kiro-ide', '-o', 'json'])).exitCode).toBe(0);
    expect(Object.keys((JSON.parse(await readFile(path.join(kiroDir, KIRO_MCP), 'utf8')) as typeof own).mcpServers).toSorted())
      .toEqual([SERVER_KEY, 'mine']);
    expect((await run(['uninstall', '--bundle', 'sample-skills', '--target', 'kiro-ide', '-o', 'json'])).exitCode).toBe(0);
    expect(JSON.parse(await readFile(path.join(kiroDir, KIRO_MCP), 'utf8'))).toEqual(own);

    await writeFile(path.join(kiroDir, KIRO_MCP), JSON.stringify({ mcpServers: { [SERVER_KEY]: { command: 'hand-written' } } }));
    const refused = await run(['install', '--from', bundleDir, '--target', 'kiro-ide', '-o', 'json']);

    expect(refused.exitCode).not.toBe(0);
    expect(refused.stdout).toContain('RECORD.MCP_CONFLICT');
    expect(JSON.parse(await readFile(path.join(kiroDir, KIRO_MCP), 'utf8'))).toEqual({ mcpServers: { [SERVER_KEY]: { command: 'hand-written' } } });
    // Refused before the bundle's files were written.
    expect(await listFiles(kiroDir)).toEqual([KIRO_MCP]);
  });

  it('writes MCP servers into the MCP file a project layout names, as it places the bundle', async () => {
    await writeFile(path.join(workspace, 'ai-primitives-hub-layouts.yml'), dump({
      layouts: {
        kiro: {
          user: {
            baseDir: '${HOME}/.kiro',
            kindRoutes: { 'prompts/': 'steering/', 'instructions/': 'steering/', 'agents/': 'agents/', 'skills/': 'skills/' },
            mcpConfig: { path: '${HOME}/.kiro/settings/team-mcp.json', serversKey: 'mcpServers', envPlaceholderStyle: 'bare' }
          }
        }
      }
    }));

    const installed = await run(['install', '--from', bundleDir, '--target', 'kiro-ide', '-o', 'json']);

    expect(installed.exitCode, installed.stdout).toBe(0);
    expect(Object.keys((JSON.parse(await readFile(path.join(kiroDir, 'settings', 'team-mcp.json'), 'utf8')) as { mcpServers: object }).mcpServers))
      .toEqual([SERVER_KEY]);
    expect(await listFiles(kiroDir)).not.toContain(KIRO_MCP);
  });

  it('installs to a Kiro repository target under the workspace .kiro directory', async () => {
    const project = path.join(workspace, 'project');
    await mkdir(project, { recursive: true });
    expect((await run([
      'target', 'add', 'kiro-repo', '--type', 'kiro', '--scope', 'repository', '--workspace-root', project, '-o', 'json'
    ])).exitCode).toBe(0);

    const installed = await run(['install', '--from', bundleDir, '--target', 'kiro-repo', '-o', 'json']);

    expect(installed.exitCode, installed.stdout).toBe(0);
    expect(await listFiles(path.join(project, '.kiro'))).toEqual(KIRO_INSTALLED);
  });

  it('rejects the install, writing nothing, when allowedKinds excludes a listed item', async () => {
    expect((await run([
      'target', 'add', 'kiro-skills', '--type', 'kiro', '--allowed-kinds', 'skill', '-o', 'json'
    ])).exitCode).toBe(0);

    const installed = await run(['install', '--from', bundleDir, '--target', 'kiro-skills', '-o', 'json']);

    expect(installed.exitCode).toBe(1);
    expect(installed.stdout).toContain('BUNDLE.UNSUPPORTED_CONTENT');
    expect(await listFiles(kiroDir)).toEqual([]);
  });

  it('installs the same bundle into a VS Code user target', async () => {
    expect((await run(['target', 'add', 'vsc', '--type', 'vscode', '-o', 'json'])).exitCode).toBe(0);

    const installed = await run(['install', '--from', bundleDir, '--target', 'vsc', '-o', 'json']);

    expect(installed.exitCode, installed.stdout).toBe(0);
    const written = (JSON.parse(installed.stdout) as JsonEnvelope<{ written: string[] }>).data.written
      .map((p) => p.split(path.sep).join('/'));
    expect(written.some((p) => p.endsWith('/skills/sample-skill/references/notes.md'))).toBe(true);
    expect(written.some((p) => p.endsWith('/instructions/sample-rules.instructions.md'))).toBe(true);
    expect(written.some((p) => p.endsWith('/instructions/copilot-instructions.instructions.md'))).toBe(true);
    expect(JSON.parse(await readFile(path.join(workspace, '.copilot', 'mcp-config.json'), 'utf8'))).toMatchObject({
      mcpServers: { [SERVER_KEY]: { type: 'http', url: 'https://example.invalid/sse' } }
    });
  });

  it.each(['user', 'repository'] as const)('merges and uninstalls native Copilot MCP servers at %s scope', async (scope) => {
    const project = path.join(workspace, 'project');
    const copilotHome = path.join(workspace, 'custom-copilot-home');
    const config = scope === 'user' ? path.join(copilotHome, 'mcp-config.json') : path.join(project, '.mcp.json');
    const extraEnv = { COPILOT_HOME: copilotHome };
    const existing = { mcpServers: { manual: { type: 'stdio', command: 'my-server', tools: ['read'] } } };
    await mkdir(path.dirname(config), { recursive: true });
    await writeFile(config, JSON.stringify(existing));
    await writeFile(path.join(bundleDir, 'deployment-manifest.yml'), MANIFEST + [
      '    headers:',
      '      Authorization: "Bearer ${env:TEST_MCP_TOKEN}"',
      '    disabled: true',
      '  legacy:',
      '    type: http',
      '    url: https://example.invalid/mcp',
      '    headers:',
      '      Authorization: "Bearer ${input:test-token}"',
      ''
    ].join('\n'));

    const added = await run(['target', 'add', 'vsc', '--type', 'vscode-insiders', '--scope', scope,
      ...(scope === 'repository' ? ['--workspace-root', project] : []), '-o', 'json'], extraEnv);
    expect(added.exitCode, added.stdout).toBe(0);
    const installed = await run(['install', '--from', bundleDir, '--target', 'vsc', '-o', 'json'], extraEnv);
    expect(installed.exitCode, installed.stdout).toBe(0);
    expect(installed.stdout).toContain('${input:');
    expect(installed.stdout).toContain('installed enabled by default');
    expect(installed.stdout).toContain('recommends that it be disabled by default');
    expect(JSON.parse(await readFile(config, 'utf8'))).toEqual({
      mcpServers: {
        ...existing.mcpServers,
        [SERVER_KEY]: {
          type: 'http', url: 'https://example.invalid/sse', tools: ['*'],
          headers: { Authorization: 'Bearer ${TEST_MCP_TOKEN}' }
        }
      }
    });
    const disabledConfig = JSON.parse(await readFile(config, 'utf8')) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    disabledConfig.mcpServers[SERVER_KEY].disabled = true;
    await writeFile(config, JSON.stringify(disabledConfig));
    const reinstalled = await run(['install', '--from', bundleDir, '--target', 'vsc', '-o', 'json'], extraEnv);
    expect(reinstalled.exitCode, reinstalled.stdout).toBe(0);
    expect(JSON.parse(await readFile(config, 'utf8')).mcpServers[SERVER_KEY]).not.toHaveProperty('disabled');

    const removed = await run(['uninstall', '--bundle', 'sample-skills', '--target', 'vsc', '-o', 'json'], extraEnv);
    expect(removed.exitCode, removed.stdout).toBe(0);
    expect(JSON.parse(await readFile(config, 'utf8'))).toEqual(existing);
  });

  it('refuses to write user MCP configuration outside the home tracked by the CLI', async () => {
    const copilotHome = path.join(path.dirname(workspace), `${path.basename(workspace)}-external-mcp`);
    const extraEnv = { COPILOT_HOME: copilotHome };
    const added = await run(['target', 'add', 'vsc', '--type', 'vscode', '-o', 'json'], extraEnv);
    expect(added.exitCode, added.stdout).toBe(0);

    const installed = await run(['install', '--from', bundleDir, '--target', 'vsc', '-o', 'json'], extraEnv);
    expect(installed.exitCode, installed.stdout).toBe(1);
    expect(installed.stdout).toContain('RECORD.PATH_OUTSIDE_ROOT');
    await expect(readFile(path.join(copilotHome, 'mcp-config.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('round-trips profile activate, deactivate and lockfile replay on a Kiro target', async () => {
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
  - id: sample-developer
    name: Sample Developer
    description: One Copilot-layout bundle
    bundles:
      - id: acme-org-sample-skills-sample-skills
        version: latest
        source: sample-collections
        required: true
`);
    expect((await run(['hub', 'add', '--type', 'local', '--location', hubConfigFile, '--id', 'sample-hub', '-o', 'json'])).exitCode).toBe(0);
    expect((await run(['hub', 'use', 'sample-hub', '-o', 'json'])).exitCode).toBe(0);

    const activated = await run(['profile', 'activate', 'sample-developer', '--target', 'kiro-ide', '-o', 'json']);
    expect(activated.exitCode, activated.stdout).toBe(0);
    expect(await listFiles(kiroDir)).toEqual(KIRO_INSTALLED);
    // Profile activation records into the shared user record, like `install`.
    const userRecord = userRecordPath(env());
    const recordCopy = await readFile(userRecord, 'utf8');

    const deactivated = await run(['profile', 'deactivate', '-o', 'json']);
    expect(deactivated.exitCode, deactivated.stdout).toBe(0);
    expect(await listFiles(kiroDir)).toEqual([]);

    await writeFile(userRecord, recordCopy);
    const replayed = await run(['install', '--lockfile', userRecord, '--target', 'kiro-ide', '-o', 'json']);
    expect(replayed.exitCode, replayed.stdout).toBe(0);
    expect(await listFiles(kiroDir)).toEqual(KIRO_INSTALLED);

    // The record lists where each file landed, so it removes them again.
    const removed = await run(['uninstall', '--lockfile', userRecord, '--target', 'kiro-ide', '-o', 'json']);
    expect(removed.exitCode, removed.stdout).toBe(0);
    expect(await listFiles(kiroDir)).toEqual([]);
  });
});

/**
 * Skills nested below a shared group directory (`skills/<group>/<skill>/`,
 * issue #701) each install under their own name, and uninstall removes them.
 */
describe('manifest-driven placement of nested skills', () => {
  const NESTED_FILES: Record<string, string> = {
    'deployment-manifest.yml': `id: nested-skills
version: 1.0.0
name: Nested Skills
prompts:
  - id: alpha
    name: Alpha
    file: skills/group/alpha/SKILL.md
    type: skill
  - id: beta
    name: Beta
    file: skills/group/beta/SKILL.md
    type: skill
`,
    'skills/group/alpha/SKILL.md': '# Alpha\n',
    'skills/group/alpha/scripts/run.sh': '#!/bin/sh\n',
    'skills/group/beta/SKILL.md': '# Beta\n'
  };
  const SKILL_PATHS = ['alpha/SKILL.md', 'alpha/scripts/run.sh', 'beta/SKILL.md'];

  let workspace: string;
  let bundleDir: string;

  const run = async (argv: string[]): Promise<{ exitCode: number; stdout: string }> => {
    const ctx = createTestContext({
      cwd: workspace,
      fs: new NodeFileSystem(),
      env: { HOME: workspace, USERPROFILE: workspace, XDG_CONFIG_HOME: path.join(workspace, 'xdg-config') }
    });
    const exitCode = await runCli(argv, {
      ctx,
      tokens: { getToken: async () => undefined },
      commandClasses: [TargetAddCommand, InstallCommand, UninstallCommand],
      commands: [],
      name: 'test',
      version: 'test'
    });
    return { exitCode, stdout: ctx.stdout.captured() };
  };

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'cli-nested-skills-test-'));
    bundleDir = path.join(workspace, 'bundle');
    for (const [filePath, content] of Object.entries(NESTED_FILES)) {
      await mkdir(path.dirname(path.join(bundleDir, filePath)), { recursive: true });
      await writeFile(path.join(bundleDir, filePath), content);
    }
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it.each([
    { scope: 'user', skillsDir: (): string => path.join(workspace, '.copilot', 'skills') },
    { scope: 'repository', skillsDir: (): string => path.join(workspace, 'project', '.github', 'skills') }
  ])('installs each skill under its own name on a VS Code $scope target and uninstall removes them', async ({ scope, skillsDir }) => {
    const project = path.join(workspace, 'project');
    await mkdir(project, { recursive: true });
    const added = await run(['target', 'add', 'vsc', '--type', 'vscode', '--scope', scope,
      ...(scope === 'repository' ? ['--workspace-root', project] : []), '-o', 'json']);
    expect(added.exitCode, added.stdout).toBe(0);

    const installed = await run(['install', '--from', bundleDir, '--target', 'vsc', '-o', 'json']);

    expect(installed.exitCode, installed.stdout).toBe(0);
    expect(await listFiles(skillsDir())).toEqual(SKILL_PATHS);
    expect(await readFile(path.join(skillsDir(), 'beta', 'SKILL.md'), 'utf8')).toBe('# Beta\n');

    const removed = await run(['uninstall', '--bundle', 'nested-skills', '--target', 'vsc', '-o', 'json']);

    expect(removed.exitCode, removed.stdout).toBe(0);
    expect(await listFiles(skillsDir())).toEqual([]);
  });
});
