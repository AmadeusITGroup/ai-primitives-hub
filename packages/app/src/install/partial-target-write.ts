/**
 * Opt-in partial install.
 *
 * By default an install is all-or-nothing: {@link writeBundleSafely}
 * rejects the bundle when the target cannot hold every item. With
 * `skipUnsupported`, the content the target supports is written and the
 * rest is reported, so the caller can record only what was installed.
 * @module install/partial-target-write
 */
import * as path from 'node:path';
import type {
  ExtractedFiles,
  InstallDestinationConflict,
  InstallDestinationWritePolicy,
  Target,
  TargetWriteCollision,
  TargetWritePlan,
  TargetWriter,
  TargetWriteResult,
  ValidatedManifest,
} from '@ai-primitives-hub/core';
import {
  categoryOf,
  determineFileType,
  getInstallableBundleFiles,
  isPrimitiveKind,
  RegistryError,
} from '@ai-primitives-hub/core';
import {
  rollbackAfterFailure,
} from '@ai-primitives-hub/infra';
import * as yaml from 'js-yaml';
import {
  FileTreeTargetWriter,
  type ManifestPlacementItem,
  skillSourcePrefix,
} from '../writers/file-tree-writer';
import {
  type BundleTargetWrite,
  isInstallableItem,
  manifestPlacementItems,
  mergedOverwritten,
  TargetWriteCollisionError,
  TargetWriteConflictError,
  TargetWriteRejectedError,
  writeBundleSafely,
} from './target-write';

/**
 * A bundle item a partial install left out.
 */
export interface SkippedBundleContent {
  /** Bundle-relative path (a manifest item's `file`, or a path-routed file). */
  path: string;
  /** Machine-readable reason code. */
  code: 'BUNDLE.UNSUPPORTED_CONTENT';
  /** Human-readable reason. */
  reason: string;
}

/**
 * Result of {@link writeBundleForInstall}.
 */
export interface BundleInstallWrite extends BundleTargetWrite {
  /** Content left out of the install, sorted by path; empty unless `skipUnsupported` is set. */
  skipped: SkippedBundleContent[];
  /** Destinations left out because they are in `declinedPaths`, sorted. */
  declined: string[];
}

/**
 * The warning for an install that placed nothing (#778): no file written,
 * none left out as unsupported or kept by the user's choice, and no MCP
 * server. The install still succeeds; the warning says the bundle has
 * nothing for the target, which otherwise looks like a successful install.
 * @param bundle - Bundle installed.
 * @param bundle.id - Its id.
 * @param bundle.version - Its version.
 * @param target - Target name.
 * @param outcome - What the write did.
 * @param outcome.written - Files written.
 * @param outcome.skipped - Content left out as unsupported.
 * @param outcome.declined - Files kept in place by the user's choice.
 * @param hasMcpServers - Whether the bundle declares MCP servers, which the install writes.
 * @returns The warning, or undefined when the install placed something.
 */
export const nothingPlacedWarning = (
  bundle: { id: string; version: string },
  target: string,
  outcome: { written: readonly string[]; skipped: readonly unknown[]; declined: readonly string[] },
  hasMcpServers: boolean
): string | undefined => {
  if (outcome.written.length > 0 || outcome.skipped.length > 0 || outcome.declined.length > 0 || hasMcpServers) {
    return undefined;
  }
  return `${bundle.id}@${bundle.version} placed no file on target "${target}": the bundle has no file this target installs. Check its deployment-manifest.yml.`;
};

/**
 * Options for {@link writeBundleForInstall}.
 */
