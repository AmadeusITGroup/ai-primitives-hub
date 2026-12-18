/**
 * Tests for the opt-in partial install (`writeBundleForInstall`).
 *
 * Without `skipUnsupported` the function must behave exactly like
 * `writeBundleSafely`; with it, supported content is written and the rest
 * is reported instead of failing the install.
 */
import * as path from 'node:path';
import type {
  ExtractedFiles,
  Target,
  TargetWritePlan,
  TargetWriter,
  TargetWriteResult,
  ValidatedManifest,
} from '@ai-primitives-hub/core';
import {
  RepositoryScopeWriter,
  RepositoryScopeWriterAdapter,
} from '@ai-primitives-hub/infra';
import {
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  nothingPlacedWarning,
  planBundleWrite,
  writeBundleForInstall,
} from '../../src/install/partial-target-write';
import {
  TargetWriteRejectedError,
  writeBundleSafely,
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
const kiroDir = localPath('/home/u', '.kiro');
const kiroTarget = (allowedKinds?: Target['allowedKinds']): Target => ({
  name: 'kiro-ide',
  type: 'kiro',
  scope: 'user',
  ...(allowedKinds === undefined ? {} : { allowedKinds })
});
const kiroReason = 'target "kiro-ide" (kiro) cannot install this content';

/** In-memory filesystem that remembers which files currently exist. */
class ListingFileSystem extends InMemoryFileSystem {
  private readonly present = new Set<string>();

  public override async writeFile(p: string, contents: string): Promise<void> {
    await super.writeFile(p, contents);
    this.present.add(p.replaceAll('\\', '/'));
  }

  public override async writeFileBytes(p: string, bytes: Uint8Array): Promise<void> {
    await super.writeFileBytes(p, bytes);
    this.present.add(p.replaceAll('\\', '/'));
  }

  public override async remove(p: string, opts?: { recursive?: boolean }): Promise<void> {
    await super.remove(p, opts);
    this.present.delete(p.replaceAll('\\', '/'));
  }

  /**
   * Files below a directory, relative to it.
   * @param root Directory to list.
   * @returns Sorted `/`-separated relative paths.
   */
  public list(root: string): string[] {
    const prefix = `${root.replaceAll('\\', '/')}/`;
    return [...this.present]
      .filter((p) => p.startsWith(prefix))
      .map((p) => p.slice(prefix.length))
      .toSorted();
  }
}

/** A bundle without manifest items: a routable prompt and a Kiro-unroutable hook. */
const pathRoutedBundle = (): Map<string, Uint8Array> => new Map([
  ['deployment-manifest.yml', text('id: sample-mixed\n')],
  ['prompts/a.prompt.md', text('# A')],
  ['hooks/pre-commit.hook.json', text('{"hooks":{}}')]
]);
const pathRoutedManifest = (): ValidatedManifest => ({ id: 'sample-mixed', version: '1.0.0', name: 'Sample Mixed' });

/** A bundle whose manifest lists a skill directory and an instructions file. */
const itemBundle = (): Map<string, Uint8Array> => new Map([
  ['deployment-manifest.yml', text('id: sample-items\n')],
  ['skills/foo/SKILL.md', text('# Foo')],
  ['skills/foo/references/notes.md', text('# Notes')],
  ['instructions/rules.instructions.md', text('# Rules')]
]);
const itemManifest = (): ValidatedManifest => ({
  id: 'sample-items',
  version: '1.0.0',
  name: 'Sample Items',
  prompts: [
    { id: 'foo', name: 'Foo', file: 'skills/foo', type: 'skill' },
    { id: 'rules', name: 'Rules', file: 'instructions/rules.instructions.md', type: 'instructions' }
  ]
});

describe('writeBundleForInstall (default, all-or-nothing)', () => {
  it.each([
    ['option omitted', undefined],
    ['skipUnsupported: false', { skipUnsupported: false }]
  ])('rejects exactly like writeBundleSafely (%s) and writes nothing', async (_label, options) => {
    const expected = await writeBundleSafely(
      new FileTreeTargetWriter({ fs: new ListingFileSystem(), env }),
      kiroTarget(),
      pathRoutedBundle(),
      pathRoutedManifest()
    ).catch((e: unknown) => e);
    const fs = new ListingFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });

    const error = await writeBundleForInstall(writer, kiroTarget(), pathRoutedBundle(), pathRoutedManifest(), options)
      .catch((e: unknown) => e);

    expect(expected).toBeInstanceOf(TargetWriteRejectedError);
    expect(error).toBeInstanceOf(TargetWriteRejectedError);
    const rejected = error as TargetWriteRejectedError;
    const reference = expected as TargetWriteRejectedError;
    expect(rejected.code).toBe(reference.code);
    expect(rejected.message).toBe(reference.message);
    expect(rejected.skipped).toEqual(reference.skipped);
    expect(fs.list(kiroDir)).toEqual([]);
  });

  it('returns writeBundleSafely\'s result and no skipped content for a supported bundle', async () => {
    const files = itemBundle();
    const reference = await writeBundleSafely(
      new FileTreeTargetWriter({ fs: new ListingFileSystem(), env }),
      kiroTarget(),
      files,
      itemManifest()
    );

    const outcome = await writeBundleForInstall(
      new FileTreeTargetWriter({ fs: new ListingFileSystem(), env }),
      kiroTarget(),
      files,
      itemManifest()
    );

    expect(outcome).toEqual({ ...reference, skipped: [], declined: [] });
  });
});

