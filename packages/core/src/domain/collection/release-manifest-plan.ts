/**
 * Release manifest planning for `bundle build`.
 *
 * Plans the deployment manifest and the exact archive entries of one
 * source collection: the governed (`formatVersion: 1`) release read from an
 * immutable Git revision, and the pre-`formatVersion` legacy compatibility
 * release read from the working tree.
 *
 * The separately published `lib/src/release-manifest.ts` mirrors release-format
 * behavior; keep the two implementations in lockstep until lib is retired.
 *
 * Each archive entry carries the permission bits to write: installable files
 * the source tree reports as executable get {@link RELEASE_EXECUTABLE_FILE_MODE},
 * everything else {@link RELEASE_FILE_MODE}. Modes are not part of the manifest.
 *
 * Pure domain logic over the injected {@link ReleaseSourceReader} port: no
 * `node:fs`, no `node:child_process`.
 * @module domain/collection/release-manifest-plan
 */
import {
  createHash,
} from 'node:crypto';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import type {
  ReleaseSourceReader,
  ReleaseSourceTree,
} from '../../ports/release-source';
import {
  categoryOf,
} from '../install/category';
import {
  isPrimitiveKind,
  normalizePrimitiveKind,
} from '../primitive/types';
import {
  RegistryError,
} from '../registry-error';
import type {
  Collection,
  CollectionItem,
  ReleaseManifestFileRole,
} from './types';
import {
  evalCasesOverlap,
  generateItemId,
  normalizeEvalFileReference,
  normalizeRepoRelativePath,
  validateEvalFileBytes,
} from './validate';

/** Error message used when governed release evidence is incomplete. */
export const NO_SOURCE_LICENSE_MESSAGE = 'No source license or notice file was found for the governed release';

/** Warning shown when a legacy compatibility archive is produced. */
export const LEGACY_RELEASE_WARNING = 'No committed LICENSE, COPYING, or NOTICE file was found; '
  + 'building a legacy bundle without governed release evidence. '
  + 'Add license text to enable governed self-contained releases.';

/** Permission bits of a non-executable archive entry (`rw-r--r--`). */
export const RELEASE_FILE_MODE = 0o644;

/** Permission bits of an executable archive entry (`rwxr-xr-x`). */
export const RELEASE_EXECUTABLE_FILE_MODE = 0o755;

/** Exact data written to one archive entry. */
export interface ReleaseArchiveEntry {
  path: string;
  role: ReleaseManifestFileRole;
  bytes: Uint8Array;
  /**
   * POSIX permission bits written to the ZIP entry: always
   * {@link RELEASE_FILE_MODE} or {@link RELEASE_EXECUTABLE_FILE_MODE}.
   */
  mode: number;
}

/** A planned manifest paired with the exact files it inventories. */
export interface ReleaseManifestPlan {
  manifest: Record<string, unknown>;
  entries: ReleaseArchiveEntry[];
  collectionPath: string;
  readmeSourcePath?: string;
  evalsAssets?: { path: string; bytes: Uint8Array }[];
  evalCaseFiles?: { itemId: string; sourcePath: string; framework: string; bytes: Uint8Array }[];
}

/** Inputs resolved by a command before planning a release. */
export interface CreateReleaseManifestPlanOptions {
  /** Absolute repository root. */
  repoRoot: string;
  /** Collection file, repo-relative or absolute under `repoRoot`. */
  collectionFile: string;
  version: string;
  /** Explicit source repository URL; defaults to package metadata, then `origin`. */
  source?: string;
  /** Revision to plan from (default `HEAD`). */
  revision?: string;
  /** Explicit package metadata; defaults to the source tree's `package.json`. */
  packageMetadata?: Record<string, unknown>;
}

interface PackageMetadata {
  name?: string;
  description?: string;
  author?: string;
  keywords?: string[];
  license?: string;
  repository?: string | { url?: string };
}

interface CollectionWithMcp extends Collection {
  mcpServers?: Record<string, unknown>;
  mcp?: { items?: Record<string, unknown>; inputs?: unknown[] };
}

interface LegacyCollection extends CollectionWithMcp {
  license?: string;
}