export interface WriteBundleForInstallOptions {
  /**
   * Install the content the target supports and report the rest instead
   * of rejecting the bundle. Defaults to `false` (all-or-nothing).
   */
  skipUnsupported?: boolean;
  /** Existing-file ownership policy, when the caller has install records. */
  conflictPolicy?: InstallDestinationWritePolicy;
  /**
   * Absolute destinations the user chose to keep as they are: the bundle
   * files that would land there are not written, and a file in the way
   * there is not a conflict.
   */
  declinedPaths?: readonly string[];
  /**
   * Bundle paths the user chose to skip in an earlier install, as the record
   * lists them (#772). Without `skipUnsupported` they are left out as the
   * flag would leave them out; other content the target cannot hold still
   * fails the install, with nothing written.
   */
  recordedSkips?: readonly string[];
}

/** A writer result plus every bundle path skipped by preflight or write. */
interface SkippingWrite {
  result: TargetWriteResult;
  skippedPaths: string[];
}

/**
 * Write a validated bundle into a target for an install.
 *
 * Without `skipUnsupported` this is {@link writeBundleSafely}, unchanged:
 * nothing is written when any content cannot be placed. With it, the
 * install is planned before the first write, the supported content is
 * written, and each skipped item is returned in `skipped`. The returned
 * `result.writtenBundlePaths` then lists only installed files, so a
 * lockfile entry built from it never records skipped content.
 *
 * In both modes the bundle is rejected, with nothing written, when the
 * target supports none of its content, and a write failure rolls back
 * what was written.
 * @param writer Target writer.
 * @param target Target configuration.
 * @param files Extracted bundle files (full archive).
 * @param manifest Validated manifest of `files`.
 * @param options Install options.
 * @returns The installable files, the writer result and the skipped content.
 * @throws {TargetWriteRejectedError} When content cannot be placed (default)
 *   or when nothing can be placed (`skipUnsupported`); with `recordedSkips`,
 *   when content not in the list cannot be placed.
 */
export async function writeBundleForInstall(
  writer: TargetWriter,
  target: Target,
  files: ExtractedFiles,
  manifest: ValidatedManifest,
  options: WriteBundleForInstallOptions = {}
): Promise<BundleInstallWrite> {
  if (options.skipUnsupported !== true && (options.recordedSkips?.length ?? 0) > 0) {
    const recorded = new Set(options.recordedSkips);
    const skipPlan = await planBundleWrite(writer, target, files, manifest, { skipUnsupported: true });
    // Two items on one file are refused as the install without recorded skips refuses them, unless the record skipped the later one.
    const newCollisions = skipPlan.collisions.filter((collision) => !recorded.has(collision.file));
    if (newCollisions.length > 0) {
      throw new TargetWriteCollisionError(newCollisions);
    }
    const unexpected = skipPlan.skipped.filter((bundlePath) => !recorded.has(bundlePath));
    if (unexpected.length > 0) {
      throw new TargetWriteRejectedError(unexpected);
    }
    return writeBundleForInstall(writer, target, files, manifest, { ...options, skipUnsupported: true, recordedSkips: undefined });
  }
  if ((options.declinedPaths?.length ?? 0) === 0) {
    return { ...(await writeKept(writer, target, files, manifest, options)), declined: [] };
  }
  const declinedSet = new Set(options.declinedPaths?.map((declinedPath) => path.resolve(declinedPath)));
  const plan = await planBundleWrite(writer, target, files, manifest, { skipUnsupported: true });
  if (plan.destinations === undefined) {
    throw new RegistryError({
      code: 'INTERNAL.DESTINATIONS_UNKNOWN',
      message: `the writer for target "${target.name}" does not report where each file goes, so the files the user kept in place cannot be left out`
    });
  }
  const isDeclined = (destination: string | undefined): boolean => declinedSet.has(path.resolve(destination ?? ''));
  const declined = plan.destinations.filter((destination) => isDeclined(destination)).toSorted();
  let kept = files;
  let keptManifest = manifest;
  let current = plan;
  // Leaving files out can free a destination for an item the plan skipped, such as the later of
  // two items on one destination: plan again until no declined destination is written.
  for (let round = 0; round <= files.size && declinedPlacements(current, isDeclined); round += 1) {
    ({ files: kept, manifest: keptManifest } = await withoutDeclined(writer, target, kept, keptManifest, current, isDeclined));
    current = await planBundleWrite(writer, target, kept, keptManifest, { skipUnsupported: true });
  }
  if (declinedPlacements(current, isDeclined)) {
    throw new RegistryError({
      code: 'INTERNAL.DECLINED_NOT_LEFT_OUT',
      message: `the files the user kept in place could not be left out of the write to target "${target.name}"`
    });
  }
  if (plan.writable.length > 0 && current.writable.length === 0) {
    // Nothing left to write, but content the target cannot hold is still refused, or skipped with the flag.
    if (plan.skipped.length > 0 && options.skipUnsupported !== true) {
      throw new TargetWriteRejectedError(plan.skipped);
    }
    return {
      installableFiles: getInstallableBundleFiles(kept, manifest),
      result: { written: [], skipped: plan.skipped, writtenBundlePaths: [], installedPaths: {}, rollbackSnapshots: [] },
      skipped: unsupportedContent(target, plan.skipped),
      declined
    };
  }
  return { ...(await writeKept(writer, target, kept, keptManifest, options)), declined };
}

