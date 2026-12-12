/**
 * SQLite persistence for the primitive index.
 *
 * The file holds the same persisted document as {@link saveIndex}, split into
 * rows: header fields and shortlists in `meta`, one row per primitive, and
 * encoded vectors as raw BLOBs instead of base64 text. Loading reassembles the
 * document and goes through {@link PrimitiveIndex.fromJSON}, so both formats
 * share one validation and rebuild path.
 * @module stores/sqlite-index-store
 */

import {
  randomUUID,
} from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  PrimitiveIndex,
} from '../search/primitive-index';

// Loaded on first use so importing infra never loads node:sqlite (Node 22 warns that it is experimental).
const sqlite = (): typeof import('node:sqlite') => process.getBuiltinModule('node:sqlite');

const FORMAT = 'ai-primitives-hub/primitive-index-sqlite';
const FORMAT_VERSION = 1;
// Stream key for the legacy single `embedding` field; real streams are named.
const LEGACY_STREAM = '';

type PersistedPrimitive = Record<string, unknown> & {
  id: string;
  kind: string;
  bundle: { sourceId?: string; bundleId?: string; bundleVersion?: string };
  embedding?: unknown;
  embeddings?: Record<string, unknown>;
};
type PersistedIndex = Record<string, unknown> & { primitives: PersistedPrimitive[] };

// 16 KiB pages keep primitive rows (often over 1 KiB) out of half-empty overflow pages.
// Vectors are read back in rowid (write) order, which keeps each primitive's stream order.
const SCHEMA = `
  PRAGMA page_size = 16384;
  PRAGMA journal_mode = OFF;
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
  CREATE TABLE primitives (
    ord INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
    source_id TEXT, bundle_id TEXT, bundle_version TEXT, data TEXT NOT NULL
  );
  CREATE TABLE vectors (ord INTEGER NOT NULL, stream TEXT NOT NULL, data BLOB NOT NULL);
`;

/**
 * Write the index as a SQLite file, replacing any existing file atomically.
 * @param idx - Index to persist.
 * @param filePath - Destination file path.
 */
export function saveIndexSqlite(idx: PrimitiveIndex, filePath: string): void {
  const { primitives, ...header } = idx.toJSON() as PersistedIndex;
  const binary = typeof header.vectorEncoding === 'string';
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const temporaryPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    const db = new (sqlite().DatabaseSync)(temporaryPath);
    try {
      db.exec(SCHEMA);
      db.exec('BEGIN');
      const insertMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
      insertMeta.run('format', JSON.stringify(FORMAT));
      insertMeta.run('formatVersion', JSON.stringify(FORMAT_VERSION));
      for (const [key, value] of Object.entries(header)) {
        insertMeta.run(key, JSON.stringify(value));
      }
      const insertPrimitive = db.prepare(
        'INSERT INTO primitives (ord, id, kind, source_id, bundle_id, bundle_version, data) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      const insertVector = db.prepare('INSERT INTO vectors (ord, stream, data) VALUES (?, ?, ?)');
      for (const [ord, { embedding, embeddings, ...primitive }] of primitives.entries()) {
        const vectors: [string, unknown][] = [
          ...Object.entries(embeddings ?? {}),
          ...(embedding === undefined ? [] : [[LEGACY_STREAM, embedding] as [string, unknown]])
        ];
        const inline = binary
          ? primitive
          : { ...primitive, ...(embeddings ? { embeddings } : {}), ...(embedding === undefined ? {} : { embedding }) };
        insertPrimitive.run(
          ord, primitive.id, primitive.kind,
          primitive.bundle.sourceId ?? null, primitive.bundle.bundleId ?? null, primitive.bundle.bundleVersion ?? null,
          JSON.stringify(inline)
        );
        if (binary) {
          for (const [stream, value] of vectors) {
            insertVector.run(ord, stream, Buffer.from(value as string, 'base64'));
          }
        }
      }
      db.exec('COMMIT');
      // Rewrites pages compactly; without it, stale bytes in page free space defeat compression.
      db.exec('VACUUM');
    } finally {
      db.close();
    }
    fs.renameSync(temporaryPath, filePath);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
}

/**
 * Load an index from a SQLite file written by {@link saveIndexSqlite}.
 * @param filePath - Path to the SQLite file.
 * @returns Loaded PrimitiveIndex.
 */
export function loadIndexSqlite(filePath: string): PrimitiveIndex {
  const db = new (sqlite().DatabaseSync)(filePath, { readOnly: true });
  try {
    const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
    const meta = hasMeta ? db.prepare('SELECT key, value FROM meta').all() as { key: string; value: string }[] : [];
    const header = Object.fromEntries(meta.map((row) => [row.key, JSON.parse(row.value) as unknown]));
    if (header.format !== FORMAT) {
      throw new Error(`${filePath} is not a primitive-index SQLite file`);
    }
    if (header.formatVersion !== FORMAT_VERSION) {
      throw new Error(`Unsupported primitive-index SQLite formatVersion: ${String(header.formatVersion)}`);
    }
    delete header.format;
    delete header.formatVersion;
    const rows = db.prepare('SELECT data FROM primitives ORDER BY ord').all() as { data: string }[];
    const primitives = rows.map((row) => JSON.parse(row.data) as PersistedPrimitive);
    for (const row of db.prepare('SELECT ord, stream, data FROM vectors ORDER BY rowid').iterate() as Iterable<{ ord: number; stream: string; data: Uint8Array }>) {
      const primitive = primitives[row.ord];
      if (!primitive) {
        throw new Error(`Vector row references missing primitive ${String(row.ord)}`);
      }
      const value = Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength).toString('base64');
      if (row.stream === LEGACY_STREAM) {
        primitive.embedding = value;
      } else {
        primitive.embeddings = { ...primitive.embeddings, [row.stream]: value };
      }
    }
    return PrimitiveIndex.fromJSON({ ...header, primitives });
  } finally {
    db.close();
  }
}