describe('writeBundleForInstall (skipUnsupported)', () => {
  const skip = { skipUnsupported: true };

  it('installs the routable files of a path-routed bundle and reports the rest', async () => {
    const fs = new ListingFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });

    const outcome = await writeBundleForInstall(writer, kiroTarget(), pathRoutedBundle(), pathRoutedManifest(), skip);

    expect(fs.list(kiroDir)).toEqual(['steering/a.prompt.md']);
    expect(outcome.skipped).toEqual([
      { path: 'hooks/pre-commit.hook.json', code: 'BUNDLE.UNSUPPORTED_CONTENT', reason: kiroReason }
    ]);
    expect(outcome.result.skipped).toEqual(['hooks/pre-commit.hook.json']);
    expect(outcome.result.writtenBundlePaths).toEqual(['prompts/a.prompt.md']);
  });

  it('installs a skill item and never path-routes a skipped instructions item', async () => {
    const fs = new ListingFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });

    const outcome = await writeBundleForInstall(writer, kiroTarget(['skill']), itemBundle(), itemManifest(), skip);

    expect(fs.list(kiroDir)).toEqual(['skills/foo/SKILL.md', 'skills/foo/references/notes.md']);
    expect(outcome.skipped.map((s) => s.path)).toEqual(['instructions/rules.instructions.md']);
    expect(outcome.result.writtenBundlePaths?.toSorted()).toEqual(['skills/foo/SKILL.md', 'skills/foo/references/notes.md']);
    expect(outcome.result.installedPaths?.['skills/foo/SKILL.md']).toBe('skills/foo/SKILL.md');
  });

  it('skips a skill item without writing any file of its directory', async () => {
    const fs = new ListingFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });

    const outcome = await writeBundleForInstall(writer, kiroTarget(['instructions']), itemBundle(), itemManifest(), skip);

    expect(fs.list(kiroDir)).toEqual(['steering/rules.instructions.md']);
    expect(outcome.skipped.map((s) => s.path)).toEqual(['skills/foo']);
    expect(outcome.result.writtenBundlePaths).toEqual(['instructions/rules.instructions.md']);
  });

  it('skips the later of two colliding items and does not path-route its file', async () => {
    const fs = new ListingFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });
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

    const outcome = await writeBundleForInstall(writer, kiroTarget(), files, manifest, skip);

    expect(fs.list(kiroDir)).toEqual(['steering/alpha.instructions.md']);
    expect(await fs.readFile(localPath(kiroDir, 'steering', 'alpha.instructions.md'))).toBe('# Alpha');
    expect(outcome.skipped.map((s) => s.path)).toEqual(['instructions/alpha.instructions.md']);
    expect(outcome.result.writtenBundlePaths).toEqual(['instructions/alpha.md']);
  });

  it('rejects and writes nothing when the target supports none of the content', async () => {
    const fs = new ListingFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', text('id: sample-items\n')],
      ['instructions/rules.instructions.md', text('# Rules')]
    ]);
    const manifest: ValidatedManifest = {
      id: 'sample-items',
      version: '1.0.0',
      name: 'Sample Items',
      prompts: [{ id: 'rules', name: 'Rules', file: 'instructions/rules.instructions.md', type: 'instructions' }]
    };

    const error = await writeBundleForInstall(writer, kiroTarget(['skill']), files, manifest, skip)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TargetWriteRejectedError);
    expect((error as TargetWriteRejectedError).skipped).toEqual(['instructions/rules.instructions.md']);
    expect(fs.list(kiroDir)).toEqual([]);
  });

  it('rejects and writes nothing for a path-routed bundle with no routable file', async () => {
    const fs = new ListingFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });
    const files = new Map<string, Uint8Array>([
      ['deployment-manifest.yml', text('id: sample-hooks\n')],
      ['hooks/pre-commit.hook.json', text('{}')]
    ]);

    const error = await writeBundleForInstall(writer, kiroTarget(), files, pathRoutedManifest(), skip)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TargetWriteRejectedError);
    expect((error as TargetWriteRejectedError).skipped).toEqual(['hooks/pre-commit.hook.json']);
    expect(fs.list(kiroDir)).toEqual([]);
  });

  it('derives the written bundle paths for a writer that does not report them', async () => {
    const rollback = vi.fn(async (): Promise<void> => {});
    const writer: TargetWriter = {
      preflight: async (): Promise<TargetWritePlan> => ({ writable: ['prompts/a.prompt.md'], skipped: ['hooks/pre-commit.hook.json'] }),
      write: async (): Promise<TargetWriteResult> => ({ written: ['/out/a.prompt.md'], skipped: ['hooks/pre-commit.hook.json'] }),
      rollback,
      remove: async (): Promise<void> => {}
    };
    const files: ExtractedFiles = pathRoutedBundle();

    const outcome = await writeBundleForInstall(writer, kiroTarget(), files, pathRoutedManifest(), skip);

    expect(outcome.result.writtenBundlePaths).toEqual(['deployment-manifest.yml', 'prompts/a.prompt.md']);
    expect(outcome.skipped.map((s) => s.path)).toEqual(['hooks/pre-commit.hook.json']);
    expect(rollback).not.toHaveBeenCalled();
  });

  it('rethrows a write failure and rolls back what was written', async () => {
    class FailingFileSystem extends ListingFileSystem {
      public override async writeFile(p: string, contents: string): Promise<void> {
        if (p.endsWith('b.prompt.md')) {
          throw new Error('disk full');
        }
        await super.writeFile(p, contents);
      }
    }
    const fs = new FailingFileSystem();
    const writer = new FileTreeTargetWriter({ fs, env });
    const files = pathRoutedBundle();
    files.set('prompts/b.prompt.md', text('# B'));

    await expect(writeBundleForInstall(writer, kiroTarget(), files, pathRoutedManifest(), skip))
      .rejects.toThrow('disk full');
    expect(fs.list(kiroDir)).toEqual([]);
  });

  it('matches writeBundleSafely when everything is supported', async () => {
    const files = itemBundle();
    const reference = await writeBundleSafely(
      new FileTreeTargetWriter({ fs: new ListingFileSystem(), env }),
      kiroTarget(),
      files,
      itemManifest()
    );

    const outcome = await writeBundleForInstall(
      new FileTreeTargetWriter({ fs: new ListingFileSystem(), env }),
      kiroTarget(),
      files,
      itemManifest(),
      skip
    );

    expect(outcome.result).toEqual(reference.result);
    expect(outcome.installableFiles).toEqual(reference.installableFiles);
    expect(outcome.skipped).toEqual([]);
  });
});