// Manifest lists whose entries name a bundle file, in both manifest formats.
const ITEM_LISTS = ['prompts', 'items', 'agents', 'instructions', 'chatmodes', 'skills', 'hooks', 'plugins'] as const;

/**
 * Whether a plan writes a declined destination.
 * @param plan - Write plan with destinations.
 * @param isDeclined - Whether a destination is declined.
 * @returns `true` when one of its destinations is declined.
 */
const declinedPlacements = (plan: BundleWritePlan, isDeclined: (destination: string) => boolean): boolean =>
  (plan.destinations ?? []).some((destination) => isDeclined(destination));

/**
 * The bundle without the files whose every destination in the plan is
 * declined, and without the items placed only on declined destinations.
 * @param writer - Target writer.
 * @param target - Target configuration.
 * @param files - Bundle files.
 * @param manifest - Validated manifest.
 * @param plan - Their write plan, with destinations.
 * @param isDeclined - Whether a destination is declined.
 * @returns The files and manifest to write.
 */
const withoutDeclined = async (
  writer: TargetWriter,
  target: Target,
  files: ExtractedFiles,
  manifest: ValidatedManifest,
  plan: BundleWritePlan,
  isDeclined: (destination: string) => boolean
): Promise<{ files: ExtractedFiles; manifest: ValidatedManifest }> => {
  const destinations = plan.destinations ?? [];
  const declinedSources = new Set(plan.writable.filter((_bundlePath, index) => isDeclined(destinations[index] ?? '')));
  // A file two items share stays while one of its destinations is kept; only the declined items go.
  const sharedSources = new Set(plan.writable.filter((bundlePath, index) => declinedSources.has(bundlePath) && !isDeclined(destinations[index] ?? '')));
  const leftOut = new Set([...declinedSources].filter((bundlePath) => !sharedSources.has(bundlePath)));
  const declinedItems = await itemsPlacedOnlyOn(writer, target, files, manifest, sharedSources, isDeclined);
  return withoutBundlePaths(files, manifest, leftOut, declinedItems);
};

/**
 * The manifest items naming one of `sources` whose every destination is
 * declined, so a file two items share is left out for the declined item only.
 * @param writer Target writer.
 * @param target Target configuration.
 * @param files Bundle files.
 * @param manifest Validated manifest.
 * @param sources Bundle paths with a declined and a kept destination.
 * @param isDeclined Whether a destination is declined.
 * @returns The items to leave out.
 */
