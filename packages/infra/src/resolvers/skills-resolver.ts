/**
 * Skills + local-variant bundle resolvers.
 *
 * Three resolvers in this file (all return Installable.inlineBytes):
 *
 *  1. SkillsBundleResolver — remote skills repo on GitHub (the
 *     `anthropics/skills` convention: each skill lives under
 *     `skills/<id>/SKILL.md` plus arbitrary support files /
 *     subdirectories). The resolver walks `skills/<id>/` via the
 *     contents API and packs every file into a synthesized zip.
 *
 *  2. LocalSkillsBundleResolver — same convention but read from the
 *     local filesystem.
 *
 *  3. LocalAwesomeCopilotBundleResolver — local clone of an
 *     awesome-copilot repo. Reuses AwesomeCopilotBundleResolver's
 *     parser, but with fs IO. Lives here to keep all "local-*"
 *     adapters in a single file.
 *
 * `SkillsBundleResolver` talks to the GitHub Contents API + raw file
 * downloads through the shared `GitHubApi` port rather than a raw
 * `HttpClient` + `TokenProvider` — see `github-resolver.ts`'s module doc
 * for why that consolidation happened. The two `Local*` resolvers below
 * are unaffected (they only ever used `FileSystem`, never HTTP).
 * @module resolvers/skills-resolver
 */
import * as path from 'node:path';
import type {
  BundleResolver,
  BundleSpec,
  FileSystem,
  GitHubApi,
  Installable,
} from '@ai-primitives-hub/core';
import {
  generateSourceId,
} from '@ai-primitives-hub/core';
import * as yaml from 'js-yaml';
import {
  assertDistinctArchivePaths,
  awesomeCopilotArchivePath,
  type AwesomeCopilotManifestCollection,
  createAwesomeCopilotManifest,
} from '../adapters/awesome-copilot-manifest';
import {
  resolveLocalPath,
} from '../adapters/local-path';
import {
  localSkillContentHash,
} from '../adapters/local-skills-adapter';
import {
  skillContentHash,
} from '../adapters/skills-adapter';
import {
  buildZip,
} from '../writers/zip-writer';

/* eslint-disable @typescript-eslint/naming-convention -- GitHub API */
interface ContentsEntry {
  name: string;
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'submodule';
  download_url?: string | null;
  /** Git blob sha of a file. */
  sha?: string;
  url: string;
}
/* eslint-enable @typescript-eslint/naming-convention */

interface ZipEntry {
  path: string;
  bytes: Uint8Array;
}

// ---------------------------------------------------------------------------
//  SkillsBundleResolver — remote
// ---------------------------------------------------------------------------

export interface SkillsResolverOptions {
  /** GitHub repo slug, e.g. `anthropics/skills`. */
  repoSlug: string;
  /** Branch / tag / sha; defaults to repo default branch. */
  ref?: string;
  /** Skills directory inside the repo (default `skills`). */
  skillsPath?: string;
  githubApi: GitHubApi;
}

/**
 * Resolves a skill bundle from a GitHub repo using the
 * `<skillsPath>/<bundleId>/...` convention popularized by
 * anthropics/skills.
 */
export class SkillsBundleResolver implements BundleResolver {
  public constructor(private readonly opts: SkillsResolverOptions) {}