/**
 * Plan the canonical manifest and all non-manifest ZIP entries for one source
 * collection. The returned inventory is based on exact bytes, so callers must
 * write these bytes unchanged into the final archive.
 * @param options - Planning inputs.
 * @param sources - Source reader for the revisioned tree and `origin` remote.
 * @returns The governed release plan. Rejects with {@link NO_SOURCE_LICENSE_MESSAGE}
 * when the revision has no root license/copying/notice file.
 */
export async function createReleaseManifestPlan(
  options: CreateReleaseManifestPlanOptions,
  sources: ReleaseSourceReader
): Promise<ReleaseManifestPlan> {
  const collectionPath = resolveRepoRelativePath(options.repoRoot, options.collectionFile);
  const sourceTree = await sources.openRevision(options.repoRoot, options.revision);
  const collection = yaml.load(decodeUtf8(await sourceTree.readFile(collectionPath))) as CollectionWithMcp;
  if (!collection || typeof collection !== 'object') {
    throw new Error(`Invalid collection YAML: ${collectionPath}`);
  }
  if (typeof collection.id !== 'string' || collection.id.length === 0) {
    throw new Error(`Collection id is required: ${collectionPath}`);
  }
  if (typeof collection.name !== 'string' || collection.name.length === 0) {
    throw new Error(`Collection name is required: ${collectionPath}`);
  }

  const packageMetadata = (options.packageMetadata ?? await readPackageMetadata(sourceTree)) as PackageMetadata;
  const source = await resolveSourceRepository(
    sources,
    options.repoRoot,
    options.source ?? repositoryUrl(packageMetadata.repository)
  );
  const revision = sourceTree.revision;
  const license = collectionLicense(collection, packageMetadata);
  const items = Array.isArray(collection.items) ? collection.items : [];
  assertUniqueEvalItemIds(items, false);
  const licenseSourcePath = items.some((item) => item?.evals !== undefined)
    ? await findLicensePath(sourceTree)
    : undefined;
  if (licenseSourcePath === null) {
    // Keep non-eval revision failures blocking without reading uncommitted cases.
    const references = items.map((item) => describeEvalCase(item, items));
    await collectItemEntries(sourceTree, items, references);
    for (const item of items) {
      await createCanonicalItem(sourceTree, item);
    }
    await sourceTree.readFile(collectionPath);
    const readme = resolveCollectionReadmePath(collection);
    if (readme !== null) {
      await sourceTree.readFile(readme);
    }
    throw new Error(NO_SOURCE_LICENSE_MESSAGE);
  }
  const evals = await planEvalCases(sourceTree, items);
  const evalCaseFiles = evals.flatMap((cases) => cases
    ? [{ itemId: cases.itemId, sourcePath: cases.sourcePath, framework: cases.framework, bytes: cases.bytes }]
    : []);
  const itemEntries = await collectItemEntries(sourceTree, items, evals);
  const canonicalItems: Record<string, unknown>[] = [];
  for (const [index, item] of items.entries()) {
    const canonical = await createCanonicalItem(sourceTree, item);
    const cases = evals[index];
    if (cases) {
      canonical.evals = { path: cases.archivePath, sourcePath: cases.sourcePath, framework: cases.framework };
    }
    canonicalItems.push(canonical);
  }
  const legacyItems = canonicalItems.map((item) => createLegacyItem(item));

  const sourceSnapshotPath = `metadata/source/${collectionPath}`;
  const entries: ReleaseArchiveEntry[] = [
    ...itemEntries,
    {
      path: sourceSnapshotPath,
      role: 'metadata',
      bytes: await sourceTree.readFile(collectionPath),
      mode: RELEASE_FILE_MODE
    }
  ];

  for (const cases of evals) {
    if (cases) {
      entries.push({ path: cases.archivePath, role: 'metadata', bytes: cases.bytes, mode: RELEASE_FILE_MODE });
    }
  }

  const readmeSourcePath = resolveCollectionReadmePath(collection);
  let readmePath: string | undefined;
  if (readmeSourcePath !== null) {
    readmePath = 'README.md';
    entries.push({
      path: readmePath,
      role: 'metadata',
      bytes: await sourceTree.readFile(readmeSourcePath),
      mode: RELEASE_FILE_MODE
    });
  }

  const resolvedLicenseSourcePath = licenseSourcePath ?? await findLicensePath(sourceTree);
  if (resolvedLicenseSourcePath === null) {
    throw new Error(NO_SOURCE_LICENSE_MESSAGE);
  }
  const licensePath = 'LICENSE';
  entries.push({
    path: licensePath,
    role: 'metadata',
    bytes: await sourceTree.readFile(resolvedLicenseSourcePath),
    mode: RELEASE_FILE_MODE
  });

  assertUniqueArchivePaths(entries);
  assertUniqueCanonicalItems(canonicalItems);

  const mcpServers = collection.mcpServers ?? collection.mcp?.items;
  const mcpInputs = collection.mcp?.inputs;
  const manifest = {
    formatVersion: 1,
    id: collection.id,
    version: options.version,
    name: collection.name || packageMetadata.description || '',
    description: collection.description || packageMetadata.description || '',
    author: collection.author || packageMetadata.author || 'Prompt Registry',
    tags: collection.tags || packageMetadata.keywords || [],
    environments: ['vscode', 'windsurf', 'cursor'],
    ...(readmePath === undefined ? {} : { readme: readmePath }),
    license,
    repository: source,
    items: canonicalItems,
    files: sortByPath(entries.map((entry) => ({
      path: entry.path,
      role: entry.role,
      size: entry.bytes.byteLength,
      sha256: sha256(entry.bytes)
    }))),
    provenance: {
      source,
      revision,
      collectionPath,
      sourceSnapshotPath,
      license,
      licensePath
    },
    prompts: legacyItems,
    dependencies: [],
    ...(mcpServers && Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
    ...(mcpInputs && mcpInputs.length > 0 ? { mcpInputs } : {})
  };

  return {
    manifest,
    entries: sortByPath(entries),
    collectionPath,
    ...(evalCaseFiles.length === 0 ? {} : { evalCaseFiles }),
    ...(readmeSourcePath === null ? {} : { readmeSourcePath })
  };
}

/**
 * Plan the pre-formatVersion archive used for legacy compatibility builds.
 *
 * This deliberately reads the working tree and emits the historical manifest
 * shape. It must only be used after governed planning reports missing license
 * evidence (see {@link isMissingSourceLicenseError}); it is not a relaxed
 * governed-release planner.
 * @param options - Planning inputs (`source` and `revision` are ignored).
 * @param sources - Source reader providing the working tree.
 * @returns The legacy release plan.
 */
export async function createLegacyReleaseManifestPlan(
  options: CreateReleaseManifestPlanOptions,
  sources: ReleaseSourceReader
): Promise<ReleaseManifestPlan> {
  const workingTree = sources.openWorkingTree(options.repoRoot);
  const collectionPath = resolveRepoRelativePath(options.repoRoot, options.collectionFile);
  const collectionBytes = await workingTree.readFile(collectionPath);
  const collection = yaml.load(decodeUtf8(collectionBytes)) as LegacyCollection;
  if (!collection || typeof collection !== 'object') {
    throw new Error(`Invalid collection YAML: ${collectionPath}`);
  }
  if (typeof collection.id !== 'string' || collection.id.length === 0) {
    throw new Error(`Collection id is required: ${collectionPath}`);
  }
  if (typeof collection.name !== 'string' || collection.name.length === 0) {
    throw new Error(`Collection name is required: ${collectionPath}`);
  }

  const packageMetadata = (options.packageMetadata ?? await readPackageMetadata(workingTree)) as PackageMetadata;
  const items = Array.isArray(collection.items) ? collection.items : [];
  assertUniqueEvalItemIds(items, true);
  const evals = await planEvalCases(workingTree, items);
  const evalCaseFiles = evals.flatMap((cases) => cases
    ? [{ itemId: cases.itemId, sourcePath: cases.sourcePath, framework: cases.framework, bytes: cases.bytes }]
    : []);
  const prompts: Record<string, unknown>[] = [];
  const entriesByPath = new Map<string, ReleaseArchiveEntry>();

  for (const [index, item] of items.entries()) {
    const itemPath = normalizeRepoRelativePath(item.path);
    const itemBytes = await workingTree.readFile(itemPath);
    const prompt = createLegacyManifestItem(item, itemPath, decodeUtf8(itemBytes));
    const cases = evals[index];
    if (cases) {
      prompt.evals = { sourcePath: cases.sourcePath, framework: cases.framework };
    }
    prompts.push(prompt);
    const kind = normalizePrimitiveKind(item.kind.trim()) ?? item.kind.trim().toLowerCase();

    for (const entryPath of await resolveLegacyItemPaths(workingTree, itemPath, kind)) {
      if (!isEvalSource(entryPath, evals) && !entriesByPath.has(entryPath)) {
        entriesByPath.set(entryPath, {
          path: entryPath,
          role: 'installable',
          bytes: await workingTree.readFile(entryPath),
          mode: await installableMode(workingTree, entryPath)
        });
      }
    }
  }

  const entries = sortByPath([...entriesByPath.values()]);
  assertUniqueArchivePaths(entries);
  const evalsAssets = evals.flatMap((cases) => cases
    ? [{ path: `${collection.id}.${cases.itemId}.${path.posix.basename(cases.sourcePath)}`, bytes: cases.bytes }]
    : []);
  if (new Set(evalsAssets.map((asset) => asset.path)).size !== evalsAssets.length) {
    throw new Error('Release contains duplicate eval asset names');
  }

  const readmeSourcePath = resolveCollectionReadmePath(collection);
  const mcpServers = collection.mcpServers ?? collection.mcp?.items;
  const mcpInputs = collection.mcp?.inputs;
  const repository = normalizeRepositoryUrl(repositoryUrl(packageMetadata.repository));
  const manifest = {
    id: collection.id,
    version: options.version,
    name: collection.name || packageMetadata.description || '',
    description: collection.description || packageMetadata.description || '',
    author: collection.author || packageMetadata.author || 'Prompt Registry',
    tags: collection.tags || packageMetadata.keywords || [],
    environments: ['vscode', 'windsurf', 'cursor'],
    license: collection.license || packageMetadata.license || 'MIT',
    repository,
    prompts,
    dependencies: [],
    ...(readmeSourcePath === null ? {} : { readme: path.basename(readmeSourcePath) }),
    ...(mcpServers && Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
    ...(mcpInputs && mcpInputs.length > 0 ? { mcpInputs } : {})
  };

  return {
    manifest,
    entries,
    collectionPath,
    ...(evalCaseFiles.length === 0 ? {} : { evalCaseFiles }),
    ...(readmeSourcePath === null ? {} : { readmeSourcePath }),
    ...(evalsAssets.length === 0 ? {} : { evalsAssets })
  };
}

/**
 * Identify the one governed-planning failure that permits legacy fallback.
 * All other planning failures remain blocking.
 * @param error - Rejection reason from {@link createReleaseManifestPlan}.
 * @returns `true` only for the missing source license error.
 */
export const isMissingSourceLicenseError = (error: unknown): boolean =>
  error instanceof Error && error.message === NO_SOURCE_LICENSE_MESSAGE;

/**
 * Serialize a planned manifest with the repository's stable YAML settings.
 * @param manifest - Planned manifest.
 * @returns YAML text without line wrapping.
 */
export function serializeReleaseManifest(manifest: Record<string, unknown>): string {
  return yaml.dump(manifest, { lineWidth: -1 });
}

/**
 * Require a full immutable Git object id rather than a mutable ref.
 * @param revision - Candidate revision.
 * @returns The lowercased revision.
 */
export function assertImmutableRevision(revision: string): string {
  if (!/^[a-f0-9]{40,64}$/i.test(revision)) {
    throw new Error(`Source revision must be a full immutable Git object ID, got "${revision}"`);
  }
  return revision.toLowerCase();
}

/**
 * Decode UTF-8 like Node's `Buffer#toString('utf8')`: a leading BOM is kept
 * (`ignoreBOM: true`; the default `TextDecoder` strips it, which would change
 * heading matches) and invalid sequences become U+FFFD.
 *
 * Read-only use: the decoded string only feeds YAML/JSON parsing and item
 * metadata extraction. Archive entries always carry the original bytes from
 * `ReleaseSourceTree.readFile`, so binary files are never round-tripped
 * through this decoder.
 * @param bytes - Raw bytes.
 */
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const decodeUtf8 = (bytes: Uint8Array): string => utf8Decoder.decode(bytes);

interface EvalCasesReference {
  itemId: string;
  itemDirectory: string;
  sourcePath: string;
  archivePath: string;
  framework: string;
}

interface PlannedEvalCases extends EvalCasesReference {
  bytes: Uint8Array;
}

const describeEvalCase = (item: CollectionItem, items: CollectionItem[]): EvalCasesReference | undefined => {
  const reference = normalizeEvalFileReference(item.kind, item.evals);
  if (!reference) {
    return undefined;
  }
  const itemDirectory = path.posix.dirname(normalizeRepoRelativePath(item.path));
  const conflict = evalCasesOverlap(item, reference, items);
  if (conflict) {
    throw new RegistryError({ code: 'BUNDLE.INVALID_EVAL_CASES', message: conflict });
  }
  const itemId = generateItemId(normalizeRepoRelativePath(item.path), 'skill');
  return {
    itemId,
    itemDirectory,
    sourcePath: reference.path,
    archivePath: `metadata/evals/${itemId}/${path.posix.basename(reference.path)}`,
    framework: reference.framework
  };
};

const planEvalCases = async (tree: ReleaseSourceTree, items: CollectionItem[]): Promise<(PlannedEvalCases | undefined)[]> => {
  const planned: (PlannedEvalCases | undefined)[] = [];
  for (const item of items) {
    const reference = describeEvalCase(item, items);
    if (!reference) {
      planned.push(undefined);
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = await tree.readRegularFile(reference.sourcePath);
    } catch (error) {
      throw new RegistryError({
        code: 'BUNDLE.INVALID_EVAL_CASES',
        message: `Cannot read evaluation cases at "${reference.sourcePath}": ${error instanceof Error ? error.message : String(error)}`,
        hint: 'Use a regular cases file inside the repository and commit it before building.',
        cause: error
      });
    }
    validateEvalFileBytes(bytes, reference.framework);
    planned.push({ ...reference, bytes });
  }
  return planned;
};

const isEvalSource = (filePath: string, evals: (EvalCasesReference | undefined)[]): boolean =>
  evals.some((cases) => cases !== undefined && (filePath === cases.sourcePath
    || (cases.framework === 'skill-eval'
      && path.posix.dirname(cases.sourcePath) !== cases.itemDirectory
      && filePath.startsWith(`${path.posix.join(path.posix.dirname(cases.sourcePath), 'files')}/`))));

const resolveSourceRepository = async (
  sources: ReleaseSourceReader,
  repoRoot: string,
  preferredSource?: string
): Promise<string> => {
  const candidate = preferredSource || await sources.readRemoteUrl(repoRoot);
  const source = normalizeRepositoryUrl(candidate);
  if (!source) {
    throw new Error('Unable to resolve a source repository URL from package metadata or git remote origin');
  }
  return source;
};

const collectItemEntries = async (
  sourceTree: ReleaseSourceTree,
  items: CollectionItem[],
  evals: (EvalCasesReference | undefined)[]
): Promise<ReleaseArchiveEntry[]> => {
  const entries = new Map<string, ReleaseArchiveEntry>();
  for (const item of items) {
    const itemPath = normalizeRepoRelativePath(item.path);
    const kind = normalizeKind(item.kind);
    const paths = isDirectoryUnit(kind)
      ? await listInstallableDirectoryFiles(sourceTree, path.posix.dirname(itemPath))
      : [itemPath];
    for (const entryPath of paths) {
      if (!isEvalSource(entryPath, evals) && !entries.has(entryPath)) {
        entries.set(entryPath, {
          path: entryPath,
          role: 'installable',
          bytes: await sourceTree.readFile(entryPath),
          mode: await installableMode(sourceTree, entryPath)
        });
      }
    }
  }
  return [...entries.values()];
};

/**
 * Archive mode of one installable file. Trees without `isExecutable` have no
 * executable files.
 * @param tree - Tree the file is read from.
 * @param entryPath - Normalized repo-relative path.
 */
const installableMode = async (tree: ReleaseSourceTree, entryPath: string): Promise<number> =>
  (await tree.isExecutable?.(entryPath)) === true ? RELEASE_EXECUTABLE_FILE_MODE : RELEASE_FILE_MODE;

/**
 * Whether items of a kind ship and install as their whole directory
 * (install category `directory`). Unknown kinds are not.
 * @param kind - Item kind (canonical, or a raw lowercased spelling).
 */
const isDirectoryUnit = (kind: string): boolean => isPrimitiveKind(kind) && categoryOf(kind) === 'directory';

const listInstallableDirectoryFiles = async (sourceTree: ReleaseSourceTree, directory: string): Promise<string[]> =>
  (await sourceTree.listFiles(directory)).filter((entry) => !isIgnoredPath(entry)).toSorted(comparePaths);

const isIgnoredPath = (entry: string): boolean => {
  const segments = entry.split('/');
  const fileName = segments.at(-1) ?? '';
  return segments.includes('__pycache__')
    || segments.includes('.git')
    || segments.includes('node_modules')
    || fileName === '.DS_Store'
    || fileName.endsWith('.pyc')
    || fileName.endsWith('.pyo');
};

const itemTags = (item: CollectionItem): string[] | undefined =>
  Array.isArray(item.tags) && item.tags.length > 0 ? [...item.tags] : undefined;

const createCanonicalItem = async (
  sourceTree: ReleaseSourceTree,
  item: CollectionItem
): Promise<Record<string, unknown>> => {
  const itemPath = normalizeRepoRelativePath(item.path);
  const kind = normalizeKind(item.kind);
  const content = decodeUtf8(await sourceTree.readFile(itemPath));
  const metadata = extractItemMetadata(content, itemPath);
  const id = generateItemId(itemPath, kind);
  const tags = itemTags(item);
  return {
    id,
    path: itemPath,
    kind,
    name: metadata.name || id,
    description: metadata.description,
    ...(tags === undefined ? {} : { tags })
  };
};

const createLegacyItem = (canonical: Record<string, unknown>): Record<string, unknown> => {
  return {
    id: canonical.id,
    name: canonical.name,
    description: canonical.description,
    file: canonical.path,
    type: legacyType(String(canonical.kind)),
    ...(canonical.tags === undefined ? {} : { tags: canonical.tags })
  };
};

const extractItemMetadata = (content: string, itemPath: string): { name: string; description: string } => {
  if (itemPath.endsWith('.json')) {
    try {
      const parsed = JSON.parse(content) as Record<string, unknown>;
      return {
        name: typeof parsed.name === 'string' ? parsed.name : '',
        description: typeof parsed.description === 'string' ? parsed.description : ''
      };
    } catch {
      return { name: '', description: '' };
    }
  }
  const nameMatch = /^#\s+(.+)$/m.exec(content);
  const descriptionMatch = /^##?\s*Description[:\s]+(.+)$/im.exec(content)
    ?? /^>\s*(.+)$/m.exec(content);
  return {
    name: nameMatch?.[1] ?? '',
    description: descriptionMatch?.[1] ?? ''
  };
};

/**
 * Canonicalize an item kind via the shared primitive alias table.
 * `value.trim()` runs first so a non-string kind fails exactly as before.
 * @param value - Declared item kind.
 */
const normalizeKind = (value: string): string => {
  const kind = normalizePrimitiveKind(value.trim());
  if (kind === null) {
    throw new Error(`Collection item kind is not a canonical primitive kind: ${value}`);
  }
  return kind;
};

const legacyType = (kind: string): string => ({
  instruction: 'instructions',
  'chat-mode': 'chatmode'
})[kind] ?? kind;

const resolveCollectionReadmePath = (collection: Collection): string | null =>
  collection.readme?.path ? normalizeRepoRelativePath(collection.readme.path) : null;

const resolveRepoRelativePath = (repoRoot: string, candidate: string): string => {
  const relative = path.isAbsolute(candidate) ? path.relative(repoRoot, candidate) : candidate;
  return normalizeRepoRelativePath(relative);
};

const readPackageMetadata = async (tree: ReleaseSourceTree): Promise<Record<string, unknown>> => {
  try {
    return JSON.parse(decodeUtf8(await tree.readFile('package.json'))) as Record<string, unknown>;
  } catch {
    return {};
  }
};

/**
 * Installable working-tree paths of one legacy item. Directory-category kinds
 * ship their whole directory. The item file itself was already read from that
 * directory, so the directory exists; the listing is used as-is (an empty
 * listing means it holds no regular files).
 * @param workingTree - Working tree of the repository.
 * @param itemPath - Normalized item path.
 * @param kind - Declared item kind.
 */
const resolveLegacyItemPaths = async (
  workingTree: ReleaseSourceTree,
  itemPath: string,
  kind: string
): Promise<string[]> => {
  if (!isDirectoryUnit(kind)) {
    return [itemPath];
  }
  return (await workingTree.listFiles(path.posix.dirname(itemPath)))
    .filter((entry) => !isIgnoredPath(entry))
    .toSorted(comparePaths);
};

const createLegacyManifestItem = (
  item: CollectionItem,
  itemPath: string,
  content: string
): Record<string, unknown> => {
  const metadata = extractItemMetadata(content, itemPath);
  const kind = item.kind.trim().toLowerCase();
  const id = generateItemId(itemPath, kind);
  const tags = itemTags(item);
  return {
    id,
    name: metadata.name || id,
    description: metadata.description,
    file: itemPath,
    type: legacyType(kind),
    ...(tags === undefined ? {} : { tags })
  };
};

const repositoryUrl = (repository: PackageMetadata['repository']): string =>
  typeof repository === 'string' ? repository : repository?.url ?? '';

const normalizeRepositoryUrl = (value: string): string =>
  value.replace(/^git\+/, '').replace(/\.git$/, '');

const collectionLicense = (_collection: Collection, packageMetadata: PackageMetadata): string =>
  packageMetadata.license || 'SEE LICENSE IN LICENSE';

const findLicensePath = async (sourceTree: ReleaseSourceTree): Promise<string | null> => {
  const candidate = (await sourceTree.listFiles('.', { recursive: false }))
    .filter((entry) => !entry.includes('/'))
    .find((name) => /^(license|copying|notice)(\.[^.]*)?$/i.test(name));
  return candidate ?? null;
};

const sha256 = (content: Uint8Array): string =>
  `sha256:${createHash('sha256').update(content).digest('hex')}`;

const sortByPath = <T extends { path: string }>(values: readonly T[]): T[] =>
  values.toSorted((left, right) => comparePaths(left.path, right.path));

const comparePaths = (left: string, right: string): number =>
  left < right ? -1 : (left > right ? 1 : 0);

const assertUniqueArchivePaths = (entries: ReleaseArchiveEntry[]): void => {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.path)) {
      throw new Error(`Release archive contains duplicate path: ${entry.path}`);
    }
    seen.add(entry.path);
  }
};

const assertUniqueEvalItemIds = (items: CollectionItem[], legacy: boolean): void => {
  if (!items.some((item) => item.evals !== undefined)) {
    return;
  }
  const seen = new Map<string, boolean>();
  for (const item of items) {
    const rawKind = item.kind.trim().toLowerCase();
    const kind = legacy ? rawKind : (normalizePrimitiveKind(rawKind) ?? rawKind);
    const id = generateItemId(normalizeRepoRelativePath(item.path), kind);
    const hasEvals = item.evals !== undefined;
    if (seen.has(id) && (hasEvals || seen.get(id))) {
      throw new Error(`Release manifest contains duplicate item id: ${id}`);
    }
    seen.set(id, hasEvals);
  }
};

const assertUniqueCanonicalItems = (items: Record<string, unknown>[]): void => {
  const ids = new Set<string>();
  const paths = new Set<string>();
  for (const item of items) {
    const id = String(item.id);
    const itemPath = String(item.path);
    if (ids.has(id)) {
      throw new Error(`Release manifest contains duplicate item id: ${id}`);
    }
    if (paths.has(itemPath)) {
      throw new Error(`Release manifest contains duplicate item path: ${itemPath}`);
    }
    ids.add(id);
    paths.add(itemPath);
  }
};