const itemsPlacedOnlyOn = async (
  writer: TargetWriter,
  target: Target,
  files: ExtractedFiles,
  manifest: ValidatedManifest,
  sources: ReadonlySet<string>,
  isDeclined: (destination: string) => boolean
): Promise<Set<string>> => {
  const items = new Set<string>();
  const lists = manifest as unknown as Record<string, unknown>;
  for (const key of ITEM_LISTS) {
    const list = lists[key];
    for (const entry of Array.isArray(list) ? list as unknown[] : []) {
      const named = entryKey(entry);
      if (named === undefined || !sources.has(named.file)) {
        continue;
      }
      // The manifest with this entry as its only item.
      const alone = Object.fromEntries(Object.entries(lists).map(([name, value]) => [
        name,
        (ITEM_LISTS as readonly string[]).includes(name) && Array.isArray(value) ? (name === key ? [entry] : []) : value
      ]));
      const plan = await planBundleWrite(writer, target, files, alone as unknown as ValidatedManifest, { skipUnsupported: true });
      const placed = (plan.destinations ?? []).filter((_destination, index) => plan.writable[index] === named.file);
      if (placed.length > 0 && placed.every((destination) => isDeclined(destination))) {
        items.add(named.key);
      }
    }
  }
  return items;
};

/**
 * The source folder of a manifest entry the writers install whole (a
 * skill or a plugin), as `folder/`; `null` for any other entry.
 * @param entry - Manifest list entry.
 * @param file - The bundle file it names.
 * @returns The folder prefix, or `null`.
 */
const directoryItemPrefix = (entry: unknown, file: string): string | null => {
  const skill = skillSourcePrefix(file);
  if (skill !== null) {
    return skill;
  }
  const { kind, type } = entry as { kind?: unknown; type?: unknown };
  const declared = typeof kind === 'string' ? kind : type;
  const folder = path.posix.dirname(file);
  // As the repository writer does, a folder item installs every file under its file's folder.
  return isPrimitiveKind(declared) && categoryOf(declared) === 'directory' && folder !== '.' ? `${folder}/` : null;
};

/**
 * The bundle file a manifest entry names, and a key for the entry.
 * @param entry - Manifest list entry.
 * @returns The file and key, or `undefined` when the entry names no file.
 */
const entryKey = (entry: unknown): { file: string; key: string } | undefined => {
  if (entry === null || typeof entry !== 'object') {
    return undefined;
  }
  const { file, path: itemPath, id } = entry as { file?: unknown; path?: unknown; id?: unknown };
  const named = typeof file === 'string' ? file : itemPath;
  return typeof named === 'string' ? { file: named, key: `${String(id)}\u0000${named}` } : undefined;
};

/**
 * The bundle without some of its files, and without the manifest items those
 * files are: a writer that reads the manifest, from the validated object or
 * from `deployment-manifest.yml`, would otherwise report a listed item with
 * no file as content it cannot place.
 * @param files - Bundle files.
 * @param manifest - Validated manifest.
 * @param leftOut - Bundle paths to leave out.
 * @param leftOutItems - Items to leave out though their file stays, by {@link entryKey}.
 * @returns The files and manifest without them.
 */
const withoutBundlePaths = (
  files: ExtractedFiles,
  manifest: ValidatedManifest,
  leftOut: ReadonlySet<string>,
  leftOutItems: ReadonlySet<string> = new Set()
): { files: ExtractedFiles; manifest: ValidatedManifest } => {
  if (leftOut.size === 0 && leftOutItems.size === 0) {
    return { files, manifest };
  }
  const kept = new Map([...files].filter(([bundlePath]) => !leftOut.has(bundlePath)));
  const keepEntry = (entry: unknown): boolean => {
    const named = entryKey(entry);
    if (named !== undefined && leftOutItems.has(named.key)) {
      return false;
    }
    if (named === undefined || !leftOut.has(named.file)) {
      return true;
    }
    // A skill or plugin whose other files are still written keeps its item, so they land in its folder.
    const prefix = directoryItemPrefix(entry, named.file);
    return prefix !== null && [...kept.keys()].some((bundlePath) => bundlePath.startsWith(prefix));
  };
  const filterLists = (value: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(value)
    .map(([key, list]) => [key, (ITEM_LISTS as readonly string[]).includes(key) && Array.isArray(list) ? list.filter((entry) => keepEntry(entry)) : list]));
  const raw = files.get('deployment-manifest.yml');
  if (raw !== undefined) {
    const parsed = yaml.load(new TextDecoder().decode(raw));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      kept.set('deployment-manifest.yml', new TextEncoder().encode(yaml.dump(filterLists(parsed as Record<string, unknown>))));
    }
  }
  return { files: kept, manifest: filterLists(manifest as unknown as Record<string, unknown>) as unknown as ValidatedManifest };
};