  /**
   * GET /repos/.../contents/<path> via the shared `GitHubApi` — returns
   * null on 404.
   * @param p
   */
  private async fetchContents(p: string): Promise<ContentsEntry[] | null> {
    const refPart = this.opts.ref !== undefined && this.opts.ref.length > 0
      ? `?ref=${encodeURIComponent(this.opts.ref)}`
      : '';
    const url = `/repos/${this.opts.repoSlug}/contents/${p}${refPart}`;
    try {
      const parsed = await this.opts.githubApi.getJson<ContentsEntry[] | ContentsEntry>(url);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch (error) {
      if (error instanceof Error && error.message.includes('404')) {
        return null;
      }
      throw error;
    }
  }

  /**
   * GET a raw download URL via the shared `GitHubApi`; returns null on 404.
   * @param url
   */
  private async fetchBytes(url: string): Promise<Uint8Array | null> {
    try {
      return await this.opts.githubApi.download(url);
    } catch (error) {
      if (error instanceof Error && error.message.includes('404')) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Walk the skill directory recursively, fetch every file, and
   * return a synthesized in-memory zip via Installable.inlineBytes.
   * @param spec Parsed BundleSpec — `bundleId` is the skill id.
   * @returns Installable, or null when the skill directory is missing.
   */
  public async resolve(spec: BundleSpec): Promise<Installable | null> {
    const skillsPath = (this.opts.skillsPath ?? 'skills').replaceAll(/^\/+|\/+$/g, '');
    const [owner, repo] = this.opts.repoSlug.split('/');
    const entries: ZipEntry[] = [];
    // Repository path and blob sha of each file, which the skills adapter hashes for the version.
    const hashed: { path: string; sha?: string }[] = [];
    let foundAny = false;
    const walk = async (dir: string, prefix: string): Promise<void> => {
      const items = await this.fetchContents(dir);
      if (items === null) {
        return;
      }
      for (const item of items) {
        const localPath = `${prefix}${item.name}`;
        if (item.type === 'dir') {
          await walk(item.path, `${localPath}/`);
        } else if (item.type === 'file' && item.download_url !== null && item.download_url !== undefined) {
          const bytes = await this.fetchBytes(item.download_url);
          if (bytes !== null) {
            entries.push({ path: localPath, bytes });
            hashed.push({ path: item.path, sha: item.sha });
            foundAny = true;
          }
        } else if (item.type === 'symlink') {
          // A link to a folder: the adapter hashes its blob too; its target is not packed.
          hashed.push({ path: item.path, sha: item.sha });
        }
      }
    };
    // A candidate is a skill only with a SKILL.md at its root.
    let skillId: string | undefined;
    for (const candidate of skillIdCandidates(spec.bundleId, `skills-${owner}-${repo}-`)) {
      entries.length = 0;
      hashed.length = 0;
      foundAny = false;
      await walk(`${skillsPath}/${candidate}`, '');
      if (entries.some((entry) => entry.path === 'SKILL.md')) {
        skillId = candidate;
        break;
      }
    }
    if (!foundAny || skillId === undefined) {
      return null;
    }
    return skillInstallable(
      spec, skillId, entries, skillContentHash(hashed), 'skills', generateSourceId('skills', `https://github.com/${this.opts.repoSlug}`)
    );
  }
}

// ---------------------------------------------------------------------------
//  LocalSkillsBundleResolver — local filesystem clone
// ---------------------------------------------------------------------------

export interface LocalSkillsResolverOptions {
  /** Path on disk to the skills repo root. */
  rootPath: string;
  skillsPath?: string;
  fs: FileSystem;
}

/**
 * Local-filesystem skills resolver. Same convention but reads from a local clone of the
 * skills repo. The `rootPath` may be an absolute path or a `file://` URL, read as
 * `resolveLocalPath` reads it for source validation.
 */
export class LocalSkillsBundleResolver implements BundleResolver {
  public constructor(private readonly opts: LocalSkillsResolverOptions) {}

  /**
   * Resolve a local skills bundle by walking the skills directory.
   * @param spec Parsed BundleSpec.
   * @returns Installable, or null when the directory is missing.
   */
  public async resolve(spec: BundleSpec): Promise<Installable | null> {
    const root = resolveLocalPath(this.opts.rootPath);
    const skillsPath = (this.opts.skillsPath ?? 'skills').replaceAll(/^\/+|\/+$/g, '');
    const candidates = skillIdCandidates(spec.bundleId, `local-skills-${path.basename(root)}-`);
    // A candidate is a skill only when the files it packs have a SKILL.md at the root.
    let skillId = spec.bundleId;
    let entries: ZipEntry[] = [];
    let contentHash = '';
    for (const candidate of candidates) {
      const skillRoot = path.join(root, skillsPath, candidate);
      const files = await this.opts.fs.exists(skillRoot) ? await listFilesBytes(this.opts.fs, skillRoot) : [];
      if (files.some((file) => file.path === 'SKILL.md')) {
        skillId = candidate;
        entries = files;
        contentHash = await localSkillHashOf(this.opts.fs, skillRoot, files);
        break;
      }
    }
    return skillInstallable(spec, skillId, entries, contentHash, 'local-skills', generateSourceId('local-skills', `file://${stripFileScheme(this.opts.rootPath)}`));
  }
}

// ---------------------------------------------------------------------------
//  LocalAwesomeCopilotBundleResolver — local clone of an awesome-copilot repo
// ---------------------------------------------------------------------------

export interface LocalAwesomeCopilotResolverOptions {
  rootPath: string;
  collectionsPath?: string;
  fs: FileSystem;
}

/**
 * Local-filesystem variant of AwesomeCopilotBundleResolver. Same
 * collection schema; IO is via the FileSystem port instead of HTTP.
 */
export class LocalAwesomeCopilotBundleResolver implements BundleResolver {
  public constructor(private readonly opts: LocalAwesomeCopilotResolverOptions) {}

  /**
   * Resolve a local awesome-copilot collection by reading the collection file.
   * @param spec Parsed BundleSpec.
   * @returns Installable, or null when the collection is missing.
   */
  public async resolve(spec: BundleSpec): Promise<Installable | null> {
    const root = resolveLocalPath(this.opts.rootPath);
    const collectionsPath = (this.opts.collectionsPath ?? 'collections').replaceAll(/^\/+|\/+$/g, '');
    const collectionFile = `${spec.bundleId}.collection.yml`;
    const collectionAbs = path.join(root, collectionsPath, collectionFile);
    if (!(await this.opts.fs.exists(collectionAbs))) {
      return null;
    }
    const yamlText = await this.opts.fs.readFile(collectionAbs);
    const collection = yaml.load(yamlText) as (Omit<AwesomeCopilotManifestCollection, 'id' | 'name' | 'items'> & {
      id?: string; name?: string; items?: { path: string; kind?: string }[]; }) | null;
    if (collection === null || collection === undefined) {
      return null;
    }
    const items = (collection.items ?? []).filter((item) => item.path !== undefined && item.path.length > 0);
    assertDistinctArchivePaths(items);
    const entries: ZipEntry[] = [];
    const fetched: { path: string; kind?: string }[] = [];
    for (const item of items) {
      const itemAbs = path.join(root, item.path);
      if (!(await this.opts.fs.exists(itemAbs))) {
        continue;
      }
      if (item.kind === 'skill') {
        // The whole skill folder, as `LocalAwesomeCopilotAdapter` packs it.
        const skillDir = path.posix.dirname(item.path);
        for (const file of await listFilesBytes(this.opts.fs, path.join(root, skillDir))) {
          entries.push({ path: `${skillDir}/${file.path}`, bytes: file.bytes });
        }
      } else {
        // Bytes, not text: a file may be binary (issue #357).
        entries.push({ path: awesomeCopilotArchivePath(item), bytes: await this.opts.fs.readFileBytes(itemAbs) });
      }
      fetched.push(item);
    }
    if (entries.length === 0) {
      return null;
    }
    const manifestId = collection.id ?? spec.bundleId;
    const manifestVersion = collection.version
      ?? (spec.bundleVersion === 'latest' || spec.bundleVersion === undefined
        ? '0.0.0'
        : spec.bundleVersion);
    // Same manifest and layout as `LocalAwesomeCopilotAdapter`, so the
    // target writer places each item by type.
    const manifest = createAwesomeCopilotManifest(
      {
        ...collection,
        id: manifestId,
        name: collection.name ?? manifestId,
        version: manifestVersion,
        items: fetched as AwesomeCopilotManifestCollection['items']
      },
      { author: 'Local Developer', repository: this.opts.rootPath }
    );
    entries.push({ path: 'deployment-manifest.yml', bytes: Buffer.from(yaml.dump(manifest), 'utf8') });
    const zipBytes = buildZip(entries);
    const sourceId = generateSourceId('local-awesome-copilot', `file://${stripFileScheme(this.opts.rootPath)}`);
    return {
      ref: {
        sourceId,
        sourceType: 'local-awesome-copilot',
        bundleId: manifestId,
        bundleVersion: manifestVersion,
        installed: false
      },
      downloadUrl: '',
      inlineBytes: zipBytes
    };
  }
}

// ---------------------------------------------------------------------------
//  Helpers
// ---------------------------------------------------------------------------

/**
 * The skill folders a bundle id may name, in the order to look for them: for
 * an id the skills source adapters list (`<prefix><skill>`), which hubs and
 * profiles use, the skill name first, then the id itself, which can also be a
 * folder name.
 * @param bundleId Requested bundle id.
 * @param adapterPrefix The adapter's prefix for this source.
 * @returns One or two folder names.
 */
const skillIdCandidates = (bundleId: string, adapterPrefix: string): string[] =>
  bundleId.startsWith(adapterPrefix) && bundleId.length > adapterPrefix.length
    ? [bundleId.slice(adapterPrefix.length), bundleId]
    : [bundleId];

/**
 * Package one skill's files as the skills source adapters do: the files
 * under `skills/<id>/`, and a manifest listing the skill, so writers place
 * it like any bundled skill (#740).
 * @param spec Requested bundle; its id becomes the manifest id.
 * @param skillId Skill folder name.
 * @param files The skill folder's files, relative to the folder.
 * @param contentHash The skill's content hash, as its source adapter computes it; `latest` resolves to `hash:<contentHash>`.
 * @param sourceType `skills` or `local-skills`.
 * @param sourceId Id of the source the skill came from.
 * @returns Installable, or null when the folder has no `SKILL.md`, so it is not a skill.
 * @throws {Error} When `spec.bundleVersion` is a `hash:` version other than the skill's content.
 */
const skillInstallable = (
  spec: BundleSpec,
  skillId: string,
  files: readonly ZipEntry[],
  contentHash: string,
  sourceType: 'skills' | 'local-skills',
  sourceId: string
): Installable | null => {
  const skillMd = files.find((entry) => entry.path === 'SKILL.md');
  if (skillMd === undefined) {
    return null;
  }
  const meta = parseSkillFrontmatter(new TextDecoder().decode(skillMd.bytes));
  const name = meta.name.length > 0 ? meta.name : skillId;
  const version = spec.bundleVersion === 'latest' || spec.bundleVersion === undefined
    ? `hash:${contentHash}`
    : spec.bundleVersion;
  // A content version names exact content: a skill that changed since is not that version.
  if (version.startsWith('hash:') && version !== `hash:${contentHash}`) {
    throw new Error(`skill ${skillId} has changed since version ${version}; its content is now hash:${contentHash}`);
  }
  const description = meta.description.length > 0 ? { description: meta.description } : {};
  const manifest = {
    id: spec.bundleId,
    version,
    name,
    ...description,
    prompts: [{ id: skillId, name, ...description, file: `skills/${skillId}/SKILL.md`, type: 'skill' }]
  };
  const entries: ZipEntry[] = [
    ...files.map((entry) => ({ path: `skills/${skillId}/${entry.path}`, bytes: entry.bytes })),
    { path: 'deployment-manifest.yml', bytes: Buffer.from(yaml.dump(manifest), 'utf8') }
  ];
  return {
    ref: { sourceId, sourceType, bundleId: spec.bundleId, bundleVersion: version, installed: false },
    downloadUrl: '',
    inlineBytes: buildZip(entries)
  };
};

/**
 * Extract `name` + `description` from a SKILL.md YAML frontmatter block.
 * @param md
 */
const parseSkillFrontmatter = (md: string): { name: string; description: string } => {
  const m = /^---\n([\s\S]*?)\n---/.exec(md);
  if (m === null) {
    return { name: '', description: '' };
  }
  try {
    const fm = yaml.load(m[1]) as { name?: string; description?: string } | null;
    return {
      name: typeof fm?.name === 'string' ? fm.name : '',
      description: typeof fm?.description === 'string' ? fm.description : ''
    };
  } catch {
    return { name: '', description: '' };
  }
};

/**
 * Every file below a folder, relative to it with `/`, read as bytes. An entry
 * whose real path is outside the folder, such as a link to another folder, is
 * left out, so a skill cannot pull files from elsewhere on the machine.
 * @param fs Filesystem port.
 * @param dir Absolute folder.
 */
const listFilesBytes = async (fs: FileSystem, dir: string): Promise<ZipEntry[]> => {
  const files: ZipEntry[] = [];
  const realRoot = fs.realpath === undefined ? undefined : await fs.realpath(dir);
  const isInside = async (abs: string): Promise<boolean> => {
    if (realRoot === undefined || fs.realpath === undefined) {
      return true;
    }
    const real = await fs.realpath(abs);
    return real === realRoot || real.startsWith(`${realRoot}${path.sep}`);
  };
  // Folders already walked, by real path: a link back to one of them is a loop.
  const walked = new Set<string>();
  const walk = async (abs: string, prefix: string): Promise<void> => {
    const real = fs.realpath === undefined ? abs : await fs.realpath(abs);
    if (walked.has(real)) {
      return;
    }
    walked.add(real);
    for (const name of await fs.readDir(abs)) {
      const child = path.join(abs, name);
      if (!(await isInside(child))) {
        continue;
      }
      if ((await fs.stat(child)).isDirectory) {
        await walk(child, `${prefix}${name}/`);
      } else {
        files.push({ path: `${prefix}${name}`, bytes: await fs.readFileBytes(child) });
      }
    }
  };
  await walk(dir, '');
  return files;
};

/**
 * A local skill's content hash, read as the local skills adapter reads it:
 * every top-level entry that is not a folder, links included, as text. An
 * entry that cannot be read as a file, such as a link to a folder, is left
 * out; the adapter does not list such a skill at all.
 * A file already packed is hashed from the bytes packed, so the version
 * describes them even if the file changes; a link to a file outside the
 * skill, which is not packed, is read here.
 * @param fs Filesystem port.
 * @param skillRoot Absolute skill folder.
 * @param packed Files packed from the skill folder.
 */
const localSkillHashOf = async (fs: FileSystem, skillRoot: string, packed: readonly ZipEntry[]): Promise<string> => {
  // Decoded as the adapter's text read decodes them, a byte order mark kept.
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const files: { name: string; content: string }[] = [];
  for (const entry of await fs.readDirEntries(skillRoot)) {
    if (entry.isDirectory) {
      continue;
    }
    const bytes = packed.find((file) => file.path === entry.name)?.bytes;
    try {
      files.push({ name: entry.name, content: bytes === undefined ? await fs.readFile(path.join(skillRoot, entry.name)) : decoder.decode(bytes) });
    } catch {
      // Not readable as a file.
    }
  }
  return localSkillContentHash(files);
};

// Source ids stay built from the root as configured, so they do not change with path decoding.
const stripFileScheme = (p: string): string => p.replace(/^file:\/\//, '');
