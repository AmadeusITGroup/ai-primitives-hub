import type {
  FileSystem,
  TargetWriteSnapshot,
} from '@ai-primitives-hub/core';

/** Incomplete recovery, retaining the failed paths and their original states. */
export class TargetWriteRollbackError extends AggregateError {
  public constructor(
    public readonly failures: readonly { path: string; cause: unknown }[],
    public readonly snapshots: readonly TargetWriteSnapshot[]
  ) {
    super(
      failures.map((failure) => failure.cause),
      `could not restore ${failures.map((failure) => `${failure.path}: ${errorMessage(failure.cause)}`).join('; ')}`
    );
    this.name = 'TargetWriteRollbackError';
  }
}

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

/**
 * Restore every destination, reporting failures only after all attempts.
 * @param fs
 * @param written
 * @param snapshots
 */
export async function restoreTargetWrites(
  fs: Pick<FileSystem, 'writeFileBytes' | 'setExecutable' | 'remove'>,
  written: readonly string[],
  snapshots: readonly TargetWriteSnapshot[]
): Promise<void> {
  const states = new Map<string, TargetWriteSnapshot>();
  for (const snapshot of snapshots) {
    if (!states.has(snapshot.path)) {
      states.set(snapshot.path, snapshot);
    }
  }
  const failures: { path: string; cause: unknown }[] = [];
  for (const file of [...new Set(written)].reverse()) {
    try {
      const snapshot = states.get(file);
      if (snapshot?.bytes !== undefined && snapshot.bytes !== null) {
        await fs.writeFileBytes(file, snapshot.bytes);
        if (snapshot.executable !== undefined) {
          await fs.setExecutable?.(file, snapshot.executable);
        }
      } else {
        await fs.remove(file);
      }
    } catch (cause) {
      failures.push({ path: file, cause });
    }
  }
  if (failures.length > 0) {
    throw new TargetWriteRollbackError(failures, snapshots.filter((snapshot) => failures.some((failure) => failure.path === snapshot.path)));
  }
}

/**
 * Preserve the initiating error while exposing any incomplete recovery.
 * @param cause
 * @param rollback
 */
export async function rollbackAfterFailure(cause: unknown, rollback: () => Promise<void>): Promise<never> {
  try {
    await rollback();
  } catch (recoveryError) {
    throw new AggregateError(
      [cause, recoveryError],
      `${errorMessage(cause)}; rollback also failed: ${errorMessage(recoveryError)}`,
      { cause }
    );
  }
  throw cause;
}
