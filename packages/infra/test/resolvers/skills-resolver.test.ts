/**
 * Coverage tests for infra/resolvers/skills-resolver.ts.
 *
 * No equivalent test existed in the reference branch this module was
 * ported from (a pre-existing gap there, not something dropped during
 * this port) — written fresh against the three resolvers' actual
 * behavior.
 */
import * as nodeFs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  pathToFileURL,
} from 'node:url';
import type {
  Bundle,
  Installable,
  RegistrySource,
} from '@ai-primitives-hub/core';
import * as yaml from 'js-yaml';
import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  LocalAwesomeCopilotAdapter,
} from '../../src/adapters/local-awesome-copilot-adapter';
import {
  LocalSkillsAdapter,
} from '../../src/adapters/local-skills-adapter';
import {
  SkillsAdapter,
} from '../../src/adapters/skills-adapter';
import {
  ZipBundleExtractor,
} from '../../src/extractors/zip-bundle-extractor';
import {
  NodeFileSystem,
} from '../../src/fs/node-filesystem';
import {
  LocalAwesomeCopilotBundleResolver,
  LocalSkillsBundleResolver,
  SkillsBundleResolver,
} from '../../src/resolvers/skills-resolver';
import {
  FakeGitHubApi,
} from '../helpers/fake-github-api';
import {
  FixedClock,
} from '../helpers/fixed-clock';
import {
  InMemoryFileSystem,
} from '../helpers/in-memory-filesystem';
import {
  RecordingGitHubApi,
} from '../helpers/recording-github-api';

const bundleOf = async (installable: Installable | null): Promise<{ files: Map<string, Uint8Array>; manifest: Record<string, unknown> }> => {
  const files = await new ZipBundleExtractor().extract(installable?.inlineBytes ?? new Uint8Array());
  return {
    files,
    manifest: yaml.load(new TextDecoder().decode(files.get('deployment-manifest.yml'))) as Record<string, unknown>
  };
};

