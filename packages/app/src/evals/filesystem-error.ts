export type FilesystemErrorCode = 'FS.NOT_FOUND' | 'FS.READ_FAILED';

/**
 * Classify a filesystem failure: a missing path versus any other read failure.
 * @param error - The error thrown by a filesystem call.
 * @returns `FS.NOT_FOUND` for `ENOENT`, `FS.READ_FAILED` otherwise.
 */
export const filesystemErrorCode = (error: unknown): FilesystemErrorCode =>
  error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
    ? 'FS.NOT_FOUND'
    : 'FS.READ_FAILED';