describe('writeBundleForInstall (skipUnsupported) with an item and a routed file on one destination', () => {
  it('treats the item\'s new file as written by this install, as the default write does', async () => {
    const files = new Map([
      ['deployment-manifest.yml', text('id: sample\n')],
      ['raw/a.md', text('# Item')],
      ['prompts/hello.prompt.md', text('# Routed')]
    ]);
    const manifest: ValidatedManifest = { id: 'sample', version: '1.0.0', name: 'Sample', prompts: [{ id: 'hello', name: 'Hello', file: 'raw/a.md', type: 'prompt' }] };
    const policy = { bundleId: 'sample', owners: [] };

    const reference = await writeBundleForInstall(new FileTreeTargetWriter({ fs: new ListingFileSystem(), env }), kiroTarget(), files, manifest, { conflictPolicy: policy });
    const outcome = await writeBundleForInstall(new FileTreeTargetWriter({ fs: new ListingFileSystem(), env }), kiroTarget(), files, manifest, {
      skipUnsupported: true, conflictPolicy: policy
    });

    expect(outcome.result.written.toSorted()).toEqual(reference.result.written.toSorted());
  });
});

describe('planBundleWrite', () => {
  it.each([
    ['a path-routed bundle', pathRoutedBundle, pathRoutedManifest],
    ['a bundle with manifest items', itemBundle, itemManifest]
  ])('plans what writeBundleForInstall writes and skips for %s, and writes nothing', async (_label, bundle, manifest) => {
    const planFs = new ListingFileSystem();
    const plan = await planBundleWrite(new FileTreeTargetWriter({ fs: planFs, env }), kiroTarget(), bundle(), manifest(), { skipUnsupported: true });
    const written = await writeBundleForInstall(
      new FileTreeTargetWriter({ fs: new ListingFileSystem(), env }), kiroTarget(), bundle(), manifest(), { skipUnsupported: true }
    );

    expect(plan.destinations?.toSorted()).toEqual(written.result.written.toSorted());
    expect(plan.skipped).toEqual(written.skipped.map((item) => item.path));
    expect(plan.conflicts).toEqual([]);
    expect(planFs.list(kiroDir)).toEqual([]);
  });

  it('lists the content a target cannot hold without failing', async () => {
    const plan = await planBundleWrite(new FileTreeTargetWriter({ fs: new ListingFileSystem(), env }), kiroTarget(), pathRoutedBundle(), pathRoutedManifest());

    expect(plan.skipped).toEqual(['hooks/pre-commit.hook.json']);
    expect(plan.destinations).toEqual([localPath(kiroDir, 'steering', 'a.prompt.md')]);
  });

  it('reports the conflicts the write would stop on, and what --force would replace', async () => {
    const fs = new ListingFileSystem();
    const destination = localPath(kiroDir, 'steering', 'rules.instructions.md');
    await fs.writeFile(destination, '# Mine');
    const policy = { bundleId: 'sample-items', owners: [] };

    const plan = await planBundleWrite(new FileTreeTargetWriter({ fs, env }), kiroTarget(), itemBundle(), itemManifest(), { conflictPolicy: policy });
    const forced = await planBundleWrite(new FileTreeTargetWriter({ fs, env }), kiroTarget(), itemBundle(), itemManifest(), {
      conflictPolicy: { ...policy, force: true }
    });

    expect(plan.conflicts).toEqual([{ path: destination, reason: 'unrecorded-file' }]);
    expect(plan.overwritten).toEqual([]);
    expect(forced.conflicts).toEqual([]);
    expect(forced.overwritten).toEqual([{ path: destination, reason: 'unrecorded-file' }]);
    expect(await fs.readFile(destination)).toBe('# Mine');
  });
});

