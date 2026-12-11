/**
 * Tests for infra/writers/repo-scope-writer.ts.
 *
 * Ported from the reference branch's real-tempdir-backed test to use
 * this suite's established `InMemoryFileSystem` double instead (per
 * `test/AGENTS.md`'s "test behavior not implementation" rule — same
 * assertions, faster + no real disk IO).
 */
import {
  statSync,
} from 'node:fs';
import * as path from 'node:path';
import type {
  Target,
} from '@ai-primitives-hub/core';
import {
  withFileMode,
} from '@ai-primitives-hub/core';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import {
  createGovernedReleaseArchive,
  createLegacyReleaseArchive,
} from '../../../core/test/fixtures/release-archives';
import {
  NodeFileSystem,
} from '../../src/fs/node-filesystem';
import {
  RepositoryScopeWriter,
  RepositoryScopeWriterAdapter,
} from '../../src/writers/repo-scope-writer';
import {
  InMemoryFileSystem,
} from '../helpers/in-memory-filesystem';
import {
  createTempDir,
} from '../helpers/temp-dir';

const WORKSPACE_ROOT = '/workspace';

const SAMPLE_MANIFEST = `id: test-bundle
version: 1.0.0
name: Test Bundle
description: A test bundle
prompts:
  - id: test-prompt
    file: prompts/test.md
    type: prompt
instructions:
  - id: test-instruction
    file: instructions/test.md
    type: instruction
agents:
  - id: test-agent
    file: agents/test.md
    type: agent
skills:
  - id: test-skill
    file: skills/test-skill/skill.json
    type: skill`;

