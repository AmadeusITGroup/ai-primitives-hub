import * as path from 'node:path';
import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  ensurePathWithinDirectory,
  resolveRealPath,
} from '../../src/evals/path-confinement';
import {
  InMemoryFileSystem,
} from '../helpers/in-memory-filesystem';

describe('eval path confinement', () => {
  it('allows dot-dot-prefixed names but rejects parent escapes', () => {
    const root = path.resolve('/repo/inputs');
    expect(() => ensurePathWithinDirectory(root, path.join(root, '..notes'), 'report', 'EVAL.INVALID_INPUTS')).not.toThrow();
    expect(() => ensurePathWithinDirectory(root, path.resolve(root, '../outside'), 'report', 'EVAL.INVALID_INPUTS'))
      .toThrow(expect.objectContaining({ code: 'EVAL.INVALID_INPUTS', message: expect.stringContaining('escapes') }));
  });

  it('fails closed without realpath support', async () => {
    const fs = new InMemoryFileSystem();
    const withoutRealpath = { ...fs, realpath: undefined } as unknown as InMemoryFileSystem;
    await expect(resolveRealPath(withoutRealpath, path.resolve('/repo/file'), 'report', 'EVAL.INVALID_INPUTS'))
      .rejects.toMatchObject({ code: 'EVAL.INVALID_INPUTS', message: expect.stringContaining('does not support realpath') });
  });

  it.each([
    ['ENOENT', 'FS.NOT_FOUND'],
    ['EACCES', 'FS.READ_FAILED']
  ])('reports realpath %s as %s without message sniffing', async (failure, code) => {
    const fs = new InMemoryFileSystem();
    const file = path.resolve('/repo/file');
    fs.realpath = () => Promise.reject(Object.assign(new Error('ENOENT in message'), { code: failure }));
    await expect(resolveRealPath(fs, file, 'summary', 'EVAL.INVALID_INPUTS'))
      .rejects.toMatchObject({ code, message: expect.stringContaining(file) });
  });

  it.runIf(process.platform === 'win32')('rejects a path on another drive', () => {
    expect(() => ensurePathWithinDirectory('C:\\repo', 'D:\\repo\\file', 'report', 'EVAL.INVALID_INPUTS'))
      .toThrow(expect.objectContaining({ code: 'EVAL.INVALID_INPUTS', message: expect.stringContaining('escapes') }));
  });
});
