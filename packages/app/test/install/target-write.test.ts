/**
 * Tests for manifest-driven bundle placement (`writeBundleSafely`,
 * `manifestPlacementItems`).
 */
import * as path from 'node:path';
import type {
  Target,
  TargetWriter,
  ValidatedManifest,
} from '@ai-primitives-hub/core';
import {
  applyReleaseLayout,
  checksumBytes,
  isReleaseDeploymentManifest,
  serializeReleaseManifest,
  validateManifest,
  withFileMode,
} from '@ai-primitives-hub/core';
import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  createGovernedReleaseArchive,
} from '../../../core/test/fixtures/release-archives';
import {
  manifestPlacementItems,
  TargetWriteCollisionError,
  TargetWriteRejectedError,
  writeBundleSafely,
  writeTargetSafely,
} from '../../src/install/target-write';
import {
  FileTreeTargetWriter,
} from '../../src/writers/file-tree-writer';
import {
  InMemoryFileSystem,
} from '../helpers/in-memory-filesystem';

const localPath = (...segments: string[]): string => path.resolve(...segments);
const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const env = { HOME: '/home/u' };

/** A Copilot-layout bundle: every file lives under `.github/`. */
const copilotBundle = (): Map<string, Uint8Array> => new Map([
  ['deployment-manifest.yml', text('id: sample-skills\n')],
  ['.github/skills/sample-skill/SKILL.md', text('---\nname: sample-skill\n---\n# Skill')],
  ['.github/skills/sample-skill/references/notes.md', text('# Notes')],
  ['.github/instructions/sample-rules.instructions.md', text('# Rules')],
  ['.github/copilot-instructions.md', text('# Workspace policy')]
]);

const copilotManifest = (): ValidatedManifest => ({
  id: 'sample-skills',
  version: '1.0.0',
  name: 'Sample Skills',
  prompts: [
    { id: 'sample-skill', name: 'Skill', file: '.github/skills/sample-skill/SKILL.md', type: 'skill' },
    {
      id: 'sample-rules.instructions',
      name: 'Rules',
      file: '.github/instructions/sample-rules.instructions.md',
      type: 'instructions'
    },
    { id: 'copilot-instructions', name: 'Policy', file: '.github/copilot-instructions.md', type: 'instructions' }
  ],
  mcpServers: { 'sample-server': { type: 'http', url: 'https://example.invalid/sse' } }
});

describe('writeTargetSafely', () => {
  it('reports incomplete recovery alongside a late unsupported-content failure', async () => {
    const writer: TargetWriter = {
      write: () => Promise.resolve({ written: ['/out/prompts/a.md'], skipped: ['skills/a/SKILL.md'] }),
      rollback: () => Promise.reject(new Error('restore denied')),
      remove: () => Promise.resolve()
    };
    const result = writeTargetSafely(writer, { name: 'test', type: 'vscode', scope: 'user' }, new Map());

    await expect(result).rejects.toMatchObject({
      cause: expect.objectContaining({ code: 'BUNDLE.UNSUPPORTED_CONTENT' })
    });
    await expect(result).rejects.toThrow('restore denied');
  });
});

describe('manifestPlacementItems', () => {
  it('keeps file-backed Copilot items and drops entries without a file or with a non-Copilot type', () => {
    const items = manifestPlacementItems({
      id: 'sample-skills',
      version: '1.0.0',
      name: 'Sample',
      prompts: [
        { id: 'a', file: 'prompts/a.prompt.md', type: 'prompt' },
        { id: 'b', file: 'hooks/b.json', type: 'hook' },
        { id: 'c', type: 'prompt' },
        { id: 42, file: 'prompts/42.md' }
      ]
    });

    expect(items).toEqual([
      { id: 'a', file: 'prompts/a.prompt.md', type: 'prompt' },
      { id: '42', file: 'prompts/42.md' }
    ]);
  });

  it('drops a trailing type marker from ids so names are not doubled', () => {
    const items = manifestPlacementItems(copilotManifest());

    expect(items.map((item) => item.id)).toEqual(['sample-skill', 'sample-rules', 'copilot-instructions']);
  });

  it('returns no items when the manifest has no prompts list', () => {
    expect(manifestPlacementItems({ id: 'sample-skills', version: '1.0.0', name: 'Sample' })).toEqual([]);
  });
});