describe('RepositoryScopeWriter', () => {
  it('writes prompts to .github/prompts/', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(SAMPLE_MANIFEST)],
      ['prompts/test.md', new TextEncoder().encode('# Test Prompt')]
    ]);

    const result = await writer.write(files);

    const expected = path.join(WORKSPACE_ROOT, '.github', 'prompts', 'test.md');
    expect(result.written).toContain(expected);
    expect(await fs.exists(expected)).toBe(true);
  });

  it('restores a previously existing prompt when a later repository write fails', async () => {
    const firstPath = path.join(WORKSPACE_ROOT, '.github', 'prompts', 'first.md');
    const secondPath = path.join(WORKSPACE_ROOT, '.github', 'prompts', 'second.md');
    class FailingFileSystem extends InMemoryFileSystem {
      public override async writeFileBytes(filePath: string, bytes: Uint8Array): Promise<void> {
        if (filePath === secondPath) {
          throw new Error('injected write failure');
        }
        await super.writeFileBytes(filePath, bytes);
      }
    }
    const fs = new FailingFileSystem();
    fs.seed(firstPath, '# Original prompt\n');
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(`id: rollback-test
version: 1.0.0
name: Rollback Test
prompts:
  - id: first
    file: prompts/first.md
    type: prompt
  - id: second
    file: prompts/second.md
    type: prompt`)],
      ['prompts/first.md', new TextEncoder().encode('# Replacement prompt\n')],
      ['prompts/second.md', new TextEncoder().encode('# Failing prompt\n')]
    ]);

    await expect(writer.write(files)).rejects.toThrow('injected write failure');

    expect(await fs.readFile(firstPath)).toBe('# Original prompt\n');
    expect(await fs.exists(secondPath)).toBe(false);
  });

  it('preserves the write error when removing new exclusions also fails', async () => {
    const exclusion = {
      listExcluded: (): Promise<string[]> => Promise.resolve([]),
      add: (): Promise<void> => Promise.reject(new Error('injected exclusion add failure')),
      remove: (): Promise<void> => Promise.reject(new Error('injected exclusion cleanup failure'))
    };
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({
      fs,
      workspaceRoot: WORKSPACE_ROOT,
      commitMode: 'local-only',
      exclusion
    });
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(SAMPLE_MANIFEST)],
      ['prompts/test.md', new TextEncoder().encode('# Test Prompt')]
    ]);

    await expect(writer.write(files)).rejects.toThrow(
      'injected exclusion add failure; rollback also failed: injected exclusion cleanup failure'
    );
  });

  it('does not remove an existing destination when snapshot capture fails', async () => {
    const targetPath = path.join(WORKSPACE_ROOT, '.github', 'prompts', 'first.md');
    class SnapshotFailureFileSystem extends InMemoryFileSystem {
      public override async readFileBytes(filePath: string): Promise<Uint8Array> {
        if (filePath === targetPath) {
          throw new Error('injected snapshot failure');
        }
        return super.readFileBytes(filePath);
      }
    }
    const fs = new SnapshotFailureFileSystem();
    fs.seed(targetPath, '# Existing prompt\n');
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(`id: snapshot-failure
version: 1.0.0
name: Snapshot Failure
prompts:
  - id: first
    file: prompts/first.md
    type: prompt`)],
      ['prompts/first.md', new TextEncoder().encode('# Replacement prompt\n')]
    ]);

    await expect(writer.write(files)).rejects.toThrow('injected snapshot failure');

    expect(await fs.readFile(targetPath)).toBe('# Existing prompt\n');
  });

  it.each(['skill', 'skills'])('keeps a %s item whose id leaves the skills folder out of preflight and write', async (type) => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(`id: escape
version: 1.0.0
name: Escape
prompts:
  - id: ../../outside
    file: skills/x/SKILL.md
    type: ${type}`)],
      ['skills/x/SKILL.md', new TextEncoder().encode('# Skill\n')]
    ]);

    const plan = await writer.preflight(files);
    const result = await writer.write(files);

    expect(plan.writable).toEqual([]);
    expect(result.written).toEqual([]);
    expect(result.skipped).toEqual(['skills/x/SKILL.md']);
    expect(await fs.exists(path.join(WORKSPACE_ROOT, 'outside', 'SKILL.md'))).toBe(false);
  });

  it('writes canonical collection items to the repository target', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const manifest = `id: collection-bundle
version: 1.0.0
name: Collection Bundle
items:
  - path: prompts/hello.prompt.md
    kind: prompt`;
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(manifest)],
      ['prompts/hello.prompt.md', new TextEncoder().encode('# Hello')]
    ]);

    const result = await writer.write(files);

    const expected = path.join(WORKSPACE_ROOT, '.github', 'prompts', 'hello.prompt.md');
    expect(result.written).toContain(expected);
    expect(await fs.exists(expected)).toBe(true);
  });

  it('uses canonical items once for governed manifests with a legacy projection', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const manifest = `formatVersion: 1
id: collection-bundle
version: 1.0.0
name: Collection Bundle
items:
  - id: hello
    path: prompts/hello.prompt.md
    kind: prompt
prompts:
  - id: hello
    file: prompts/hello.prompt.md
    type: prompt`;
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(manifest)],
      ['prompts/hello.prompt.md', new TextEncoder().encode('# Hello')]
    ]);

    const result = await writer.write(files);

    expect(result.writtenBundlePaths).toEqual(['prompts/hello.prompt.md']);
    expect(result.written).toHaveLength(1);
  });

  it('routes the complete legacy archive fixture through its legacy projection', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const result = await writer.write(createLegacyReleaseArchive({ id: 'legacy-bundle' }));

    expect(result.writtenBundlePaths).toEqual(['prompts/hello.prompt.md']);
    expect(result.written).toEqual([
      path.join(WORKSPACE_ROOT, '.github', 'prompts', 'hello.prompt.md')
    ]);
  });

  it('routes only canonical installable items from the complete governed archive fixture', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const result = await writer.write(createGovernedReleaseArchive({ id: 'governed-bundle' }));

    expect(result.writtenBundlePaths).toEqual(['prompts/hello.prompt.md']);
    expect(result.written).toEqual([
      path.join(WORKSPACE_ROOT, '.github', 'prompts', 'hello.prompt.md')
    ]);
  });

  it('writes instructions to .github/instructions/', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(SAMPLE_MANIFEST)],
      ['instructions/test.md', new TextEncoder().encode('# Test Instruction')]
    ]);

    const result = await writer.write(files);

    const expected = path.join(WORKSPACE_ROOT, '.github', 'instructions', 'test.md');
    expect(result.written).toContain(expected);
    expect(await fs.exists(expected)).toBe(true);
  });

  it('writes instructions with plural "instructions" type to .github/instructions/', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const manifest = `id: test-bundle
version: 1.0.0
name: Test
instructions:
  - id: test-instruction
    file: instructions/test.md
    type: instructions`;

    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(manifest)],
      ['instructions/test.md', new TextEncoder().encode('# Test Instruction')]
    ]);

    const result = await writer.write(files);

    const expected = path.join(WORKSPACE_ROOT, '.github', 'instructions', 'test.md');
    expect(result.written).toContain(expected);
    expect(await fs.exists(expected)).toBe(true);
  });

  it('writes chatmode items to .github/agents/', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const manifest = `id: test-bundle
version: 1.0.0
name: Test
prompts:
  - id: review-mode
    file: chat-modes/review.chatmode.md
    type: chatmode`;
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(manifest)],
      ['chat-modes/review.chatmode.md', new TextEncoder().encode('# Review')]
    ]);

    const result = await writer.write(files);

    const expected = path.join(WORKSPACE_ROOT, '.github', 'agents', 'review.chatmode.md');
    expect(result.written).toContain(expected);
    expect(await fs.exists(expected)).toBe(true);
  });

  it('writes agents to .github/agents/', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(SAMPLE_MANIFEST)],
      ['agents/test.md', new TextEncoder().encode('# Test Agent')]
    ]);

    const result = await writer.write(files);

    const expected = path.join(WORKSPACE_ROOT, '.github', 'agents', 'test.md');
    expect(result.written).toContain(expected);
    expect(await fs.exists(expected)).toBe(true);
  });

  it('writes skills to .github/skills/<skill-id>/', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(SAMPLE_MANIFEST)],
      ['skills/test-skill/skill.json', new TextEncoder().encode('{"name": "Test Skill"}')],
      ['skills/test-skill/api.ts', new TextEncoder().encode('// API code')]
    ]);

    const result = await writer.write(files);

    const skillDir = path.join(WORKSPACE_ROOT, '.github', 'skills', 'test-skill');
    expect(result.skillDirs).toContain(skillDir);
    expect(await fs.exists(path.join(skillDir, 'skill.json'))).toBe(true);
    expect(await fs.exists(path.join(skillDir, 'api.ts'))).toBe(true);
  });

  it.each(['.apm/', '.github/'])('writes manifest-selected %s skills and their resources', async (prefix) => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const skillPath = `${prefix}skills/test-skill/skill.json`;
    const resourcePath = `${prefix}skills/test-skill/references/data.bin`;
    const files = new Map([
      ['deployment-manifest.yml', new TextEncoder().encode(SAMPLE_MANIFEST.replace('skills/test-skill/skill.json', skillPath))],
      [skillPath, new TextEncoder().encode('{"name":"Selected skill"}')],
      [resourcePath, new Uint8Array([0, 255, 1])],
      [`${prefix}skills/test-skill-other/SKILL.md`, new TextEncoder().encode('Do not copy this sibling')]
    ]);

    const preflight = await writer.preflight(files, ['skill']);
    const result = await writer.write(files, ['skill']);

    expect(preflight.writable.toSorted()).toEqual([skillPath, resourcePath].toSorted());
    expect(result.writtenBundlePaths?.toSorted()).toEqual(preflight.writable.toSorted());
    const skillDir = path.join(WORKSPACE_ROOT, '.github', 'skills', 'test-skill');
    expect(await fs.readFile(path.join(skillDir, 'skill.json'))).toBe('{"name":"Selected skill"}');
    expect(await fs.readFileBytes(path.join(skillDir, 'references', 'data.bin'))).toEqual(new Uint8Array([0, 255, 1]));
    expect(await fs.exists(path.join(WORKSPACE_ROOT, '.github', 'skills', 'test-skill-other'))).toBe(false);
  });

  it('returns empty result when manifest is missing', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const files = new Map<string, Uint8Array>([
      ['prompts/test.md', new TextEncoder().encode('# Test Prompt')]
    ]);

    const result = await writer.write(files);

    expect(result.written).toEqual([]);
    expect(result.skipped).toEqual([]);
    expect(result.skillDirs).toEqual([]);
  });

  it('adds files to .git/info/exclude in local-only mode', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'local-only' });

    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(SAMPLE_MANIFEST)],
      ['prompts/test.md', new TextEncoder().encode('# Test Prompt')]
    ]);

    await writer.write(files);

    const excludePath = path.join(WORKSPACE_ROOT, '.git', 'info', 'exclude');
    expect(await fs.exists(excludePath)).toBe(true);
    expect(await fs.readFile(excludePath)).toContain('# Prompt Registry (local)');
  });

  it('keeps existing local-only exclusions for files restored by rollback', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'local-only' });
    const filePath = path.join(WORKSPACE_ROOT, '.github', 'prompts', 'test.md');
    const excludePath = path.join(WORKSPACE_ROOT, '.git', 'info', 'exclude');
    fs.seed(filePath, '# Original prompt\n');
    fs.seed(excludePath, '# Prompt Registry (local)\n.github/prompts/test.md\n');
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(SAMPLE_MANIFEST)],
      ['prompts/test.md', new TextEncoder().encode('# Replacement prompt\n')]
    ]);

    const result = await writer.write(files);
    expect(result.written).toContain(filePath);
    await writer.removeInstalledFile('prompts/test.md');
    expect(await fs.readFile(excludePath)).not.toContain('.github/prompts/test.md');
    await writer.rollback(result.written, result.rollbackSnapshots);

    expect(await fs.readFile(filePath)).toBe('# Original prompt\n');
    expect(await fs.readFile(excludePath)).toContain('.github/prompts/test.md');
  });

  it('removes a newly added local-only exclusion when rollback restores an existing file', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'local-only' });
    const filePath = path.join(WORKSPACE_ROOT, '.github', 'prompts', 'test.md');
    const excludePath = path.join(WORKSPACE_ROOT, '.git', 'info', 'exclude');
    fs.seed(filePath, '# Original prompt\n');
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(SAMPLE_MANIFEST)],
      ['prompts/test.md', new TextEncoder().encode('# Replacement prompt\n')]
    ]);

    const result = await writer.write(files);
    await writer.rollback(result.written, result.rollbackSnapshots);

    expect(await fs.readFile(filePath)).toBe('# Original prompt\n');
    expect(await fs.readFile(excludePath)).not.toContain('.github/prompts/test.md');
  });

  it('reports a restoration failure while restoring the remaining files', async () => {
    const first = path.join(WORKSPACE_ROOT, '.github', 'prompts', 'first.md');
    const second = path.join(WORKSPACE_ROOT, '.github', 'prompts', 'second.md');
    const third = path.join(WORKSPACE_ROOT, '.github', 'prompts', 'third.md');
    class FailingRestoreFs extends InMemoryFileSystem {
      public override writeFileBytes(file: string, bytes: Uint8Array): Promise<void> {
        return file === second ? Promise.reject(new Error('restore denied')) : super.writeFileBytes(file, bytes);
      }
    }
    const fs = new FailingRestoreFs();
    fs.seed(first, 'new');
    fs.seed(second, 'new');
    fs.seed(third, 'new');
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const snapshots = [first, second, third].map((file) => ({ path: file, bytes: new TextEncoder().encode('old') }));

    await expect(writer.rollback([first, second, third], snapshots)).rejects.toThrow('restore denied');
    expect(await fs.readFile(first)).toBe('old');
    expect(await fs.readFile(second)).toBe('new');
    expect(await fs.readFile(third)).toBe('old');
  });

  it('does not add files to .git/info/exclude in commit mode', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(SAMPLE_MANIFEST)],
      ['prompts/test.md', new TextEncoder().encode('# Test Prompt')]
    ]);

    await writer.write(files);

    const excludePath = path.join(WORKSPACE_ROOT, '.git', 'info', 'exclude');
    expect(await fs.exists(excludePath)).toBe(false);
  });

  it('removes a single file', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const testFile = path.join(WORKSPACE_ROOT, '.github', 'copilot', 'prompts', 'test.md');
    fs.seed(testFile, '# Test');

    await writer.removeFile('copilot/prompts/test.md');

    expect(await fs.exists(testFile)).toBe(false);
  });

  it('removes a bundle-relative prompt path from the repository output route', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const testFile = path.join(WORKSPACE_ROOT, '.github', 'prompts', 'test.md');
    fs.seed(testFile, '# Test');

    await writer.removeBundleFile('prompts/test.md');

    expect(await fs.exists(testFile)).toBe(false);
  });

  it('removes bundle files from their Copilot repository directories', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const files = [
      ['instructions/test.instructions.md', '.github/instructions/test.instructions.md'],
      ['agents/test.agent.md', '.github/agents/test.agent.md'],
      ['skills/demo/SKILL.md', '.github/skills/demo/SKILL.md']
    ] as const;

    for (const [bundlePath, repositoryPath] of files) {
      const targetPath = path.join(WORKSPACE_ROOT, repositoryPath);
      fs.seed(targetPath, '# Test');

      await writer.removeBundleFile(bundlePath);

      expect(await fs.exists(targetPath)).toBe(false);
    }
  });

  it('removes files for a bundle from manifest', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const promptFile = path.join(WORKSPACE_ROOT, '.github', 'prompts', 'test.md');
    fs.seed(promptFile, '# Test');

    const manifest = {
      id: 'test-bundle',
      prompts: [{ id: 'test-prompt', file: 'prompts/test.md', type: 'prompt' }]
    };

    await writer.remove('test-bundle', manifest);

    expect(await fs.exists(promptFile)).toBe(false);
  });

  it('removes governed canonical items without relying on legacy projections', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const promptFile = path.join(WORKSPACE_ROOT, '.github', 'prompts', 'governed.md');
    fs.seed(promptFile, '# Governed');

    await writer.remove('governed-bundle', {
      formatVersion: 1,
      items: [{ id: 'governed', path: 'prompts/governed.md', kind: 'prompt' }]
    });

    expect(await fs.exists(promptFile)).toBe(false);
  });

  it('does not remove a folder outside skills/ for a skill id that leaves it', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const outside = path.join(WORKSPACE_ROOT, 'outside', 'keep.md');
    fs.seed(outside, '# Keep');

    await writer.remove('escape', { formatVersion: 1, items: [{ id: '../../outside', path: 'skills/x/SKILL.md', kind: 'skill' }] });

    expect(await fs.exists(outside)).toBe(true);
  });

  it('removes the directory of a skill declared with a kind alias such as skills (#774)', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const skillDir = path.join(WORKSPACE_ROOT, '.github', 'skills', 'baz');
    fs.seed(path.join(skillDir, 'SKILL.md'), '# Skill');

    await writer.remove('governed-bundle', {
      formatVersion: 1,
      items: [{ id: 'baz', path: 'skills/baz/SKILL.md', kind: 'skills' }]
    });

    expect(await fs.exists(skillDir)).toBe(false);
  });

  it('removes skill directories', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const skillDir = path.join(WORKSPACE_ROOT, '.github', 'skills', 'test-skill');
    fs.seed(path.join(skillDir, 'skill.json'), '{"name": "Test"}');

    const manifest = {
      id: 'test-bundle',
      skills: [{ id: 'test-skill', file: 'skills/test-skill/skill.json', type: 'skill' }]
    };

    await writer.remove('test-bundle', manifest);

    expect(await fs.exists(skillDir)).toBe(false);
  });

  it('installs and removes legacy nested skills under the directory holding their SKILL.md', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const manifest = {
      id: 'test-bundle',
      skills: [
        { id: 'Alpha', file: 'skills/group/alpha/SKILL.md', type: 'skill' },
        { id: 'Beta', file: 'skills/group/beta/SKILL.md', type: 'skill' }
      ]
    };
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(JSON.stringify(manifest))],
      ['skills/group/alpha/SKILL.md', new TextEncoder().encode('# Alpha')],
      ['skills/group/beta/SKILL.md', new TextEncoder().encode('# Beta')]
    ]);
    const skillsDir = path.join(WORKSPACE_ROOT, '.github', 'skills');

    const result = await writer.write(files);
    const installed = await fs.readFile(path.join(skillsDir, 'beta', 'SKILL.md'));
    await writer.remove('test-bundle', manifest);

    expect(result.skillDirs).toEqual([path.join(skillsDir, 'alpha'), path.join(skillsDir, 'beta')]);
    expect(installed).toBe('# Beta');
    expect(await fs.exists(path.join(skillsDir, 'alpha'))).toBe(false);
    expect(await fs.exists(path.join(skillsDir, 'beta'))).toBe(false);
  });

  it('skips a skill whose destination directory an earlier skill already takes', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const manifest = {
      id: 'test-bundle',
      skills: [
        { id: 'a', file: 'skills/team-a/checks/SKILL.md', type: 'skill' },
        { id: 'b', file: 'skills/team-b/checks/SKILL.md', type: 'skill' }
      ]
    };
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(JSON.stringify(manifest))],
      ['skills/team-a/checks/SKILL.md', new TextEncoder().encode('# A')],
      ['skills/team-b/checks/SKILL.md', new TextEncoder().encode('# B')]
    ]);

    const plan = await writer.preflight(files);
    const result = await writer.write(files);

    expect(plan).toEqual({
      writable: ['skills/team-a/checks/SKILL.md'],
      skipped: ['skills/team-b/checks/SKILL.md'],
      destinations: [path.join(WORKSPACE_ROOT, '.github', 'skills', 'checks', 'SKILL.md')]
    });
    expect(result.skipped).toEqual(['skills/team-b/checks/SKILL.md']);
    expect(result.installedPaths).toEqual({ 'skills/team-a/checks/SKILL.md': 'skills/checks/SKILL.md' });
    expect(await fs.readFile(path.join(WORKSPACE_ROOT, '.github', 'skills', 'checks', 'SKILL.md'))).toBe('# A');
  });

  it('lets a later skill take a destination when the earlier skill has no files', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const manifest = {
      id: 'test-bundle',
      skills: [
        { id: 'a', file: 'skills/team-a/checks/SKILL.md', type: 'skill' },
        { id: 'b', file: 'skills/team-b/checks/SKILL.md', type: 'skill' }
      ]
    };
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(JSON.stringify(manifest))],
      ['skills/team-b/checks/SKILL.md', new TextEncoder().encode('# B')]
    ]);

    const plan = await writer.preflight(files);
    const result = await writer.write(files);

    expect(plan).toEqual({
      writable: ['skills/team-b/checks/SKILL.md'],
      skipped: ['skills/team-a/checks/SKILL.md'],
      destinations: [path.join(WORKSPACE_ROOT, '.github', 'skills', 'checks', 'SKILL.md')]
    });
    expect(result.installedPaths).toEqual({ 'skills/team-b/checks/SKILL.md': 'skills/checks/SKILL.md' });
  });

  it('removes from .git/info/exclude in local-only mode', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'local-only' });

    const excludePath = path.join(WORKSPACE_ROOT, '.git', 'info', 'exclude');
    fs.seed(excludePath, '# Prompt Registry (local)\n.github/prompts/test.md');

    const manifest = {
      id: 'test-bundle',
      prompts: [{ id: 'test-prompt', file: 'prompts/test.md', type: 'prompt' }]
    };

    await writer.remove('test-bundle', manifest);

    const content = await fs.readFile(excludePath);
    expect(content).not.toContain('.github/prompts/test.md');
  });

  it('switches commit mode from commit to local-only', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const paths = [path.join(WORKSPACE_ROOT, '.github', 'prompts', 'test.md')];

    await writer.switchCommitMode(paths, 'local-only');

    const excludePath = path.join(WORKSPACE_ROOT, '.git', 'info', 'exclude');
    expect(await fs.exists(excludePath)).toBe(true);
  });

  it('switches commit mode from local-only to commit', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'local-only' });

    const paths = [path.join(WORKSPACE_ROOT, '.github', 'prompts', 'test.md')];
    await writer.switchCommitMode(paths, 'local-only');
    await writer.switchCommitMode(paths, 'commit');

    const excludePath = path.join(WORKSPACE_ROOT, '.git', 'info', 'exclude');
    const content = await fs.readFile(excludePath);
    expect(content).not.toContain('.github/prompts/test.md');
  });

  it('sanitizes skill IDs', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const manifest = `id: test-bundle
skills:
  - id: My_Skill_123
    file: skills/My_Skill_123/skill.json
    type: skill`;

    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(manifest)],
      ['skills/My_Skill_123/skill.json', new TextEncoder().encode('{"name": "Test"}')]
    ]);

    const result = await writer.write(files);

    expect(result.skillDirs).toContain(path.join(WORKSPACE_ROOT, '.github', 'skills', 'my-skill-123'));
  });

  it('writes skill with ID override from manifest', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const manifest = `id: test-bundle
skills:
  - id: custom-skill-id
    file: skills/source-skill/skill.json
    type: skill`;

    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(manifest)],
      ['skills/source-skill/skill.json', new TextEncoder().encode('{"name": "Test"}')],
      ['skills/source-skill/api.ts', new TextEncoder().encode('// code')]
    ]);

    const result = await writer.write(files);

    // The skill ID is extracted from the file path (source-skill), not from the manifest id field
    const skillDir = path.join(WORKSPACE_ROOT, '.github', 'skills', 'source-skill');
    expect(result.skillDirs).toContain(skillDir);
    expect(await fs.exists(path.join(skillDir, 'skill.json'))).toBe(true);
  });

  it('handles removal when git/info/exclude does not exist', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'local-only' });

    const manifest = {
      id: 'test-bundle',
      prompts: [{ id: 'test-prompt', file: 'prompts/test.md', type: 'prompt' }]
    };

    // Should not throw even though .git/info/exclude doesn't exist
    await expect(writer.remove('test-bundle', manifest)).resolves.not.toThrow();
  });

  it('handles removal when git/info/exclude has no Prompt Registry section', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'local-only' });

    const excludePath = path.join(WORKSPACE_ROOT, '.git', 'info', 'exclude');
    fs.seed(excludePath, 'other/exclude\n');

    const manifest = {
      id: 'test-bundle',
      prompts: [{ id: 'test-prompt', file: 'prompts/test.md', type: 'prompt' }]
    };

    await expect(writer.remove('test-bundle', manifest)).resolves.not.toThrow();
  });

  it('handles unknown item types gracefully', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const manifest = `id: test-bundle
prompts:
  - id: test-prompt
    file: prompts/test.md
    type: unknown-type`;

    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(manifest)]
    ]);

    const result = await writer.write(files);

    // Unknown types should be skipped
    expect(result.written).toEqual([]);
  });

  it('writes binary skill assets byte-for-byte (issue #357)', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    // Zip local-header magic followed by bytes that are NOT valid UTF-8;
    // a lossy TextDecoder round-trip would replace them with U+FFFD.
    const binaryBytes = new Uint8Array([0x50, 0x4B, 0x03, 0x04, 0xFF, 0xFE, 0x00, 0x9D, 0xC7, 0x80]);
    const manifest = `id: test-bundle
skills:
  - id: deck-skill
    file: skills/deck-skill/SKILL.md
    type: skill`;

    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(manifest)],
      ['skills/deck-skill/SKILL.md', new TextEncoder().encode('# Deck skill')],
      ['skills/deck-skill/assets/template.pptx', binaryBytes]
    ]);

    const result = await writer.write(files);

    const installedPath = path.join(WORKSPACE_ROOT, '.github', 'skills', 'deck-skill', 'assets', 'template.pptx');
    expect(result.written).toContain(installedPath);
    expect(await fs.readFileBytes(installedPath)).toEqual(binaryBytes);
  });

  it('writes binary manifest items byte-for-byte', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const binaryBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0xFF, 0xD8, 0x00, 0xC0]);
    const manifest = `id: test-bundle
hooks:
  - id: binary-hook
    file: hooks/tool.bin
    type: hook`;

    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(manifest)],
      ['hooks/tool.bin', binaryBytes]
    ]);

    await writer.write(files);

    const installedPath = path.join(WORKSPACE_ROOT, '.github', 'hooks', 'tool.bin');
    expect(await fs.readFileBytes(installedPath)).toEqual(binaryBytes);
  });

  it('handles file paths with special characters', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });

    const manifest = `id: test-bundle
prompts:
  - id: test-prompt
    file: prompts/test-file.md
    type: prompt`;

    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(manifest)],
      ['prompts/test-file.md', new TextEncoder().encode('# Test')]
    ]);

    const result = await writer.write(files);

    expect(result.written.length).toBeGreaterThan(0);
  });
});