describe('SkillsBundleResolver', () => {
  const CONTENTS_PATH = '/repos/anthropics/skills/contents/skills/my-skill';

  it('returns null when the skill directory does not exist', async () => {
    // Nothing seeded -> FakeGitHubApi.getJson throws a 404-shaped error.
    const resolver = new SkillsBundleResolver({ repoSlug: 'anthropics/skills', githubApi: new FakeGitHubApi() });

    const result = await resolver.resolve({ bundleId: 'my-skill' });
    expect(result).toBeNull();
  });

  it('builds a zip from every file in the skill directory', async () => {
    const githubApi = new FakeGitHubApi()
      .seedJson(CONTENTS_PATH, [
        { name: 'SKILL.md', path: 'skills/my-skill/SKILL.md', type: 'file', download_url: 'https://raw/SKILL.md', url: 'https://api/skill' }
      ])
      .seedBytes('https://raw/SKILL.md', new TextEncoder().encode('---\nname: My Skill\ndescription: Does things\n---\n# My Skill'));
    const resolver = new SkillsBundleResolver({ repoSlug: 'anthropics/skills', githubApi });

    const result = await resolver.resolve({ bundleId: 'my-skill', bundleVersion: '1.2.3' });
    expect(result).not.toBeNull();
    expect(result?.ref.sourceType).toBe('skills');
    expect(result?.ref.bundleVersion).toBe('1.2.3');
    expect(result?.inlineBytes?.length).toBeGreaterThan(0);
  });

  it('recurses into subdirectories', async () => {
    const githubApi = new FakeGitHubApi()
      .seedJson(CONTENTS_PATH, [
        { name: 'SKILL.md', path: 'skills/my-skill/SKILL.md', type: 'file', download_url: 'https://raw/SKILL.md', url: 'https://api/skill' },
        { name: 'sub', path: 'skills/my-skill/sub', type: 'dir', url: 'https://api/sub' }
      ])
      .seedJson('/repos/anthropics/skills/contents/skills/my-skill/sub', [
        { name: 'file.md', path: 'skills/my-skill/sub/file.md', type: 'file', download_url: 'https://raw/file.md', url: 'https://api/file' }
      ])
      .seedBytes('https://raw/SKILL.md', new TextEncoder().encode('# Skill'))
      .seedBytes('https://raw/file.md', new TextEncoder().encode('content'));
    const resolver = new SkillsBundleResolver({ repoSlug: 'anthropics/skills', githubApi });

    const { files } = await bundleOf(await resolver.resolve({ bundleId: 'my-skill' }));
    expect(new TextDecoder().decode(files.get('skills/my-skill/sub/file.md'))).toBe('content');
  });

  it('returns null for a folder without SKILL.md, which is not a skill', async () => {
    const githubApi = new FakeGitHubApi()
      .seedJson(CONTENTS_PATH, [
        { name: 'notes.md', path: 'skills/my-skill/notes.md', type: 'file', download_url: 'https://raw/notes.md', url: 'https://api/notes' }
      ])
      .seedBytes('https://raw/notes.md', new TextEncoder().encode('content'));
    const resolver = new SkillsBundleResolver({ repoSlug: 'anthropics/skills', githubApi });

    expect(await resolver.resolve({ bundleId: 'my-skill' })).toBeNull();
  });

  it('places the skill under skills/<id>/ and lists it in the manifest, as the source adapter does (#740)', async () => {
    const raw = 'https://raw.githubusercontent.com/owner/repo/main';
    const skillMd = '---\nname: My Skill\ndescription: Does things\n---\n# My Skill';
    const githubApi = new FakeGitHubApi()
      .seedJson('/repos/owner/repo/contents/skills/my-skill', [
        { name: 'SKILL.md', path: 'skills/my-skill/SKILL.md', type: 'file', download_url: `${raw}/skills/my-skill/SKILL.md`, url: 'https://api/skill' },
        { name: 'assets', path: 'skills/my-skill/assets', type: 'dir', url: 'https://api/assets' }
      ])
      .seedJson('/repos/owner/repo/contents/skills/my-skill/assets', [
        { name: 'diagram.png', path: 'skills/my-skill/assets/diagram.png', type: 'file', download_url: `${raw}/skills/my-skill/assets/diagram.png`, url: 'https://api/png' }
      ])
      .seedText(`${raw}/skills/my-skill/SKILL.md`, skillMd)
      .seedBytes(`${raw}/skills/my-skill/SKILL.md`, new TextEncoder().encode(skillMd))
      .seedBytes(`${raw}/skills/my-skill/assets/diagram.png`, new Uint8Array([1, 2, 3]));

    const { files, manifest } = await bundleOf(await new SkillsBundleResolver({ repoSlug: 'owner/repo', githubApi }).resolve({ bundleId: 'my-skill' }));

    expect([...files.keys()].toSorted()).toEqual([
      'deployment-manifest.yml',
      'skills/my-skill/SKILL.md',
      'skills/my-skill/assets/diagram.png'
    ]);
    expect(manifest).toMatchObject({
      id: 'my-skill',
      name: 'My Skill',
      prompts: [{ id: 'my-skill', name: 'My Skill', description: 'Does things', file: 'skills/my-skill/SKILL.md', type: 'skill' }]
    });

    const source: RegistrySource = { id: 'src', name: 'Skills', type: 'skills', url: 'https://github.com/owner/repo', enabled: true, priority: 0 };
    const adapterFiles = await new ZipBundleExtractor().extract(
      await new SkillsAdapter(source, githubApi, new FixedClock(0)).downloadBundle({ id: 'skills-owner-repo-my-skill' } as Bundle)
    );
    const adapterManifest = yaml.load(new TextDecoder().decode(adapterFiles.get('deployment-manifest.yml'))) as { prompts: Record<string, unknown>[] };
    expect([...files.keys()].toSorted()).toEqual([...adapterFiles.keys()].toSorted());
    const { tags: _tags, ...adapterPrompt } = adapterManifest.prompts[0];
    expect((manifest.prompts as unknown[])[0]).toEqual(adapterPrompt);
  });

  it('versions a skill by its content as the source adapter does, so update sees a change (#771)', async () => {
    const raw = 'https://raw.githubusercontent.com/owner/repo/main';
    const skillMd = '---\nname: My Skill\n---\n# My Skill';
    const seed = (scriptSha: string): FakeGitHubApi => new FakeGitHubApi()
      .seedJson('/repos/owner/repo/git/trees/main?recursive=1', { tree: [
        { path: 'skills/my-skill/SKILL.md', type: 'blob', sha: 'sha-skill' },
        { path: 'skills/my-skill/scripts/run.sh', type: 'blob', sha: scriptSha }
      ] })
      .seedJson('/repos/owner/repo/contents/skills/my-skill', [
        { name: 'SKILL.md', path: 'skills/my-skill/SKILL.md', sha: 'sha-skill', type: 'file', download_url: `${raw}/skills/my-skill/SKILL.md`, url: 'https://api/skill' },
        { name: 'scripts', path: 'skills/my-skill/scripts', sha: 'sha-dir', type: 'dir', url: 'https://api/scripts' }
      ])
      .seedJson('/repos/owner/repo/contents/skills/my-skill/scripts', [
        { name: 'run.sh', path: 'skills/my-skill/scripts/run.sh', sha: scriptSha, type: 'file', download_url: `${raw}/skills/my-skill/scripts/run.sh`, url: 'https://api/run' }
      ])
      .seedText(`${raw}/skills/my-skill/SKILL.md`, skillMd)
      .seedBytes(`${raw}/skills/my-skill/SKILL.md`, new TextEncoder().encode(skillMd))
      .seedBytes(`${raw}/skills/my-skill/scripts/run.sh`, new TextEncoder().encode('echo run'));
    const source: RegistrySource = { id: 'src', name: 'Skills', type: 'skills', url: 'https://github.com/owner/repo', enabled: true, priority: 0 };
    const versions = async (scriptSha: string): Promise<{ adapter: string; resolver: unknown; manifest: unknown }> => {
      const githubApi = seed(scriptSha);
      const [listed] = await new SkillsAdapter(source, githubApi, new FixedClock(0)).fetchBundles();
      const resolved = await new SkillsBundleResolver({ repoSlug: 'owner/repo', githubApi }).resolve({ bundleId: listed.id, bundleVersion: 'latest' });
      return { adapter: listed.version, resolver: resolved?.ref.bundleVersion, manifest: (await bundleOf(resolved)).manifest.version };
    };

    const before = await versions('sha-run-1');
    const after = await versions('sha-run-2');

    expect(before.adapter).toMatch(/^hash:[0-9a-f]{64}$/);
    expect(before.resolver).toBe(before.adapter);
    expect(before.manifest).toBe(before.adapter);
    expect(after.resolver).toBe(after.adapter);
    expect(after.resolver).not.toBe(before.resolver);
  });

  it('versions a skill holding a link to a folder as the source adapter does, so a pinned version resolves', async () => {
    const raw = 'https://raw.githubusercontent.com/owner/repo/main';
    const skillMd = '---\nname: My Skill\n---\n# My Skill';
    // The trees API lists the link as a blob; the contents API lists a link to a folder as `symlink`.
    const githubApi = new FakeGitHubApi()
      .seedJson('/repos/owner/repo/git/trees/main?recursive=1', { tree: [
        { path: 'skills/my-skill/SKILL.md', type: 'blob', sha: 'sha-skill' },
        { path: 'skills/my-skill/shared', type: 'blob', sha: 'sha-link' }
      ] })
      .seedJson('/repos/owner/repo/contents/skills/my-skill', [
        { name: 'SKILL.md', path: 'skills/my-skill/SKILL.md', sha: 'sha-skill', type: 'file', download_url: `${raw}/skills/my-skill/SKILL.md`, url: 'https://api/skill' },
        { name: 'shared', path: 'skills/my-skill/shared', sha: 'sha-link', type: 'symlink', download_url: `${raw}/skills/my-skill/shared`, url: 'https://api/shared' }
      ])
      .seedText(`${raw}/skills/my-skill/SKILL.md`, skillMd)
      .seedBytes(`${raw}/skills/my-skill/SKILL.md`, new TextEncoder().encode(skillMd));
    const source: RegistrySource = { id: 'src', name: 'Skills', type: 'skills', url: 'https://github.com/owner/repo', enabled: true, priority: 0 };
    const [listed] = await new SkillsAdapter(source, githubApi, new FixedClock(0)).fetchBundles();

    const resolved = await new SkillsBundleResolver({ repoSlug: 'owner/repo', githubApi }).resolve({ bundleId: listed.id, bundleVersion: listed.version });

    expect(resolved?.ref.bundleVersion).toBe(listed.version);
    expect([...(await bundleOf(resolved)).files.keys()].some((file) => file.endsWith('shared'))).toBe(false);
  });

  it('names the bundle after the skill id when SKILL.md has no name', async () => {
    const githubApi = new FakeGitHubApi()
      .seedJson(CONTENTS_PATH, [
        { name: 'SKILL.md', path: 'skills/my-skill/SKILL.md', type: 'file', download_url: 'https://raw/SKILL.md', url: 'https://api/skill' }
      ])
      .seedBytes('https://raw/SKILL.md', new TextEncoder().encode('# No frontmatter'));

    const { manifest } = await bundleOf(await new SkillsBundleResolver({ repoSlug: 'anthropics/skills', githubApi }).resolve({ bundleId: 'my-skill' }));

    expect(manifest).toMatchObject({ name: 'my-skill', prompts: [{ id: 'my-skill', name: 'my-skill', file: 'skills/my-skill/SKILL.md', type: 'skill' }] });
  });

  it('finds the skill by the bundle id the skills source adapter lists', async () => {
    const githubApi = new FakeGitHubApi()
      .seedJson('/repos/owner/repo/contents/skills/my-skill', [
        { name: 'SKILL.md', path: 'skills/my-skill/SKILL.md', type: 'file', download_url: 'https://raw/SKILL.md', url: 'https://api/skill' }
      ])
      .seedBytes('https://raw/SKILL.md', new TextEncoder().encode('# Skill'));

    const { files, manifest } = await bundleOf(
      await new SkillsBundleResolver({ repoSlug: 'owner/repo', githubApi }).resolve({ bundleId: 'skills-owner-repo-my-skill' })
    );

    expect([...files.keys()].toSorted()).toEqual(['deployment-manifest.yml', 'skills/my-skill/SKILL.md']);
    expect(manifest).toMatchObject({ id: 'skills-owner-repo-my-skill', prompts: [{ id: 'my-skill', file: 'skills/my-skill/SKILL.md' }] });
  });

  it('still finds a skill folder whose own name starts with the adapter prefix', async () => {
    const githubApi = new FakeGitHubApi()
      .seedJson('/repos/owner/repo/contents/skills/skills-owner-repo-example', [
        { name: 'SKILL.md', path: 'skills/skills-owner-repo-example/SKILL.md', type: 'file', download_url: 'https://raw/SKILL.md', url: 'https://api/skill' }
      ])
      .seedBytes('https://raw/SKILL.md', new TextEncoder().encode('# Skill'));

    const { files } = await bundleOf(
      await new SkillsBundleResolver({ repoSlug: 'owner/repo', githubApi }).resolve({ bundleId: 'skills-owner-repo-example' })
    );

    expect(files.has('skills/skills-owner-repo-example/SKILL.md')).toBe(true);
  });

  it('falls back to the folder named like the id when the skill-name folder is not a skill', async () => {
    const githubApi = new FakeGitHubApi()
      .seedJson('/repos/owner/repo/contents/skills/example', [
        { name: 'notes.md', path: 'skills/example/notes.md', type: 'file', download_url: 'https://raw/notes.md', url: 'https://api/notes' }
      ])
      .seedJson('/repos/owner/repo/contents/skills/skills-owner-repo-example', [
        { name: 'SKILL.md', path: 'skills/skills-owner-repo-example/SKILL.md', type: 'file', download_url: 'https://raw/SKILL.md', url: 'https://api/skill' }
      ])
      .seedBytes('https://raw/notes.md', new TextEncoder().encode('notes'))
      .seedBytes('https://raw/SKILL.md', new TextEncoder().encode('# Skill'));

    const { files } = await bundleOf(
      await new SkillsBundleResolver({ repoSlug: 'owner/repo', githubApi }).resolve({ bundleId: 'skills-owner-repo-example' })
    );

    expect([...files.keys()].toSorted()).toEqual(['deployment-manifest.yml', 'skills/skills-owner-repo-example/SKILL.md']);
  });

  it('calls the contents endpoint through the shared GitHubApi', async () => {
    const inner = new FakeGitHubApi()
      .seedJson(CONTENTS_PATH, [
        { name: 'SKILL.md', path: 'skills/my-skill/SKILL.md', type: 'file', download_url: 'https://raw/SKILL.md', url: 'https://api/skill' }
      ])
      .seedBytes('https://raw/SKILL.md', new TextEncoder().encode('# Skill'));
    const githubApi = new RecordingGitHubApi(inner);
    const resolver = new SkillsBundleResolver({ repoSlug: 'anthropics/skills', githubApi });

    await resolver.resolve({ bundleId: 'my-skill' });
    expect(githubApi.calls).toEqual([
      { method: 'getJson', pathOrUrl: CONTENTS_PATH },
      { method: 'download', pathOrUrl: 'https://raw/SKILL.md' }
    ]);
  });
});