/**
 * {@link writeBundleForInstall} once the declined files are left out.
 * @param writer Target writer.
 * @param target Target configuration.
 * @param files Bundle files to write.
 * @param manifest Validated manifest.
 * @param options Install options.
 * @returns The write, without `declined`.
 */
async function writeKept(
  writer: TargetWriter,
  target: Target,
  files: ExtractedFiles,
  manifest: ValidatedManifest,
  options: WriteBundleForInstallOptions
): Promise<Omit<BundleInstallWrite, 'declined'>> {
  if (options.skipUnsupported !== true) {
    return {
      ...(await writeBundleSafely(writer, target, files, manifest, options.conflictPolicy)),
      skipped: []
    };
  }

  const installableFiles = getInstallableBundleFiles(files, manifest);
  const items = writer instanceof FileTreeTargetWriter
    ? manifestPlacementItems(manifest).filter((item) => isInstallableItem(item, installableFiles))
    : [];
  const { result, skippedPaths } = writer instanceof FileTreeTargetWriter && items.length > 0
    ? await writeItemsSkipping(writer, target, installableFiles, items, options.conflictPolicy)
    : await writeSkipping(writer, target, installableFiles, options.conflictPolicy);

  const skipped = [...new Set(skippedPaths)].toSorted();
  const skippedSet = new Set(skipped);
  return {
    installableFiles,
    result: {
      ...result,
      skipped,
      writtenBundlePaths: result.writtenBundlePaths
        ?? [...installableFiles.keys()].filter((bundlePath) => !skippedSet.has(bundlePath))
    },
    skipped: unsupportedContent(target, skipped)
  };
}

/**
 * The skipped-content entries for bundle paths a target cannot hold.
 * @param target Target configuration.
 * @param paths Bundle paths.
 * @returns One entry per path, with the target in the reason.
 */
export const unsupportedContent = (target: Target, paths: readonly string[]): SkippedBundleContent[] => {
  const reason = `target "${target.name}" (${target.type}) cannot install this content`;
  return paths.map((bundlePath) => ({ path: bundlePath, code: 'BUNDLE.UNSUPPORTED_CONTENT', reason }));
};

/**
 * What {@link planBundleWrite} found: where the bundle would be written,
 * what the target cannot hold, and the existing files in the way.
 */
export interface BundleWritePlan {
  /** Bundle paths the write would place, in the order of `destinations`. */
  writable: string[];
  /** Absolute paths the write would create or replace; absent when the writer does not report them. */
  destinations?: string[];
  /**
   * Bundle paths the target cannot hold, sorted. Without `skipUnsupported`
   * the install fails on them; with it, they are skipped.
   */
  skipped: string[];
  /** Existing files the write would stop on (`BUNDLE.DESTINATION_CONFLICT`). */
  conflicts: InstallDestinationConflict[];
  /** Existing files the write would replace because the policy sets `force`. */
  overwritten: InstallDestinationConflict[];
  /**
   * The failure an install without `skipUnsupported` stops on first: the
   * manifest items are checked before the path-routed files, each for files
   * in the way before content the target cannot hold.
   */
  firstStop?: 'conflict' | 'unsupported';
  /** Items on a destination another item takes: the install fails on them (`BUNDLE.MANIFEST_INVALID`); `skipUnsupported` skips them. */
  collisions: TargetWriteCollision[];
}

