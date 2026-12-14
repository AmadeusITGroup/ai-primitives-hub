import {
  execFileSync,
} from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  rm,
  symlink,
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
  CollectionValidateCommand,
} from '../../src/commands/collection-validate';
import {
  PrimitiveValidateCommand,
} from '../../src/commands/primitive-validate';
import {
  createTestContext,
  runCli,
} from '../../src/framework';

// Each test runs several Git commands on a fixture repository, which takes
// several seconds on Windows runners: above Vitest's 5 s default.
describe('PR mode for collection and primitive validation', { timeout: 30_000 }, () => {
  let root: string;
  let base: string;
  // Isolate fixture Git from inherited repository variables and the developer's signing setup.
  const git = (...args: string[]): string => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: root, encoding: 'utf8', env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
  }).trim();
  const commit = (message: string): string => {
    git('add', '-A');
    git('-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const run = async (args: string[], cwd = root) => {
    const ctx = createTestContext({ cwd, fs: new NodeFileSystem(), env: {} });
    const exitCode = await runCli([...args, '-o', 'json'], {
      ctx, name: 'ai-primitives-hub', version: 'test', commands: [], commandClasses: [CollectionValidateCommand, PrimitiveValidateCommand]
    });
    return { exitCode, data: JSON.parse(ctx.stdout.captured() || '{}').data, stderr: ctx.stderr.captured() };
  };
  const collection = (id: string, author: string) =>
    `id: ${id}\nname: ${id}\ndescription: Test collection\nauthor: ${author}\nversion: 1.0.0\nitems:\n  - path: prompts/${id}.prompt.md\n    kind: prompt\n`;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'cli-pr-mode-'));
    git('init', '--quiet');
    git('config', 'user.name', 'PR Test');
    git('config', 'user.email', 'pr@example.invalid');
    await mkdir(path.join(root, 'collections'));
    await mkdir(path.join(root, 'prompts'));
    // Baseline: one collection with an empty author, which only a full run would report.
    await writeFile(path.join(root, 'collections/old.collection.yml'), collection('old', '""'));
    await writeFile(path.join(root, 'prompts/old.prompt.md'), '---\ndescription: Old\n---\n');
    await writeFile(path.join(root, 'prompts/legacy.prompt.md'), 'no frontmatter');
    base = commit('base');
  });
  afterEach(async () => {
    // Windows can briefly keep a just-exited Git process's handles open.
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('collection validate reports only collections the PR touched', async () => {
    await writeFile(path.join(root, 'collections/new.collection.yml'), collection('new', '""'));
    await writeFile(path.join(root, 'prompts/new.prompt.md'), '---\ndescription: New\n---\n');
    const head = commit('add collection');
    const result = await run(['collection', 'validate', '--base-ref', base, '--head-ref', head]);
    expect(result.exitCode).toBe(1);
    expect(result.data.findings).toContainEqual(expect.objectContaining({ ruleId: 'COL003', file: 'collections/new.collection.yml' }));
    // The baseline collection's empty author is not reported: the PR did not touch it.
    expect(JSON.stringify(result.data.findings)).not.toContain('old.collection.yml');
    expect(result.data.prScope).toMatchObject({ validated: ['collections/new.collection.yml'] });
  });

  it('primitive validate refuses PR mode outside the Git repository root', async () => {
    await writeFile(path.join(root, 'prompts/new.prompt.md'), 'no frontmatter');
    const head = commit('add prompt');
    const result = await run(['primitive', 'validate', '--base-ref', base, '--head-ref', head], path.join(root, 'prompts'));
    expect(result.exitCode).toBe(1);
    expect(result.data.findings).toEqual([expect.objectContaining({ ruleId: 'VAL001', message: expect.stringContaining('Git repository root') })]);
  });

  it('collection validate passes when the PR touches no collection', async () => {
    await writeFile(path.join(root, 'README.md'), 'docs');
    const head = commit('docs');
    const result = await run(['collection', 'validate', '--base-ref', base, '--head-ref', head]);
    expect(result).toMatchObject({ exitCode: 0, data: { verdict: 'pass', findings: [], prScope: { validated: [] } } });
  });

  it('collection validate accepts --root for a repository elsewhere', async () => {
    const result = await run(['collection', 'validate', '--governance', '--root', root], os.tmpdir());
    expect(result.data.findings).toContainEqual(expect.objectContaining({ ruleId: 'COL003', file: 'collections/old.collection.yml' }));
  });

  it('primitive validate checks only changed primitives', async () => {
    await writeFile(path.join(root, 'prompts/broken.prompt.md'), 'no frontmatter');
    const head = commit('add prompt');
    const result = await run(['primitive', 'validate', '--base-ref', base, '--head-ref', head]);
    expect(result.data.findings.map((f: { file: string }) => f.file)).toEqual(['prompts/broken.prompt.md']);
    expect(result.data.prScope.validated).toEqual(['prompts/broken.prompt.md']);
  });

  it('refuses PR mode when the checkout is not at --head-ref', async () => {
    await writeFile(path.join(root, 'prompts/x.prompt.md'), 'x');
    const head = commit('head');
    git('checkout', '--quiet', base);
    const result = await run(['primitive', 'validate', '--base-ref', base, '--head-ref', head]);
    expect(result.exitCode).toBe(1);
    expect(result.data.findings[0].message).toContain('not at --head-ref');
  });

  it.each([undefined, 'policy.yml'])('uses merge-base primitive policy rather than head relaxations: %s', async (policy) => {
    await writeFile(path.join(root, policy ?? 'hub-governance.yml'), 'rules:\n  PRM001:\n    severity: error\n');
    const policyBase = commit('enforce prompt validation');
    await writeFile(path.join(root, policy ?? 'hub-governance.yml'), 'rules:\n  PRM001:\n    enabled: false\n');
    await writeFile(path.join(root, 'prompts/broken.prompt.md'), 'no frontmatter');
    const head = commit('relax policy and add invalid prompt');
    const result = await run(['primitive', 'validate', '--base-ref', policyBase, '--head-ref', head,
      ...(policy === undefined ? [] : ['--policy', policy])]);
    expect(result.exitCode).toBe(1);
    expect(result.data.findings).toContainEqual(expect.objectContaining({ ruleId: 'PRM001', severity: 'error' }));
  });

  it.each([[[]], [['--kind', 'prompt']]])('fails a changed dangling primitive symlink with PTH001: %j', async (kind: string[]) => {
    await symlink('missing.md', path.join(root, 'prompts/dangling.prompt.md'));
    const head = commit('add dangling link');
    const result = await run(['primitive', 'validate', ...kind, '--base-ref', base, '--head-ref', head, 'prompts/dangling.prompt.md']);
    expect(result.exitCode).toBe(1);
    expect(result.data.findings).toContainEqual(expect.objectContaining({ ruleId: 'PTH001', severity: 'error', file: 'prompts/dangling.prompt.md' }));
  });

  it('does not validate deleted primitives, but revalidates skills when supporting files are deleted', async () => {
    await mkdir(path.join(root, 'skills/example'), { recursive: true });
    await writeFile(path.join(root, 'skills/example/SKILL.md'), 'no frontmatter');
    await writeFile(path.join(root, 'skills/example/reference.txt'), 'Reference');
    const skillBase = commit('add skill');
    await rm(path.join(root, 'prompts/legacy.prompt.md'));
    await rm(path.join(root, 'skills/example/reference.txt'));
    const head = commit('delete primitive and skill asset');
    const result = await run(['primitive', 'validate', '--base-ref', skillBase, '--head-ref', head]);
    expect(result.data.prScope.validated).toEqual(['skills/example/SKILL.md']);
    expect(result.data.findings).toContainEqual(expect.objectContaining({ ruleId: 'SKL001' }));
    expect(result.data.findings.some((finding: { ruleId: string }) => finding.ruleId === 'PTH001')).toBe(false);
  });

  it('requires a path outside PR mode', async () => {
    const result = await run(['primitive', 'validate']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('--base-ref');
  });
});