describe('LocalSkillsBundleResolver', () => {
  const makeFs = (): InMemoryFileSystem => {
    const fs = new InMemoryFileSystem();
    fs.seed('/repo/skills/my-skill/SKILL.md', '---\nname: My Skill\ndescription: Local skill\n---\n# Body');
    fs.seed('/repo/skills/my-skill/sub/extra.md', 'extra content');
    return fs;
  };

  it('returns null when the skill directory is missing', async () => {
    const resolver = new LocalSkillsBundleResolver({ rootPath: '/repo', fs: new InMemoryFileSystem() });
    const result = await resolver.resolve({ bundleId: 'missing-skill' });
    expect(result).toBeNull();
  });

  it('walks the local skill directory recursively', async () => {
    const resolver = new LocalSkillsBundleResolver({ rootPath: '/repo', fs: makeFs() });
    const result = await resolver.resolve({ bundleId: 'my-skill', bundleVersion: '2.0.0' });
    expect(result).not.toBeNull();
    expect(result?.ref.sourceType).toBe('local-skills');
    expect(result?.ref.bundleVersion).toBe('2.0.0');
  });

  it('versions a local skill by the content it packs, read once', async () => {
    const source: RegistrySource = { id: 'src', name: 'Local Skills', type: 'local-skills', url: '/repo', enabled: true, priority: 0 };
    const [listed] = await new LocalSkillsAdapter(source, makeFs(), new FixedClock(0)).fetchBundles();
    // SKILL.md changes after the resolver packed it: a second read would see the new text.
    const changing = makeFs();
    const readFile = changing.readFile.bind(changing);
    changing.readFile = async (file: string): Promise<string> => file.endsWith('SKILL.md') ? '# Changed' : readFile(file);

    const resolved = await new LocalSkillsBundleResolver({ rootPath: '/repo', fs: changing }).resolve({ bundleId: listed.id });

    expect(resolved?.ref.bundleVersion).toBe(listed.version);
  });

  it('versions a skill by its content as the local source adapter does (#771)', async () => {
    const fs = makeFs();
    const source: RegistrySource = { id: 'src', name: 'Local Skills', type: 'local-skills', url: '/repo', enabled: true, priority: 0 };
    const versions = async (): Promise<{ adapter: string; resolver: unknown }> => {
      const [listed] = await new LocalSkillsAdapter(source, fs, new FixedClock(0)).fetchBundles();
      const resolved = await new LocalSkillsBundleResolver({ rootPath: '/repo', fs }).resolve({ bundleId: listed.id, bundleVersion: 'latest' });
      return { adapter: listed.version, resolver: resolved?.ref.bundleVersion };
    };

    const before = await versions();
    fs.seed('/repo/skills/my-skill/SKILL.md', '---\nname: My Skill\ndescription: Local skill\n---\n# Body, edited');
    const after = await versions();

    expect(before.adapter).toMatch(/^hash:[0-9a-f]{64}$/);
    expect(before.resolver).toBe(before.adapter);
    expect(after.resolver).toBe(after.adapter);
    expect(after.resolver).not.toBe(before.resolver);
  });

  it.skipIf(process.platform === 'win32')('resolves the version the adapter lists for a skill with a top-level link to a file outside it', async () => {
    const tmp = nodeFs.realpathSync(nodeFs.mkdtempSync(path.join(os.tmpdir(), 'skills-version-link-')));
    try {
      const skillDir = path.join(tmp, 'repo', 'skills', 'my-skill');
      nodeFs.mkdirSync(skillDir, { recursive: true });
      nodeFs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: My Skill\n---\n# Body');
      nodeFs.writeFileSync(path.join(tmp, 'outside.md'), '# Outside');
      nodeFs.symlinkSync(path.join(tmp, 'outside.md'), path.join(skillDir, 'link.md'));
      const fs = new NodeFileSystem();
      const source: RegistrySource = { id: 'src', name: 'Local Skills', type: 'local-skills', url: path.join(tmp, 'repo'), enabled: true, priority: 0 };
      const [listed] = await new LocalSkillsAdapter(source, fs, new FixedClock(0)).fetchBundles();

      const resolved = await new LocalSkillsBundleResolver({ rootPath: path.join(tmp, 'repo'), fs }).resolve({ bundleId: listed.id, bundleVersion: listed.version });

      expect(resolved?.ref.bundleVersion).toBe(listed.version);
    } finally {
      nodeFs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resolves a requested content version only while the skill still has that content', async () => {
    const fs = makeFs();
    const resolver = new LocalSkillsBundleResolver({ rootPath: '/repo', fs });
    const current = (await resolver.resolve({ bundleId: 'my-skill', bundleVersion: 'latest' }))?.ref.bundleVersion as string;

    const pinned = await resolver.resolve({ bundleId: 'my-skill', bundleVersion: current });
    fs.seed('/repo/skills/my-skill/SKILL.md', '---\nname: My Skill\n---\n# Changed');

    expect(pinned?.ref.bundleVersion).toBe(current);
    await expect(resolver.resolve({ bundleId: 'my-skill', bundleVersion: current })).rejects.toThrow(`skill my-skill has changed since version ${current}`);
  });

  it('versions a skill with binary and BOM-prefixed files as the local source adapter does (#771)', async () => {
    const root = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'skills-version-'));
    try {
      const skillDir = path.join(root, 'skills', 'my-skill');
      nodeFs.mkdirSync(skillDir, { recursive: true });
      nodeFs.writeFileSync(path.join(skillDir, 'SKILL.md'), '\uFEFF---\nname: My Skill\n---\n# Body');
      nodeFs.writeFileSync(path.join(skillDir, 'icon.png'), Buffer.from([0x89, 0x50, 0x4E, 0x47, 0xFF, 0xFE, 0x00, 0xC3]));
      const fs = new NodeFileSystem();
      const source: RegistrySource = { id: 'src', name: 'Local Skills', type: 'local-skills', url: root, enabled: true, priority: 0 };

      const [listed] = await new LocalSkillsAdapter(source, fs, new FixedClock(0)).fetchBundles();
      const resolved = await new LocalSkillsBundleResolver({ rootPath: root, fs }).resolve({ bundleId: listed.id, bundleVersion: 'latest' });

      expect(resolved?.ref.bundleVersion).toBe(listed.version);
    } finally {
      nodeFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('places the skill under skills/<id>/ and lists it in the manifest (#740)', async () => {
    const { files, manifest } = await bundleOf(await new LocalSkillsBundleResolver({ rootPath: '/repo', fs: makeFs() }).resolve({ bundleId: 'my-skill' }));

    expect([...files.keys()].toSorted()).toEqual([
      'deployment-manifest.yml',
      'skills/my-skill/SKILL.md',
      'skills/my-skill/sub/extra.md'
    ]);
    expect(manifest).toMatchObject({
      id: 'my-skill',
      name: 'My Skill',
      prompts: [{ id: 'my-skill', name: 'My Skill', description: 'Local skill', file: 'skills/my-skill/SKILL.md', type: 'skill' }]
    });
  });

  it('finds the skill by the bundle id the local skills source adapter lists', async () => {
    const { files, manifest } = await bundleOf(
      await new LocalSkillsBundleResolver({ rootPath: '/repo', fs: makeFs() }).resolve({ bundleId: 'local-skills-repo-my-skill' })
    );

    expect(files.has('skills/my-skill/SKILL.md')).toBe(true);
    expect(manifest).toMatchObject({ id: 'local-skills-repo-my-skill', prompts: [{ id: 'my-skill', file: 'skills/my-skill/SKILL.md' }] });
  });

  it('keeps the bytes of a binary support file', async () => {
    const fs = makeFs();
    const png = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0xFF, 0x00, 0xC3]);
    fs.seed('/repo/skills/my-skill/assets/logo.png', png);

    const { files } = await bundleOf(await new LocalSkillsBundleResolver({ rootPath: '/repo', fs }).resolve({ bundleId: 'my-skill' }));

    expect([...(files.get('skills/my-skill/assets/logo.png') ?? [])]).toEqual([...png]);
  });

  it('still finds a local skill folder whose own name starts with the adapter prefix', async () => {
    const fs = new InMemoryFileSystem();
    fs.seed('/repo/skills/local-skills-repo-example/SKILL.md', '# Skill');

    const { files } = await bundleOf(
      await new LocalSkillsBundleResolver({ rootPath: '/repo', fs }).resolve({ bundleId: 'local-skills-repo-example' })
    );

    expect(files.has('skills/local-skills-repo-example/SKILL.md')).toBe(true);
  });

  it('falls back to the folder named like the id when the skill-name folder is not a skill (local)', async () => {
    const fs = new InMemoryFileSystem();
    fs.seed('/repo/skills/example/notes.md', 'notes');
    fs.seed('/repo/skills/local-skills-repo-example/SKILL.md', '# Skill');

    const { files } = await bundleOf(await new LocalSkillsBundleResolver({ rootPath: '/repo', fs }).resolve({ bundleId: 'local-skills-repo-example' }));

    expect([...files.keys()].toSorted()).toEqual(['deployment-manifest.yml', 'skills/local-skills-repo-example/SKILL.md']);
  });

  it.skipIf(process.platform === 'win32')('does not follow a link inside a local skill to files outside it', async () => {
    const tmp = nodeFs.realpathSync(nodeFs.mkdtempSync(path.join(os.tmpdir(), 'local-skill-link-')));
    try {
      nodeFs.mkdirSync(path.join(tmp, 'repo', 'skills', 'my-skill'), { recursive: true });
      nodeFs.mkdirSync(path.join(tmp, 'private'), { recursive: true });
      nodeFs.writeFileSync(path.join(tmp, 'private', 'secret.txt'), 'secret');
      nodeFs.writeFileSync(path.join(tmp, 'repo', 'skills', 'my-skill', 'SKILL.md'), '# Skill');
      nodeFs.symlinkSync(path.join(tmp, 'private'), path.join(tmp, 'repo', 'skills', 'my-skill', 'linked'));

      const { files } = await bundleOf(await new LocalSkillsBundleResolver({ rootPath: path.join(tmp, 'repo'), fs: new NodeFileSystem() }).resolve({ bundleId: 'my-skill' }));

      expect([...files.keys()].toSorted()).toEqual(['deployment-manifest.yml', 'skills/my-skill/SKILL.md']);
    } finally {
      nodeFs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('skips a link that loops back into the skill folder', async () => {
    const tmp = nodeFs.realpathSync(nodeFs.mkdtempSync(path.join(os.tmpdir(), 'local-skill-loop-')));
    try {
      const skill = path.join(tmp, 'repo', 'skills', 'my-skill');
      nodeFs.mkdirSync(skill, { recursive: true });
      nodeFs.writeFileSync(path.join(skill, 'SKILL.md'), '# Skill');
      nodeFs.symlinkSync(skill, path.join(skill, 'again'));

      const { files } = await bundleOf(await new LocalSkillsBundleResolver({ rootPath: path.join(tmp, 'repo'), fs: new NodeFileSystem() }).resolve({ bundleId: 'my-skill' }));

      expect([...files.keys()].toSorted()).toEqual(['deployment-manifest.yml', 'skills/my-skill/SKILL.md']);
    } finally {
      nodeFs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('passes over a skill-name folder whose SKILL.md links outside it', async () => {
    const tmp = nodeFs.realpathSync(nodeFs.mkdtempSync(path.join(os.tmpdir(), 'local-skill-candidate-')));
    try {
      const skills = path.join(tmp, 'repo', 'skills');
      nodeFs.mkdirSync(path.join(skills, 'example'), { recursive: true });
      nodeFs.mkdirSync(path.join(skills, 'local-skills-repo-example'), { recursive: true });
      nodeFs.writeFileSync(path.join(tmp, 'outside.md'), '# Outside');
      nodeFs.symlinkSync(path.join(tmp, 'outside.md'), path.join(skills, 'example', 'SKILL.md'));
      nodeFs.writeFileSync(path.join(skills, 'local-skills-repo-example', 'SKILL.md'), '# Skill');

      const { files } = await bundleOf(await new LocalSkillsBundleResolver({ rootPath: path.join(tmp, 'repo'), fs: new NodeFileSystem() }).resolve({ bundleId: 'local-skills-repo-example' }));

      expect([...files.keys()].toSorted()).toEqual(['deployment-manifest.yml', 'skills/local-skills-repo-example/SKILL.md']);
    } finally {
      nodeFs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('returns null for a folder without SKILL.md', async () => {
    const fs = new InMemoryFileSystem();
    fs.seed('/repo/skills/my-skill/notes.md', 'notes');
    expect(await new LocalSkillsBundleResolver({ rootPath: '/repo', fs }).resolve({ bundleId: 'my-skill' })).toBeNull();
  });

  it('strips a file:// prefix from rootPath', async () => {
    const resolver = new LocalSkillsBundleResolver({ rootPath: 'file:///repo', fs: makeFs() });
    const result = await resolver.resolve({ bundleId: 'my-skill' });
    expect(result).not.toBeNull();
  });

  it('reads a percent-encoded file:// URL', async () => {
    const root = path.resolve('/my repo');
    const fs = new InMemoryFileSystem();
    fs.seed(path.join(root, 'skills', 'my-skill', 'SKILL.md'), '# Body');
    const resolver = new LocalSkillsBundleResolver({ rootPath: pathToFileURL(root).href, fs });
    expect(await resolver.resolve({ bundleId: 'my-skill' })).not.toBeNull();
  });
});

describe('LocalAwesomeCopilotBundleResolver', () => {
  const makeFs = (): InMemoryFileSystem => {
    const fs = new InMemoryFileSystem();
    fs.seed('/repo/collections/test.collection.yml', 'id: test\nname: Test\nitems:\n  - path: prompts/test.md\n    kind: prompt');
    fs.seed('/repo/prompts/test.md', '# Test Prompt');
    return fs;
  };

  it('returns null when the collection file is missing', async () => {
    const resolver = new LocalAwesomeCopilotBundleResolver({ rootPath: '/repo', fs: new InMemoryFileSystem() });
    const result = await resolver.resolve({ bundleId: 'missing' });
    expect(result).toBeNull();
  });

  it('builds a zip bundle from the local collection', async () => {
    const resolver = new LocalAwesomeCopilotBundleResolver({ rootPath: '/repo', fs: makeFs() });
    const result = await resolver.resolve({ bundleId: 'test', bundleVersion: 'latest' });
    expect(result).not.toBeNull();
    expect(result?.ref.sourceType).toBe('local-awesome-copilot');
    expect(result?.inlineBytes?.length).toBeGreaterThan(0);
  });

  it('reads a percent-encoded file:// URL and a plain absolute path the same way', async () => {
    const root = path.resolve('/my repo');
    const fs = new InMemoryFileSystem();
    fs.seed(path.join(root, 'collections', 'test.collection.yml'), 'id: test\nname: Test\nitems:\n  - path: prompts/test.md\n    kind: prompt');
    fs.seed(path.join(root, 'prompts', 'test.md'), '# Test Prompt');

    for (const rootPath of [pathToFileURL(root).href, root]) {
      const result = await new LocalAwesomeCopilotBundleResolver({ rootPath, fs }).resolve({ bundleId: 'test' });
      expect(result, rootPath).not.toBeNull();
    }
  });

  it('builds the same manifest and layout as the source adapter (#729)', async () => {
    const fs = makeFs();
    fs.seed('/repo/collections/test.collection.yml', [
      'id: test',
      'name: Test',
      'description: Test collection',
      'version: 2.0.0',
      'items:',
      '  - path: prompts/test.md',
      '    kind: prompt',
      '  - path: instructions/style.instructions.md',
      '    kind: instruction',
      '  - path: skills/my-skill/SKILL.md',
      '    kind: skill'
    ].join('\n'));
    fs.seed('/repo/instructions/style.instructions.md', '# Style');
    fs.seed('/repo/skills/my-skill/SKILL.md', '# Skill');
    const resolver = new LocalAwesomeCopilotBundleResolver({ rootPath: '/repo', fs });

    const result = await resolver.resolve({ bundleId: 'test' });
    const files = await new ZipBundleExtractor().extract(result?.inlineBytes ?? new Uint8Array());
    const manifest = yaml.load(new TextDecoder().decode(files.get('deployment-manifest.yml')));

    expect([...files.keys()].toSorted()).toEqual([
      'deployment-manifest.yml',
      'prompts/style.instructions.md',
      'prompts/test.md',
      'skills/my-skill/SKILL.md'
    ]);
    expect(manifest).toMatchObject({
      id: 'test',
      version: '2.0.0',
      prompts: [
        { id: 'test', file: 'prompts/test.md', type: 'prompt' },
        { id: 'style', file: 'prompts/style.instructions.md', type: 'instructions' },
        { id: 'my-skill', file: 'skills/my-skill/SKILL.md', type: 'skill' }
      ]
    });

    const adapter = new LocalAwesomeCopilotAdapter({
      id: 'test-source', name: 'Test', type: 'local-awesome-copilot', url: '/repo', enabled: true, priority: 0
    }, fs);
    const adapterFiles = await new ZipBundleExtractor().extract(
      await adapter.downloadBundle({ downloadUrl: 'file:///repo/collections/test.collection.yml' } as never)
    );
    expect([...files.keys()].toSorted()).toEqual([...adapterFiles.keys()].toSorted());
    expect(manifest).toEqual(yaml.load(new TextDecoder().decode(adapterFiles.get('deployment-manifest.yml'))));
  });

  it('packs the whole folder of a listed skill, binary files included, as the source adapter does', async () => {
    const fs = makeFs();
    const png = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0xFF, 0x00]);
    fs.seed('/repo/collections/test.collection.yml', 'id: test\nname: Test\nitems:\n  - path: skills/my-skill/SKILL.md\n    kind: skill');
    fs.seed('/repo/skills/my-skill/SKILL.md', '# Skill');
    fs.seed('/repo/skills/my-skill/scripts/run.sh', 'echo run');
    fs.seed('/repo/skills/my-skill/assets/logo.png', png);

    const { files } = await bundleOf(await new LocalAwesomeCopilotBundleResolver({ rootPath: '/repo', fs }).resolve({ bundleId: 'test' }));

    expect([...files.keys()].toSorted()).toEqual([
      'deployment-manifest.yml',
      'skills/my-skill/SKILL.md',
      'skills/my-skill/assets/logo.png',
      'skills/my-skill/scripts/run.sh'
    ]);
    expect([...(files.get('skills/my-skill/assets/logo.png') ?? [])]).toEqual([...png]);
    const adapter = new LocalAwesomeCopilotAdapter({
      id: 'test-source', name: 'Test', type: 'local-awesome-copilot', url: '/repo', enabled: true, priority: 0
    }, fs);
    const adapterFiles = await new ZipBundleExtractor().extract(
      await adapter.downloadBundle({ downloadUrl: 'file:///repo/collections/test.collection.yml' } as never)
    );
    expect([...files.keys()].toSorted()).toEqual([...adapterFiles.keys()].toSorted());
  });

  it.skipIf(process.platform === 'win32')('does not follow a link inside a skill folder to files outside it', async () => {
    const tmp = nodeFs.realpathSync(nodeFs.mkdtempSync(path.join(os.tmpdir(), 'skill-link-')));
    try {
      const repo = path.join(tmp, 'repo');
      nodeFs.mkdirSync(path.join(repo, 'collections'), { recursive: true });
      nodeFs.mkdirSync(path.join(repo, 'skills', 'my-skill', 'scripts'), { recursive: true });
      nodeFs.mkdirSync(path.join(tmp, 'private'), { recursive: true });
      nodeFs.writeFileSync(path.join(tmp, 'private', 'secret.txt'), 'secret');
      nodeFs.writeFileSync(path.join(repo, 'collections', 'test.collection.yml'), 'id: test\nname: Test\nitems:\n  - path: skills/my-skill/SKILL.md\n    kind: skill');
      nodeFs.writeFileSync(path.join(repo, 'skills', 'my-skill', 'SKILL.md'), '# Skill');
      nodeFs.writeFileSync(path.join(repo, 'skills', 'my-skill', 'scripts', 'run.sh'), 'echo run');
      nodeFs.symlinkSync(path.join(tmp, 'private'), path.join(repo, 'skills', 'my-skill', 'linked'));

      const { files } = await bundleOf(await new LocalAwesomeCopilotBundleResolver({ rootPath: repo, fs: new NodeFileSystem() }).resolve({ bundleId: 'test' }));

      expect([...files.keys()].toSorted()).toEqual(['deployment-manifest.yml', 'skills/my-skill/SKILL.md', 'skills/my-skill/scripts/run.sh']);
    } finally {
      nodeFs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects two items that would share one bundle path', async () => {
    const fs = makeFs();
    fs.seed('/repo/collections/test.collection.yml', 'id: test\nname: Test\nitems:\n  - path: prompts/review.md\n    kind: prompt\n  - path: instructions/review.md\n    kind: instruction');
    fs.seed('/repo/prompts/review.md', '# Prompt');
    fs.seed('/repo/instructions/review.md', '# Instruction');
    const resolver = new LocalAwesomeCopilotBundleResolver({ rootPath: '/repo', fs });

    await expect(resolver.resolve({ bundleId: 'test' })).rejects.toMatchObject({
      code: 'BUNDLE.MANIFEST_INVALID',
      message: expect.stringContaining('"prompts/review.md" and "instructions/review.md"')
    });
  });

  it('skips missing item files', async () => {
    const fs = makeFs();
    // Reference a missing file via a second collection item.
    fs.seed('/repo/collections/test.collection.yml', 'id: test\nname: Test\nitems:\n  - path: prompts/test.md\n    kind: prompt\n  - path: prompts/missing.md\n    kind: prompt');
    const resolver = new LocalAwesomeCopilotBundleResolver({ rootPath: '/repo', fs });
    const result = await resolver.resolve({ bundleId: 'test' });
    expect(result).not.toBeNull();
  });
});