/**
 * Plan a bundle write without changing the target: the same preflight
 * {@link writeBundleForInstall} runs before it writes, returned instead of
 * thrown, for a dry run.
 * @param writer Target writer.
 * @param target Target configuration.
 * @param files Extracted bundle files (full archive).
 * @param manifest Validated manifest of `files`.
 * @param options The install's options.
 * @returns The plan.
 */
export async function planBundleWrite(
  writer: TargetWriter,
  target: Target,
  files: ExtractedFiles,
  manifest: ValidatedManifest,
  options: WriteBundleForInstallOptions = {}
): Promise<BundleWritePlan> {
  const installableFiles = getInstallableBundleFiles(files, manifest);
  const items = writer instanceof FileTreeTargetWriter
    ? manifestPlacementItems(manifest).filter((item) => isInstallableItem(item, installableFiles))
    : [];
  const plans: TargetWritePlan[] = [];
  if (writer instanceof FileTreeTargetWriter && items.length > 0) {
    const itemPlan = await writer.preflightManifestItems(target, installableFiles, items, options.conflictPolicy);
    plans.push(itemPlan, await writer.preflight(
      target,
      remainingFiles(installableFiles, items, itemPlan),
      options.conflictPolicy,
      itemPlan.destinations ?? []
    ));
  } else if (writer.preflight !== undefined) {
    plans.push(await writer.preflight(target, installableFiles, options.conflictPolicy));
  }
  const destinations = plans.every((plan) => plan.destinations !== undefined)
    ? plans.flatMap((plan) => plan.destinations ?? [])
    : undefined;
  const firstStop = plans
    .map((plan) => ((plan.conflicts?.length ?? 0) > 0 ? 'conflict' as const : (plan.skipped.length > 0 ? 'unsupported' as const : undefined)))
    .find((stop) => stop !== undefined);
  return {
    writable: plans.flatMap((plan) => plan.writable),
    ...(destinations === undefined || plans.length === 0 ? {} : { destinations }),
    skipped: [...new Set(plans.flatMap((plan) => plan.skipped))].toSorted(),
    conflicts: plans.flatMap((plan) => plan.conflicts ?? []),
    overwritten: plans.flatMap((plan) => plan.overwritten ?? []),
    collisions: plans.flatMap((plan) => plan.collisions ?? []),
    ...(firstStop === undefined ? {} : { firstStop })
  };
}

/**
 * The installable files no manifest item covers, without the files of a
 * skipped item, which are never path-routed.
 * @param installableFiles Installable bundle files.
 * @param items Installable placement items.
 * @param itemPlan The items' preflight plan.
 * @returns The files for path-routed placement.
 */
function remainingFiles(
  installableFiles: ExtractedFiles,
  items: readonly ManifestPlacementItem[],
  itemPlan: TargetWritePlan
): ExtractedFiles {
  const covered = new Set(itemPlan.writable);
  const skippedFiles = new Set(itemPlan.skipped);
  const skippedItems = items.filter((item) => skippedFiles.has(item.file));
  const belongsToSkippedItem = (bundlePath: string): boolean => skippedItems.some((item) => {
    if (bundlePath === item.file) {
      return true;
    }
    if ((item.type ?? determineFileType(item.file, item.tags)) !== 'skill') {
      return false;
    }
    const prefix = skillSourcePrefix(item.file);
    return prefix !== null && bundlePath.startsWith(prefix);
  });
  return new Map([...installableFiles]
    .filter(([bundlePath]) => !covered.has(bundlePath) && !belongsToSkippedItem(bundlePath)));
}

/**
 * Partial write through the writer's own `preflight`/`write`. The full
 * file map is passed on: writers skip what they cannot place, and a
 * repository-scope writer needs every file of a skill directory.
 * @param writer Target writer.
 * @param target Target configuration.
 * @param installableFiles Installable bundle files.
 * @param conflictPolicy
 * @returns The writer result and every skipped bundle path.
 * @throws {TargetWriteRejectedError} When nothing can be written.
 */
