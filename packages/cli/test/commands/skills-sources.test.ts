/**
 * Installing skills from `skills` and `local-skills` sources:
 * `install <skill> --source` places the skill like a bundled one (#740),
 * and `profile install` and record replay install from both source types.
 */
import {
  createHash,
} from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  HttpClient,
  HttpResponse,
} from '@ai-primitives-hub/core';
import {
  NodeFileSystem,
  SkillsBundleResolver,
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
  fetchFilesForSource,
  githubApiFor,
  InstallCommand,
} from '../../src/commands/install';
import {
  ProfileInstallCommand,
} from '../../src/commands/profile';
import {
  TargetAddCommand,
} from '../../src/commands/target-add';
import {
  UpdateCommand,
} from '../../src/commands/update';
import {
  createTestContext,
  runCli,
} from '../../src/framework';
import {
  initGitRoot,
  readRecord,
} from '../helpers/install-record-fixtures';

const SKILL_MD = '---\nname: My Skill\ndescription: Does things\n---\n# My Skill\n';
const REMOTE_SKILL_MD = '---\nname: Remote Skill\ndescription: From GitHub\n---\n# Remote Skill\n';
const RAW = 'https://raw.githubusercontent.com/owner/repo/dev/skills/remote-skill/SKILL.md';

const response = (url: string, statusCode: number, body: string): HttpResponse => ({
  statusCode, body: new TextEncoder().encode(body), finalUrl: url, headers: {}
});

/** What GitHub serves as `skills/remote-skill/SKILL.md`; a test may change it. */
let remoteSkillMd = REMOTE_SKILL_MD;

/** GitHub serving `skills/remote-skill/SKILL.md` on branch `dev` of `owner/repo`, with its blob sha. */
const http: HttpClient = {
  fetch: (request) => {
    if (request.url === 'https://api.github.com/repos/owner/repo/contents/skills/remote-skill?ref=dev') {
      const sha = createHash('sha1').update(remoteSkillMd).digest('hex');
      return Promise.resolve(response(request.url, 200, JSON.stringify([
        { name: 'SKILL.md', path: 'skills/remote-skill/SKILL.md', sha, type: 'file', download_url: RAW, url: 'https://api/skill' }
      ])));
    }
    if (request.url === RAW) {
      return Promise.resolve(response(request.url, 200, remoteSkillMd));
    }
    return Promise.resolve(response(request.url, 404, 'Not Found'));
  }
};

