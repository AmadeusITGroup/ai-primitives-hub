import {
  type ChildProcess,
  fork,
} from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import {
  tmpdir,
} from 'node:os';
import {
  basename,
  join,
} from 'node:path';
import {
  performance,
} from 'node:perf_hooks';
import {
  DatabaseSync,
} from 'node:sqlite';
import {
  fileURLToPath,
} from 'node:url';
import {
  Worker,
} from 'node:worker_threads';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  InstallLockTimeoutError,
  NodeInstallLifecycleLock,
} from '../../src/records/node-install-lifecycle-lock';

const lockInitialization = vi.hoisted(() => ({
  delayNextLstat: false,
  onLstatStarted: undefined as (() => void) | undefined,
  onLockLstatStarted: undefined as (() => void) | undefined,
  onLockLstatCompleted: undefined as (() => void) | undefined,
  lstatGate: undefined as Promise<void> | undefined,
  delayNextRealpath: false,
  onRealpathStarted: undefined as (() => void) | undefined,
  realpathGate: undefined as Promise<void> | undefined,
  delayNextStat: false,
  statCallCount: 0,
  delayStatOnCall: undefined as number | undefined,
  delayNextStatResult: false,
  onStatStarted: undefined as (() => void) | undefined,
  onStatResultCaptured: undefined as (() => void) | undefined,
  statGate: undefined as Promise<void> | undefined,
  statResultGate: undefined as Promise<void> | undefined,
  onStatCompleted: undefined as ((path: string) => void) | undefined
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const isLockSidecar = typeof args[0] === 'string' && basename(args[0]) === '.aiph.sqlite';
      if (isLockSidecar) {
        lockInitialization.onLockLstatStarted?.();
        if (lockInitialization.delayNextLstat) {
          lockInitialization.delayNextLstat = false;
          lockInitialization.onLstatStarted?.();
          await lockInitialization.lstatGate;
        }
      }
      try {
        return await actual.lstat(...args);
      } finally {
        if (isLockSidecar) {
          lockInitialization.onLockLstatCompleted?.();
        }
      }
    },
    realpath: async (...args: Parameters<typeof actual.realpath>) => {
      if (lockInitialization.delayNextRealpath) {
        lockInitialization.delayNextRealpath = false;
        lockInitialization.onRealpathStarted?.();
        await lockInitialization.realpathGate;
      }
      return actual.realpath(...args);
    },
    stat: async (...args: Parameters<typeof actual.stat>) => {
      lockInitialization.statCallCount += 1;
      const delayThisCall = lockInitialization.delayStatOnCall === lockInitialization.statCallCount;
      if (lockInitialization.delayNextStat || delayThisCall) {
        lockInitialization.delayNextStat = false;
        if (delayThisCall) {
          lockInitialization.delayStatOnCall = undefined;
        }
        lockInitialization.onStatStarted?.();
        await lockInitialization.statGate;
      }
      const result = await actual.stat(...args);
      if (typeof args[0] === 'string') {
        lockInitialization.onStatCompleted?.(args[0]);
      }
      if (lockInitialization.delayNextStatResult) {
        lockInitialization.delayNextStatResult = false;
        lockInitialization.onStatResultCaptured?.();
        await lockInitialization.statResultGate;
      }
      return result;
    }
  };
});

const workerPath = fileURLToPath(new URL('../fixtures/install-lock-worker.mjs', import.meta.url));
const threadWorkerPath = fileURLToPath(new URL('../fixtures/install-lock-thread-worker.mjs', import.meta.url));
const children: ChildProcess[] = [];
const workers: Worker[] = [];
type ChildCompletion =
  | { kind: 'error'; error: Error }
  | { kind: 'exit'; code: number | null };
type WorkerCompletion =
  | { kind: 'error'; error: Error }
  | { kind: 'exit'; code: number };
const childCompletions = new WeakMap<ChildProcess, Promise<ChildCompletion>>();
const workerCompletions = new WeakMap<Worker, Promise<WorkerCompletion>>();

const startWorker = (args: string[], env: NodeJS.ProcessEnv = process.env): ChildProcess => {
  const child = fork(workerPath, args, { env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  children.push(child);
  childCompletions.set(child, new Promise((resolve) => {
    child.once('error', (error) => resolve({ kind: 'error', error }));
    child.once('exit', (code) => resolve({ kind: 'exit', code }));
  }));
  return child;
};

const startThreadWorker = (recordPath: string, id: string): Worker => {
  const worker = new Worker(threadWorkerPath, { workerData: { recordPath, id } });
  workers.push(worker);
  workerCompletions.set(worker, new Promise((resolve) => {
    worker.once('error', (error) => resolve({ kind: 'error', error }));
    worker.once('exit', (code) => resolve({ kind: 'exit', code }));
  }));
  return worker;
};

const waitForWorkerMessage = <T>(worker: Worker, predicate: (message: unknown) => message is T): Promise<T> =>
  new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timeout);
      worker.off('message', onMessage);
    };
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    };
    const onMessage = (message: unknown): void => {
      if (predicate(message)) {
        settled = true;
        cleanup();
        resolve(message);
      }
    };
    const timeout = setTimeout(() => fail(new Error('Timed out waiting for worker thread message')), 2000);
    worker.on('message', onMessage);
    void workerCompletions.get(worker)?.then((completion) => {
      fail(completion.kind === 'error'
        ? completion.error
        : new Error(`Worker exited with code ${completion.code} before sending the expected message`));
    });
  });

const waitForMessage = <T>(child: ChildProcess, predicate: (message: unknown) => message is T): Promise<T> =>
  new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timeout);
      child.off('message', onMessage);
    };
    const onMessage = (message: unknown): void => {
      if (predicate(message)) {
        settled = true;
        cleanup();
        resolve(message);
      }
    };
    const timeout = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new Error('Timed out waiting for child process message'));
    }, 2000);
    child.on('message', onMessage);
    void childCompletions.get(child)?.then((completion) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(completion.kind === 'error'
        ? completion.error
        : new Error('Worker exited before sending the expected message'));
    });
  });

const waitForExit = async (child: ChildProcess): Promise<void> => {
  const completion = childCompletions.get(child);
  if (completion === undefined) {
    throw new Error('Worker completion was not tracked');
  }
  const result = await completion;
  if (result.kind === 'error') {
    throw result.error;
  }
  if (result.code !== 0) {
    throw new Error(`Worker exited with code ${String(result.code)}`);
  }
};

const waitForWorkerExit = async (worker: Worker): Promise<void> => {
  const completion = workerCompletions.get(worker);
  if (completion === undefined) {
    throw new Error('Worker completion was not tracked');
  }
  const result = await completion;
  if (result.kind === 'error') {
    throw result.error;
  }
  if (result.code !== 0) {
    throw new Error(`Worker exited with code ${result.code}`);
  }
};

const delay = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

const waitForSignalOrTaskCompletion = async <T>(
  signal: Promise<T>,
  task: Promise<unknown>,
  message: string
): Promise<T> => {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    signal.then((value) => ({ kind: 'signal' as const, value })),
    task.then(
      () => ({ kind: 'completed' as const }),
      (error: unknown) => ({ kind: 'failed' as const, error })
    ),
    new Promise<{ kind: 'timeout' }>((resolve) => {
      timeout = setTimeout(() => resolve({ kind: 'timeout' }), 2000);
    })
  ]);
  if (timeout !== undefined) {
    clearTimeout(timeout);
  }
  if (outcome.kind === 'signal') {
    return outcome.value;
  }
  if (outcome.kind === 'failed') {
    throw outcome.error;
  }
  throw new Error(outcome.kind === 'timeout' ? `Timed out waiting for ${message}` : message);
};