describe('planBundleWrite stop order', () => {
  const policy = { bundleId: 'sample', owners: [] };
  const mine = async (fs: ListingFileSystem, destination: string): Promise<void> => {
    await fs.writeFile(destination, '# Mine');
  };

  it.each([
    {
      name: 'an item the target cannot hold before a routed file in the way',
      target: (): Target => kiroTarget(['prompt']),
      files: (): Map<string, Uint8Array> => new Map([
        ['deployment-manifest.yml', text('id: sample\n')],
        ['instructions/rules.instructions.md', text('# Rules')],
        ['prompts/a.prompt.md', text('# A')]
      ]),
      manifest: (): ValidatedManifest => ({
        id: 'sample', version: '1.0.0', name: 'Sample', prompts: [{ id: 'rules', name: 'Rules', file: 'instructions/rules.instructions.md', type: 'instructions' }]
      }),
      firstStop: 'unsupported',
      code: 'BUNDLE.UNSUPPORTED_CONTENT'
    },
    {
      name: 'a file in the way before content the target cannot hold, in one stage',
      target: (): Target => kiroTarget(),
      files: pathRoutedBundle,
      manifest: pathRoutedManifest,
      firstStop: 'conflict',
      code: 'BUNDLE.DESTINATION_CONFLICT'
    }
  ])('reports the error the install stops on first: $name', async ({ target, files, manifest, firstStop, code }) => {
    const fs = new ListingFileSystem();
    await mine(fs, localPath(kiroDir, 'steering', 'a.prompt.md'));

    const plan = await planBundleWrite(new FileTreeTargetWriter({ fs, env }), target(), files(), manifest(), { conflictPolicy: policy });

    expect(plan.conflicts).not.toEqual([]);
    expect(plan.skipped).not.toEqual([]);
    expect(plan.firstStop).toBe(firstStop);
    await expect(writeBundleForInstall(new FileTreeTargetWriter({ fs, env }), target(), files(), manifest(), { conflictPolicy: policy }))
      .rejects.toMatchObject({ code });
  });
});

