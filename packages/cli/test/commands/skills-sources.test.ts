/**
 * Installing skills from `local-skills` sources: `install <skill> --source`
 * places the skill like a bundled one (#740).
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

const SKILL_MD = '---\nname: My Skill\ndescription: Does things\n---\n# My Skill\n';

describe('install from a local-skills source', () => {
  let workspace: string;
  let repoRoot: string;
  let skillsRepo: string;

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
      commandClasses: [TargetAddCommand, HubAddCommand, InstallCommand],
      commands: [],
      name: 'test',
      version: 'test'
    });
    return { exitCode, stdout: ctx.stdout.captured() };
  };

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'cli-skills-sources-'));
    repoRoot = path.join(workspace, 'repo');
    skillsRepo = path.join(workspace, 'skills-repo');
    await mkdir(repoRoot, { recursive: true });
    await initGitRoot(repoRoot);
    await mkdir(path.join(skillsRepo, 'skills', 'my-skill', 'scripts'), { recursive: true });
    await writeFile(path.join(skillsRepo, 'skills', 'my-skill', 'SKILL.md'), SKILL_MD);
    await writeFile(path.join(skillsRepo, 'skills', 'my-skill', 'scripts', 'run.sh'), 'echo run\n');
    const hubConfigFile = path.join(workspace, 'hub-config.yml');
    await writeFile(hubConfigFile, `version: 1.0.0
metadata:
  name: Skills Hub
  description: Hub with a local skills source
  maintainer: test
  updatedAt: '2026-01-01T00:00:00Z'
sources:
  - id: skills-src
    name: Skills
    type: local-skills
    url: ${skillsRepo}
    enabled: true
    priority: 0
profiles: []
`);
    expect((await run(['hub', 'add', '--type', 'local', '--location', hubConfigFile, '--id', 'skills-hub', '-o', 'json'])).exitCode).toBe(0);
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it.each([
    { type: 'vscode', folder: '.github' },
    { type: 'claude-code', folder: '.claude' }
  ])('writes and records the skill folder on a $type repository target (#740)', async ({ type, folder }) => {
    expect((await run(['target', 'add', 'ws', '--type', type, '--scope', 'repository', '--workspace-root', repoRoot, '-o', 'json'])).exitCode).toBe(0);

    const result = await run(['install', 'my-skill', '--source', 'skills-src', '--target', 'ws', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    const skillDir = path.join(repoRoot, folder, 'skills', 'my-skill');
    expect(await readFile(path.join(skillDir, 'SKILL.md'), 'utf8')).toBe(SKILL_MD);
    expect(await readFile(path.join(skillDir, 'scripts', 'run.sh'), 'utf8')).toBe('echo run\n');
    const record = await readRecord<{ bundles: Record<string, { tools: Record<string, { files: { path: string }[] }> }> }>(repoRoot);
    expect(record.bundles['my-skill'].tools[type].files.map((file) => file.path).toSorted()).toEqual([
      `${folder}/skills/my-skill/SKILL.md`,
      `${folder}/skills/my-skill/scripts/run.sh`
    ]);
  });
});
