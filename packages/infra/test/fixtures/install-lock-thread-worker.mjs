import {
  DatabaseSync,
} from 'node:sqlite';
import {
  parentPort,
  workerData,
} from 'node:worker_threads';
import {
  NodeInstallLifecycleLock,
} from '../../src/records/node-install-lifecycle-lock.ts';

const originalExec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (statement) {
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
      parentPort.postMessage({ type: 'busy', id: workerData.id });
    }
    throw error;
  }
};

const main = async () => {
  const lock = new NodeInstallLifecycleLock({ maxWaitMs: 1000, retryIntervalMs: 10 });
  parentPort.postMessage({ type: 'ready' });
  await new Promise((resolve) => parentPort.once('message', resolve));
  parentPort.postMessage({ type: 'attempting' });
  await lock.runExclusive(workerData.recordPath, async () => {
    parentPort.postMessage({ type: 'acquired', id: workerData.id });
    await new Promise((resolve) => parentPort.once('message', resolve));
  });
  parentPort.postMessage({ type: 'done' });
};

void main();
