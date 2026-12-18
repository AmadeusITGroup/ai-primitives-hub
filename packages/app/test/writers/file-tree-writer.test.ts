/**
 * Tests for app/writers/file-tree-writer.ts.
 *
 * No direct equivalent test existed at this module's current location
 * in the reference branch (the only test found there,
 * `infra/test/writers/file-tree-writer.test.ts.skip`, referenced the
 * module at its *old* pre-refactor `infra` location and stale
 * `infra`-internal import paths — see the module doc for the
 * `default-layouts.json` single-source-of-truth history). Written
 * fresh against this module's actual current behavior.
 */
import {
  mkdtempSync,
  rmSync,
  statSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  ResourceTransformer,
  Target,
} from '@ai-primitives-hub/core';
import {
  checksumBytes,
  withFileMode,
} from '@ai-primitives-hub/core';
import {
  BuiltInOnlyLayoutConfigLoader,
  NodeFileSystem,
} from '@ai-primitives-hub/infra';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import type {
  ManifestPlacementItem,
} from '../../src/writers/file-tree-writer';
import {
  expandPath,
  FileTreeTargetWriter,
  resolveLayout,
  resolveLayoutAsync,
} from '../../src/writers/file-tree-writer';
import {
  InMemoryFileSystem,
} from '../helpers/in-memory-filesystem';

const localPath = (...segments: string[]): string => path.resolve(...segments);

class FailAfterFirstWriteFileSystem extends InMemoryFileSystem {
  private writeCount = 0;

  public override async writeFile(filePath: string, contents: string): Promise<void> {
    this.writeCount += 1;
    await super.writeFile(filePath, contents);
    if (this.writeCount === 2) {
      throw new Error('disk full after write');
    }
  }
}

describe('resolveLayout', () => {
  it('resolves vscode user scope layout from built-in defaults', () => {
    const target: Target = { name: 'test', type: 'vscode', scope: 'user', path: '/custom/path' };
    const layout = resolveLayout(target);
    expect(layout.baseDir).toBe('/custom/path');
    expect(layout.kindRoutes).toHaveProperty('prompts/');
    expect(layout.kindRoutes).toHaveProperty('skills/');
  });

  it('uses the generic Copilot root for stable and Insiders user targets', () => {
    for (const type of ['vscode', 'vscode-insiders'] as const) {
      const layout = resolveLayout({ name: type, type, scope: 'user' });
      expect(layout.baseDir).toBe('${HOME}/.copilot');
      expect(layout.kindRoutes['skills/']).toBe('skills/');
      expect(layout.kindRoutes['agents/']).toBe('agents/');
    }
  });

  it('resolves kiro repository scope to baseDir ${workspaceRoot}/.kiro with relative routes', () => {
    const target: Target = { name: 'test', type: 'kiro', scope: 'repository', rootPath: '/ws' };
    const layout = resolveLayout(target);
    // Folder now lives in baseDir; routes are relative (mirrors user scope).
    expect(layout.baseDir).toBe('/ws/.kiro');
    expect(layout.kindRoutes['prompts/']).toBe('steering/');
  });

  it('throws for an unknown target type', () => {
    const target = { name: 'test', type: 'nonexistent', scope: 'user' } as unknown as Target;
    expect(() => resolveLayout(target)).toThrow('No layout defined for target type "nonexistent"');
  });

  it('resolves cursor repository scope to ${workspaceRoot}', () => {
    const target: Target = { name: 'test', type: 'cursor', scope: 'repository', rootPath: '/ws' };
    const layout = resolveLayout(target);
    expect(layout.baseDir).toBe('/ws');
    expect(layout.kindRoutes).toHaveProperty('.cursor/rules/');
  });

  it('resolves kiro repository scope with .kiro/steering and .kiro/specs routes', () => {
    const target: Target = { name: 'test', type: 'kiro', scope: 'repository', rootPath: '/ws' };
    const layout = resolveLayout(target);
    expect(layout.baseDir).toBe('/ws/.kiro');
    expect(layout.kindRoutes['.kiro/steering/']).toBe('steering/');
    expect(layout.kindRoutes['.kiro/specs/']).toBe('specs/');
  });

  it('resolves claude-code repository scope with claude commands and output-styles', () => {
    const target: Target = { name: 'test', type: 'claude-code', scope: 'repository', rootPath: '/ws' };
    const layout = resolveLayout(target);
    expect(layout.baseDir).toBe('/ws/.claude');
    expect(layout.kindRoutes['.claude/commands/']).toBe('commands/');
    expect(layout.kindRoutes['.claude/output-styles/']).toBe('output-styles/');
  });
});

