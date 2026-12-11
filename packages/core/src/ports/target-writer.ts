/**
 * TargetWriter port — writes extracted bundle files into an install
 * target (VS Code, Kiro, Windsurf, etc.). Concrete adapters live in
 * `infra`/`app`. Repository-scope installations use a specialised
 * writer that handles the `.github/` layout.
 * @module ports/target-writer
 */
import type {
  Target,
} from '../domain/install/target';
import type {
  InstallDestinationConflict,
  InstallDestinationWritePolicy,
} from '../domain/install/write-conflict';
import type {
  ExtractedFiles,
} from './bundle-extractor';

/**
 * Result of a write operation.
 */
export interface TargetWriteResult {
  /** Absolute paths of files written. */
  written: string[];
  /** Files in the bundle that were skipped (kind not allowed). */
  skipped: string[];
  /**
   * Bundle-relative paths that were actually written.
   *
   * Optional for compatibility with external writers. Installers should use
   * this when present instead of assuming every extracted file was installed.
   */
  writtenBundlePaths?: string[];
  /**
   * Where each written bundle path landed, relative to the target's base
   * directory (`/`-separated), keyed by bundle-relative path.
   *
   * Optional: set only by writers whose output location cannot be
   * recomputed from the bundle path alone (manifest-driven placement
   * renames files and skill directories by manifest item id). Installers
   * record it in the lockfile so uninstall can find the file again.
   */
  installedPaths?: Record<string, string>;
  /**
   * Previous destination states for rollback after a partially completed
   * install. `bytes: null` means the path did not exist before the write.
   */
  rollbackSnapshots?: TargetWriteSnapshot[];
  /**
   * Conflicting destinations the write replaced because the policy set
   * `force`. The installer moves `owned-by-another-bundle` paths to the
   * bundle being installed and reports each one.
   */
  overwritten?: InstallDestinationConflict[];
}

/** Previous state of one path touched by a target write. */
export interface TargetWriteSnapshot {
  path: string;
  bytes: Uint8Array | null;
  executable?: boolean;
  /** Whether this path was already excluded before a repository local-only write. */
  previouslyExcluded?: boolean;
}

/**
 * A manifest item left out because an earlier item of the bundle takes the
 * same destination, so installing both would keep only one file.
 */
export interface TargetWriteCollision {
  /** Bundle-relative `file` of the item left out. */
  file: string;
  /** Bundle-relative `file` of the earlier item that takes the destination. */
  withFile: string;
  /** Destination both would be written to, relative to the target's base folder, with `/`. */
  destination: string;
}

/**
 * Side-effect-free assessment of a target write.
 *
 * Paths in both arrays are bundle-relative. A writer may omit this optional
 * operation when it has no capability filtering to perform; callers must
 * still inspect `TargetWriteResult.skipped` after writing.
 */
export interface TargetWritePlan {
  /** Bundle-relative files the writer can place. */
  writable: string[];
  /** Bundle-relative files the writer cannot place. */
  skipped: string[];
  /**
   * Absolute paths the writable files would be written to. Optional: a
   * writer that does not compute them before writing leaves it out.
   */
  destinations?: string[];
  /** Existing destinations that violate the install ownership policy. */
  conflicts?: InstallDestinationConflict[];
  /** Conflicting destinations the write replaces because the policy sets `force`. */
  overwritten?: InstallDestinationConflict[];
  /** Items left out because an earlier item takes their destination; each is in `skipped` too. */
  collisions?: TargetWriteCollision[];
}

/**
 * Writes (and removes) bundle files in a target directory.
 */
export interface TargetWriter {
  /**
   * Assess the write without changing the target filesystem.
   *
   * Implementations should report unsupported or unrouted bundle content so
   * an install orchestrator can fail before any file is written.
   * @param target Target chosen via `--target <name>`.
   * @param files Extracted bundle files.
   * @returns A deterministic write plan.
   */
  preflight?(
    target: Target,
    files: ExtractedFiles,
    conflictPolicy?: InstallDestinationWritePolicy
  ): Promise<TargetWritePlan>;

  /**
   * Write the bundle into the target.
   * @param target Target chosen via `--target <name>`.
   * @param files Extracted bundle files.
   * @returns TargetWriteResult.
   */
  write(
    target: Target,
    files: ExtractedFiles,
    conflictPolicy?: InstallDestinationWritePolicy
  ): Promise<TargetWriteResult>;

  /**
   * Best-effort rollback for paths returned in `TargetWriteResult.written`.
   *
   * This is optional for compatibility with existing custom writers. Built-in
   * writers implement it so a late skipped result or write-policy failure does
   * not leave files behind without a lockfile entry. Built-in writers attempt
   * every restoration and reject with recovery details if any attempt fails.
   * @param target Target chosen via `--target <name>`.
   * @param written Absolute paths returned by a prior write.
   */
  rollback?(
    target: Target,
    written: readonly string[],
    snapshots?: readonly TargetWriteSnapshot[]
  ): Promise<void>;

  /**
   * Remove a single file from the target.
   * @param target Target chosen via `--target <name>`.
   * @param filePath Relative file path to remove.
   * @param installedPath Optional output path relative to the target's
   *   base directory, as recorded from `TargetWriteResult.installedPaths`.
   *   Writers that support it remove that file instead of recomputing the
   *   location from `filePath`; others may ignore it.
   */
  remove(target: Target, filePath: string, installedPath?: string): Promise<void>;
}