describe('writeBundleForInstall (declinedPaths)', () => {
  const rules = localPath(kiroDir, 'steering', 'rules.instructions.md');

  it('leaves out a declined destination, writes the rest and ignores the file in the way there', async () => {
    const fs = new ListingFileSystem();
    await fs.writeFile(rules, '# Mine');

    const outcome = await writeBundleForInstall(new FileTreeTargetWriter({ fs, env }), kiroTarget(), itemBundle(), itemManifest(), {
      conflictPolicy: { bundleId: 'sample-items', owners: [] },
      declinedPaths: [rules]
    });

    expect(outcome.declined).toEqual([rules]);
    expect(outcome.result.written).not.toContain(rules);
    expect(outcome.result.writtenBundlePaths).not.toContain('instructions/rules.instructions.md');
    expect(fs.list(kiroDir)).toEqual(['skills/foo/SKILL.md', 'skills/foo/references/notes.md', 'steering/rules.instructions.md']);
    expect(await fs.readFile(rules)).toBe('# Mine');
  });

  it('writes nothing, and does not fail, when every destination is declined', async () => {
    const fs = new ListingFileSystem();
    const plan = await planBundleWrite(new FileTreeTargetWriter({ fs, env }), kiroTarget(), itemBundle(), itemManifest());

    const outcome = await writeBundleForInstall(new FileTreeTargetWriter({ fs, env }), kiroTarget(), itemBundle(), itemManifest(), {
      declinedPaths: plan.destinations ?? []
    });

    expect(outcome.result.written).toEqual([]);
    expect(outcome.declined.toSorted()).toEqual((plan.destinations ?? []).toSorted());
    expect(fs.list(kiroDir)).toEqual([]);
  });

  it('places the other files of a skill whose SKILL.md is declined in the skill\'s folder', async () => {
    const fs = new ListingFileSystem();
    const files = new Map([
      ['deployment-manifest.yml', text('id: renamed-skill\n')],
      ['skills/source/SKILL.md', text('# Skill')],
      ['skills/source/references/notes.md', text('# Notes')]
    ]);
    const manifest: ValidatedManifest = {
      id: 'renamed-skill', version: '1.0.0', name: 'Renamed', prompts: [{ id: 'renamed', name: 'Renamed', file: 'skills/source/SKILL.md', type: 'skill' }]
    };

    await writeBundleForInstall(new FileTreeTargetWriter({ fs, env }), kiroTarget(), files, manifest, {
      declinedPaths: [localPath(kiroDir, 'skills', 'renamed', 'SKILL.md')]
    });

    expect(fs.list(kiroDir)).toEqual(['skills/renamed/references/notes.md']);
  });

  it('still checks the content the target cannot hold when every destination is declined', async () => {
    const declinedPaths = [localPath(kiroDir, 'steering', 'a.prompt.md')];
    const write = (options: { skipUnsupported?: boolean }): ReturnType<typeof writeBundleForInstall> => writeBundleForInstall(
      new FileTreeTargetWriter({ fs: new ListingFileSystem(), env }), kiroTarget(), pathRoutedBundle(), pathRoutedManifest(), { ...options, declinedPaths }
    );

    await expect(write({})).rejects.toBeInstanceOf(TargetWriteRejectedError);
    const skipping = await write({ skipUnsupported: true });

    expect(skipping.declined).toEqual(declinedPaths);
    expect(skipping.skipped).toEqual([{ path: 'hooks/pre-commit.hook.json', code: 'BUNDLE.UNSUPPORTED_CONTENT', reason: kiroReason }]);
  });

  it('writes the other item of a file two items share when one item\'s destination is declined', async () => {
    const files = new Map([
      ['deployment-manifest.yml', text('id: shared-file\n')],
      ['instructions/shared.instructions.md', text('# Shared')]
    ]);
    const manifest: ValidatedManifest = {
      id: 'shared-file',
      version: '1.0.0',
      name: 'Shared File',
      prompts: [
        { id: 'a', name: 'A', file: 'instructions/shared.instructions.md', type: 'instructions' },
        { id: 'b', name: 'B', file: 'instructions/shared.instructions.md', type: 'instructions' }
      ]
    };
    const fs = new ListingFileSystem();
    const plan = await planBundleWrite(new FileTreeTargetWriter({ fs, env }), kiroTarget(), files, manifest);
    const [declinedPath, otherPath] = plan.destinations ?? [];

    const outcome = await writeBundleForInstall(new FileTreeTargetWriter({ fs, env }), kiroTarget(), files, manifest, {
      declinedPaths: [declinedPath ?? '']
    });

    expect(plan.destinations).toHaveLength(2);
    expect(outcome.declined).toEqual([declinedPath]);
    expect(outcome.result.written).toEqual([otherPath]);
  });

  it('rejects a bundle the target can hold none of, with --skip-unsupported, though a decline is recorded', async () => {
    const files = new Map([
      ['deployment-manifest.yml', text('id: hooks-only\n')],
      ['hooks/pre-commit.hook.json', text('{"hooks":{}}')]
    ]);
    const manifest: ValidatedManifest = { id: 'hooks-only', version: '1.0.0', name: 'Hooks Only' };

    await expect(writeBundleForInstall(new FileTreeTargetWriter({ fs: new ListingFileSystem(), env }), kiroTarget(), files, manifest, {
      skipUnsupported: true,
      declinedPaths: [localPath(kiroDir, 'steering', 'gone.instructions.md')]
    })).rejects.toBeInstanceOf(TargetWriteRejectedError);
  });

  it('never writes a declined destination that an item the first plan skipped would take', async () => {
    const files = new Map([
      ['deployment-manifest.yml', text('id: colliding\n')],
      ['instructions/alpha.instructions.md', text('# Alpha')],
      ['instructions/other.instructions.md', text('# Other')],
      ['instructions/rules.instructions.md', text('# Rules')]
    ]);
    const manifest: ValidatedManifest = {
      id: 'colliding',
      version: '1.0.0',
      name: 'Colliding',
      prompts: [
        { id: 'alpha', name: 'Alpha', file: 'instructions/alpha.instructions.md', type: 'instructions' },
        { id: 'alpha.instructions', name: 'Alpha 2', file: 'instructions/other.instructions.md', type: 'instructions' },
        { id: 'rules', name: 'Rules', file: 'instructions/rules.instructions.md', type: 'instructions' }
      ]
    };
    const fs = new ListingFileSystem();
    const alpha = localPath(kiroDir, 'steering', 'alpha.instructions.md');
    await fs.writeFile(alpha, '# Mine');

    const outcome = await writeBundleForInstall(new FileTreeTargetWriter({ fs, env }), kiroTarget(), files, manifest, {
      skipUnsupported: true,
      declinedPaths: [alpha]
    });

    expect(outcome.declined).toEqual([alpha]);
    expect(outcome.result.written).toEqual([rules]);
    expect(await fs.readFile(alpha)).toBe('# Mine');
  });

  it('refuses declined files, writing nothing, when the writer cannot tell where each file goes', async () => {
    const write = vi.fn(() => Promise.resolve({ written: [], skipped: [] } as TargetWriteResult));
    const writer: TargetWriter = { write, remove: () => Promise.resolve() };

    await expect(writeBundleForInstall(writer, kiroTarget(), itemBundle(), itemManifest(), { declinedPaths: [rules] }))
      .rejects.toMatchObject({ code: 'INTERNAL.DESTINATIONS_UNKNOWN' });
    expect(write).not.toHaveBeenCalled();
  });

  it('writes the other files of a plugin whose plugin.json is declined, at repository scope', async () => {
    const workspaceRoot = localPath('/work', 'repo');
    const manifestText = 'formatVersion: 1\nid: plug\nversion: 1.0.0\nname: Plug\nitems:\n  - { path: plugins/foo/plugin.json, kind: plugin, id: foo }\n';
    const files = new Map([
      ['deployment-manifest.yml', text(manifestText)],
      ['plugins/foo/plugin.json', text('{}')],
      ['plugins/foo/commands/a.md', text('# A')]
    ]);
    const manifest = {
      formatVersion: 1,
      id: 'plug',
      version: '1.0.0',
      name: 'Plug',
      items: [{ path: 'plugins/foo/plugin.json', kind: 'plugin', id: 'foo' }],
      files: [{ path: 'plugins/foo/plugin.json', role: 'installable' }, { path: 'plugins/foo/commands/a.md', role: 'installable' }]
    } as unknown as ValidatedManifest;
    const writer = (): TargetWriter => new RepositoryScopeWriterAdapter(new RepositoryScopeWriter({ fs: new InMemoryFileSystem(), workspaceRoot, commitMode: 'commit' }));
    const plan = await planBundleWrite(writer(), { name: 'repo', type: 'vscode', scope: 'repository' }, files, manifest);
    const pluginJson = (plan.destinations ?? []).find((destination) => destination.endsWith('plugin.json')) ?? '';

    const outcome = await writeBundleForInstall(writer(), { name: 'repo', type: 'vscode', scope: 'repository' }, files, manifest, {
      declinedPaths: [pluginJson]
    });

    expect(outcome.declined).toEqual([pluginJson]);
    expect(outcome.result.written.map((written) => path.basename(written))).toEqual(['a.md']);
  });

  it('plans the writable bundle path of each destination', async () => {
    const plan = await planBundleWrite(new FileTreeTargetWriter({ fs: new ListingFileSystem(), env }), kiroTarget(), itemBundle(), itemManifest());

    expect(plan.writable[plan.destinations?.indexOf(rules) ?? -1]).toBe('instructions/rules.instructions.md');
  });
});