describe('resolveLayoutAsync', () => {
  it('resolves using an injected loader', async () => {
    const target: Target = { name: 'test', type: 'vscode', scope: 'user' };
    const layout = await resolveLayoutAsync(target, new BuiltInOnlyLayoutConfigLoader());
    expect(layout.kindRoutes).toHaveProperty('prompts/');
  });

  it('uses an injected layout loader when writing', async () => {
    const fs = new InMemoryFileSystem();
    const target: Target = { name: 'test', type: 'vscode', scope: 'user' };
    const loader = {
      load: async () => [{
        layouts: {
          vscode: {
            user: {
              baseDir: '/custom',
              kindRoutes: { 'prompts/': 'custom-prompts/' },
              skipPaths: []
            }
          }
        }
      }]
    };
    const writer = new FileTreeTargetWriter({ fs, env: {}, layoutLoader: loader });

    await writer.write(target, new Map([
      ['prompts/test.md', new TextEncoder().encode('# Test')]
    ]));

    expect(await fs.readFile(localPath('/custom', 'custom-prompts', 'test.md'))).toBe('# Test');
  });
});

describe('expandPath', () => {
  it('expands ${VAR} tokens from the env map', () => {
    expect(expandPath('${HOME}/.config', { HOME: '/home/alice' })).toBe('/home/alice/.config');
  });

  it('expands a leading ~ using HOME', () => {
    expect(expandPath('~/.config', { HOME: '/home/alice' })).toBe('/home/alice/.config');
  });

  it('falls back to USERPROFILE when HOME is unset', () => {
    expect(expandPath('~/.config', { USERPROFILE: 'C:/Users/alice' })).toBe('C:/Users/alice/.config');
  });

  it('falls back to USERPROFILE for a ${HOME} token when HOME is unset', () => {
    expect(expandPath('${HOME}/.copilot', { USERPROFILE: 'C:/Users/alice' })).toBe('C:/Users/alice/.copilot');
  });

  it('leaves unmatched tokens blank rather than throwing', () => {
    expect(expandPath('${UNKNOWN}/x', {})).toBe('/x');
  });
});