describe('install from skills and local-skills sources', () => {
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
      http,
      tokens: { getToken: () => Promise.resolve(undefined) },
      commandClasses: [TargetAddCommand, HubAddCommand, InstallCommand, ProfileInstallCommand, UpdateCommand],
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
  - id: remote-skills
    name: Remote Skills
    type: skills
    url: https://github.com/owner/repo
    enabled: true
    priority: 0
    config:
      branch: dev
profiles:
  - id: skills-profile
    name: Skills
    description: Skills from both source types
    bundles:
      - id: local-skills-skills-repo-my-skill
        version: latest
        source: skills-src
        required: true
      - id: skills-owner-repo-remote-skill
        version: latest
        source: remote-skills
        required: true
`);
    expect((await run(['hub', 'add', '--type', 'local', '--location', hubConfigFile, '--id', 'skills-hub', '-o', 'json'])).exitCode).toBe(0);
  });

  afterEach(async () => {
    remoteSkillMd = REMOTE_SKILL_MD;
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

  it('records a skill at its content version, and update installs an edited skill (#771)', async () => {
    expect((await run(['target', 'add', 'ws', '--type', 'vscode', '--scope', 'repository', '--workspace-root', repoRoot, '-o', 'json'])).exitCode).toBe(0);
    const installed = path.join(repoRoot, '.github', 'skills', 'my-skill', 'SKILL.md');
    const versionOf = async (): Promise<string> =>
      (await readRecord<{ bundles: Record<string, { tools: Record<string, { version: string }> }> }>(repoRoot)).bundles['my-skill'].tools.vscode.version;

    expect((await run(['install', 'my-skill', '--source', 'skills-src', '--target', 'ws', '-o', 'json'])).exitCode).toBe(0);
    const before = await versionOf();
    await writeFile(path.join(skillsRepo, 'skills', 'my-skill', 'SKILL.md'), `${SKILL_MD}Edited.\n`);
    const update = await run(['update', '-o', 'json']);

    expect(before).toMatch(/^hash:[0-9a-f]{64}$/);
    expect(update.exitCode, update.stdout).toBe(0);
    expect(await readFile(installed, 'utf8')).toBe(`${SKILL_MD}Edited.\n`);
    expect(await versionOf()).not.toBe(before);
  });

  it('update installs a skill changed on GitHub (#771)', async () => {
    expect((await run(['target', 'add', 'ws', '--type', 'vscode', '--scope', 'repository', '--workspace-root', repoRoot, '-o', 'json'])).exitCode).toBe(0);
    const installed = path.join(repoRoot, '.github', 'skills', 'remote-skill', 'SKILL.md');
    expect((await run(['install', 'skills-owner-repo-remote-skill', '--source', 'remote-skills', '--target', 'ws', '-o', 'json'])).exitCode).toBe(0);

    const unchanged = await run(['update', '-o', 'json']);
    remoteSkillMd = `${REMOTE_SKILL_MD}Changed.\n`;
    const changed = await run(['update', '-o', 'json']);

    expect(JSON.parse(unchanged.stdout).data.updated, unchanged.stdout).toBe(0);
    expect(JSON.parse(changed.stdout).data.updated, changed.stdout).toBe(1);
    expect(await readFile(installed, 'utf8')).toBe(`${REMOTE_SKILL_MD}Changed.\n`);
  });

  it('profile install and record replay install from skills and local-skills sources', async () => {
    expect((await run(['target', 'add', 'ws', '--type', 'vscode', '--scope', 'repository', '--workspace-root', repoRoot, '-o', 'json'])).exitCode).toBe(0);
    const local = path.join(repoRoot, '.github', 'skills', 'my-skill', 'SKILL.md');
    const remote = path.join(repoRoot, '.github', 'skills', 'remote-skill', 'SKILL.md');

    const result = await run(['profile', 'install', 'skills-profile', '--target', 'ws', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(await readFile(local, 'utf8')).toBe(SKILL_MD);
    expect(await readFile(remote, 'utf8')).toBe(REMOTE_SKILL_MD);
    const record = await readRecord<{ bundles: Record<string, unknown> }>(repoRoot);
    expect(Object.keys(record.bundles).toSorted()).toEqual(['local-skills-skills-repo-my-skill', 'skills-owner-repo-remote-skill']);

    await rm(path.join(repoRoot, '.github'), { recursive: true });
    const replay = await run(['install', '-o', 'json']);

    expect(replay.exitCode, replay.stdout).toBe(0);
    expect(await readFile(local, 'utf8')).toBe(SKILL_MD);
    expect(await readFile(remote, 'utf8')).toBe(REMOTE_SKILL_MD);
  });
});

describe('fetchFilesForSource for a skills source', () => {
  const tokens = { getToken: () => Promise.resolve(undefined) };
  const source = { type: 'skills', url: 'https://github.com/owner/repo', branch: 'dev' };
  const bundleId = 'skills-owner-repo-remote-skill';
  const entry = (checksum?: string) => ({
    version: '0.0.0', sourceId: 'remote-skills', sourceType: 'skills', installedAt: '', files: [], ...(checksum === undefined ? {} : { checksum })
  });
  const fetch = (checksum?: string): ReturnType<typeof fetchFilesForSource> => fetchFilesForSource(
    source, bundleId, entry(checksum), http, tokens, createTestContext({ cwd: os.tmpdir(), fs: new NodeFileSystem(), env: {} }), false
  );

  it('checks the archive checksum a lockfile entry recorded, and still replays an entry without one', async () => {
    const skill = await new SkillsBundleResolver({ repoSlug: 'owner/repo', ref: 'dev', githubApi: githubApiFor(http, tokens) })
      .resolve({ bundleId, bundleVersion: '0.0.0' });
    const locked = createHash('sha256').update(skill?.inlineBytes ?? new Uint8Array()).digest('hex');

    expect((await fetch())?.has('skills/remote-skill/SKILL.md')).toBe(true);
    expect((await fetch(locked))?.has('skills/remote-skill/SKILL.md')).toBe(true);
    expect(await fetch('0'.repeat(64))).toBeNull();
  });
});
