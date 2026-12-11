/**
 * Ownership policy for installing files into an existing target.
 * @module domain/install/write-conflict
 */

/** A file path already owned by an installed bundle. */
export interface InstallDestinationOwner {
  /** Absolute path of the installed file. */
  path: string;
  /** Bundle id in the install record. */
  bundleId: string;
  /** Logical bundle identity, used when a versioned key changes during update. */
  identity?: string;
  /** SHA256 of the installed bytes, when recorded. */
  checksum?: string;
}

/** A conflict that prevents an install from taking a destination. */
export interface InstallDestinationConflict {
  /** Absolute path of the destination. */
  path: string;
  reason: 'unrecorded-file' | 'owned-by-another-bundle' | 'modified-managed-file';
  ownerBundleId?: string;
}

/** Inputs that determine which existing destinations this install may replace. */
export interface InstallDestinationWritePolicy {
  /** Bundle being installed. */
  bundleId: string;
  /** Logical identity of the bundle being installed, when known. */
  bundleIdentity?: string;
  /**
   * Replace an unrecorded file or a managed file modified locally (`--force`).
   * A file another bundle records needs {@link takeOverOwned} as well.
   */
  force?: boolean;
  /**
   * With `force`, also replace files another bundle records. Set only by an
   * install that moves those files to its own record entry; otherwise they
   * stay conflicts.
   */
  takeOverOwned?: boolean;
  /**
   * Destinations to replace whatever the conflict, as `force` with
   * `takeOverOwned` does for every path: files the user chose to replace.
   */
  forcePaths?: readonly string[];
  /** Files currently owned by installed bundles at this target level. */
  owners: readonly InstallDestinationOwner[];
  /** Files relinquished by an earlier update in this same record transaction. */
  releasedOwners?: readonly InstallDestinationOwner[];
}

/** A write was refused because an existing destination is not safe to replace. */
export class InstallDestinationConflictError extends Error {
  public readonly code = 'BUNDLE.DESTINATION_CONFLICT';

  public constructor(public readonly conflicts: readonly InstallDestinationConflict[]) {
    super(`install destination conflict: ${conflicts.map((conflict) => conflict.path).toSorted().join(', ')}`);
    this.name = 'InstallDestinationConflictError';
  }
}

/**
 * Classify an existing install destination.
 *
 * A path owned by a different bundle is not available to take over. A
 * bundle may replace its own file only while the recorded bytes still match.
 * An unrecorded file is not replaced either. `force` allows the last two, and
 * with `takeOverOwned` the first one too (see {@link assessInstallDestinations}).
 * @param input Destination state and policy.
 * @param input.path
 * @param input.bundleId
 * @param input.bundleIdentity
 * @param input.force
 * @param input.takeOverOwned
 * @param input.forcePaths
 * @param input.exists
 * @param input.observedChecksum
 * @param input.owners
 * @param input.releasedOwners
 * @returns The conflict, or `undefined` when the write is allowed.
 */
export const classifyInstallDestination = (input: {
  path: string;
  bundleId: string;
  bundleIdentity?: string;
  force?: boolean;
  takeOverOwned?: boolean;
  forcePaths?: readonly string[];
  exists: boolean;
  observedChecksum?: string;
  owners: readonly InstallDestinationOwner[];
  releasedOwners?: readonly InstallDestinationOwner[];
}): InstallDestinationConflict | undefined => {
  const conflict = destinationConflict(input);
  return conflict === undefined || assessInstallDestinations([conflict], input).overwritten.length > 0
    ? undefined
    : conflict;
};

const destinationConflict = (input: Parameters<typeof classifyInstallDestination>[0]): InstallDestinationConflict | undefined => {
  const owners = input.owners.filter((owner) => owner.path === input.path);
  const isSameBundle = (owner: InstallDestinationOwner): boolean =>
    owner.bundleId === input.bundleId
    || (input.bundleIdentity !== undefined && owner.identity === input.bundleIdentity);
  const otherOwner = owners.find((owner) => !isSameBundle(owner));
  if (otherOwner !== undefined) {
    return {
      path: input.path,
      reason: 'owned-by-another-bundle',
      ownerBundleId: otherOwner.bundleId
    };
  }

  if (!input.exists) {
    return undefined;
  }

  const selfOwners = owners.filter((owner) => isSameBundle(owner));
  if (selfOwners.length > 0) {
    const observed = input.observedChecksum?.replace(/^sha256:/, '');
    const matchesRecordedBytes = selfOwners.some((owner) =>
      owner.checksum !== undefined && owner.checksum.replace(/^sha256:/, '') === observed
    );
    return matchesRecordedBytes
      ? undefined
      : { path: input.path, reason: 'modified-managed-file', ownerBundleId: input.bundleId };
  }

  const releasedOwners = input.releasedOwners?.filter((owner) => owner.path === input.path) ?? [];
  if (releasedOwners.length > 0) {
    const observed = input.observedChecksum?.replace(/^sha256:/, '');
    const matchesReleasedBytes = releasedOwners.some((owner) =>
      owner.checksum !== undefined && owner.checksum.replace(/^sha256:/, '') === observed
    );
    return matchesReleasedBytes
      ? undefined
      : { path: input.path, reason: 'modified-managed-file', ownerBundleId: releasedOwners[0].bundleId };
  }

  return { path: input.path, reason: 'unrecorded-file' };
};

/** Destination conflicts split by whether the write policy lets the install replace them. */
export interface InstallDestinationAssessment {
  /** Conflicts that stop the write. */
  conflicts: InstallDestinationConflict[];
  /** Conflicts `force` overrides: the install replaces these destinations. */
  overwritten: InstallDestinationConflict[];
}

/**
 * Split the conflicts found for a write by the policy's `force` opt-in.
 * @param conflicts Conflicts from {@link classifyInstallDestination} without `force`.
 * @param policy The write policy's `force` and `takeOverOwned`.
 * @returns The conflicts that stop the write, and those the install overwrites.
 */
export const assessInstallDestinations = (
  conflicts: readonly InstallDestinationConflict[],
  policy: Pick<InstallDestinationWritePolicy, 'force' | 'takeOverOwned' | 'forcePaths'>
): InstallDestinationAssessment => {
  const replaces = (conflict: InstallDestinationConflict): boolean => policy.forcePaths?.includes(conflict.path) === true
    || (policy.force === true && (conflict.reason !== 'owned-by-another-bundle' || policy.takeOverOwned === true));
  return {
    conflicts: conflicts.filter((conflict) => !replaces(conflict)),
    overwritten: conflicts.filter((conflict) => replaces(conflict))
  };
};