describe('FileTreeTargetWriter', () => {
  const target: Target = { name: 'test', type: 'vscode', scope: 'user', path: '/out' };

  it('reports a restoration failure while restoring the remaining files', async () => {
    const first = localPath('/out/prompts/first.md');
    const second = localPath('/out/prompts/second.md');
    const third = localPath('/out/prompts/third.md');
    class FailingRestoreFs extends InMemoryFileSystem {
      public override writeFileBytes(file: string, bytes: Uint8Array): Promise<void> {
        return file === second ? Promise.reject(new Error('restore denied')) : super.writeFileBytes(file, bytes);
      }
    }
    const fs = new FailingRestoreFs();
    fs.seed(first, 'new');
    fs.seed(second, 'new');
    fs.seed(third, 'new');
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const snapshots = [first, second, third].map((file) => ({ path: file, bytes: new TextEncoder().encode('old') }));

    await expect(writer.rollback(target, [first, second, third], snapshots)).rejects.toThrow('restore denied');
    expect(await fs.readFile(first)).toBe('old');
    expect(await fs.readFile(second)).toBe('new');
    expect(await fs.readFile(third)).toBe('old');
  });

  it('retains the initiating write error when restoration also fails', async () => {
    const first = localPath('/out/prompts/first.md');
    const second = localPath('/out/prompts/second.md');
    class FailingWriteFs extends InMemoryFileSystem {
      public override writeFile(file: string, content: string): Promise<void> {
        return file === second ? Promise.reject(new Error('write denied')) : super.writeFile(file, content);
      }

      public override writeFileBytes(file: string, bytes: Uint8Array): Promise<void> {
        return file === first ? Promise.reject(new Error('restore denied')) : super.writeFileBytes(file, bytes);
      }
    }
    const fs = new FailingWriteFs();
    fs.seed(first, 'old');
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const files = new Map(['first', 'second'].map((name) => [`prompts/${name}.md`, new TextEncoder().encode('new')]));

    const write = writer.write(target, files);
    await expect(write).rejects.toMatchObject({ cause: expect.objectContaining({ message: 'write denied' }) });
    await expect(write).rejects.toThrow('restore denied');
  });

  it('matches recorded owners for relative layout base directories', async () => {
    const fs = new InMemoryFileSystem();
    const absoluteBase = path.resolve('relative-layout-base');
    const relativeBase = path.relative(process.cwd(), absoluteBase);
    const destination = path.join(absoluteBase, 'custom-prompts', 'known.md');
    const relativeDestination = path.join(relativeBase, 'custom-prompts', 'known.md');
    const bytes = new TextEncoder().encode('# Existing prompt\n');
    fs.seed(relativeDestination, bytes);
    fs.seed(destination, bytes);
    const loader = {
      load: async () => [{
        layouts: {
          vscode: {
            user: {
              baseDir: relativeBase,
              kindRoutes: { 'prompts/': 'custom-prompts/' },
              skipPaths: []
            }
          }
        }
      }]
    };
    const writer = new FileTreeTargetWriter({ fs, env: {}, layoutLoader: loader });
    const relativeTarget: Target = { name: 'test', type: 'vscode', scope: 'user' };
    const plan = await writer.preflight(relativeTarget, new Map([
      ['prompts/known.md', bytes]
    ]), {
      bundleId: 'known-bundle',
      owners: [{
        path: destination,
        bundleId: 'known-bundle',
        checksum: checksumBytes(bytes)
      }]
    });

    expect(plan.conflicts).toEqual([]);
    expect(plan.destinations).toEqual([destination]);
    const result = await writer.write(relativeTarget, new Map([
      ['prompts/known.md', bytes]
    ]));
    expect(result.written).toEqual([destination]);
  });

  it('writes routed files into the resolved layout', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const files = new Map<string, Uint8Array>([
      ['prompts/test.md', new TextEncoder().encode('# Test')]
    ]);

    const result = await writer.write(target, files);

    expect(result.written).toContain(localPath('/out', 'prompts', 'test.md'));
    expect(result.skipped).toEqual([]);
    expect(await fs.readFile(localPath('/out', 'prompts', 'test.md'))).toBe('# Test');
  });

  it('rolls back files when a filesystem write throws after persisting', async () => {
    const fs = new FailAfterFirstWriteFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const files = new Map<string, Uint8Array>([
      ['prompts/first.md', new TextEncoder().encode('# First')],
      ['prompts/second.md', new TextEncoder().encode('# Second')]
    ]);

    await expect(writer.write(target, files)).rejects.toThrow('disk full after write');

    expect(await fs.exists(localPath('/out', 'prompts', 'first.md'))).toBe(false);
    expect(await fs.exists(localPath('/out', 'prompts', 'second.md'))).toBe(false);
  });

  it('routes the legacy chatmodes path alias to the canonical chat-modes route', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const files = new Map<string, Uint8Array>([
      ['chatmodes/review.chatmode.md', new TextEncoder().encode('# Review')]
    ]);

    const result = await writer.write(target, files);

    expect(result.written).toContain(localPath('/out', 'agents', 'review.chatmode.md'));
    expect(result.skipped).toEqual([]);
  });

  it('skips files in the layout skipPaths list', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', new TextEncoder().encode('id: x')]
    ]);

    const result = await writer.write(target, files);

    expect(result.written).toEqual([]);
  });

  it('skips unrouted files without erroring', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const files = new Map<string, Uint8Array>([
      ['unrouted/thing.bin', new TextEncoder().encode('data')]
    ]);

    const result = await writer.write(target, files);

    expect(result.written).toEqual([]);
    expect(result.skipped).toContain('unrouted/thing.bin');
  });

  it('honors target.allowedKinds by skipping excluded kinds', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const restrictedTarget: Target = { ...target, allowedKinds: ['skill'] };
    const files = new Map<string, Uint8Array>([
      ['prompts/test.md', new TextEncoder().encode('# Test')],
      ['skills/my-skill/SKILL.md', new TextEncoder().encode('# Skill')]
    ]);

    const result = await writer.write(restrictedTarget, files);

    expect(result.written).toContain(localPath('/out', 'skills', 'my-skill', 'SKILL.md'));
    expect(result.skipped).toContain('prompts/test.md');
  });

  it('writes binary files byte-for-byte without applying a transformer (issue #357)', async () => {
    const fs = new InMemoryFileSystem();
    const transformer: ResourceTransformer = {
      transform: (ctx) => ({ content: `${ctx.content}\n<!-- transformed -->`, modified: true })
    };
    const writer = new FileTreeTargetWriter({ fs, env: {}, transformer });
    // Invalid UTF-8 sequences: a lossy TextDecoder round-trip would
    // replace them with U+FFFD and corrupt the asset.
    const binaryBytes = new Uint8Array([0x50, 0x4B, 0x03, 0x04, 0xFF, 0xFE, 0x00, 0x9D, 0xC7, 0x80]);
    const files = new Map<string, Uint8Array>([
      ['skills/deck/assets/template.pptx', binaryBytes]
    ]);

    const result = await writer.write(target, files);

    const installedPath = localPath('/out', 'skills', 'deck', 'assets', 'template.pptx');
    expect(result.written).toContain(installedPath);
    expect(await fs.readFileBytes(installedPath)).toEqual(binaryBytes);
  });

  it('writes binary skill assets byte-for-byte in writeManifestItems', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const binaryBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0xFF, 0xD8, 0x00, 0xC0]);
    const files = new Map<string, Uint8Array>([
      ['skills/deck/SKILL.md', new TextEncoder().encode('# Deck')],
      ['skills/deck/assets/logo.png', binaryBytes]
    ]);
    const items: ManifestPlacementItem[] = [
      { id: 'deck', file: 'skills/deck/SKILL.md', type: 'skill' }
    ];

    await writer.writeManifestItems(target, files, items);

    expect(await fs.readFileBytes(localPath('/out', 'skills', 'deck', 'assets', 'logo.png'))).toEqual(binaryBytes);
  });

  it('applies a resource transformer to file content', async () => {
    const fs = new InMemoryFileSystem();
    const transformer: ResourceTransformer = {
      transform: (ctx) => ({ content: `${ctx.content}\n<!-- transformed -->`, modified: true })
    };
    const writer = new FileTreeTargetWriter({ fs, env: {}, transformer });
    const files = new Map<string, Uint8Array>([
      ['prompts/test.md', new TextEncoder().encode('# Test')]
    ]);

    await writer.write(target, files);

    expect(await fs.readFile(localPath('/out', 'prompts', 'test.md'))).toBe('# Test\n<!-- transformed -->');
  });

  it('falls back to original content when the transformer throws', async () => {
    const fs = new InMemoryFileSystem();
    const transformer: ResourceTransformer = {
      transform: () => {
        throw new Error('boom');
      }
    };
    const writer = new FileTreeTargetWriter({ fs, env: {}, transformer });
    const files = new Map<string, Uint8Array>([
      ['prompts/test.md', new TextEncoder().encode('# Test')]
    ]);

    await writer.write(target, files);

    expect(await fs.readFile(localPath('/out', 'prompts', 'test.md'))).toBe('# Test');
  });

  it('removes a routed file', async () => {
    const fs = new InMemoryFileSystem();
    fs.seed(localPath('/out', 'prompts', 'test.md'), '# Test');
    const writer = new FileTreeTargetWriter({ fs, env: {} });

    await writer.remove(target, 'prompts/test.md');

    expect(await fs.exists(localPath('/out', 'prompts', 'test.md'))).toBe(false);
  });

  it('no-ops removing an unrouted file', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });

    await expect(writer.remove(target, 'unrouted/thing.bin')).resolves.not.toThrow();
  });

  it('prefers the most specific route for .kiro/steering/', async () => {
    const fs = new InMemoryFileSystem();
    const kiroTarget: Target = { name: 'test', type: 'kiro', scope: 'repository', rootPath: '/ws' };
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const files = new Map<string, Uint8Array>([
      ['.kiro/steering/api.md', new TextEncoder().encode('# API')]
    ]);

    const result = await writer.write(kiroTarget, files);

    expect(result.written).toContain(localPath('/ws', '.kiro', 'steering', 'api.md'));
    expect(result.skipped).toEqual([]);
  });

  it('routes .cursor/rules/ for cursor repository scope', async () => {
    const fs = new InMemoryFileSystem();
    const cursorTarget: Target = { name: 'test', type: 'cursor', scope: 'repository', rootPath: '/ws' };
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const files = new Map<string, Uint8Array>([
      ['.cursor/rules/backend.mdc', new TextEncoder().encode('# Rules')]
    ]);

    const result = await writer.write(cursorTarget, files);

    expect(result.written).toContain(localPath('/ws', '.cursor', 'rules', 'backend.mdc'));
  });

  it('routes knowledge/ and playbooks/ for devin repository scope', async () => {
    const fs = new InMemoryFileSystem();
    const devinTarget: Target = { name: 'test', type: 'devin', scope: 'repository', rootPath: '/ws' };
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const files = new Map<string, Uint8Array>([
      ['knowledge/onboarding.md', new TextEncoder().encode('# Onboarding')],
      ['playbooks/bug-fix.md', new TextEncoder().encode('# Bug fix')]
    ]);

    const result = await writer.write(devinTarget, files);

    expect(result.written).toContain(localPath('/ws', '.devin', 'knowledge', 'onboarding.md'));
    expect(result.written).toContain(localPath('/ws', '.devin', 'playbooks', 'bug-fix.md'));
  });
});

