/**
 * What an install level's record entries say about install destinations:
 * which bundle owns each file, and which files a bundle declined. Shared by
 * the CLI and the extension to build an install's write policy.
 * @module records/destination-owners
 */
import * as path from 'node:path';
import type {
  InstallDestinationOwner,
} from '@ai-primitives-hub/core';
import type {
  LocatedToolEntry,
} from './install-record-service';
import {
  recordIdentityOf,
} from './record-identity';

/** A destination a bundle's record entry declined, as an absolute path. */
export interface DeclinedDestination {
  path: string;
  /** Bundle whose file is in place; absent for a file no bundle installed. */
  heldBy?: string;
}

/**
 * Every file the entries list, as an absolute path with the bundle that owns it.
 * @param entries - The level's tool entries.
 */
export const destinationOwnersOf = (entries: readonly LocatedToolEntry[]): InstallDestinationOwner[] =>
  entries.flatMap(({ location, bundleId, entry }) => entry.files.map((file) => ({
    path: path.resolve(location.root, ...file.path.split('/')),
    bundleId,
    identity: recordIdentityOf(bundleId, entry.version),
    checksum: file.checksum
  })));

/**
 * The destinations a bundle's entries for one tool declined, under its key or
 * another key of the same identity, as absolute paths.
 * @param entries - The level's tool entries.
 * @param bundleId - Bundle being installed.
 * @param version - Its version.
 * @param tool - The target's type.
 */
export const declinedDestinationsOf = (
  entries: readonly LocatedToolEntry[],
  bundleId: string,
  version: string,
  tool: string
): DeclinedDestination[] => {
  const identity = recordIdentityOf(bundleId, version);
  return entries
    .filter((located) => located.tool === tool
      && (located.bundleId === bundleId || recordIdentityOf(located.bundleId, located.entry.version) === identity))
    .flatMap(({ location, entry }) => (entry.declined ?? []).map((item) => ({
      path: path.resolve(location.root, ...item.path.split('/')),
      ...(item.heldBy === undefined ? {} : { heldBy: item.heldBy })
    })));
};

/**
 * The bundle paths a bundle's entries for one tool skipped because the tool
 * cannot hold them (#772), under its key or another key of the same identity.
 * @param entries - The level's tool entries.
 * @param bundleId - Bundle being installed.
 * @param version - Its version.
 * @param tool - The target's type.
 * @returns Bundle-relative paths, sorted, without duplicates.
 */
export const skippedItemsOf = (
  entries: readonly LocatedToolEntry[],
  bundleId: string,
  version: string,
  tool: string
): string[] => {
  const identity = recordIdentityOf(bundleId, version);
  return [...new Set(entries
    .filter((located) => located.tool === tool
      && (located.bundleId === bundleId || recordIdentityOf(located.bundleId, located.entry.version) === identity))
    .flatMap(({ entry }) => (entry.skipped ?? []).map((item) => item.path)))].toSorted();
};