async function writeSkipping(
  writer: TargetWriter,
  target: Target,
  installableFiles: ExtractedFiles,
  conflictPolicy?: InstallDestinationWritePolicy
): Promise<SkippingWrite> {
  const plan = writer.preflight === undefined
    ? undefined
    : await writer.preflight(target, installableFiles, conflictPolicy);
  if ((plan?.conflicts?.length ?? 0) > 0) {
    throw new TargetWriteConflictError(plan?.conflicts ?? []);
  }
  if (plan !== undefined && plan.skipped.length > 0 && plan.writable.length === 0) {
    throw new TargetWriteRejectedError(plan.skipped);
  }
  const result = await writer.write(target, installableFiles, conflictPolicy);
  const skippedPaths = [...(plan?.skipped ?? []), ...result.skipped];
  if (result.written.length === 0 && skippedPaths.length > 0) {
    throw new TargetWriteRejectedError(skippedPaths);
  }
  return { result, skippedPaths };
}

/**
 * Partial write of a bundle whose manifest lists placement items: items
 * go through `writeManifestItems`, every other file through path-routed
 * `write`. The files of a skipped item are never path-routed, so they
 * cannot land elsewhere (or over another item's file) by accident.
 * @param writer File-tree writer.
 * @param target Target configuration.
 * @param installableFiles Installable bundle files.
 * @param items Installable placement items.
 * @param conflictPolicy
 * @returns The merged writer result and every skipped bundle path.
 * @throws {TargetWriteRejectedError} When nothing can be written.
 */
async function writeItemsSkipping(
  writer: FileTreeTargetWriter,
  target: Target,
  installableFiles: ExtractedFiles,
  items: readonly ManifestPlacementItem[],
  conflictPolicy?: InstallDestinationWritePolicy
): Promise<SkippingWrite> {
  const itemPlan = await writer.preflightManifestItems(target, installableFiles, items, conflictPolicy);
  if ((itemPlan.conflicts?.length ?? 0) > 0) {
    throw new TargetWriteConflictError(itemPlan.conflicts ?? []);
  }
  const covered = new Set(itemPlan.writable);
  const rest = remainingFiles(installableFiles, items, itemPlan);
  const restPlan = await writer.preflight(target, rest, conflictPolicy);
  if ((restPlan.conflicts?.length ?? 0) > 0) {
    throw new TargetWriteConflictError(restPlan.conflicts ?? []);
  }
  if (covered.size + restPlan.writable.length === 0) {
    throw new TargetWriteRejectedError([...itemPlan.skipped, ...restPlan.skipped]);
  }

  const itemResult = await writer.writeManifestItems(target, installableFiles, items, conflictPolicy);
  let restResult: TargetWriteResult;
  try {
    // The items' files are this install's own, as in `writeBundleSafely`.
    restResult = await writer.write(target, rest, conflictPolicy, itemResult.written);
  } catch (cause) {
    return rollbackAfterFailure(cause, () => writer.rollback(target, itemResult.written, itemResult.rollbackSnapshots));
  }
  return {
    result: {
      written: [...itemResult.written, ...restResult.written],
      skipped: [...itemResult.skipped, ...restResult.skipped],
      writtenBundlePaths: [...(itemResult.writtenBundlePaths ?? []), ...(restResult.writtenBundlePaths ?? [])],
      installedPaths: itemResult.installedPaths ?? {},
      rollbackSnapshots: [...(itemResult.rollbackSnapshots ?? []), ...(restResult.rollbackSnapshots ?? [])],
      ...mergedOverwritten(itemResult, restResult)
    },
    skippedPaths: [...itemPlan.skipped, ...restPlan.skipped, ...itemResult.skipped, ...restResult.skipped]
  };
}