describe('nothingPlacedWarning (#778)', () => {
  const bundle = { id: 'empty-bundle', version: '1.0.0' };
  const placed = { written: [] as string[], skipped: [] as { path: string }[], declined: [] as string[] };

  it('warns when the install placed no file, left nothing out and wrote no MCP server', () => {
    expect(nothingPlacedWarning(bundle, 'ws', placed, false)).toBe(
      'empty-bundle@1.0.0 placed no file on target "ws": the bundle has no file this target installs. Check its deployment-manifest.yml.'
    );
  });

  it.each([
    ['wrote a file', { ...placed, written: ['/workspace/.github/prompts/a.prompt.md'] }, false],
    ['left content out as unsupported', { ...placed, skipped: [{ path: 'hooks/a.json' }] }, false],
    ['kept every file in place by the user\'s choice', { ...placed, declined: ['/workspace/.github/prompts/a.prompt.md'] }, false],
    ['wrote MCP servers only', placed, true]
  ])('says nothing when the install %s', (_label, outcome, hasMcpServers) => {
    expect(nothingPlacedWarning(bundle, 'ws', outcome, hasMcpServers)).toBeUndefined();
  });
});

describe('two manifest items on one file (#779)', () => {
  const files = (): Map<string, Uint8Array> => new Map([
    ['deployment-manifest.yml', text('id: dup\n')],
    ['instructions/first.md', text('# First')],
    ['instructions/second.md', text('# Second')]
  ]);
  const manifest = (): ValidatedManifest => ({
    id: 'dup',
    version: '1.0.0',
    name: 'Dup',
    prompts: [
      { id: 'rules', name: 'A', file: 'instructions/first.md', type: 'instructions' },
      { id: 'rules.instructions', name: 'B', file: 'instructions/second.md', type: 'instructions' }
    ]
  });
  const collision = 'items "instructions/first.md" and "instructions/second.md" would both be installed as steering/rules.instructions.md';

  it('refuses the bundle as an invalid manifest naming both items, and writes nothing', async () => {
    const fs = new ListingFileSystem();

    const failure = writeBundleForInstall(new FileTreeTargetWriter({ fs, env }), kiroTarget(), files(), manifest());

    await expect(failure).rejects.toThrow(collision);
    await expect(failure).rejects.toMatchObject({ code: 'BUNDLE.MANIFEST_INVALID' });
    expect(fs.list(kiroDir)).toEqual([]);
  });

  it('still refuses a new collision as an invalid manifest when unrelated items were skipped earlier', async () => {
    const fs = new ListingFileSystem();

    const failure = writeBundleForInstall(new FileTreeTargetWriter({ fs, env }), kiroTarget(), files(), manifest(), {
      recordedSkips: ['hooks/pre-commit.hook.json']
    });

    await expect(failure).rejects.toThrow(collision);
    await expect(failure).rejects.toMatchObject({ code: 'BUNDLE.MANIFEST_INVALID' });
    expect(fs.list(kiroDir)).toEqual([]);
  });

  it('lists the collision in the write plan', async () => {
    const plan = await planBundleWrite(new FileTreeTargetWriter({ fs: new ListingFileSystem(), env }), kiroTarget(), files(), manifest());

    expect(plan.collisions).toEqual([{ file: 'instructions/second.md', withFile: 'instructions/first.md', destination: 'steering/rules.instructions.md' }]);
  });
});

