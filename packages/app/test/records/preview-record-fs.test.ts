import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  NodeRecordFs,
} from '@ai-primitives-hub/infra';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import {
  PreviewRecordFs,
} from '../../src/records';

describe('PreviewRecordFs', () => {
  let root: string;
  let preview: PreviewRecordFs;
  const at = (...segments: string[]): string => path.join(root, ...segments);
  const text = async (file: string): Promise<string> => new TextDecoder().decode(await preview.readCapped(file, 1024));

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'preview-record-fs-')));
    fs.writeFileSync(at('old.json'), 'old\n');
    fs.mkdirSync(at('kept'));
    fs.writeFileSync(at('kept', 'a.md'), 'a\n');
    preview = new PreviewRecordFs(new NodeRecordFs());
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('shows writes, renames, removals and new folders to its own reads, and leaves the disk as it was', async () => {
    await preview.mkdir(at('new', 'deep'), { recursive: true });
    await preview.writeFile(at('new', 'deep', 'b.md'), 'b\n');
    await preview.rename(at('old.json'), at('record.json'));
    await preview.appendFile(at('record.json'), 'more\n');
    await preview.unlink(at('kept', 'a.md'));

    expect(await text(at('new', 'deep', 'b.md'))).toBe('b\n');
    expect(await text(at('record.json'))).toBe('old\nmore\n');
    expect(await preview.exists(at('old.json'))).toBe(false);
    expect(await preview.lstat(at('kept', 'a.md'))).toBeUndefined();
    expect((await preview.readdir(root)).toSorted()).toEqual(['kept', 'new', 'record.json']);
    expect(await preview.readdir(at('kept'))).toEqual([]);
    expect(await preview.realpath(at('new', 'deep', 'b.md'))).toBe(at('new', 'deep', 'b.md'));

    expect(fs.readdirSync(root).toSorted()).toEqual(['kept', 'old.json']);
    expect(fs.readFileSync(at('old.json'), 'utf8')).toBe('old\n');
    expect(fs.readdirSync(at('kept'))).toEqual(['a.md']);
  });

  it('hashes a file it wrote as the disk would', async () => {
    await preview.writeFile(at('c.md'), 'old\n');

    expect(await preview.hashFile(at('c.md'))).toBe(await new NodeRecordFs().hashFile(at('old.json')));
  });

  it('refuses to create a file that exists and to read one it removed', async () => {
    await expect(preview.writeFile(at('old.json'), 'x')).rejects.toThrow('EEXIST');
    await preview.unlink(at('old.json'));

    await expect(preview.readCapped(at('old.json'), 10)).rejects.toThrow('ENOENT');
    await expect(preview.unlink(at('old.json'))).rejects.toThrow('ENOENT');
    await preview.writeFile(at('old.json'), 'again\n');
    expect(await text(at('old.json'))).toBe('again\n');
  });
});
