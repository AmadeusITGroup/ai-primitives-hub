/**
 * Port for serializing a complete install-record lifecycle across processes.
 * The record file identifies the shared lock set; repository record files
 * share a directory and therefore one lock.
 * Nested calls from work already holding the same lock must reuse its active
 * lease; independent callers remain excluded until the outer and nested work finish.
 * @module ports/install-lifecycle-lock
 */
export interface InstallLifecycleLock {
  /**
   * Run work while holding the inter-process lock for the record file.
   * @param recordFile - Absolute path to a record in the lock set.
   * @param work - The full read, write, record and cleanup transaction. Its
   *   argument is the canonical directory whose lock is held.
   */
  runExclusive<T>(recordFile: string, work: (lockedDirectory: string) => Promise<T>): Promise<T>;
}