describe('writeBundleSafely', () => {
  it('installs a generated governed dual-layout archive once from its preserved Hub paths', async () => {
    const original = createGovernedReleaseArchive();
    const originalManifest = validateManifest(original, {});
    if (!isReleaseDeploymentManifest(originalManifest)) {
      throw new Error('Expected a governed fixture.');
    }
    const entries = originalManifest.files.map((file) => {
      const bytes = original.get(file.path);
      if (bytes === undefined) {
        throw new Error(`Missing fixture file: ${file.path}`);
      }
      return { path: file.path, role: file.role, bytes, mode: 0o644 };
    });
    const { plan } = applyReleaseLayout({
      manifest: { ...originalManifest },
      entries,
      collectionPath: 'collections/governed.collection.yml'
    }, 'apm');
    const files = new Map(plan.entries.map((entry) => [entry.path, entry.bytes]));
    files.set('deployment-manifest.yml', text(serializeReleaseManifest(plan.manifest)));
    const manifest = validateManifest(files, {});
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });
    const target: Target = { name: 'dual', type: 'vscode', scope: 'user', path: '/target' };

    const { installableFiles, result } = await writeBundleSafely(writer, target, files, manifest);

    expect([...installableFiles.keys()].toSorted()).toEqual(['deployment-manifest.yml', 'prompts/hello.prompt.md']);
    expect(result.written).toEqual([localPath('/target', 'prompts', 'hello.prompt.md')]);
    expect(await fs.readFile(localPath('/target', 'prompts', 'hello.prompt.md'))).toBe('# Hello Prompt\n');
  });

  it('restores overwritten bytes when a later destination write fails', async () => {
    const firstPath = localPath('/target', 'prompts', 'first.prompt.md');
    const secondPath = localPath('/target', 'prompts', 'second.prompt.md');
    class FailingWriterFs extends InMemoryFileSystem {
      public override async writeFile(filePath: string, contents: string): Promise<void> {
        if (filePath === secondPath) {
          throw new Error('injected write failure');
        }
        await super.writeFile(filePath, contents);
      }
    }
    const fs = new FailingWriterFs();
    fs.seed(firstPath, '# Original prompt\n');
    const writer = new FileTreeTargetWriter({ fs, env });
    const target: Target = { name: 'vsc', type: 'vscode', scope: 'user', path: '/target' };
    const files = new Map([
      ['deployment-manifest.yml', text('id: restore-test\n')],
      ['prompts/first.prompt.md', text('# Replacement prompt\n')],
      ['prompts/second.prompt.md', text('# Failing prompt\n')]
    ]);
    const manifest: ValidatedManifest = {
      id: 'restore-test',
      version: '1.0.0',
      name: 'Restore Test',
      prompts: [
        { id: 'first', file: 'prompts/first.prompt.md', type: 'prompt' },
        { id: 'second', file: 'prompts/second.prompt.md', type: 'prompt' }
      ]
    };

    await expect(writeBundleSafely(writer, target, files, manifest, {
      bundleId: 'restore-test',
      force: true,
      owners: []
    })).rejects.toThrow('injected write failure');

    expect(await fs.readFile(firstPath)).toBe('# Original prompt\n');
    expect(await fs.exists(secondPath)).toBe(false);
  });

  it('allows a fresh install to route the same destination in both write phases', async () => {
    const destination = localPath('/home/u', '.copilot', 'prompts', 'shared.prompt.md');
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });
    const target: Target = { name: 'vsc', type: 'vscode', scope: 'user' };
    const files = new Map([
      ['deployment-manifest.yml', text('id: duplicate-write\n')],
      ['prompts/alias.prompt.md', text('# Manifest placement\n')],
      ['prompts/shared.prompt.md', text('# Path-routed write\n')]
    ]);
    const manifest: ValidatedManifest = {
      id: 'duplicate-write',
      version: '1.0.0',
      name: 'Duplicate Write',
      prompts: [{ id: 'shared', file: 'prompts/alias.prompt.md', type: 'prompt' }]
    };
    const { result } = await writeBundleSafely(writer, target, files, manifest, {
      bundleId: 'duplicate-write',
      force: false,
      owners: []
    });

    expect(result.written).toEqual([destination, destination]);
    expect(result.rollbackSnapshots).toHaveLength(2);
    expect(result.rollbackSnapshots[0]?.bytes).toBeNull();
    expect(new TextDecoder().decode(result.rollbackSnapshots[1]?.bytes)).toBe('# Manifest placement\n');
    await writer.rollback(target, result.written, result.rollbackSnapshots);

    expect(await fs.exists(destination)).toBe(false);
  });

  it('allows a managed destination written in the manifest phase to be routed again', async () => {
    const destination = localPath('/home/u', '.copilot', 'prompts', 'shared.prompt.md');
    const original = text('# Original prompt\n');
    const fs = new InMemoryFileSystem();
    fs.seed(destination, original);
    const writer = new FileTreeTargetWriter({ fs, env });
    const target: Target = { name: 'vsc', type: 'vscode', scope: 'user' };
    const files = new Map([
      ['deployment-manifest.yml', text('id: duplicate-write\n')],
      ['prompts/alias.prompt.md', text('# Manifest placement\n')],
      ['prompts/shared.prompt.md', text('# Path-routed write\n')]
    ]);
    const manifest: ValidatedManifest = {
      id: 'duplicate-write',
      version: '1.0.0',
      name: 'Duplicate Write',
      prompts: [{ id: 'shared', file: 'prompts/alias.prompt.md', type: 'prompt' }]
    };

    const { result } = await writeBundleSafely(writer, target, files, manifest, {
      bundleId: 'duplicate-write',
      force: false,
      owners: [{ path: destination, bundleId: 'duplicate-write', checksum: checksumBytes(original) }]
    });

    expect(result.written).toEqual([destination, destination]);
    expect(await fs.readFile(destination)).toBe('# Path-routed write\n');
  });

  it('does not remove an existing destination when snapshot capture fails', async () => {
    const firstPath = localPath('/target', 'prompts', 'first.prompt.md');
    class SnapshotFailureFs extends InMemoryFileSystem {
      public override async readFileBytes(filePath: string): Promise<Uint8Array> {
        if (filePath === firstPath) {
          throw new Error('injected snapshot failure');
        }
        return super.readFileBytes(filePath);
      }
    }
    const fs = new SnapshotFailureFs();
    fs.seed(firstPath, '# Original prompt\n');
    const writer = new FileTreeTargetWriter({ fs, env });
    const target: Target = { name: 'vsc', type: 'vscode', scope: 'user', path: '/target' };
    const files = new Map([
      ['deployment-manifest.yml', text('id: restore-test\n')],
      ['prompts/first.prompt.md', text('# Replacement prompt\n')]
    ]);
    const manifest: ValidatedManifest = {
      id: 'restore-test',
      version: '1.0.0',
      name: 'Restore Test',
      prompts: [{ id: 'first', file: 'prompts/first.prompt.md', type: 'prompt' }]
    };

    await expect(writeBundleSafely(writer, target, files, manifest, {
      bundleId: 'restore-test',
      force: true,
      owners: []
    })).rejects.toThrow('injected snapshot failure');

    expect(await fs.readFile(firstPath)).toBe('# Original prompt\n');
  });

  it('restores the original executable state when rolling back an overwritten file', async () => {
    const firstPath = localPath('/target', 'prompts', 'first.prompt.md');
    const secondPath = localPath('/target', 'prompts', 'second.prompt.md');
    class FailingModeFileSystem extends InMemoryFileSystem {
      public override async writeFile(filePath: string, contents: string): Promise<void> {
        if (filePath === secondPath) {
          throw new Error('injected write failure');
        }
        await super.writeFile(filePath, contents);
      }

      public async setExecutable(filePath: string, executable: boolean): Promise<void> {
        const mode = (await this.stat(filePath)).mode;
        if (mode !== undefined) {
          // eslint-disable-next-line no-bitwise -- simulate executable permission changes in the in-memory filesystem
          this.setMode(filePath, executable ? mode | 0o111 : mode & ~0o111);
        }
      }
    }
    const fs = new FailingModeFileSystem({ modes: true });
    fs.seed(firstPath, '# Original executable prompt\n');
    fs.setMode(firstPath, 0o755);
    const writer = new FileTreeTargetWriter({ fs, env });
    const target: Target = { name: 'vsc', type: 'vscode', scope: 'user', path: '/target' };
    const files = new Map([
      ['deployment-manifest.yml', text('id: restore-test\n')],
      ['prompts/first.prompt.md', withFileMode(text('# Replacement prompt\n'), 0o644)],
      ['prompts/second.prompt.md', text('# Failing prompt\n')]
    ]);
    const manifest: ValidatedManifest = {
      id: 'restore-test',
      version: '1.0.0',
      name: 'Restore Test',
      prompts: [
        { id: 'first', file: 'prompts/first.prompt.md', type: 'prompt' },
        { id: 'second', file: 'prompts/second.prompt.md', type: 'prompt' }
      ]
    };

    await expect(writeBundleSafely(writer, target, files, manifest, {
      bundleId: 'restore-test',
      force: true,
      owners: []
    })).rejects.toThrow('injected write failure');

    expect(await fs.readFile(firstPath)).toBe('# Original executable prompt\n');
    expect((await fs.stat(firstPath)).mode).toBe(0o755);
    expect(await fs.exists(secondPath)).toBe(false);
  });

  it.each(['', '.github/'])('installs selected APM skill content instead of its %s root copies', async (prefix) => {
    const files = new Map([
      ['deployment-manifest.yml', text([
        'id: selected',
        'version: 1.0.0',
        'name: Selected',
        'prompts:',
        '  - id: sample',
        '    type: skill',
        '    file: .apm/skills/sample/SKILL.md'
      ].join('\n'))],
      ['apm.yml', text('name: selected\nversion: 1.0.0\n')],
      [`${prefix}skills/sample/SKILL.md`, text('# Root skill')],
      [`${prefix}skills/sample/references/rules.md`, text('# Root rules')],
      ['.apm/skills/sample/SKILL.md', text('# Selected skill')],
      ['.apm/skills/sample/references/rules.md', text('# Selected rules')]
    ]);
    const manifest = validateManifest(files, {});
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });
    const target: Target = { name: 'selected', type: 'copilot-cli', scope: 'user', path: '/target' };

    const { installableFiles, result } = await writeBundleSafely(writer, target, files, manifest);

    expect(installableFiles.has(`${prefix}skills/sample/SKILL.md`)).toBe(false);
    expect(result.written).toHaveLength(2);
    expect(await fs.readFile(localPath('/target', 'skills', 'sample', 'SKILL.md'))).toBe('# Selected skill');
    expect(await fs.readFile(localPath('/target', 'skills', 'sample', 'references', 'rules.md'))).toBe('# Selected rules');
  });

  it.each(['vscode', 'copilot-cli', 'kiro', 'kiro-cli'] as const)(
    'preserves %s placement and rejection behavior after single-copy repackaging',
    async (type) => {
      const sourceManifest: ValidatedManifest = {
        ...copilotManifest(),
        prompts: [
          ...manifestPlacementItems(copilotManifest()),
          { id: 'helper', file: '.github/agents/helper.agent.md', type: 'agent' },
          { id: 'legacy-expert', file: '.github/chatmodes/legacy-expert.chatmode.md', type: 'chatmode' },
          { id: 'review', file: '.github/prompts/team/review.prompt.md', type: 'prompt' }
        ]
      };
      const original = copilotBundle();
      original.set('.github/agents/helper.agent.md', text('# Helper'));
      original.set('.github/chatmodes/legacy-expert.chatmode.md', text('# Legacy expert'));
      original.set('.github/prompts/team/review.prompt.md', text('# Review'));
      original.set('deployment-manifest.yml', text(JSON.stringify(sourceManifest)));
      const rewire = (file: string): string => `.apm/${file.replace(/^\.github\//, '')}`;
      const rewritten: ValidatedManifest = {
        ...sourceManifest,
        prompts: manifestPlacementItems(sourceManifest).map((item) => ({ ...item, file: rewire(item.file) }))
      };
      const packaged = new Map([...original].map(([file, content]) => [
        file === 'deployment-manifest.yml' ? file : rewire(file), content
      ]));
      packaged.set('deployment-manifest.yml', text(JSON.stringify(rewritten)));
      packaged.set('apm.yml', text('name: sample-skills\nversion: 1.0.0\n'));
      const target: Target = { name: 'parity', type, scope: 'user', path: '/target' };
      const write = async (files: Map<string, Uint8Array>) => {
        const fs = new InMemoryFileSystem();
        const writer = new FileTreeTargetWriter({ fs, env });
        const manifest = validateManifest(files, {});
        try {
          return { fs, success: await writeBundleSafely(writer, target, files, manifest) };
        } catch (error) {
          if (!(error instanceof TargetWriteRejectedError)) {
            throw error;
          }
          return { fs, rejection: error };
        }
      };
      const baseline = await write(original);
      const repacked = await write(packaged);

      if (baseline.rejection === undefined) {
        expect(repacked.rejection).toBeUndefined();
        expect(repacked.success?.result.written.toSorted()).toEqual(baseline.success.result.written.toSorted());
        for (const file of baseline.success.result.written) {
          expect(await repacked.fs.readFileBytes(file)).toEqual(await baseline.fs.readFileBytes(file));
        }
      } else {
        const normalize = (file: string): string => file.replace(/^(?:\.github|\.apm)\//, '');
        expect(repacked.rejection?.skipped.map((file) => normalize(file))).toEqual(
          baseline.rejection.skipped.map((file) => normalize(file))
        );
        expect(await baseline.fs.exists('/target')).toBe(false);
        expect(await repacked.fs.exists('/target')).toBe(false);
      }
    }
  );

  it('installs single-copy APM primitives and skill resources without installing companion metadata', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });
    const target: Target = { name: 'vsc', type: 'vscode', scope: 'user' };
    const files = new Map([
      ['deployment-manifest.yml', text([
        'id: dual',
        'version: 1.0.0',
        'name: Dual',
        'prompts:',
        '  - id: rules',
        '    type: instructions',
        '    file: .apm/instructions/rules.instructions.md',
        '  - id: sample',
        '    type: skill',
        '    file: .apm/skills/sample/SKILL.md'
      ].join('\n'))],
      ['apm.yml', text('name: dual\nversion: 1.0.0\n')],
      ['.apm/instructions/rules.instructions.md', text('# Rules')],
      ['.apm/skills/sample/SKILL.md', text('# Sample')],
      ['.apm/skills/sample/references/data.bin', new Uint8Array([0, 255, 1])]
    ]);
    const manifest = validateManifest(files, {});

    const { result, installableFiles } = await writeBundleSafely(writer, target, files, manifest);

    expect(installableFiles.has('apm.yml')).toBe(false);
    expect(result.written.toSorted()).toEqual([
      localPath('/home/u', '.copilot', 'instructions', 'rules.instructions.md'),
      localPath('/home/u', '.copilot', 'skills', 'sample', 'SKILL.md'),
      localPath('/home/u', '.copilot', 'skills', 'sample', 'references', 'data.bin')
    ].toSorted());
    expect(await fs.readFileBytes(localPath('/home/u', '.copilot', 'skills', 'sample', 'references', 'data.bin')))
      .toEqual(new Uint8Array([0, 255, 1]));
  });

  it('places a Copilot-layout bundle by type on a Kiro user target', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });
    const target: Target = { name: 'kiro-ide', type: 'kiro', scope: 'user' };
    const kiroDir = localPath('/home/u', '.kiro');

    const { result, installableFiles } = await writeBundleSafely(writer, target, copilotBundle(), copilotManifest());

    expect(result.written.toSorted()).toEqual([
      localPath(kiroDir, 'skills', 'sample-skill', 'SKILL.md'),
      localPath(kiroDir, 'skills', 'sample-skill', 'references', 'notes.md'),
      localPath(kiroDir, 'steering', 'sample-rules.instructions.md'),
      localPath(kiroDir, 'steering', 'copilot-instructions.instructions.md')
    ].toSorted());
    expect(result.writtenBundlePaths?.toSorted()).toEqual([...installableFiles.keys()]
      .filter((p) => p !== 'deployment-manifest.yml')
      .toSorted());
    expect(result.installedPaths?.['.github/copilot-instructions.md']).toBe('steering/copilot-instructions.instructions.md');
    expect(await fs.readFile(localPath(kiroDir, 'steering', 'copilot-instructions.instructions.md'))).toBe('# Workspace policy');
    expect(await fs.exists(localPath(kiroDir, 'deployment-manifest.yml'))).toBe(false);
  });

  it('places the same bundle under the workspace .kiro directory for repository scope', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });
    const target: Target = { name: 'kiro-repo', type: 'kiro', scope: 'repository', rootPath: '/ws' };

    const { result } = await writeBundleSafely(writer, target, copilotBundle(), copilotManifest());

    expect(result.written).toContain(localPath('/ws', '.kiro', 'skills', 'sample-skill', 'SKILL.md'));
    expect(result.written).toContain(localPath('/ws', '.kiro', 'steering', 'sample-rules.instructions.md'));
  });

  it('installs the same bundle into a VS Code user target', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });
    const target: Target = { name: 'vsc', type: 'vscode', scope: 'user' };
    const copilotDir = localPath('/home/u', '.copilot');

    const { result } = await writeBundleSafely(writer, target, copilotBundle(), copilotManifest());

    expect(result.written).toContain(localPath(copilotDir, 'skills', 'sample-skill', 'references', 'notes.md'));
    expect(result.written).toContain(localPath(copilotDir, 'instructions', 'sample-rules.instructions.md'));
    expect(result.written).toContain(localPath(copilotDir, 'instructions', 'copilot-instructions.instructions.md'));
  });

  it('rejects before writing when allowedKinds excludes a listed item', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });
    const target: Target = { name: 'kiro-ide', type: 'kiro', scope: 'user', allowedKinds: ['skill'] };

    await expect(writeBundleSafely(writer, target, copilotBundle(), copilotManifest()))
      .rejects.toBeInstanceOf(TargetWriteRejectedError);
    expect(await fs.exists(localPath('/home/u', '.kiro', 'skills', 'sample-skill', 'SKILL.md'))).toBe(false);
  });

  it('rejects before writing when a file no item covers cannot be routed', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });
    const target: Target = { name: 'kiro-ide', type: 'kiro', scope: 'user' };
    const files = copilotBundle();
    files.set('.github/hooks/extra.json', text('{}'));

    const error = await writeBundleSafely(writer, target, files, copilotManifest()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TargetWriteRejectedError);
    expect((error as TargetWriteRejectedError).skipped).toEqual(['.github/hooks/extra.json']);
    expect(await fs.exists(localPath('/home/u', '.kiro', 'skills', 'sample-skill', 'SKILL.md'))).toBe(false);
  });

  it('rejects before writing when two items map to the same destination', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });
    const target: Target = { name: 'kiro-ide', type: 'kiro', scope: 'user' };
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', text('id: sample-rules\n')],
      ['instructions/alpha.md', text('# Alpha')],
      ['instructions/alpha.instructions.md', text('# Alpha instructions')]
    ]);
    const manifest: ValidatedManifest = {
      id: 'sample-rules',
      version: '1.0.0',
      name: 'Sample Rules',
      prompts: [
        { id: 'alpha', name: 'Alpha', file: 'instructions/alpha.md', type: 'instructions' },
        { id: 'alpha.instructions', name: 'Alpha 2', file: 'instructions/alpha.instructions.md', type: 'instructions' }
      ]
    };

    const error = await writeBundleSafely(writer, target, files, manifest).catch((e: unknown) => e);

    // A manifest error naming both items, not content the target cannot hold (#779).
    expect(error).toBeInstanceOf(TargetWriteCollisionError);
    expect((error as TargetWriteCollisionError).code).toBe('BUNDLE.MANIFEST_INVALID');
    expect((error as TargetWriteCollisionError).collisions).toEqual([
      { file: 'instructions/alpha.instructions.md', withFile: 'instructions/alpha.md', destination: 'steering/alpha.instructions.md' }
    ]);
    expect(await fs.exists(localPath('/home/u', '.kiro', 'steering', 'alpha.instructions.md'))).toBe(false);
  });

  it.each(['../../.bashrc-x', 'sub/escape', '..\\evil', '..'])(
    'rejects before writing when an item id would leave the target directory (%s)',
    async (id) => {
      const fs = new InMemoryFileSystem();
      const writer = new FileTreeTargetWriter({ fs, env });
      const target: Target = { name: 'kiro-ide', type: 'kiro', scope: 'user' };
      const files = new Map<string, Uint8Array>([
        ['deployment-manifest.yml', text('id: sample-rules\n')],
        ['instructions/a.md', text('# A')]
      ]);
      const manifest: ValidatedManifest = {
        id: 'sample-rules',
        version: '1.0.0',
        name: 'Sample Rules',
        prompts: [{ id, name: 'A', file: 'instructions/a.md', type: 'instructions' }]
      };

      const error = await writeBundleSafely(writer, target, files, manifest).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(TargetWriteRejectedError);
      expect((error as TargetWriteRejectedError).skipped).toEqual(['instructions/a.md']);
      const steering = localPath('/home/u', '.kiro', 'steering');
      expect(await fs.exists(localPath(steering, `${id}.instructions.md`))).toBe(false);
      expect(await fs.exists(localPath('/home/u', '.bashrc-x.instructions.md'))).toBe(false);
    }
  );

  it('places a skill item whose file names the skill directory', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });
    const target: Target = { name: 'kiro-ide', type: 'kiro', scope: 'user' };
    const kiroDir = localPath('/home/u', '.kiro');
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', text('id: sample-skills\n')],
      ['.github/skills/foo/SKILL.md', text('# Foo')],
      ['.github/skills/foo/references/notes.md', text('# Notes')]
    ]);
    const manifest: ValidatedManifest = {
      id: 'sample-skills',
      version: '1.0.0',
      name: 'Sample Skills',
      prompts: [{ id: 'renamed-foo', name: 'Foo', file: '.github/skills/foo', type: 'skill' }]
    };

    const { result } = await writeBundleSafely(writer, target, files, manifest);

    expect(result.written.toSorted()).toEqual([
      localPath(kiroDir, 'skills', 'renamed-foo', 'SKILL.md'),
      localPath(kiroDir, 'skills', 'renamed-foo', 'references', 'notes.md')
    ].toSorted());
    expect(result.installedPaths?.['.github/skills/foo/SKILL.md']).toBe('skills/renamed-foo/SKILL.md');
  });

  it('keeps path routing for a bundle whose manifest lists no items', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });
    const target: Target = { name: 'kiro-ide', type: 'kiro', scope: 'user' };
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', text('id: sample-collections\n')],
      ['skills/source-name/SKILL.md', text('# Skill')],
      ['instructions/own-name.md', text('# Rules')]
    ]);

    const { result } = await writeBundleSafely(writer, target, files, {
      id: 'sample-collections', version: '1.0.0', name: 'Sample'
    });

    expect(result.written.toSorted()).toEqual([
      localPath('/home/u', '.kiro', 'skills', 'source-name', 'SKILL.md'),
      localPath('/home/u', '.kiro', 'steering', 'own-name.md')
    ].toSorted());
    expect(result.installedPaths).toBeUndefined();
  });
});