describe('writeBundleForInstall (recordedSkips, #772)', () => {
  it('leaves out the items skipped earlier without skipUnsupported, and writes the rest', async () => {
    const fs = new ListingFileSystem();

    const outcome = await writeBundleForInstall(new FileTreeTargetWriter({ fs, env }), kiroTarget(), pathRoutedBundle(), pathRoutedManifest(), {
      recordedSkips: ['hooks/pre-commit.hook.json']
    });

    expect(fs.list(kiroDir)).toEqual(['steering/a.prompt.md']);
    expect(outcome.skipped).toEqual([{ path: 'hooks/pre-commit.hook.json', code: 'BUNDLE.UNSUPPORTED_CONTENT', reason: kiroReason }]);
  });

  it('fails, writing nothing, on content the target cannot hold that was not skipped earlier', async () => {
    const fs = new ListingFileSystem();

    const failure = writeBundleForInstall(new FileTreeTargetWriter({ fs, env }), kiroTarget(), pathRoutedBundle(), pathRoutedManifest(), {
      recordedSkips: ['hooks/other.hook.json']
    });

    await expect(failure).rejects.toThrow('target cannot install bundle content: hooks/pre-commit.hook.json');
    await expect(failure).rejects.toBeInstanceOf(TargetWriteRejectedError);
    expect(fs.list(kiroDir)).toEqual([]);
  });
});
