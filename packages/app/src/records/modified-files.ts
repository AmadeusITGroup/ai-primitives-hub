/**
 * Locally modified installed files: content that no longer matches the
 * recorded checksum, or a missing file. Callers keep them instead of deleting.
 * A path that fails confinement, is not a regular file or has no checksum
 * counts as modified, so it is kept. A symlink is compared by the content of
 * the file it resolves to.
 * @module records/modified-files
 */
import * as path from 'node:path';
import type {
  RecordFs,
} from '@ai-primitives-hub/core';
import {
  resolveDeleteTarget,
} from './confine-path';

/** A recorded file to check. */
export interface RecordedFileCheck {
  /** Path relative to the root, forward slashes. */
  path: string;
  /** `sha256:<hex>`, or the bare hex digest old lockfiles store. */
  checksum?: string;
}

/** A bare SHA-256 hex digest, as old `prompt-registry` lockfiles store it. */
const BARE_SHA256 = /^[0-9a-f]{64}$/;

const toRecordChecksum = (checksum: string): string => BARE_SHA256.test(checksum) ? `sha256:${checksum}` : checksum;

/**
 * The regular file whose bytes a recorded leaf holds: the leaf, or the file a
 * symlink resolves to (user-scope files can link into the bundle cache).
 * @param fs - Filesystem port.
 * @param leaf - Absolute recorded path, already confined.
 * @returns The file to hash, or `undefined` for a dangling link or a non-file.
 */
const contentFile = async (fs: RecordFs, leaf: string): Promise<string | undefined> => {
  const kind = (await fs.lstat(leaf))?.kind;
  if (kind === 'file') {
    return leaf;
  }
  if (kind !== 'symlink') {
    return undefined;
  }
  const resolved = await fs.realpath(leaf).catch(() => undefined);
  return resolved !== undefined && (await fs.lstat(resolved))?.kind === 'file' ? resolved : undefined;
};

/** A recorded file whose bytes are no longer the ones installed. */
export interface ChangedRecordedFile {
  /** Path relative to the root, forward slashes. */
  path: string;
  /** `missing` when no file is there, `modified` when its bytes differ or cannot be checked. */
  state: 'missing' | 'modified';
}

const fileState = async (fs: RecordFs, root: string, file: RecordedFileCheck): Promise<ChangedRecordedFile['state'] | undefined> => {
  const target = await resolveDeleteTarget(fs, root, file.path);
  if (target.status !== 'delete') {
    return target.status === 'missing' ? 'missing' : 'modified';
  }
  const content = await contentFile(fs, target.absolute);
  if (content === undefined) {
    return (await fs.lstat(target.absolute)) === undefined ? 'missing' : 'modified';
  }
  if (file.checksum === undefined) {
    return 'modified';
  }
  try {
    return (await fs.hashFile(content)) === toRecordChecksum(file.checksum) ? undefined : 'modified';
  } catch {
    // A file that cannot be read cannot be shown to be unchanged: keep it.
    return 'modified';
  }
};

const isModified = async (fs: RecordFs, root: string, file: RecordedFileCheck): Promise<boolean> =>
  await fileState(fs, root, file) !== undefined;

/**
 * The recorded files that are missing or changed since the install, sorted by path.
 * @param fs - Filesystem port.
 * @param root - Root the paths are relative to.
 * @param files - Recorded files with their checksums.
 */
export const findChangedFiles = async (fs: RecordFs, root: string, files: readonly RecordedFileCheck[]): Promise<ChangedRecordedFile[]> => {
  const changed = new Map<string, ChangedRecordedFile['state']>();
  for (const file of files) {
    if (!changed.has(file.path)) {
      // A file that cannot be inspected cannot be shown to be unchanged.
      const state = await fileState(fs, root, file).catch((): ChangedRecordedFile['state'] => 'modified');
      if (state !== undefined) {
        changed.set(file.path, state);
      }
    }
  }
  return [...changed].map(([changedPath, state]) => ({ path: changedPath, state }))
    .toSorted((left, right) => (left.path < right.path ? -1 : (left.path > right.path ? 1 : 0)));
};

/**
 * The recorded files that changed since the install or are missing, sorted.
 * @param fs - Filesystem port.
 * @param root - Root the paths are relative to.
 * @param files - Recorded files with their checksums.
 */
export const findModifiedFiles = async (fs: RecordFs, root: string, files: readonly RecordedFileCheck[]): Promise<string[]> => {
  const modified = new Set<string>();
  for (const file of files) {
    if (!modified.has(file.path) && await isModified(fs, root, file)) {
      modified.add(file.path);
    }
  }
  return [...modified].toSorted();
};

/**
 * Whether every recorded file is missing, the stale-entry rule. A path that
 * cannot be checked counts as present.
 * @param fs - Filesystem port.
 * @param root - Root the paths are relative to.
 * @param paths - Root-relative recorded paths.
 */
export const areAllFilesMissing = async (fs: RecordFs, root: string, paths: readonly string[]): Promise<boolean> => {
  if (paths.length === 0) {
    return false;
  }
  for (const recordedPath of paths) {
    try {
      if (await fs.lstat(path.join(root, ...recordedPath.split('/'))) !== undefined) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
};

/**
 * Whether any recorded file is missing. A path that cannot be checked counts as present.
 * @param fs - Filesystem port.
 * @param root - Root the paths are relative to.
 * @param paths - Root-relative recorded paths.
 * @param onError - Called for a path whose check failed.
 */
export const isAnyFileMissing = async (
  fs: RecordFs,
  root: string,
  paths: readonly string[],
  onError?: (recordedPath: string, error: unknown) => void
): Promise<boolean> => {
  for (const recordedPath of paths) {
    try {
      if (await fs.lstat(path.join(root, ...recordedPath.split('/'))) === undefined) {
        return true;
      }
    } catch (error) {
      onError?.(recordedPath, error);
    }
  }
  return false;
};