describe('RepositoryScopeWriterAdapter', () => {
  const dummyTarget = { name: 't', type: 'vscode', scope: 'repository' } as unknown as Target;

  it('adapts RepositoryScopeWriter to TargetWriter interface', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const adapter = new RepositoryScopeWriterAdapter(writer);

    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(SAMPLE_MANIFEST)],
      ['prompts/test.md', new TextEncoder().encode('# Test Prompt')]
    ]);

    const result = await adapter.write(dummyTarget, files);

    expect(result.written.length).toBeGreaterThan(0);
    expect(await fs.exists(path.join(WORKSPACE_ROOT, '.github', 'prompts', 'test.md'))).toBe(true);
  });

  it('delegates remove to RepositoryScopeWriter.removeFile', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const adapter = new RepositoryScopeWriterAdapter(writer);

    const testFile = path.join(WORKSPACE_ROOT, '.github', 'copilot', 'prompts', 'test.md');
    fs.seed(testFile, '# Test');

    await adapter.remove(dummyTarget, 'copilot/prompts/test.md');

    expect(await fs.exists(testFile)).toBe(false);
  });

  it('translates bundle-relative paths during pipeline removal', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const adapter = new RepositoryScopeWriterAdapter(writer);

    const testFile = path.join(WORKSPACE_ROOT, '.github', 'prompts', 'test.md');
    fs.seed(testFile, '# Test');

    await adapter.remove(dummyTarget, 'prompts/test.md');

    expect(await fs.exists(testFile)).toBe(false);
  });

  it('handles non-existent file removal gracefully', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' });
    const adapter = new RepositoryScopeWriterAdapter(writer);

    await expect(adapter.remove(dummyTarget, 'copilot/prompts/nonexistent.md')).resolves.not.toThrow();
  });

  it('records where nested skills land and removes them from there', async () => {
    const fs = new InMemoryFileSystem();
    const adapter = new RepositoryScopeWriterAdapter(
      new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' })
    );
    const manifest = `id: nested
prompts:
  - id: alpha
    file: skills/group/alpha/SKILL.md
    type: skill
  - id: beta
    file: skills/group/beta/SKILL.md
    type: skill`;
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode(manifest)],
      ['skills/group/alpha/SKILL.md', new TextEncoder().encode('# Alpha')],
      ['skills/group/beta/SKILL.md', new TextEncoder().encode('# Beta')]
    ]);

    const result = await adapter.write(dummyTarget, files);
    for (const [bundlePath, installedPath] of Object.entries(result.installedPaths ?? {})) {
      await adapter.remove(dummyTarget, bundlePath, installedPath);
    }

    expect(result.installedPaths).toEqual({
      'skills/group/alpha/SKILL.md': 'skills/alpha/SKILL.md',
      'skills/group/beta/SKILL.md': 'skills/beta/SKILL.md'
    });
    expect(await fs.exists(path.join(WORKSPACE_ROOT, '.github', 'skills', 'alpha', 'SKILL.md'))).toBe(false);
    expect(await fs.exists(path.join(WORKSPACE_ROOT, '.github', 'skills', 'beta', 'SKILL.md'))).toBe(false);
  });

  it('refuses to remove a recorded installed path outside the .github directory', async () => {
    const fs = new InMemoryFileSystem();
    const adapter = new RepositoryScopeWriterAdapter(
      new RepositoryScopeWriter({ fs, workspaceRoot: WORKSPACE_ROOT, commitMode: 'commit' })
    );
    const outside = path.join(WORKSPACE_ROOT, 'README.md');
    fs.seed(outside, '# Keep');

    await expect(adapter.remove(dummyTarget, 'skills/x/SKILL.md', '../README.md')).rejects.toThrow(/outside/);
    expect(await fs.exists(outside)).toBe(true);
  });
});

