/**
 * Node implementation of the install lifecycle lock. SQLite coordinates
 * competing processes and releases its file lock when a process exits.
 * @module records/node-install-lifecycle-lock
 */
import {
  AsyncLocalStorage,
} from 'node:async_hooks';
import {
  lstat,
  mkdir,
  realpath,
  stat,
} from 'node:fs/promises';
import {
  dirname,
  join,
} from 'node:path';
import {
  performance,
} from 'node:perf_hooks';
import {
  DatabaseSync,
} from 'node:sqlite';
import {
  type InstallLifecycleLock,
  recordError,
  RegistryError,
} from '@ai-primitives-hub/core';

const SQLITE_BUSY_CODE = 5;
const SQLITE_SAFE_PATH_BYTES = 504;
const LOCK_DATABASE_FILENAME = '.aiph.sqlite';
const DEFAULT_MAX_WAIT_MS = 60_000;
const DEFAULT_RETRY_INTERVAL_MS = 50;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

interface LockLease {
  active: boolean;
  directory: string;
  pendingCallbacks: number;
  pendingCallbacksDone: Promise<void>;
  resolvePendingCallbacks: () => void;
}

interface ResolvedLockPath {
  key: string;
  path: string;
}

interface ResolvedRecordDirectory {
  key: string;
  path: string;
}

interface LockPreparation {
  promise: Promise<void>;
  waiters: number;
}

interface LockPreparationWaiter {
  promise: Promise<void>;
  release: () => void;
}

const lockPreparations = new Map<string, LockPreparation>();
const lockContext = new AsyncLocalStorage<ReadonlyMap<string, LockLease>>();

/** Options of {@link NodeInstallLifecycleLock}. */
export interface NodeInstallLifecycleLockOptions {
  /** Maximum wait for another install to finish. Defaults to 60 seconds. */
  maxWaitMs?: number;
  /** Delay between lock availability checks. Defaults to 50 ms and must fit Node's timer range. */
  retryIntervalMs?: number;
}

/** Cross-process lock acquisition timed out before the transaction could start. */
export class InstallLockTimeoutError extends RegistryError {
  public constructor(lockPath: string, maxWaitMs: number) {
    super({
      code: 'RECORD.LOCK_FAILED',
      message: `Timed out waiting ${maxWaitMs} ms for install lock at ${lockPath}. Retry after the other install finishes.`,
      hint: 'Wait for the other install to finish, then retry.',
      context: { file: lockPath, maxWaitMs }
    });
    this.name = 'InstallLockTimeoutError';
  }
}

const lockFailure = (recordFile: string, error: unknown): RegistryError =>
  error instanceof RegistryError
    ? error
    : recordError('RECORD.LOCK_FAILED', {
      file: recordFile,
      detail: error instanceof Error ? error.message : String(error),
      cause: error
    });

const lockReleaseFailure = (recordFile: string, error: unknown): RegistryError =>
  recordError('RECORD.LOCK_FAILED', {
    file: recordFile,
    message: 'The install lifecycle lock could not be released; files may have changed.',
    hint: 'Check the installation state before retrying.',
    detail: error instanceof Error ? error.message : String(error),
    context: { phase: 'release' },
    cause: error
  });

const delay = (milliseconds: number): Promise<void> => new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

const isDatabaseBusy = (error: unknown): boolean =>
  typeof error === 'object'
  && error !== null
  && 'errcode' in error
  && typeof error.errcode === 'number'
  && error.errcode % 256 === SQLITE_BUSY_CODE;

/** A cross-process install lifecycle lock for local filesystems. */
export class NodeInstallLifecycleLock implements InstallLifecycleLock {
  private readonly maxWaitMs: number;
  private readonly retryIntervalMs: number;

