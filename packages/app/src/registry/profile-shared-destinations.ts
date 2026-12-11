/**
 * Files that two bundles of one profile both install (#760). Hub validation
 * plans each bundle with the placement installs use, for every target type at
 * user scope, and reports each destination more than one bundle would write.
 * Installing such a profile stops on the second bundle unless it is forced,
 * and only the profile author can change that.
 * @module registry/profile-shared-destinations
 */
import * as path from 'node:path';
import {
  type ExtractedFiles,
  type FileSystem,
  type Target,
  TARGET_TYPES,
  type ValidatedManifest,
} from '@ai-primitives-hub/core';
import {
  planBundleWrite,
} from '../install/partial-target-write';
import {
  FileTreeTargetWriter,
} from '../writers/file-tree-writer';

/** A destination that more than one bundle of a profile installs. */
export interface ProfileSharedDestination {
  /** Destination relative to the user's home folder, with `/`. */
  path: string;
  /** Target types it is installed at, sorted. */
  targetTypes: string[];
  /** Bundles that install it, sorted. */
  bundles: string[];
}

/** A profile bundle, read for planning. */
export interface PlannedProfileBundle {
  bundleId: string;
  files: ExtractedFiles;
  manifest: ValidatedManifest;
}

// The home folder the plans are made for; only paths relative to it are reported.
const PLAN_HOME = path.resolve('/hub-validation-home');

/**
 * Plan each bundle for every target type at user scope and report the destinations more than one bundle writes.
 * Planning reads layouts only; nothing is written.
 * @param bundles - The profile's bundles.
 * @param fs - Filesystem port the writer reads layouts through.
 * @returns One entry per destination and set of bundles, with the target types, sorted by path.
 */
export async function findProfileSharedDestinations(
  bundles: readonly PlannedProfileBundle[],
  fs: FileSystem
): Promise<ProfileSharedDestination[]> {
  const shared = new Map<string, ProfileSharedDestination>();
  for (const type of TARGET_TYPES) {
    const writer = new FileTreeTargetWriter({ fs, env: { HOME: PLAN_HOME, USERPROFILE: PLAN_HOME } });
    const target: Target = { name: type, type, scope: 'user' };
    const holders = new Map<string, Set<string>>();
    for (const bundle of bundles) {
      let destinations: readonly string[];
      try {
        destinations = (await planBundleWrite(writer, target, bundle.files, bundle.manifest, { skipUnsupported: true })).destinations ?? [];
      } catch {
        // A target type this bundle cannot be planned for has nothing to compare.
        continue;
      }
      for (const destination of destinations) {
        const relative = path.relative(PLAN_HOME, destination).split(path.sep).join('/');
        holders.set(relative, (holders.get(relative) ?? new Set()).add(bundle.bundleId));
      }
    }
    for (const [relative, ids] of holders) {
      if (ids.size < 2) {
        continue;
      }
      const sorted = [...ids].toSorted();
      const key = `${relative}\u0000${sorted.join('\u0000')}`;
      const entry = shared.get(key) ?? { path: relative, targetTypes: [], bundles: sorted };
      entry.targetTypes.push(type);
      shared.set(key, entry);
    }
  }
  return [...shared.values()]
    .map((entry) => ({ ...entry, targetTypes: entry.targetTypes.toSorted() }))
    .toSorted((left, right) => left.path.localeCompare(right.path));
}

/** One validation finding: the bundles that install a file, and the warning that says so. */
export interface SharedDestinationFinding {
  bundles: string[];
  message: string;
}

/**
 * The validation findings for a profile's shared destinations: one per set
 * of bundles and file name, with every target type it is shared on.
 * @param profileId - Profile checked.
 * @param shared - Its shared destinations.
 * @returns Findings, in the order of `shared`.
 */
export const sharedDestinationFindings = (profileId: string, shared: readonly ProfileSharedDestination[]): SharedDestinationFinding[] => {
  const grouped = new Map<string, { bundles: string[]; fileName: string; targetTypes: Set<string> }>();
  for (const entry of shared) {
    const fileName = entry.path.split('/').at(-1) ?? entry.path;
    const key = `${entry.bundles.join('\u0000')}\u0000${fileName}`;
    const group = grouped.get(key) ?? { bundles: entry.bundles, fileName, targetTypes: new Set<string>() };
    for (const type of entry.targetTypes) {
      group.targetTypes.add(type);
    }
    grouped.set(key, group);
  }
  return [...grouped.values()].map(({ bundles, fileName, targetTypes }) => {
    const names = bundles.map((bundleId) => `'${bundleId}'`);
    const listed = `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`;
    return {
      bundles,
      message: `Profile '${profileId}': bundles ${listed} both install ${fileName} on ${[...targetTypes].toSorted().join(', ')} targets; `
        + 'installing the profile stops on the second one unless it is forced. Change the bundles so each file comes from one of them.'
    };
  });
};
