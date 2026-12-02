import {
  readFile,
  writeFile,
} from 'node:fs/promises';
import {
  dirname,
  join,
} from 'node:path';
import process from 'node:process';
import {
  DatabaseSync,
} from 'node:sqlite';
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
      process.send({ type: 'busy' });
    }
    throw error;
  }
};

const main = async () => {
  const [recordPath, statePath, id, mode] = process.argv.slice(2);
  const lock = new NodeInstallLifecycleLock({
    maxWaitMs: 1000,
    retryIntervalMs: 10
  });

  if (mode === 'hold') {
    await lock.runExclusive(recordPath, async () => {
      process.send({ type: 'acquired' });
      await new Promise((resolve) => process.once('message', resolve));
    });
    return;
  }

  process.send({ type: 'attempting', id });
  await lock.runExclusive(recordPath, async () => {
    const entries = JSON.parse(await readFile(statePath, 'utf8'));
    const released = new Promise((resolve) => process.once('message', resolve));
    process.send({ type: 'loaded', id });
    await released;
    const file = `${id}.txt`;
    await writeFile(join(dirname(statePath), file), id);
    entries.push({ id, file });
    await writeFile(statePath, JSON.stringify(entries));
  });
};

void main();