describe('FileTreeTargetWriter.writeManifestItems', () => {
  const repoTarget: Target = { name: 'test', type: 'vscode', scope: 'repository', rootPath: '/ws' };

  it('renames a prompt to {id}.prompt.md under the resolved prompts route', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const files = new Map<string, Uint8Array>([
      ['some-source-name.md', new TextEncoder().encode('# Hello')]
    ]);
    const items: ManifestPlacementItem[] = [
      { id: 'my-prompt', file: 'some-source-name.md', type: 'prompt' }
    ];

    const result = await writer.writeManifestItems(repoTarget, files, items);

    expect(result.written).toEqual([localPath('/ws', '.github', 'prompts', 'my-prompt.prompt.md')]);
    expect(result.skipped).toEqual([]);
    expect(await fs.readFile(localPath('/ws', '.github', 'prompts', 'my-prompt.prompt.md'))).toBe('# Hello');
  });

  it('auto-detects the file type from tags when type is omitted', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const files = new Map<string, Uint8Array>([
      ['guidance.md', new TextEncoder().encode('# Guidance')]
    ]);
    const items: ManifestPlacementItem[] = [
      { id: 'my-instructions', file: 'guidance.md', tags: ['instructions'] }
    ];

    const result = await writer.writeManifestItems(repoTarget, files, items);

    expect(result.written).toEqual([localPath('/ws', '.github', 'instructions', 'my-instructions.instructions.md')]);
  });

  it('routes chatmode items alongside agents', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const files = new Map<string, Uint8Array>([
      ['mode.md', new TextEncoder().encode('# Mode')]
    ]);
    const items: ManifestPlacementItem[] = [
      { id: 'my-mode', file: 'mode.md', type: 'chatmode' }
    ];

    const result = await writer.writeManifestItems(repoTarget, files, items);

    expect(result.written).toEqual([localPath('/ws', '.github', 'agents', 'my-mode.chatmode.md')]);
  });

  it('routes agent items to the agents/ directory', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const files = new Map<string, Uint8Array>([
      ['agent-source.md', new TextEncoder().encode('# Agent')]
    ]);
    const items: ManifestPlacementItem[] = [
      { id: 'my-agent', file: 'agent-source.md', type: 'agent' }
    ];

    const result = await writer.writeManifestItems(repoTarget, files, items);

    expect(result.written).toEqual([localPath('/ws', '.github', 'agents', 'my-agent.agent.md')]);
  });

  it('skips items whose kind is excluded by target.allowedKinds', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const restrictedTarget: Target = { ...repoTarget, allowedKinds: ['skill'] };
    const files = new Map<string, Uint8Array>([
      ['some-source-name.md', new TextEncoder().encode('# Hello')]
    ]);
    const items: ManifestPlacementItem[] = [
      { id: 'my-prompt', file: 'some-source-name.md', type: 'prompt' }
    ];

    const result = await writer.writeManifestItems(restrictedTarget, files, items);

    expect(result.written).toEqual([]);
    expect(result.skipped).toEqual(['some-source-name.md']);
  });

  it('routes agents into the windsurf layout', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const windsurfTarget: Target = { name: 'test', type: 'windsurf', scope: 'repository', rootPath: '/ws' };
    const files = new Map<string, Uint8Array>([
      ['agent-source.md', new TextEncoder().encode('# Agent')]
    ]);
    const items: ManifestPlacementItem[] = [
      { id: 'my-agent', file: 'agent-source.md', type: 'agent' }
    ];

    const result = await writer.writeManifestItems(windsurfTarget, files, items);

    expect(result.written).toEqual([localPath('/ws', '.windsurf', 'agents', 'my-agent.agent.md')]);
    expect(result.skipped).toEqual([]);
  });

  it('skips an item whose source file is missing from the extracted files map', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const items: ManifestPlacementItem[] = [
      { id: 'my-prompt', file: 'missing.md', type: 'prompt' }
    ];

    const result = await writer.writeManifestItems(repoTarget, new Map(), items);

    expect(result.written).toEqual([]);
    expect(result.skipped).toEqual(['missing.md']);
  });

  it('applies a resource transformer to renamed file content', async () => {
    const fs = new InMemoryFileSystem();
    const transformer: ResourceTransformer = {
      transform: (ctx) => ({ content: `${ctx.content}\n<!-- transformed -->`, modified: true })
    };
    const writer = new FileTreeTargetWriter({ fs, env: {}, transformer });
    const files = new Map<string, Uint8Array>([
      ['some-source-name.md', new TextEncoder().encode('# Hello')]
    ]);
    const items: ManifestPlacementItem[] = [
      { id: 'my-prompt', file: 'some-source-name.md', type: 'prompt' }
    ];

    await writer.writeManifestItems(repoTarget, files, items);

    expect(await fs.readFile(localPath('/ws', '.github', 'prompts', 'my-prompt.prompt.md'))).toBe('# Hello\n<!-- transformed -->');
  });

  it('copies an entire skill directory into {id}/, renaming the directory but preserving relative paths', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const files = new Map<string, Uint8Array>([
      ['skills/source-skill/SKILL.md', new TextEncoder().encode('# Skill')],
      ['skills/source-skill/scripts/run.sh', new TextEncoder().encode('#!/bin/sh')]
    ]);
    const items: ManifestPlacementItem[] = [
      { id: 'my-skill', file: 'skills/source-skill/SKILL.md', type: 'skill' }
    ];

    const result = await writer.writeManifestItems(repoTarget, files, items);

    expect(result.written).toContain(localPath('/ws', '.github', 'skills', 'my-skill', 'SKILL.md'));
    expect(result.written).toContain(localPath('/ws', '.github', 'skills', 'my-skill', 'scripts', 'run.sh'));
    expect(result.skipped).toEqual([]);
    expect(await fs.readFile(localPath('/ws', '.github', 'skills', 'my-skill', 'SKILL.md'))).toBe('# Skill');
    expect(await fs.readFile(localPath('/ws', '.github', 'skills', 'my-skill', 'scripts', 'run.sh'))).toBe('#!/bin/sh');
  });

  it('skips a skill item when no bundle files match its source skill directory', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const items: ManifestPlacementItem[] = [
      { id: 'my-skill', file: 'skills/missing-skill/SKILL.md', type: 'skill' }
    ];

    const result = await writer.writeManifestItems(repoTarget, new Map(), items);

    expect(result.written).toEqual([]);
    expect(result.skipped).toEqual(['skills/missing-skill/SKILL.md']);
  });

  it('skips, without overwriting, a later item whose destination an earlier item took', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const files = new Map<string, Uint8Array>([
      ['instructions/alpha.md', new TextEncoder().encode('# First')],
      ['instructions/alpha-copy.md', new TextEncoder().encode('# Second')]
    ]);
    const items: ManifestPlacementItem[] = [
      { id: 'alpha', file: 'instructions/alpha.md', type: 'instructions' },
      { id: 'alpha', file: 'instructions/alpha-copy.md', type: 'instructions' }
    ];

    const plan = await writer.preflightManifestItems(repoTarget, files, items);
    const result = await writer.writeManifestItems(repoTarget, files, items);

    expect(plan).toEqual({
      writable: ['instructions/alpha.md'],
      skipped: ['instructions/alpha-copy.md'],
      destinations: [localPath('/ws', '.github', 'instructions', 'alpha.instructions.md')],
      collisions: [{ file: 'instructions/alpha-copy.md', withFile: 'instructions/alpha.md', destination: 'instructions/alpha.instructions.md' }]
    });
    expect(result.skipped).toEqual(['instructions/alpha-copy.md']);
    expect(Object.keys(result.installedPaths ?? {})).toEqual(['instructions/alpha.md']);
    expect(await fs.readFile(localPath('/ws', '.github', 'instructions', 'alpha.instructions.md'))).toBe('# First');
  });

  it('copies only the named skill when a skill item points at its directory or its SKILL.md', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const files = new Map<string, Uint8Array>([
      ['skills/foo/SKILL.md', new TextEncoder().encode('# Foo')],
      ['skills/foo/scripts/run.sh', new TextEncoder().encode('#!/bin/sh')],
      ['skills/bar/SKILL.md', new TextEncoder().encode('# Bar')],
      ['.github/skills/baz/SKILL.md', new TextEncoder().encode('# Baz')],
      ['.github/skills/baz/notes.md', new TextEncoder().encode('# Notes')],
      ['.github/skills/qux/SKILL.md', new TextEncoder().encode('# Qux')]
    ]);
    const items: ManifestPlacementItem[] = [
      { id: 'foo', file: 'skills/foo', type: 'skill' },
      { id: 'baz', file: '.github/skills/baz/SKILL.md', type: 'skill' }
    ];

    const result = await writer.writeManifestItems(repoTarget, files, items);

    expect(result.skipped).toEqual([]);
    expect(result.installedPaths).toEqual({
      'skills/foo/SKILL.md': 'skills/foo/SKILL.md',
      'skills/foo/scripts/run.sh': 'skills/foo/scripts/run.sh',
      '.github/skills/baz/SKILL.md': 'skills/baz/SKILL.md',
      '.github/skills/baz/notes.md': 'skills/baz/notes.md'
    });
    expect(await fs.exists(localPath('/ws', '.github', 'skills', 'foo', 'bar', 'SKILL.md'))).toBe(false);
  });

  it('copies only its own directory for each sibling skill nested below a shared group', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env: {} });
    const files = new Map<string, Uint8Array>([
      ['skills/group/alpha/SKILL.md', new TextEncoder().encode('# Alpha')],
      ['skills/group/alpha/scripts/run.sh', new TextEncoder().encode('#!/bin/sh')],
      ['skills/group/beta/SKILL.md', new TextEncoder().encode('# Beta')]
    ]);
    const items: ManifestPlacementItem[] = [
      { id: 'alpha', file: 'skills/group/alpha/SKILL.md', type: 'skill' },
      { id: 'beta', file: 'skills/group/beta/SKILL.md', type: 'skill' }
    ];

    const plan = await writer.preflightManifestItems(repoTarget, files, items);
    const result = await writer.writeManifestItems(repoTarget, files, items);

    expect(plan.skipped).toEqual([]);
    expect(result.installedPaths).toEqual({
      'skills/group/alpha/SKILL.md': 'skills/alpha/SKILL.md',
      'skills/group/alpha/scripts/run.sh': 'skills/alpha/scripts/run.sh',
      'skills/group/beta/SKILL.md': 'skills/beta/SKILL.md'
    });
    expect(await fs.readFile(localPath('/ws', '.github', 'skills', 'beta', 'SKILL.md'))).toBe('# Beta');
  });
});