describe('NodeInstallLifecycleLock', () => {
  let directory: string;
  let homeDirectory: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousTmpdir: string | undefined;
  let previousTmp: string | undefined;
  let previousTemp: string | undefined;

  beforeEach(async () => {
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousTmpdir = process.env.TMPDIR;
    previousTmp = process.env.TMP;
    previousTemp = process.env.TEMP;
    homeDirectory = await mkdtemp(join(tmpdir(), 'install-lifecycle-home-'));
    process.env.HOME = homeDirectory;
    process.env.USERPROFILE = homeDirectory;
    process.env.TMPDIR = homeDirectory;
    process.env.TMP = homeDirectory;
    process.env.TEMP = homeDirectory;
  });

  afterEach(async () => {
    const activeWorkers = workers.splice(0);
    await Promise.all(activeWorkers
      .filter((worker) => worker.threadId !== -1)
      .map((worker) => worker.terminate().catch(() => 0)));
    await Promise.all(activeWorkers.map((worker) => waitForWorkerExit(worker).catch(() => undefined)));
    const activeChildren = children.splice(0);
    for (const child of activeChildren) {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
    }
    await Promise.all(activeChildren.map((child) => waitForExit(child).catch(() => undefined)));
    lockInitialization.delayNextLstat = false;
    lockInitialization.onLstatStarted = undefined;
    lockInitialization.onLockLstatStarted = undefined;
    lockInitialization.onLockLstatCompleted = undefined;
    lockInitialization.lstatGate = undefined;
    lockInitialization.delayNextRealpath = false;
    lockInitialization.onRealpathStarted = undefined;
    lockInitialization.realpathGate = undefined;
    lockInitialization.delayNextStat = false;
    lockInitialization.statCallCount = 0;
    lockInitialization.delayStatOnCall = undefined;
    lockInitialization.delayNextStatResult = false;
    lockInitialization.onStatStarted = undefined;
    lockInitialization.onStatResultCaptured = undefined;
    lockInitialization.statGate = undefined;
    lockInitialization.statResultGate = undefined;
    lockInitialization.onStatCompleted = undefined;
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    if (previousUserProfile === undefined) {
      delete process.env.USERPROFILE;
    } else {
      process.env.USERPROFILE = previousUserProfile;
    }
    if (previousTmpdir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = previousTmpdir;
    }
    if (previousTmp === undefined) {
      delete process.env.TMP;
    } else {
      process.env.TMP = previousTmp;
    }
    if (previousTemp === undefined) {
      delete process.env.TEMP;
    } else {
      process.env.TEMP = previousTemp;
    }
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true });
    }
    if (homeDirectory !== undefined) {
      await rm(homeDirectory, { recursive: true, force: true });
    }
  });

  it('serializes separate processes across a complete record-and-file transaction', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const recordPath = join(directory, 'ai-primitives-hub.lock.json');
    const statePath = join(directory, 'state.json');
    await writeFile(statePath, '[]');

    const first = startWorker([recordPath, statePath, 'first', 'transaction']);
    const firstLoaded = waitForMessage(first, (message): message is { type: 'loaded'; id: string } =>
      typeof message === 'object' && message !== null && 'type' in message && message.type === 'loaded' && 'id' in message);
    await firstLoaded;

    const second = startWorker([recordPath, statePath, 'second', 'transaction']);
    const secondBusy = waitForMessage(second, (message): message is { type: 'busy' } =>
      typeof message === 'object' && message !== null && 'type' in message && message.type === 'busy');
    let secondLoaded = false;
    const secondLoadedMessage = waitForMessage(second, (message): message is { type: 'loaded'; id: string } =>
      typeof message === 'object' && message !== null && 'type' in message && message.type === 'loaded' && 'id' in message)
      .then((message) => {
        secondLoaded = true;
        second.send('release');
        return message;
      });

    try {
      await waitForSignalOrTaskCompletion(
        secondBusy,
        secondLoadedMessage,
        'second process to report SQLite contention'
      );
      expect(secondLoaded).toBe(false);
    } finally {
      first.send('release');
    }

    await secondLoadedMessage;
    await Promise.all([waitForExit(first), waitForExit(second)]);

    const entries = JSON.parse(await readFile(statePath, 'utf8')) as { id: string; file: string }[];
    expect(entries.map((entry) => entry.id).toSorted()).toEqual(['first', 'second']);
    for (const entry of entries) {
      await expect(readFile(join(directory, entry.file), 'utf8')).resolves.toBe(entry.id);
    }
  });

  it('shares the lock across processes with different home and temporary directories', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const recordPath = join(directory, 'ai-primitives-hub.lock.json');
    const secondHome = join(directory, 'second-home');
    const secondTemp = join(directory, 'second-temp');
    await mkdir(secondHome);
    await mkdir(secondTemp);

    const first = startWorker([recordPath, '', 'first', 'hold']);
    await waitForMessage(first, (message): message is { type: 'acquired' } =>
      typeof message === 'object' && message !== null && 'type' in message && message.type === 'acquired');
    const second = startWorker(
      [recordPath, '', 'second', 'hold'],
      {
        ...process.env,
        HOME: secondHome,
        USERPROFILE: secondHome,
        TMPDIR: secondTemp,
        TMP: secondTemp,
        TEMP: secondTemp
      }
    );
    const secondBusy = waitForMessage(second, (message): message is { type: 'busy' } =>
      typeof message === 'object' && message !== null && 'type' in message && message.type === 'busy');
    const secondAcquired = waitForMessage(second, (message): message is { type: 'acquired' } =>
      typeof message === 'object' && message !== null && 'type' in message && message.type === 'acquired');

    try {
      await waitForSignalOrTaskCompletion(
        secondBusy,
        secondAcquired,
        'second process with a different HOME to contend on the shared SQLite lock'
      );
      first.send('release');
      await secondAcquired;
      second.send('release');
      await Promise.all([waitForExit(first), waitForExit(second)]);
    } finally {
      if (first.exitCode === null && first.signalCode === null) {
        first.send('release');
      }
      if (second.exitCode === null && second.signalCode === null) {
        second.send('release');
      }
      await Promise.all([waitForExit(first), waitForExit(second)].map((completion) =>
        completion.catch(() => undefined)));
    }
  });

  it('serializes worker threads that initialize the shared SQLite lock', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const recordPath = join(directory, 'ai-primitives-hub.lock.json');
    const first = startThreadWorker(recordPath, 'first');
    await waitForWorkerMessage(first, (message): message is { type: 'ready' } =>
      typeof message === 'object' && message !== null && 'type' in message && message.type === 'ready');
    const firstAcquired = waitForWorkerMessage(first, (message): message is { type: 'acquired' } =>
      typeof message === 'object' && message !== null && 'type' in message && message.type === 'acquired');
    first.postMessage('start');
    await firstAcquired;

    const second = startThreadWorker(recordPath, 'second');
    await waitForWorkerMessage(second, (message): message is { type: 'ready' } =>
      typeof message === 'object' && message !== null && 'type' in message && message.type === 'ready');
    const secondBusy = waitForWorkerMessage(second, (message): message is { type: 'busy' } =>
      typeof message === 'object' && message !== null && 'type' in message && message.type === 'busy');
    const secondAcquiredMessage = waitForWorkerMessage(second, (message): message is { type: 'acquired' } =>
      typeof message === 'object' && message !== null && 'type' in message && message.type === 'acquired');
    second.postMessage('start');
    await waitForSignalOrTaskCompletion(
      secondBusy,
      secondAcquiredMessage,
      'second worker to report SQLite contention'
    );

    const firstDone = waitForWorkerMessage(first, (message): message is { type: 'done' } =>
      typeof message === 'object' && message !== null && 'type' in message && message.type === 'done');
    first.postMessage('release');
    await firstDone;
    await secondAcquiredMessage;

    const secondDone = waitForWorkerMessage(second, (message): message is { type: 'done' } =>
      typeof message === 'object' && message !== null && 'type' in message && message.type === 'done');
    second.postMessage('release');
    await secondDone;
    await Promise.all([waitForWorkerExit(first), waitForWorkerExit(second)]);
  });

  it.each([false, true])('reports release failure without claiming files are unchanged (work failed: %s)', async (workFails) => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const recordPath = join(directory, 'ai-primitives-hub.lock.json');
    const writtenPath = join(directory, 'written.txt');
    // eslint-disable-next-line @typescript-eslint/unbound-method -- The spy calls .call with the DatabaseSync receiver.
    const originalExec = DatabaseSync.prototype.exec;
    const execSpy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, statement: string): void {
      if (statement === 'ROLLBACK') {
        throw new Error('injected release failure');
      }
      originalExec.call(this, statement);
    });
    try {
      await expect(new NodeInstallLifecycleLock().runExclusive(recordPath, async () => {
        await writeFile(writtenPath, 'installed');
        if (workFails) {
          throw new Error('injected callback failure');
        }
      })).rejects.toMatchObject({
        code: 'RECORD.LOCK_FAILED',
        message: 'The install lifecycle lock could not be released; files may have changed.',
        hint: 'Check the installation state before retrying.',
        context: { phase: 'release' }
      });
      expect(await readFile(writtenPath, 'utf8')).toBe('installed');
    } finally {
      execSpy.mockRestore();
    }
    await new NodeInstallLifecycleLock().runExclusive(recordPath, () => Promise.resolve());
  });

  it('shares in-flight lock-file validation before another instance opens SQLite', async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-')));
    const recordPath = join(directory, 'ai-primitives-hub.lock.json');
    let signalInitializationStarted = (): void => undefined;
    let releaseInitialization = (): void => undefined;
    const initializationStarted = new Promise<void>((resolve) => {
      signalInitializationStarted = resolve;
    });
    const initializationGate = new Promise<void>((resolve) => {
      releaseInitialization = resolve;
    });
    let sqliteConnectionOpened = false;
    let signalSecondCanonicalStat = (): void => undefined;
    const secondCanonicalStat = new Promise<void>((resolve) => {
      signalSecondCanonicalStat = resolve;
    });
    let lockPathChecks = 0;
    let directoryStatCompletions = 0;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- The spy calls .call with the DatabaseSync receiver.
    const originalExec = DatabaseSync.prototype.exec;
    const execSpy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      statement: string
    ): void {
      if (statement === 'PRAGMA busy_timeout = 0') {
        sqliteConnectionOpened = true;
      }
      originalExec.call(this, statement);
    });
    lockInitialization.delayNextLstat = true;
    lockInitialization.onLstatStarted = signalInitializationStarted;
    lockInitialization.onLockLstatStarted = () => {
      lockPathChecks += 1;
    };
    lockInitialization.lstatGate = initializationGate;

    let signalFirstWorkStarted = (): void => undefined;
    let releaseFirstWork = (): void => undefined;
    const firstWorkStarted = new Promise<void>((resolve) => {
      signalFirstWorkStarted = resolve;
    });
    const firstWorkGate = new Promise<void>((resolve) => {
      releaseFirstWork = resolve;
    });
    let secondEntered = false;
    const firstTask = new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 })
      .runExclusive(recordPath, async () => {
        signalFirstWorkStarted();
        await firstWorkGate;
      });
    let secondTask: Promise<void> | undefined;

    try {
      await waitForSignalOrTaskCompletion(initializationStarted, firstTask, 'lock-directory initialization to start');
      lockInitialization.onStatCompleted = (path) => {
        if (path === directory) {
          directoryStatCompletions += 1;
          if (directoryStatCompletions === 2) {
            signalSecondCanonicalStat();
          }
        }
      };
      secondTask = new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 })
        .runExclusive(recordPath, () => {
          secondEntered = true;
          return Promise.resolve();
        });
      await waitForSignalOrTaskCompletion(
        secondCanonicalStat,
        secondTask,
        'second canonical-directory stat to complete'
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(secondEntered).toBe(false);
      expect(lockPathChecks).toBe(1);
      expect(sqliteConnectionOpened).toBe(false);

      releaseInitialization();
      await waitForSignalOrTaskCompletion(firstWorkStarted, firstTask, 'first transaction work to start');
      await delay(20);
      expect(secondEntered).toBe(false);

      releaseFirstWork();
      await Promise.all([firstTask, secondTask]);
      expect(secondEntered).toBe(true);
      expect(lockPathChecks).toBe(1);
    } finally {
      releaseInitialization();
      releaseFirstWork();
      lockInitialization.onLstatStarted = undefined;
      lockInitialization.onLockLstatStarted = undefined;
      lockInitialization.lstatGate = undefined;
      lockInitialization.onStatCompleted = undefined;
      execSpy.mockRestore();
      await (secondTask === undefined ? firstTask : Promise.all([firstTask, secondTask]));
    }
  });

  it('applies the timeout while waiting for shared lock-file validation', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const recordPath = join(directory, 'ai-primitives-hub.lock.json');
    let signalInitializationStarted = (): void => undefined;
    let releaseInitialization = (): void => undefined;
    const initializationStarted = new Promise<void>((resolve) => {
      signalInitializationStarted = resolve;
    });
    const initializationGate = new Promise<void>((resolve) => {
      releaseInitialization = resolve;
    });
    lockInitialization.delayNextLstat = true;
    lockInitialization.onLstatStarted = signalInitializationStarted;
    lockInitialization.lstatGate = initializationGate;

    let signalFirstWorkStarted = (): void => undefined;
    let releaseFirstWork = (): void => undefined;
    const firstWorkStarted = new Promise<void>((resolve) => {
      signalFirstWorkStarted = resolve;
    });
    const firstWorkGate = new Promise<void>((resolve) => {
      releaseFirstWork = resolve;
    });
    const firstTask = new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 })
      .runExclusive(recordPath, async () => {
        signalFirstWorkStarted();
        await firstWorkGate;
      });
    let secondEntered = false;
    let secondTask: Promise<void> | undefined;

    try {
      await waitForSignalOrTaskCompletion(initializationStarted, firstTask, 'lock-file validation to start');
      secondTask = new NodeInstallLifecycleLock({ maxWaitMs: 50, retryIntervalMs: 10 })
        .runExclusive(recordPath, () => {
          secondEntered = true;
          return Promise.resolve();
        });
      const outcome = await Promise.race([
        secondTask.then(
          () => ({ status: 'resolved' as const }),
          (error: unknown) => ({ status: 'rejected' as const, error })
        ),
        new Promise<{ status: 'late' }>((resolve) => {
          setTimeout(() => resolve({ status: 'late' }), 1000);
        })
      ]);
      expect(outcome.status).toBe('rejected');
      if (outcome.status === 'rejected') {
        expect(outcome.error).toBeInstanceOf(InstallLockTimeoutError);
      }

      releaseInitialization();
      await waitForSignalOrTaskCompletion(firstWorkStarted, firstTask, 'first transaction work to start');
      expect(secondEntered).toBe(false);
    } finally {
      releaseInitialization();
      releaseFirstWork();
      lockInitialization.onLstatStarted = undefined;
      lockInitialization.lstatGate = undefined;
      await Promise.allSettled(secondTask === undefined ? [firstTask] : [firstTask, secondTask]);
    }
  });

  it('replaces abandoned lock-file validation without stale completion removing its replacement', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const recordPath = join(directory, 'ai-primitives-hub.lock.json');
    let releaseFirstValidation = (): void => undefined;
    const firstValidationGate = new Promise<void>((resolve) => {
      releaseFirstValidation = resolve;
    });
    let releaseSecondValidation = (): void => undefined;
    const secondValidationGate = new Promise<void>((resolve) => {
      releaseSecondValidation = resolve;
    });
    let signalFirstValidationStarted = (): void => undefined;
    const firstValidationStarted = new Promise<void>((resolve) => {
      signalFirstValidationStarted = resolve;
    });
    let signalSecondValidationStarted = (): void => undefined;
    const secondValidationStarted = new Promise<void>((resolve) => {
      signalSecondValidationStarted = resolve;
    });
    let signalFirstValidationCompleted = (): void => undefined;
    const firstValidationCompleted = new Promise<void>((resolve) => {
      signalFirstValidationCompleted = resolve;
    });
    let validationStarts = 0;
    let validationCompletions = 0;
    lockInitialization.onLockLstatStarted = () => {
      validationStarts += 1;
      if (validationStarts === 2) {
        signalSecondValidationStarted();
      }
    };
    lockInitialization.onLockLstatCompleted = () => {
      validationCompletions += 1;
      if (validationCompletions === 1) {
        signalFirstValidationCompleted();
      }
    };
    lockInitialization.delayNextLstat = true;
    lockInitialization.onLstatStarted = signalFirstValidationStarted;
    lockInitialization.lstatGate = firstValidationGate;
    const clockSpy = vi.spyOn(performance, 'now').mockReturnValue(0);
    const abandonedTask = new NodeInstallLifecycleLock({ maxWaitMs: 40, retryIntervalMs: 5 })
      .runExclusive(recordPath, () => Promise.resolve());
    let replacementTask: Promise<void> | undefined;
    let thirdTask: Promise<void> | undefined;

    try {
      await waitForSignalOrTaskCompletion(
        firstValidationStarted,
        abandonedTask,
        'first lock-file validation to start'
      );
      clockSpy.mockReturnValue(40);
      await expect(abandonedTask).rejects.toBeInstanceOf(InstallLockTimeoutError);
      clockSpy.mockRestore();

      lockInitialization.delayNextLstat = true;
      lockInitialization.onLstatStarted = signalSecondValidationStarted;
      lockInitialization.lstatGate = secondValidationGate;
      replacementTask = new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 5 })
        .runExclusive(recordPath, () => Promise.resolve());
      await waitForSignalOrTaskCompletion(
        secondValidationStarted,
        replacementTask,
        'replacement lock-file validation to start'
      );

      releaseFirstValidation();
      await waitForSignalOrTaskCompletion(
        firstValidationCompleted,
        replacementTask,
        'abandoned lock-file validation to finish'
      );
      const thirdPrepared = Promise.withResolvers<void>();
      let thirdStats = 0;
      lockInitialization.onStatCompleted = () => {
        thirdStats += 1;
        if (thirdStats === 2) {
          setImmediate(thirdPrepared.resolve);
        }
      };
      thirdTask = new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 5 })
        .runExclusive(recordPath, () => Promise.resolve());
      await waitForSignalOrTaskCompletion(
        thirdPrepared.promise,
        thirdTask,
        'third request to complete its directory preparation'
      );
      expect(validationStarts).toBe(2);

      releaseSecondValidation();
      await Promise.all([replacementTask, thirdTask]);
      expect(validationStarts).toBe(2);
    } finally {
      clockSpy.mockRestore();
      releaseFirstValidation();
      releaseSecondValidation();
      lockInitialization.onLstatStarted = undefined;
      await Promise.allSettled([
        abandonedTask,
        ...(replacementTask === undefined ? [] : [replacementTask]),
        ...(thirdTask === undefined ? [] : [thirdTask])
      ]);
    }
  });

  it.skipIf(process.platform === 'win32')('uses filesystem path semantics for symlinked parent traversal aliases', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const symlinkParent = join(directory, 'x');
    const symlinkTarget = join(directory, 'y', 'nested');
    const recordDirectory = join(directory, 'y', 'records');
    await mkdir(symlinkParent, { recursive: true });
    await mkdir(symlinkTarget, { recursive: true });
    await mkdir(recordDirectory, { recursive: true });
    await symlink(symlinkTarget, join(symlinkParent, 'link'), 'dir');

    const aliasedRecordPath = `${symlinkParent}/link/../records/ai-primitives-hub.lock.json`;
    const canonicalRecordPath = join(recordDirectory, 'ai-primitives-hub.lock.json');
    let signalFirstStarted = (): void => undefined;
    let releaseFirst = (): void => undefined;
    const firstStarted = new Promise<void>((resolve) => {
      signalFirstStarted = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let secondEntered = false;
    let secondTask: Promise<void> | undefined;
    let signalBusyAttempt = (): void => undefined;
    const busyAttempt = new Promise<void>((resolve) => {
      signalBusyAttempt = resolve;
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- The spy calls .call with the DatabaseSync receiver.
    const originalExec = DatabaseSync.prototype.exec;
    const execSpy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      statement: string
    ): void {
      try {
        originalExec.call(this, statement);
      } catch (error) {
        if (
          statement === 'BEGIN IMMEDIATE'
          && typeof error === 'object'
          && error !== null
          && 'errcode' in error
          && typeof error.errcode === 'number'
          && error.errcode % 256 === 5
        ) {
          signalBusyAttempt();
        }
        throw error;
      }
    });
    const firstTask = new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 })
      .runExclusive(aliasedRecordPath, async () => {
        signalFirstStarted();
        await firstGate;
      });

    try {
      await waitForSignalOrTaskCompletion(firstStarted, firstTask, 'first lock acquisition to complete');
      secondTask = new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 })
        .runExclusive(canonicalRecordPath, () => {
          secondEntered = true;
          return Promise.resolve();
        });
      await waitForSignalOrTaskCompletion(
        busyAttempt,
        secondTask,
        'canonical alias to encounter SQLite contention'
      );
      expect(secondEntered).toBe(false);

      releaseFirst();
      await Promise.all([firstTask, secondTask]);
      expect(secondEntered).toBe(true);
    } finally {
      releaseFirst();
      execSpy.mockRestore();
      await (secondTask === undefined ? firstTask : Promise.all([firstTask, secondTask]));
    }
  });

  it.skipIf(process.platform === 'win32')('rejects an alias whose directory identity changes during resolution', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const firstDirectory = join(directory, 'first');
    const replacementDirectory = join(directory, 'replacement');
    const aliasDirectory = join(directory, 'alias');
    await mkdir(firstDirectory);
    await mkdir(replacementDirectory);
    await symlink(firstDirectory, aliasDirectory, 'dir');

    let signalResolutionStarted = (): void => undefined;
    let releaseResolution = (): void => undefined;
    const resolutionStarted = new Promise<void>((resolve) => {
      signalResolutionStarted = resolve;
    });
    const resolutionGate = new Promise<void>((resolve) => {
      releaseResolution = resolve;
    });
    let workStarted = false;
    lockInitialization.delayNextRealpath = true;
    lockInitialization.onRealpathStarted = signalResolutionStarted;
    lockInitialization.realpathGate = resolutionGate;
    const lockTask = new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 })
      .runExclusive(join(aliasDirectory, 'ai-primitives-hub.lock.json'), () => {
        workStarted = true;
        return Promise.resolve();
      });

    try {
      await waitForSignalOrTaskCompletion(
        resolutionStarted,
        lockTask,
        'lock-path resolution to start before replacing the alias'
      );
      await rm(aliasDirectory);
      await symlink(replacementDirectory, aliasDirectory, 'dir');
      releaseResolution();
      await expect(lockTask).rejects.toMatchObject({
        code: 'RECORD.LOCK_FAILED',
        context: { detail: expect.stringContaining('Install record directory changed') }
      });
      expect(workStarted).toBe(false);
    } finally {
      releaseResolution();
      lockInitialization.onRealpathStarted = undefined;
      lockInitialization.realpathGate = undefined;
      await lockTask.catch(() => undefined);
    }
  });

  it.skipIf(process.platform === 'win32')('rejects an alias that changes while waiting for its lock', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const firstDirectory = join(directory, 'first');
    const replacementDirectory = join(directory, 'replacement');
    const aliasDirectory = join(directory, 'alias');
    await mkdir(firstDirectory);
    await mkdir(replacementDirectory);
    await symlink(firstDirectory, aliasDirectory, 'dir');

    const heldDatabase = new DatabaseSync(join(firstDirectory, '.aiph.sqlite'));
    heldDatabase.exec('BEGIN IMMEDIATE');
    let heldDatabaseOpen = true;
    const releaseHeldDatabase = (): void => {
      if (!heldDatabaseOpen) {
        return;
      }
      heldDatabaseOpen = false;
      try {
        heldDatabase.exec('ROLLBACK');
      } finally {
        heldDatabase.close();
      }
    };
    let signalBusyAttempt = (): void => undefined;
    const busyAttempt = new Promise<void>((resolve) => {
      signalBusyAttempt = resolve;
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- The spy calls .call with the DatabaseSync receiver.
    const originalExec = DatabaseSync.prototype.exec;
    const execSpy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      statement: string
    ): void {
      try {
        originalExec.call(this, statement);
      } catch (error) {
        if (
          statement === 'BEGIN IMMEDIATE'
          && typeof error === 'object'
          && error !== null
          && 'errcode' in error
          && typeof error.errcode === 'number'
          && error.errcode % 256 === 5
        ) {
          signalBusyAttempt();
        }
        throw error;
      }
    });
    let workStarted = false;
    const lockTask = new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 })
      .runExclusive(join(aliasDirectory, 'ai-primitives-hub.lock.json'), () => {
        workStarted = true;
        return Promise.resolve();
      });

    try {
      await waitForSignalOrTaskCompletion(busyAttempt, lockTask, 'alias lock request to encounter contention');
      await rm(aliasDirectory);
      await symlink(replacementDirectory, aliasDirectory, 'dir');
      releaseHeldDatabase();
      await expect(lockTask).rejects.toMatchObject({
        code: 'RECORD.LOCK_FAILED',
        context: { detail: expect.stringContaining('Install record directory changed while waiting') }
      });
      expect(workStarted).toBe(false);
    } finally {
      releaseHeldDatabase();
      execSpy.mockRestore();
      await lockTask.catch(() => undefined);
    }
  });

  it.skipIf(process.platform === 'win32')('rejects a replaced directory after acquiring its replacement SQLite lock', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const recordDirectory = join(directory, 'records');
    const movedDirectory = join(directory, 'moved-records');
    await mkdir(recordDirectory);
    const heldDatabase = new DatabaseSync(join(recordDirectory, '.aiph.sqlite'));
    heldDatabase.exec('BEGIN IMMEDIATE');
    let heldDatabaseOpen = true;
    const releaseHeldDatabase = (): void => {
      if (!heldDatabaseOpen) {
        return;
      }
      heldDatabaseOpen = false;
      try {
        heldDatabase.exec('ROLLBACK');
      } finally {
        heldDatabase.close();
      }
    };
    let signalBusyAttempt = (): void => undefined;
    const busyAttempt = new Promise<void>((resolve) => {
      signalBusyAttempt = resolve;
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- The spy calls .call with the DatabaseSync receiver.
    const originalExec = DatabaseSync.prototype.exec;
    const execSpy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      statement: string
    ): void {
      try {
        originalExec.call(this, statement);
      } catch (error) {
        if (
          statement === 'BEGIN IMMEDIATE'
          && typeof error === 'object'
          && error !== null
          && 'errcode' in error
          && typeof error.errcode === 'number'
          && error.errcode % 256 === 5
        ) {
          signalBusyAttempt();
        }
        throw error;
      }
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let workStarted = false;
    const lockTask = new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 })
      .runExclusive(join(recordDirectory, 'ai-primitives-hub.lock.json'), () => {
        workStarted = true;
        return Promise.resolve();
      });

    try {
      await waitForSignalOrTaskCompletion(busyAttempt, lockTask, 'record lock to encounter SQLite contention');
      await rename(recordDirectory, movedDirectory);
      await mkdir(recordDirectory);
      releaseHeldDatabase();
      const rejected = expect(lockTask).rejects.toMatchObject({
        code: 'RECORD.LOCK_FAILED',
        context: { detail: expect.stringContaining('Install record directory changed while waiting') }
      });
      await vi.advanceTimersByTimeAsync(10);
      await rejected;
      expect(workStarted).toBe(false);
    } finally {
      releaseHeldDatabase();
      execSpy.mockRestore();
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
      await lockTask.catch(() => undefined);
    }
  });

  it.skipIf(process.platform === 'win32')('retains candidate leases until an alias identity is resolved', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const firstDirectory = join(directory, 'first');
    const secondDirectory = join(directory, 'second');
    const aliasDirectory = join(directory, 'alias');
    await mkdir(firstDirectory);
    await mkdir(secondDirectory);
    await symlink(firstDirectory, aliasDirectory, 'dir');

    const lock = new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 });
    const aliasRecordPath = join(aliasDirectory, 'ai-primitives-hub.lock.json');
    const secondRecordPath = join(secondDirectory, 'ai-primitives-hub.lock.json');
    let nestedEntered = false;

    await lock.runExclusive(aliasRecordPath, async () => {
      await lock.runExclusive(secondRecordPath, async () => {
        await rm(aliasDirectory);
        await symlink(secondDirectory, aliasDirectory, 'dir');
        await lock.runExclusive(aliasRecordPath, () => {
          nestedEntered = true;
          return Promise.resolve();
        });
      });
    });

    expect(nestedEntered).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('rechecks an alias target before starting nested work', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const firstDirectory = join(directory, 'first');
    const replacementDirectory = join(directory, 'replacement');
    const aliasDirectory = join(directory, 'alias');
    await mkdir(firstDirectory);
    await mkdir(replacementDirectory);
    await symlink(firstDirectory, aliasDirectory, 'dir');

    let signalSecondIdentityCheck = (): void => undefined;
    const secondIdentityCheck = new Promise<void>((resolve) => {
      signalSecondIdentityCheck = resolve;
    });
    let releaseSecondIdentityCheck = (): void => undefined;
    const identityCheckGate = new Promise<void>((resolve) => {
      releaseSecondIdentityCheck = resolve;
    });
    const lock = new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 });
    let nestedEntered = false;
    let nestedTask: Promise<void> | undefined;

    try {
      await lock.runExclusive(join(firstDirectory, 'ai-primitives-hub.lock.json'), async () => {
        lockInitialization.statCallCount = 0;
        lockInitialization.delayStatOnCall = 2;
        lockInitialization.onStatStarted = signalSecondIdentityCheck;
        lockInitialization.statGate = identityCheckGate;
        nestedTask = lock.runExclusive(join(aliasDirectory, 'ai-primitives-hub.lock.json'), () => {
          nestedEntered = true;
          return Promise.resolve();
        });
        await waitForSignalOrTaskCompletion(
          secondIdentityCheck,
          nestedTask,
          'nested alias identity revalidation to start'
        );
        await rm(aliasDirectory);
        await symlink(replacementDirectory, aliasDirectory, 'dir');
        releaseSecondIdentityCheck();
        await expect(nestedTask).rejects.toMatchObject({
          code: 'RECORD.LOCK_FAILED',
          context: { detail: expect.stringContaining('Install record directory changed before nested work') }
        });
      });
      expect(nestedEntered).toBe(false);
    } finally {
      releaseSecondIdentityCheck();
      lockInitialization.onStatStarted = undefined;
      lockInitialization.statGate = undefined;
      lockInitialization.delayStatOnCall = undefined;
      await nestedTask?.catch(() => undefined);
    }
  });

  it.skipIf(process.platform === 'win32')('supports a short record path with a long home directory', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    let longHome = await realpath(homeDirectory);
    while (Buffer.byteLength(longHome) < 340) {
      const remainingBytes = 340 - Buffer.byteLength(longHome);
      const componentLength = Math.max(1, Math.min(100, remainingBytes - 1));
      longHome = join(longHome, 'x'.repeat(componentLength));
      await mkdir(longHome);
    }
    expect([340, 341]).toContain(Buffer.byteLength(longHome));
    process.env.HOME = longHome;
    process.env.USERPROFILE = longHome;

    await new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 })
      .runExclusive(join(directory, 'ai-primitives-hub.lock.json'), () => Promise.resolve());
  });

  it.skipIf(process.platform === 'win32')('shares the lock for deep record paths and their symlink aliases', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    let recordDirectory = await realpath(directory);
    while (Buffer.byteLength(recordDirectory) < 479) {
      const remaining = 479 - Buffer.byteLength(recordDirectory) - 1;
      recordDirectory = join(recordDirectory, 'x'.repeat(Math.max(1, Math.min(200, remaining))));
      await mkdir(recordDirectory);
    }
    const lockPath = join(recordDirectory, '.aiph.sqlite');
    expect(Buffer.byteLength(recordDirectory)).toBe(479);
    expect(Buffer.byteLength(lockPath)).toBe(492);

    const aliasDirectory = join(directory, 'alias');
    await symlink(recordDirectory, aliasDirectory, 'dir');
    const recordPath = join(recordDirectory, 'ai-primitives-hub.lock.json');
    const aliasRecordPath = join(aliasDirectory, 'ai-primitives-hub.lock.json');
    let resolveFirstEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      resolveFirstEntered = resolve;
    });
    let releaseFirst!: () => void;
    const firstRelease = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let signalBusyAttempt!: () => void;
    const busyAttempt = new Promise<void>((resolve) => {
      signalBusyAttempt = resolve;
    });
    let secondEntered = false;
    let busyTimeout: ReturnType<typeof setTimeout> | undefined;
    let firstTask: Promise<void> | undefined;
    let secondTask: Promise<void> | undefined;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- The spy calls .call with the DatabaseSync receiver.
    const originalExec = DatabaseSync.prototype.exec;
    const execSpy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      statement: string
    ): void {
      try {
        originalExec.call(this, statement);
      } catch (error) {
        if (
          statement === 'BEGIN IMMEDIATE'
          && typeof error === 'object'
          && error !== null
          && 'errcode' in error
          && typeof error.errcode === 'number'
          && error.errcode % 256 === 5
        ) {
          signalBusyAttempt();
        }
        throw error;
      }
    });

    try {
      const firstLock = new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 });
      const secondLock = new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 });
      firstTask = firstLock.runExclusive(recordPath, async () => {
        resolveFirstEntered();
        await firstRelease;
      });
      const firstOutcome = await Promise.race([
        firstEntered.then(() => 'entered' as const),
        firstTask.then(
          () => 'completed' as const,
          (error: unknown) => {
            throw error;
          }
        )
      ]);
      expect(firstOutcome).toBe('entered');

      secondTask = secondLock.runExclusive(aliasRecordPath, () => {
        secondEntered = true;
        return Promise.resolve();
      });
      const busyAttemptTimeout = new Promise<'timeout'>((resolve) => {
        busyTimeout = setTimeout(() => resolve('timeout'), 2000);
      });
      const secondOutcome = await Promise.race([
        busyAttempt.then(() => 'busy' as const),
        secondTask.then(
          () => 'completed' as const,
          (error: unknown) => {
            throw error;
          }
        ),
        busyAttemptTimeout
      ]);
      expect(secondOutcome).toBe('busy');
      expect(secondEntered).toBe(false);

      releaseFirst();
      await Promise.all([firstTask, secondTask]);
      expect(secondEntered).toBe(true);
    } finally {
      if (busyTimeout !== undefined) {
        clearTimeout(busyTimeout);
      }
      execSpy.mockRestore();
      releaseFirst();
      await Promise.all([
        ...(firstTask === undefined ? [] : [firstTask.catch(() => undefined)]),
        ...(secondTask === undefined ? [] : [secondTask.catch(() => undefined)])
      ]);
    }
  });

  it('bounds unresolved nested symlink identity lookups by the timeout', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const recordDirectory = join(directory, 'records');
    const aliasDirectory = join(directory, 'alias');
    await mkdir(recordDirectory);
    await symlink(recordDirectory, aliasDirectory, process.platform === 'win32' ? 'junction' : 'dir');

    const lock = new NodeInstallLifecycleLock({ maxWaitMs: 50, retryIntervalMs: 10 });
    const canonicalRecordPath = join(recordDirectory, 'ai-primitives-hub.lock.json');
    const aliasRecordPath = join(aliasDirectory, 'ai-primitives-hub.lock.json');
    let nestedEntered = false;
    let signalStatStarted = (): void => undefined;
    let releaseStat = (): void => undefined;
    const statStarted = new Promise<void>((resolve) => {
      signalStatStarted = resolve;
    });
    const statGate = new Promise<void>((resolve) => {
      releaseStat = resolve;
    });

    let outerTask: Promise<void> = Promise.resolve();
    try {
      outerTask = lock.runExclusive(canonicalRecordPath, async () => {
        lockInitialization.delayNextStat = true;
        lockInitialization.onStatStarted = signalStatStarted;
        lockInitialization.statGate = statGate;
        await lock.runExclusive(aliasRecordPath, () => {
          nestedEntered = true;
          return Promise.resolve();
        });
      });
      await waitForSignalOrTaskCompletion(statStarted, outerTask, 'nested alias stat to start');
      await delay(60);
      await expect(outerTask).rejects.toBeInstanceOf(InstallLockTimeoutError);
      expect(nestedEntered).toBe(false);
    } finally {
      releaseStat();
      lockInitialization.delayNextStat = false;
      lockInitialization.onStatStarted = undefined;
      lockInitialization.statGate = undefined;
      await outerTask.catch(() => undefined);
    }

    expect(nestedEntered).toBe(false);
  });

  it('includes path resolution in the acquisition timeout', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const recordPath = join(directory, 'ai-primitives-hub.lock.json');
    const lock = new NodeInstallLifecycleLock({ maxWaitMs: 50, retryIntervalMs: 10 });
    let signalResolutionStarted = (): void => undefined;
    let releaseResolution = (): void => undefined;
    const resolutionStarted = new Promise<void>((resolve) => {
      signalResolutionStarted = resolve;
    });
    const resolutionGate = new Promise<void>((resolve) => {
      releaseResolution = resolve;
    });
    let entered = false;
    lockInitialization.delayNextRealpath = true;
    lockInitialization.onRealpathStarted = signalResolutionStarted;
    lockInitialization.realpathGate = resolutionGate;
    const waitingTask = lock.runExclusive(recordPath, () => {
      entered = true;
      return Promise.resolve();
    });

    try {
      await waitForSignalOrTaskCompletion(
        resolutionStarted,
        waitingTask,
        'lock-path resolution to start'
      );
      await expect(waitingTask).rejects.toBeInstanceOf(InstallLockTimeoutError);
      expect(entered).toBe(false);
    } finally {
      releaseResolution();
      lockInitialization.onRealpathStarted = undefined;
      lockInitialization.realpathGate = undefined;
      await waitingTask.catch(() => undefined);
    }
  });

  it('rejects identity resolution that completes after the deadline before the timer callback runs', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const recordPath = join(directory, 'ai-primitives-hub.lock.json');
    let signalStatResultCaptured = (): void => undefined;
    let releaseStatResult = (): void => undefined;
    const statResultCaptured = new Promise<void>((resolve) => {
      signalStatResultCaptured = resolve;
    });
    const statResultGate = new Promise<void>((resolve) => {
      releaseStatResult = resolve;
    });
    let entered = false;
    lockInitialization.delayNextStatResult = true;
    lockInitialization.onStatResultCaptured = signalStatResultCaptured;
    lockInitialization.statResultGate = statResultGate;
    const waitingTask = new NodeInstallLifecycleLock({ maxWaitMs: 30, retryIntervalMs: 10 })
      .runExclusive(recordPath, () => {
        entered = true;
        return Promise.resolve();
      });

    try {
      await waitForSignalOrTaskCompletion(
        statResultCaptured,
        waitingTask,
        'record-directory stat result to be captured'
      );
      const blockedUntil = performance.now() + 60;
      while (performance.now() < blockedUntil) {
        // Keep the event loop from running the deadline timer until the captured stat result is released.
      }
      releaseStatResult();
      await expect(waitingTask).rejects.toBeInstanceOf(InstallLockTimeoutError);
      expect(entered).toBe(false);
    } finally {
      releaseStatResult();
      lockInitialization.onStatResultCaptured = undefined;
      lockInitialization.statResultGate = undefined;
      await waitingTask.catch(() => undefined);
    }
  });

  it('does not reserve an unrelated lease beyond a nested acquisition deadline', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const activeRecordPath = join(directory, 'active', 'ai-primitives-hub.lock.json');
    const delayedRecordPath = join(directory, 'delayed', 'ai-primitives-hub.lock.json');
    await mkdir(join(directory, 'delayed'));
    let signalLookupStarted = (): void => undefined;
    let releaseLookup = (): void => undefined;
    const lookupStarted = new Promise<void>((resolve) => {
      signalLookupStarted = resolve;
    });
    const lookupGate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    let nestedTask: Promise<void> | undefined;
    let nestedEntered = false;
    const outerLock = new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 });
    const nestedLock = new NodeInstallLifecycleLock({ maxWaitMs: 50, retryIntervalMs: 10 });
    const outerTask = outerLock.runExclusive(activeRecordPath, () => {
      lockInitialization.delayNextStat = true;
      lockInitialization.onStatStarted = signalLookupStarted;
      lockInitialization.statGate = lookupGate;
      nestedTask = nestedLock.runExclusive(delayedRecordPath, () => {
        nestedEntered = true;
        return Promise.resolve();
      });
      return Promise.resolve();
    });

    try {
      await waitForSignalOrTaskCompletion(
        lookupStarted,
        outerTask,
        'different-directory identity lookup to start'
      );
      if (nestedTask === undefined) {
        throw new Error('Nested lock task was not created');
      }
      const nestedOutcome = await Promise.race([
        nestedTask.then(
          () => ({ status: 'resolved' as const }),
          (error: unknown) => ({ status: 'rejected' as const, error })
        ),
        delay(300).then(() => ({ status: 'late' as const }))
      ]);
      expect(nestedOutcome.status).toBe('rejected');
      if (nestedOutcome.status === 'rejected') {
        expect(nestedOutcome.error).toBeInstanceOf(InstallLockTimeoutError);
      }
      expect(nestedEntered).toBe(false);

      await outerTask;
      let independentEntered = false;
      await new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 }).runExclusive(
        activeRecordPath,
        () => {
          independentEntered = true;
          return Promise.resolve();
        }
      );
      expect(independentEntered).toBe(true);
    } finally {
      releaseLookup();
      lockInitialization.delayNextStat = false;
      lockInitialization.onStatStarted = undefined;
      lockInitialization.statGate = undefined;
      await Promise.allSettled([
        outerTask,
        ...(nestedTask === undefined ? [] : [nestedTask])
      ]);
    }
  });

  it('keeps the lock active through nested alias work', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const recordDirectory = join(directory, 'records');
    const aliasDirectory = join(directory, 'alias');
    await mkdir(recordDirectory);
    await symlink(recordDirectory, aliasDirectory, process.platform === 'win32' ? 'junction' : 'dir');
    const recordPath = join(recordDirectory, 'ai-primitives-hub.lock.json');
    const aliasRecordPath = join(aliasDirectory, 'ai-primitives-hub.lock.json');
    const statePath = join(directory, 'state.json');
    await writeFile(statePath, '[]');

    const lock = new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 });
    const nestedLock = new NodeInstallLifecycleLock({ maxWaitMs: 50, retryIntervalMs: 10 });
    let signalNestedStarted = (): void => undefined;
    let releaseNested = (): void => undefined;
    const nestedStarted = new Promise<void>((resolve) => {
      signalNestedStarted = resolve;
    });
    const nestedGate = new Promise<void>((resolve) => {
      releaseNested = resolve;
    });
    let signalNestedTaskCreated = (): void => undefined;
    const nestedTaskCreated = new Promise<void>((resolve) => {
      signalNestedTaskCreated = resolve;
    });
    let realpathStarted = false;
    let releaseResolution = (): void => undefined;
    const resolutionGate = new Promise<void>((resolve) => {
      releaseResolution = resolve;
    });
    let nestedTask: Promise<void> = Promise.resolve();
    const firstTask = lock.runExclusive(recordPath, () => {
      if (process.platform !== 'win32') {
        lockInitialization.delayNextRealpath = true;
        lockInitialization.onRealpathStarted = () => {
          realpathStarted = true;
        };
        lockInitialization.realpathGate = resolutionGate;
      }
      nestedTask = nestedLock.runExclusive(aliasRecordPath, async () => {
        signalNestedStarted();
        await nestedGate;
      });
      signalNestedTaskCreated();
      return Promise.resolve();
    });

    let secondLoaded = false;
    let second: ChildProcess | undefined;
    try {
      await waitForSignalOrTaskCompletion(nestedTaskCreated, firstTask, 'nested alias task to be created');
      await waitForSignalOrTaskCompletion(nestedStarted, nestedTask, 'nested alias work to start');
      expect(realpathStarted).toBe(false);
      second = startWorker([recordPath, statePath, 'second', 'transaction']);
      second.on('message', (message: unknown) => {
        if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'loaded') {
          secondLoaded = true;
          second.send('release');
        }
      });
      const busyWhileNestedWorkActive = waitForMessage(second, (message): message is { type: 'busy' } =>
        typeof message === 'object' && message !== null && 'type' in message && message.type === 'busy');
      const attempting = waitForMessage(second, (message): message is { type: 'attempting'; id: string } =>
        typeof message === 'object' && message !== null && 'type' in message && message.type === 'attempting' && 'id' in message);
      await Promise.all([attempting, busyWhileNestedWorkActive]);
      expect(secondLoaded).toBe(false);

      releaseNested();
      await Promise.all([firstTask, nestedTask]);
      await waitForExit(second);
      expect(secondLoaded).toBe(true);
    } finally {
      releaseResolution();
      releaseNested();
      lockInitialization.onRealpathStarted = undefined;
      lockInitialization.realpathGate = undefined;
      await Promise.allSettled([firstTask, nestedTask]);
    }
  });

  it('releases the lock when its owner process terminates', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const recordPath = join(directory, 'ai-primitives-hub.lock.json');
    const holder = startWorker([recordPath, '', 'holder', 'hold']);
    await waitForMessage(holder, (message): message is { type: 'acquired' } =>
      typeof message === 'object' && message !== null && 'type' in message && message.type === 'acquired');
    holder.kill();
    await waitForExit(holder).catch(() => undefined);

    let entered = false;
    await new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 }).runExclusive(
      recordPath,
      () => {
        entered = true;
        return Promise.resolve();
      }
    );

    expect(entered).toBe(true);
  });

  it('does not reuse a released lock from an inherited async context', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const recordPath = join(directory, 'ai-primitives-hub.lock.json');
    const lock = new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 });
    let lateEntered = false;
    let releaseSecond = (): void => undefined;
    let signalSecondReady = (): void => undefined;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const secondReady = new Promise<void>((resolve) => {
      signalSecondReady = resolve;
    });
    let resolveDelayedTask = (_value: { task: Promise<void> }): void => undefined;
    const delayedTaskSchedule = new Promise<{ task: Promise<void> }>((resolve) => {
      resolveDelayedTask = resolve;
    });
    await lock.runExclusive(recordPath, () => {
      setTimeout(() => {
        resolveDelayedTask({
          task: secondReady.then(() => lock.runExclusive(recordPath, () => {
            lateEntered = true;
            return Promise.resolve();
          }))
        });
      }, 20);
      return Promise.resolve();
    });

    let signalBusyAttempt = (): void => undefined;
    const busyAttempt = new Promise<void>((resolve) => {
      signalBusyAttempt = resolve;
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- The spy calls .call with the DatabaseSync receiver.
    const originalExec = DatabaseSync.prototype.exec;
    const execSpy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      statement: string
    ): void {
      try {
        originalExec.call(this, statement);
      } catch (error) {
        if (
          statement === 'BEGIN IMMEDIATE'
          && typeof error === 'object'
          && error !== null
          && 'errcode' in error
          && typeof error.errcode === 'number'
          && error.errcode % 256 === 5
        ) {
          signalBusyAttempt();
        }
        throw error;
      }
    });
    const secondTask = lock.runExclusive(recordPath, async () => {
      signalSecondReady();
      await secondGate;
    });
    let lateTask: Promise<void> | undefined;
    try {
      await waitForSignalOrTaskCompletion(secondReady, secondTask, 'second transaction work to start');
      lateTask = (await delayedTaskSchedule).task;
      await waitForSignalOrTaskCompletion(
        busyAttempt,
        lateTask,
        'late caller to observe SQLite contention while the second transaction is active'
      );
      expect(lateEntered).toBe(false);
    } finally {
      releaseSecond();
      signalSecondReady();
      lateTask ??= (await delayedTaskSchedule).task;
      await Promise.allSettled([secondTask, lateTask]);
      execSpy.mockRestore();
    }
    if (lateTask === undefined) {
      throw new Error('Late lock task was not scheduled');
    }
    await expect(lateTask).resolves.toBeUndefined();
    expect(lateEntered).toBe(true);
  });

  it('fails with the lock path before running work when contention exceeds the timeout', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const recordPath = join(directory, 'ai-primitives-hub.lock.json');
    const lockPath = join(await realpath(directory), '.aiph.sqlite');
    const holder = startWorker([recordPath, '', 'holder', 'hold']);
    await waitForMessage(holder, (message): message is { type: 'acquired' } =>
      typeof message === 'object' && message !== null && 'type' in message && message.type === 'acquired');

    let entered = false;
    let timerRan = false;
    setTimeout(() => {
      timerRan = true;
    }, 10);
    const waitingTask = new NodeInstallLifecycleLock({ maxWaitMs: 50, retryIntervalMs: 10 }).runExclusive(
      recordPath,
      () => {
        entered = true;
        return Promise.resolve();
      }
    );
    await expect(waitingTask).rejects.toBeInstanceOf(InstallLockTimeoutError);
    await expect(waitingTask).rejects.toThrow(lockPath);

    expect(entered).toBe(false);
    expect(timerRan).toBe(true);
    holder.kill();
    await waitForExit(holder).catch(() => undefined);
  });

  it('does not acquire after the deadline when a retry timer wakes late', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const recordPath = join(directory, 'ai-primitives-hub.lock.json');
    const holder = startWorker([recordPath, '', 'holder', 'hold']);
    await waitForMessage(holder, (message): message is { type: 'acquired' } =>
      typeof message === 'object' && message !== null && 'type' in message && message.type === 'acquired');

    let entered = false;
    let signalBusyAttempt = (): void => undefined;
    const busyAttempt = new Promise<void>((resolve) => {
      signalBusyAttempt = resolve;
    });
    let busyTimeout: ReturnType<typeof setTimeout> | undefined;
    const busyAttemptTimeout = new Promise<'timeout'>((resolve) => {
      busyTimeout = setTimeout(() => resolve('timeout'), 2000);
    });
    let beginAttempts = 0;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- The spy calls .call with the DatabaseSync receiver.
    const originalExec = DatabaseSync.prototype.exec;
    const execSpy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      statement: string
    ): void {
      if (statement === 'BEGIN IMMEDIATE') {
        beginAttempts += 1;
      }
      try {
        originalExec.call(this, statement);
      } catch (error) {
        if (
          statement === 'BEGIN IMMEDIATE'
          && typeof error === 'object'
          && error !== null
          && 'errcode' in error
          && typeof error.errcode === 'number'
          && error.errcode % 256 === 5
        ) {
          signalBusyAttempt();
        }
        throw error;
      }
    });
    const waitingTask = new NodeInstallLifecycleLock({ maxWaitMs: 50, retryIntervalMs: 10 })
      .runExclusive(recordPath, () => {
        entered = true;
        return Promise.resolve();
      });

    try {
      const firstOutcome = await Promise.race([
        busyAttempt.then(() => 'busy' as const),
        waitingTask.then(
          () => 'acquired' as const,
          (error: unknown) => {
            throw error;
          }
        ),
        busyAttemptTimeout
      ]);
      if (firstOutcome !== 'busy') {
        throw new Error(firstOutcome === 'timeout'
          ? 'Timed out waiting for a busy SQLite attempt'
          : 'Lock acquisition completed before becoming busy');
      }
      if (busyTimeout !== undefined) {
        clearTimeout(busyTimeout);
      }

      holder.send('release');
      const unblockAt = Date.now() + 100;
      while (Date.now() < unblockAt) {
        Date.now();
      }

      await expect(waitingTask).rejects.toBeInstanceOf(InstallLockTimeoutError);
      expect(entered).toBe(false);
      expect(beginAttempts).toBe(1);
      await waitForExit(holder);
    } finally {
      if (busyTimeout !== undefined) {
        clearTimeout(busyTimeout);
      }
      execSpy.mockRestore();
      await waitingTask.catch(() => undefined);
      if (holder.pid !== undefined && holder.exitCode === null && holder.signalCode === null) {
        holder.kill();
      }
      await waitForExit(holder).catch(() => undefined);
    }
  });

  it('names the sidecar when post-acquisition identity validation exceeds the deadline', async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-')));
    const recordPath = join(directory, 'ai-primitives-hub.lock.json');
    let acquired = false;
    let expired = false;
    let entered = false;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => expired ? 51 : 0);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- The spy calls .call with the DatabaseSync receiver.
    const originalExec = DatabaseSync.prototype.exec;
    const execSpy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, statement: string): void {
      originalExec.call(this, statement);
      if (statement === 'BEGIN IMMEDIATE') {
        acquired = true;
      }
    });
    lockInitialization.onStatCompleted = () => {
      if (acquired) {
        expired = true;
      }
    };
    try {
      await expect(new NodeInstallLifecycleLock({ maxWaitMs: 50 }).runExclusive(recordPath, () => {
        entered = true;
        return Promise.resolve();
      })).rejects.toMatchObject({
        code: 'RECORD.LOCK_FAILED',
        context: { file: join(directory, '.aiph.sqlite') }
      });
      expect(entered).toBe(false);
    } finally {
      execSpy.mockRestore();
      clock.mockRestore();
      lockInitialization.onStatCompleted = undefined;
    }
    await new NodeInstallLifecycleLock().runExclusive(recordPath, () => Promise.resolve());
  });

  it('rejects a successful acquisition that completes after the deadline', async () => {
    directory = await mkdtemp(join(tmpdir(), 'install-lifecycle-lock-'));
    const recordPath = join(directory, 'ai-primitives-hub.lock.json');
    let entered = false;
    let reacquired = false;
    let beginAttempts = 0;
    let clockPassedDeadline = false;
    const lock = new NodeInstallLifecycleLock({ maxWaitMs: 50, retryIntervalMs: 10 });
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => clockPassedDeadline ? 51 : 0);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- The spy calls .call with the DatabaseSync receiver.
    const originalExec = DatabaseSync.prototype.exec;
    const execSpy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      statement: string
    ): void {
      if (statement === 'BEGIN IMMEDIATE') {
        beginAttempts += 1;
        originalExec.call(this, statement);
        clockPassedDeadline = true;
        return;
      }
      originalExec.call(this, statement);
    });
    const waitingTask = lock.runExclusive(recordPath, () => {
      entered = true;
      return Promise.resolve();
    });

    try {
      await expect(waitingTask).rejects.toBeInstanceOf(InstallLockTimeoutError);
      expect(beginAttempts).toBe(1);
      expect(entered).toBe(false);
    } finally {
      execSpy.mockRestore();
      clock.mockRestore();
      await waitingTask.catch(() => undefined);
    }

    await lock.runExclusive(recordPath, () => {
      reacquired = true;
      return Promise.resolve();
    });
    expect(reacquired).toBe(true);
  });

  it("rejects retry intervals above Node's maximum timer delay", () => {
    expect(() => new NodeInstallLifecycleLock({ retryIntervalMs: 2_147_483_648 })).toThrow(RangeError);
  });
});