  public constructor(options: NodeInstallLifecycleLockOptions = {}) {
    this.maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.retryIntervalMs = options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
    for (const [name, value] of [
      ['maxWaitMs', this.maxWaitMs],
      ['retryIntervalMs', this.retryIntervalMs]
    ] as const) {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new RangeError(`${name} must be a positive safe integer`);
      }
    }
    if (this.retryIntervalMs > MAX_TIMER_DELAY_MS) {
      throw new RangeError(`retryIntervalMs must not exceed ${MAX_TIMER_DELAY_MS}`);
    }
  }

  private async resolveRecordDirectory(recordFile: string): Promise<ResolvedRecordDirectory> {
    const directory = dirname(recordFile);
    const getIdentity = () => stat(directory, { bigint: true });
    let identity: Awaited<ReturnType<typeof getIdentity>>;
    try {
      identity = await getIdentity();
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        throw error;
      }
      await mkdir(directory, { recursive: true });
      identity = await getIdentity();
    }
    if (!identity.isDirectory()) {
      throw new Error(`Install record path parent is not a directory: ${directory}`);
    }
    const key = process.platform === 'win32'
      ? await realpath(directory)
      : `${identity.dev}:${identity.ino}`;
    return { key, path: directory };
  }

  private async resolveLockPath(directory: ResolvedRecordDirectory): Promise<ResolvedLockPath> {
    const canonicalDirectory = await realpath(directory.path);
    const identity = await stat(canonicalDirectory, { bigint: true });
    const canonicalKey = process.platform === 'win32'
      ? canonicalDirectory
      : `${identity.dev}:${identity.ino}`;
    if (!identity.isDirectory() || canonicalKey !== directory.key) {
      throw new Error(`Install record directory changed while resolving its lock path: ${directory.path}`);
    }
    const lockPath = join(canonicalDirectory, LOCK_DATABASE_FILENAME);
    if (Buffer.byteLength(lockPath) > SQLITE_SAFE_PATH_BYTES) {
      throw new Error(`Install lock path exceeds SQLite's safe pathname length: ${lockPath}`);
    }
    return { key: canonicalKey, path: lockPath };
  }

  private async initializeLockDirectory(lockPath: string): Promise<void> {
    const directoryStats = await stat(dirname(lockPath));
    if (!directoryStats.isDirectory()) {
      throw new Error(`Install record directory is not a directory: ${dirname(lockPath)}`);
    }

    try {
      const fileStats = await lstat(lockPath);
      if (!fileStats.isFile()) {
        throw new Error(`Install lock path is not a regular file: ${lockPath}`);
      }
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        throw error;
      }
    }
  }

  private prepareLockDirectory(lockPath: string): LockPreparationWaiter {
    let preparation = lockPreparations.get(lockPath);
    if (preparation === undefined) {
      preparation = {
        promise: this.initializeLockDirectory(lockPath),
        waiters: 0
      };
      lockPreparations.set(lockPath, preparation);
      const clearPreparation = (): void => {
        if (preparation?.waiters === 0 && lockPreparations.get(lockPath) === preparation) {
          lockPreparations.delete(lockPath);
        }
      };
      void preparation.promise.then(clearPreparation, clearPreparation);
    }

    const currentPreparation = preparation;
    if (currentPreparation === undefined) {
      throw new Error(`Could not prepare install lock path: ${lockPath}`);
    }
    currentPreparation.waiters += 1;
    let released = false;
    return {
      promise: currentPreparation.promise,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        currentPreparation.waiters -= 1;
        if (currentPreparation.waiters === 0 && lockPreparations.get(lockPath) === currentPreparation) {
          lockPreparations.delete(lockPath);
        }
      }
    };
  }

  private async waitForDeadline<T>(
    lockPath: string,
    startedAt: number,
    operation: () => Promise<T>
  ): Promise<T> {
    if (this.maxWaitMs - (performance.now() - startedAt) <= 0) {
      throw new InstallLockTimeoutError(lockPath, this.maxWaitMs);
    }

    const pending = operation();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      const checkDeadline = (): void => {
        const remainingMs = this.maxWaitMs - (performance.now() - startedAt);
        if (remainingMs <= 0) {
          reject(new InstallLockTimeoutError(lockPath, this.maxWaitMs));
          return;
        }
        timer = setTimeout(checkDeadline, Math.min(remainingMs, MAX_TIMER_DELAY_MS));
      };
      checkDeadline();
    });

    try {
      const result = await Promise.race([pending, timeout]);
      if (performance.now() - startedAt >= this.maxWaitMs) {
        throw new InstallLockTimeoutError(lockPath, this.maxWaitMs);
      }
      return result;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private reserveLease(lease: LockLease): () => void {
    if (lease.pendingCallbacks === 0) {
      lease.pendingCallbacksDone = new Promise<void>((resolve) => {
        lease.resolvePendingCallbacks = resolve;
      });
    }
    lease.pendingCallbacks += 1;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      lease.pendingCallbacks -= 1;
      if (lease.pendingCallbacks === 0) {
        lease.resolvePendingCallbacks();
      }
    };
  }

  private async runNestedWork<T>(
    lease: LockLease,
    work: (lockedDirectory: string) => Promise<T>,
    releaseReservation?: () => void
  ): Promise<T> {
    const release = releaseReservation ?? this.reserveLease(lease);
    try {
      return await work(lease.directory);
    } finally {
      release();
    }
  }

  private async drainLease(lease: LockLease): Promise<void> {
    while (lease.pendingCallbacks > 0) {
      await lease.pendingCallbacksDone;
    }
    lease.active = false;
  }

  private async acquire(lockPath: string, startedAt: number): Promise<DatabaseSync> {
    const preparation = this.prepareLockDirectory(lockPath);
    try {
      await this.waitForDeadline(lockPath, startedAt, () => preparation.promise);
    } finally {
      preparation.release();
    }
    if (performance.now() - startedAt >= this.maxWaitMs) {
      throw new InstallLockTimeoutError(lockPath, this.maxWaitMs);
    }
    let firstAttempt = true;

    for (;;) {
      if (!firstAttempt && performance.now() - startedAt >= this.maxWaitMs) {
        throw new InstallLockTimeoutError(lockPath, this.maxWaitMs);
      }
      firstAttempt = false;

      let database: DatabaseSync | undefined;
      try {
        database = new DatabaseSync(lockPath);
        database.exec('PRAGMA busy_timeout = 0');
        database.exec('BEGIN IMMEDIATE');
        if (performance.now() - startedAt >= this.maxWaitMs) {
          const expiredDatabase = database;
          database = undefined;
          this.release(expiredDatabase);
          throw new InstallLockTimeoutError(lockPath, this.maxWaitMs);
        }
        return database;
      } catch (error) {
        database?.close();
        if (!isDatabaseBusy(error)) {
          throw error;
        }
      }

      const remainingMs = this.maxWaitMs - (performance.now() - startedAt);
      if (remainingMs <= 0) {
        throw new InstallLockTimeoutError(lockPath, this.maxWaitMs);
      }
      await delay(Math.min(this.retryIntervalMs, remainingMs));
    }
  }

  private release(database: DatabaseSync): void {
    try {
      database.exec('ROLLBACK');
    } finally {
      database.close();
    }
  }

  /** @inheritdoc */
  public async runExclusive<T>(
    recordFile: string,
    work: (lockedDirectory: string) => Promise<T>
  ): Promise<T> {
    const startedAt = performance.now();
    const heldLocks = lockContext.getStore();
    const reservations = new Map<LockLease, () => void>();
    for (const reservedLease of new Set(heldLocks?.values())) {
      if (reservedLease.active) {
        reservations.set(reservedLease, this.reserveLease(reservedLease));
      }
    }
    let resolvedDirectory: ResolvedRecordDirectory;
    try {
      resolvedDirectory = await this.waitForDeadline(
        recordFile,
        startedAt,
        () => this.resolveRecordDirectory(recordFile)
      );
    } catch (error) {
      for (const release of reservations.values()) {
        release();
      }
      if (error instanceof InstallLockTimeoutError) {
        throw error;
      }
      throw lockFailure(recordFile, error);
    }
    const heldLease = heldLocks?.get(resolvedDirectory.key);
    if (heldLease?.active === true) {
      const releaseReservation = reservations.get(heldLease);
      if (releaseReservation !== undefined) {
        for (const [reservedLease, release] of reservations) {
          if (reservedLease !== heldLease) {
            release();
          }
        }
        try {
          const currentDirectory = await this.waitForDeadline(
            recordFile,
            startedAt,
            () => this.resolveRecordDirectory(recordFile)
          );
          if (currentDirectory.key !== resolvedDirectory.key) {
            throw new Error(`Install record directory changed before nested work: ${recordFile}`);
          }
        } catch (error) {
          for (const release of reservations.values()) {
            release();
          }
          if (error instanceof InstallLockTimeoutError) {
            throw error;
          }
          throw lockFailure(recordFile, error);
        }
        return this.runNestedWork(heldLease, work, releaseReservation);
      }
    }
    for (const release of reservations.values()) {
      release();
    }
    let resolvedLock: ResolvedLockPath;
    try {
      resolvedLock = await this.waitForDeadline(
        recordFile,
        startedAt,
        () => this.resolveLockPath(resolvedDirectory)
      );
    } catch (error) {
      throw lockFailure(recordFile, error);
    }
    if (performance.now() - startedAt >= this.maxWaitMs) {
      throw new InstallLockTimeoutError(resolvedLock.path, this.maxWaitMs);
    }

    let database: DatabaseSync;
    try {
      database = await this.acquire(resolvedLock.path, startedAt);
    } catch (error) {
      if (error instanceof InstallLockTimeoutError) {
        throw error;
      }
      throw lockFailure(recordFile, error);
    }
    try {
      const currentDirectory = await this.waitForDeadline(
        resolvedLock.path,
        startedAt,
        () => this.resolveRecordDirectory(recordFile)
      );
      if (currentDirectory.key !== resolvedLock.key) {
        throw new Error(`Install record directory changed while waiting for its lock: ${recordFile}`);
      }
    } catch (error) {
      try {
        this.release(database);
      } catch (releaseError) {
        throw lockFailure(
          recordFile,
          new AggregateError([error, releaseError], 'Install lock release failed after directory validation failed')
        );
      }
      if (error instanceof InstallLockTimeoutError) {
        throw error;
      }
      throw lockFailure(recordFile, error);
    }
    const lease: LockLease = {
      active: true,
      directory: dirname(resolvedLock.path),
      pendingCallbacks: 0,
      pendingCallbacksDone: Promise.resolve(),
      resolvePendingCallbacks: () => undefined
    };
    const nestedLocks = new Map(heldLocks);
    nestedLocks.set(resolvedLock.key, lease);
    let result: T;
    try {
      result = await lockContext.run(nestedLocks, () => work(lease.directory));
    } catch (error) {
      try {
        await this.drainLease(lease);
        this.release(database);
      } catch (releaseError) {
        throw lockReleaseFailure(recordFile, new AggregateError([error, releaseError], 'Install lock release failed after the transaction failed'));
      }
      throw error;
    }
    try {
      await this.drainLease(lease);
      this.release(database);
    } catch (error) {
      throw lockReleaseFailure(recordFile, error);
    }
    return result;
  }
}