describe('FileTreeTargetWriter manifest placement on a Kiro target', () => {
  const env = { HOME: '/home/u' };
  const kiroUser: Target = { name: 'kiro-ide', type: 'kiro', scope: 'user' };
  const kiroDir = localPath('/home/u', '.kiro');
  const copilotBundle = (): Map<string, Uint8Array> => new Map([
    ['.github/skills/sample-skill/SKILL.md', new TextEncoder().encode('---\nname: sample-skill\n---\n# Skill')],
    ['.github/skills/sample-skill/references/notes.md', new TextEncoder().encode('# Notes')],
    ['.github/instructions/sample-rules.instructions.md', new TextEncoder().encode('# Rules')]
  ]);
  const copilotItems: ManifestPlacementItem[] = [
    { id: 'sample-skill', file: '.github/skills/sample-skill/SKILL.md', type: 'skill' },
    { id: 'sample-rules', file: '.github/instructions/sample-rules.instructions.md', type: 'instructions' }
  ];

  it('places .github/ skills under skills/<id>/ and instructions under steering/, recording installed paths', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });

    const result = await writer.writeManifestItems(kiroUser, copilotBundle(), copilotItems);

    expect(result.written.toSorted()).toEqual([
      localPath(kiroDir, 'skills', 'sample-skill', 'SKILL.md'),
      localPath(kiroDir, 'skills', 'sample-skill', 'references', 'notes.md'),
      localPath(kiroDir, 'steering', 'sample-rules.instructions.md')
    ].toSorted());
    expect(result.skipped).toEqual([]);
    expect(result.installedPaths).toEqual({
      '.github/skills/sample-skill/SKILL.md': 'skills/sample-skill/SKILL.md',
      '.github/skills/sample-skill/references/notes.md': 'skills/sample-skill/references/notes.md',
      '.github/instructions/sample-rules.instructions.md': 'steering/sample-rules.instructions.md'
    });
    expect(await fs.readFile(localPath(kiroDir, 'skills', 'sample-skill', 'references', 'notes.md'))).toBe('# Notes');
  });

  it('preflights items without writing, skipping kinds excluded by allowedKinds', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });

    const plan = await writer.preflightManifestItems(
      { ...kiroUser, allowedKinds: ['skill'] },
      copilotBundle(),
      copilotItems
    );

    expect(plan.writable.toSorted()).toEqual([
      '.github/skills/sample-skill/SKILL.md',
      '.github/skills/sample-skill/references/notes.md'
    ]);
    expect(plan.skipped).toEqual(['.github/instructions/sample-rules.instructions.md']);
    expect(await fs.exists(localPath(kiroDir, 'skills', 'sample-skill', 'SKILL.md'))).toBe(false);
  });

  it('removes a renamed output through its recorded installed path', async () => {
    const fs = new InMemoryFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });
    const result = await writer.writeManifestItems(kiroUser, copilotBundle(), copilotItems);

    for (const [bundlePath, installedPath] of Object.entries(result.installedPaths ?? {})) {
      await writer.remove(kiroUser, bundlePath, installedPath);
    }

    for (const outPath of result.written) {
      expect(await fs.exists(outPath), outPath).toBe(false);
    }
  });

  it('refuses a recorded installed path outside the target directory', async () => {
    const fs = new InMemoryFileSystem();
    fs.seed(localPath('/home/u', 'outside.md'), '# Keep');
    const writer = new FileTreeTargetWriter({ fs, env });

    await expect(writer.remove(kiroUser, 'x.md', '../outside.md')).rejects.toThrow(/outside the target directory/);
    expect(await fs.exists(localPath('/home/u', 'outside.md'))).toBe(true);
  });

  it('rolls back what it wrote when a later item write fails', async () => {
    const fs = new FailAfterFirstWriteFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });
    const files = new Map<string, Uint8Array>([
      ['a.instructions.md', new TextEncoder().encode('# A')],
      ['b.instructions.md', new TextEncoder().encode('# B')]
    ]);

    await expect(writer.writeManifestItems(kiroUser, files, [
      { id: 'a', file: 'a.instructions.md', type: 'instructions' },
      { id: 'b', file: 'b.instructions.md', type: 'instructions' }
    ])).rejects.toThrow('disk full after write');

    expect(await fs.exists(localPath(kiroDir, 'steering', 'a.instructions.md'))).toBe(false);
    expect(await fs.exists(localPath(kiroDir, 'steering', 'b.instructions.md'))).toBe(false);
  });
});