describe('RepositoryScopeWriter executable bits (#577)', () => {
  const unixOnly = it.skipIf(process.platform === 'win32');
  const MANIFEST = 'id: exec-demo\nversion: 1.0.0\nname: Exec Demo\n'
    + 'prompts:\n  - id: hello\n    file: prompts/hello.md\n    type: prompt\n'
    + 'skills:\n  - id: demo\n    file: skills/demo/SKILL.md\n    type: skill\n';
  const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
  // eslint-disable-next-line no-bitwise -- test reads the POSIX execute bits
  const isExecutable = (filePath: string): boolean => (statSync(filePath).mode & 0o111) !== 0;
  let workspace: string;
  let cleanup: () => void;

  beforeEach(() => {
    [workspace, cleanup] = createTempDir('repo-scope-writer-');
  });

  afterEach(() => {
    cleanup();
  });

  const bundle = (scriptMode: number): Map<string, Uint8Array> => new Map([
    ['deployment-manifest.yml', encode(MANIFEST)],
    ['prompts/hello.md', encode('# Hello\n')],
    ['skills/demo/SKILL.md', withFileMode(encode('# Demo\n'), 0o644)],
    ['skills/demo/scripts/run.sh', withFileMode(encode('#!/bin/sh\necho ok\n'), scriptMode)]
  ]);

  unixOnly('makes only files stored executable executable, bytes unchanged', async () => {
    const writer = new RepositoryScopeWriter({ fs: new NodeFileSystem(), workspaceRoot: workspace, commitMode: 'commit' });

    await writer.write(bundle(0o755));

    const github = path.join(workspace, '.github');
    expect(isExecutable(path.join(github, 'skills', 'demo', 'scripts', 'run.sh'))).toBe(true);
    expect(isExecutable(path.join(github, 'skills', 'demo', 'SKILL.md'))).toBe(false);
    expect(isExecutable(path.join(github, 'prompts', 'hello.md'))).toBe(false);
    expect(await new NodeFileSystem().readFile(path.join(github, 'skills', 'demo', 'scripts', 'run.sh')))
      .toBe('#!/bin/sh\necho ok\n');
  });

  unixOnly('clears the exec bit when a rewrite stores the file as non-executable', async () => {
    const writer = new RepositoryScopeWriter({ fs: new NodeFileSystem(), workspaceRoot: workspace, commitMode: 'commit' });
    await writer.write(bundle(0o755));

    await writer.write(bundle(0o644));

    expect(isExecutable(path.join(workspace, '.github', 'skills', 'demo', 'scripts', 'run.sh'))).toBe(false);
  });
});
