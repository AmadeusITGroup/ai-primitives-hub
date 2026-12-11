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
  determineFileType,
  getInstallableBundleFiles,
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
  const destinations = plan.destinations ?? [];
  const leftOut = new Set(plan.writable.filter((_bundlePath, index) => declinedSet.has(path.resolve(destinations[index] ?? ''))));
  const declined = destinations.filter((destination) => declinedSet.has(path.resolve(destination))).toSorted();
  const { files: kept, manifest: keptManifest } = withoutBundlePaths(files, manifest, leftOut);
  if (plan.writable.every((bundlePath) => leftOut.has(bundlePath))) {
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
const ITEM_LISTS = ['prompts', 'items', 'agents', 'instructions', 'chatmodes', 'skills'] as const;

/**
 * The bundle without some of its files, and without the manifest items those
 * files are: a writer that reads the manifest, from the validated object or
 * from `deployment-manifest.yml`, would otherwise report a listed item with
 * no file as content it cannot place.
 * @param files - Bundle files.
 * @param manifest - Validated manifest.
 * @param leftOut - Bundle paths to leave out.
 * @returns The files and manifest without them.
 */
const withoutBundlePaths = (
  files: ExtractedFiles,
  manifest: ValidatedManifest,
  leftOut: ReadonlySet<string>
): { files: ExtractedFiles; manifest: ValidatedManifest } => {
  if (leftOut.size === 0) {
    return { files, manifest };
  }
  const kept = new Map([...files].filter(([bundlePath]) => !leftOut.has(bundlePath)));
  const keepEntry = (entry: unknown): boolean => {
    if (entry === null || typeof entry !== 'object') {
      return true;
    }
    const { file, path: itemPath } = entry as { file?: unknown; path?: unknown };
    const named = typeof file === 'string' ? file : itemPath;
    if (typeof named !== 'string' || !leftOut.has(named)) {
      return true;
    }
    // A skill whose other files are still written keeps its item, so they land in its folder.
    const prefix = skillSourcePrefix(named);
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
  return {
    writable: plans.flatMap((plan) => plan.writable),
    ...(destinations === undefined || plans.length === 0 ? {} : { destinations }),
    skipped: [...new Set(plans.flatMap((plan) => plan.skipped))].toSorted(),
    conflicts: plans.flatMap((plan) => plan.conflicts ?? []),
    overwritten: plans.flatMap((plan) => plan.overwritten ?? []),
    collisions: plans.flatMap((plan) => plan.collisions ?? [])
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
