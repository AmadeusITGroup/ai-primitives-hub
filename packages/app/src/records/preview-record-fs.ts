/**
 * A `RecordFs` that reads through to another one and keeps every change in
 * memory, so record code such as the migration of older lockfiles can run
 * for a preview without writing anything.
 * @module records/preview-record-fs
 */
import {
  createHash,
} from 'node:crypto';
import * as path from 'node:path';
import type {
  RecordFileStat,
  RecordFs,
} from '@ai-primitives-hub/core';

// Largest file a rename copies into memory; install records and old lockfiles are far smaller.
const MAX_COPIED_BYTES = 64 * 1024 * 1024;

const missing = (file: string): Error => new Error(`ENOENT: no such file or directory, ${file}`);

/** `RecordFs` whose writes, renames and removals stay in memory; reads see them over the underlying files. */
export class PreviewRecordFs implements RecordFs {
  private readonly files = new Map<string, Uint8Array>();
  private readonly folders = new Set<string>();
  private readonly removed = new Set<string>();

  /**
   * Preview over another filesystem.
   * @param base - Filesystem read for every path the preview did not change.
   */
  public constructor(private readonly base: RecordFs) {}

  private put(key: string, bytes: Uint8Array): void {
    this.removed.delete(key);
    this.files.set(key, bytes);
  }

  /** @inheritdoc */
  public async lstat(file: string): Promise<RecordFileStat | undefined> {
    const key = path.resolve(file);
    const bytes = this.files.get(key);
    if (bytes !== undefined) {
      return { kind: 'file', size: bytes.length };
    }
    if (this.folders.has(key)) {
      return { kind: 'directory', size: 0 };
    }
    return this.removed.has(key) ? undefined : this.base.lstat(key);
  }

  /** @inheritdoc */
  public async realpath(file: string): Promise<string> {
    const key = path.resolve(file);
    if (this.removed.has(key)) {
      throw missing(key);
    }
    if (this.files.has(key) || this.folders.has(key)) {
      const parent = path.dirname(key);
      return parent === key ? key : path.join(await this.realpath(parent), path.basename(key));
    }
    return this.base.realpath(key);
  }

  /** @inheritdoc */
  public async readCapped(file: string, maxBytes: number): Promise<Uint8Array> {
    const key = path.resolve(file);
    const bytes = this.files.get(key);
    if (bytes !== undefined) {
      return bytes.slice(0, maxBytes);
    }
    if (this.removed.has(key)) {
      throw missing(key);
    }
    return this.base.readCapped(key, maxBytes);
  }

  /** @inheritdoc */
  public async hashFile(file: string): Promise<string> {
    const key = path.resolve(file);
    const bytes = this.files.get(key);
    if (bytes !== undefined) {
      return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    }
    if (this.removed.has(key)) {
      throw missing(key);
    }
    return this.base.hashFile(key);
  }

  /** @inheritdoc */
  public async writeFile(file: string, contents: string): Promise<void> {
    const key = path.resolve(file);
    if (await this.exists(key)) {
      throw new Error(`EEXIST: file already exists, ${key}`);
    }
    this.put(key, new TextEncoder().encode(contents));
  }

  /** @inheritdoc */
  public async rename(from: string, to: string): Promise<void> {
    const source = path.resolve(from);
    const bytes = this.files.get(source) ?? (this.removed.has(source) ? undefined : await this.base.readCapped(source, MAX_COPIED_BYTES));
    if (bytes === undefined) {
      throw missing(source);
    }
    await this.unlink(source);
    this.put(path.resolve(to), bytes);
  }

  /** @inheritdoc */
  public async unlink(file: string): Promise<void> {
    const key = path.resolve(file);
    if (!this.files.delete(key) && (this.removed.has(key) || (await this.base.lstat(key)) === undefined)) {
      throw missing(key);
    }
    this.removed.add(key);
  }

  /** @inheritdoc */
  public async mkdir(folder: string, opts?: { recursive?: boolean }): Promise<void> {
    const key = path.resolve(folder);
    if (await this.exists(key)) {
      if (opts?.recursive === true) {
        return;
      }
      throw new Error(`EEXIST: file already exists, ${key}`);
    }
    const parent = path.dirname(key);
    if (parent !== key && !(await this.exists(parent))) {
      if (opts?.recursive !== true) {
        throw missing(parent);
      }
      await this.mkdir(parent, opts);
    }
    this.removed.delete(key);
    this.folders.add(key);
  }

  /** @inheritdoc */
  public async readdir(folder: string): Promise<string[]> {
    const key = path.resolve(folder);
    const names = new Set(this.folders.has(key) || this.removed.has(key) ? [] : await this.base.readdir(key));
    for (const removed of this.removed) {
      if (path.dirname(removed) === key) {
        names.delete(path.basename(removed));
      }
    }
    for (const added of [...this.files.keys(), ...this.folders]) {
      if (path.dirname(added) === key) {
        names.add(path.basename(added));
      }
    }
    return [...names];
  }

  /** @inheritdoc */
  public async exists(file: string): Promise<boolean> {
    return (await this.lstat(file)) !== undefined;
  }

  /** @inheritdoc */
  public async appendFile(file: string, contents: string): Promise<void> {
    const key = path.resolve(file);
    const before = (await this.exists(key)) ? await this.readCapped(key, MAX_COPIED_BYTES) : new Uint8Array();
    const added = new TextEncoder().encode(contents);
    const bytes = new Uint8Array(before.length + added.length);
    bytes.set(before);
    bytes.set(added, before.length);
    this.put(key, bytes);
  }
}