describe('FileTreeTargetWriter executable bits (#577)', () => {
  const unixOnly = it.skipIf(process.platform === 'win32');
  const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
  // eslint-disable-next-line no-bitwise -- test reads the POSIX execute bits
  const isExecutable = (filePath: string): boolean => (statSync(filePath).mode & 0o111) !== 0;
  let outDir: string;
  let target: Target;

  beforeEach(() => {
    outDir = mkdtempSync(path.join(os.tmpdir(), 'file-tree-writer-'));
    target = { name: 'test', type: 'vscode', scope: 'user', path: outDir };
  });

  afterEach(() => {
    rmSync(outDir, { recursive: true, force: true });
  });

  const files = (): Map<string, Uint8Array> => new Map([
    ['skills/demo/SKILL.md', withFileMode(encode('# Demo\n'), 0o644)],
    ['skills/demo/scripts/run.sh', withFileMode(encode('#!/bin/sh\necho ok\n'), 0o755)],
    ['skills/demo/assets/tool.bin', withFileMode(new Uint8Array([0xFF, 0xFE, 0x00, 0x9D]), 0o755)],
    ['prompts/hello.prompt.md', encode('# Hello\n')]
  ]);

  unixOnly('write() applies the stored exec bit to text and binary files', async () => {
    const writer = new FileTreeTargetWriter({ fs: new NodeFileSystem(), env: {} });

    await writer.write(target, files());

    expect(isExecutable(path.join(outDir, 'skills', 'demo', 'scripts', 'run.sh'))).toBe(true);
    expect(isExecutable(path.join(outDir, 'skills', 'demo', 'assets', 'tool.bin'))).toBe(true);
    expect(isExecutable(path.join(outDir, 'skills', 'demo', 'SKILL.md'))).toBe(false);
    expect(isExecutable(path.join(outDir, 'prompts', 'hello.prompt.md'))).toBe(false);
  });

  unixOnly('write() applies the source mode when a transformer rewrites the text', async () => {
    const transformer: ResourceTransformer = { transform: ({ content }) => ({ content: `${content}# transformed\n`, modified: true }) };
    const writer = new FileTreeTargetWriter({ fs: new NodeFileSystem(), env: {}, transformer });

    await writer.write(target, files());

    const script = path.join(outDir, 'skills', 'demo', 'scripts', 'run.sh');
    expect(isExecutable(script)).toBe(true);
    expect(await new NodeFileSystem().readFile(script)).toContain('# transformed');
  });

  unixOnly('writeManifestItems() applies the stored exec bit inside a skill directory', async () => {
    const writer = new FileTreeTargetWriter({ fs: new NodeFileSystem(), env: {} });
    const items: ManifestPlacementItem[] = [
      { id: 'demo', file: 'skills/demo/SKILL.md', type: 'skill' },
      { id: 'hello', file: 'prompts/hello.prompt.md', type: 'prompt' }
    ];

    await writer.writeManifestItems(target, files(), items);

    expect(isExecutable(path.join(outDir, 'skills', 'demo', 'scripts', 'run.sh'))).toBe(true);
    expect(isExecutable(path.join(outDir, 'skills', 'demo', 'SKILL.md'))).toBe(false);
    expect(isExecutable(path.join(outDir, 'prompts', 'hello.prompt.md'))).toBe(false);
    expect(await new NodeFileSystem().readFile(path.join(outDir, 'skills', 'demo', 'scripts', 'run.sh')))
      .toBe('#!/bin/sh\necho ok\n');
  });
});
