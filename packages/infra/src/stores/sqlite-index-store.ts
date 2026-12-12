/**
 * SQLite persistence for the primitive index.
 *
 * The file holds the same persisted document as {@link saveIndex}, split into
 * rows: header fields and shortlists in `meta`, one row per primitive, and
 * encoded vectors as raw BLOBs instead of base64 text. Content and vectors are
 * stored once and shared by every bundle version that has not changed them. Loading reassembles the
 * document and goes through {@link PrimitiveIndex.fromJSON}, so both formats
 * share one validation and rebuild path.
 * @module stores/sqlite-index-store
 */

import {
  createHash,
  randomUUID,
} from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  compareSemverIfValid,
  type Primitive,
} from '@ai-primitives-hub/core';
import {
  PrimitiveIndex,
  tokenizeFields,
} from '../search/primitive-index';
import {
  SEARCHABLE_FIELDS,
} from '../search/tuning';
import {
  decodeVector,
  encodeVector,
  type PersistedVectorEncoding,
} from '../search/vector-codec';

// Loaded on first use so importing infra never loads node:sqlite (Node 22 warns that it is experimental).
const sqlite = (): typeof import('node:sqlite') => process.getBuiltinModule('node:sqlite');

const FORMAT = 'ai-primitives-hub/primitive-index-sqlite';
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
const FORMAT_VERSION = 1;
// Stream key for the legacy single `embedding` field; real streams are named.
const LEGACY_STREAM = '';

type PersistedVector = string | number[];
type PersistedPrimitive = Primitive & {
  embedding?: PersistedVector;
  embeddings?: Record<string, PersistedVector>;
};
type PersistedIndex = Record<string, unknown> & { primitives: PersistedPrimitive[] };

// 16 KiB pages keep primitive rows (often over 1 KiB) out of half-empty overflow pages.
// Vectors are read back in rowid (write) order, which keeps each content's stream order.
const SCHEMA = `
  PRAGMA page_size = 16384;
  PRAGMA journal_mode = OFF;
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
  CREATE TABLE contents (cid INTEGER PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE primitives (
    ord INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
    source_id TEXT, bundle_id TEXT, bundle_version TEXT, bundle TEXT NOT NULL,
    cid INTEGER NOT NULL REFERENCES contents (cid)
  );
  CREATE TABLE vectors (cid INTEGER NOT NULL, stream TEXT NOT NULL, data BLOB NOT NULL);
  CREATE TABLE postings (field TEXT NOT NULL, term TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY (field, term)) WITHOUT ROWID;
  CREATE TABLE blobs (name TEXT PRIMARY KEY, data BLOB NOT NULL) WITHOUT ROWID;
`;

/** Search view metadata stored under the `search` meta key. */
export interface SqliteSearchMeta {
  docCount: number;
  /** Sum of token counts per searchable field over the search documents. */
  fieldTotals: number[];
  kinds: string[];
  /** Tags in their original case. */
  tags: string[];
  bundles: Primitive['bundle'][];
  /** Embedding streams in record key order; each has `vec.<stream>` and `scale.<stream>` blobs. */
  streams: string[];
  dim: number;
  stats: ReturnType<PrimitiveIndex['stats']>;
}

/**
 * Whether this runtime provides `node:sqlite`.
 */
export function isSqliteAvailable(): boolean {
  try {
    return sqlite() !== undefined;
  } catch {
    return false;
  }
}

/**
 * Whether a file is a SQLite database, judged by its header.
 * @param filePath File to inspect.
 */
export function isSqliteFile(filePath: string): boolean {
  const fd = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(SQLITE_MAGIC.length);
    return fs.readSync(fd, header, 0, header.length, 0) === header.length && header.equals(SQLITE_MAGIC);
  } finally {
    fs.closeSync(fd);
  }
}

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
      const insertContent = db.prepare('INSERT INTO contents (cid, data) VALUES (?, ?)');
      const insertPrimitive = db.prepare(
        'INSERT INTO primitives (ord, id, kind, source_id, bundle_id, bundle_version, bundle, cid) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      );
      const insertVector = db.prepare('INSERT INTO vectors (cid, stream, data) VALUES (?, ?, ?)');
      const contentIds = new Map<string, number>();
      for (const [ord, { id, bundle, embedding, embeddings, ...rest }] of primitives.entries()) {
        const vectors: [string, unknown][] = [
          ...Object.entries(embeddings ?? {}),
          ...(embedding === undefined ? [] : [[LEGACY_STREAM, embedding] as [string, unknown]])
        ];
        const content = JSON.stringify(binary
          ? rest
          : { ...rest, ...(embeddings ? { embeddings } : {}), ...(embedding === undefined ? {} : { embedding }) });
        const key = createHash('sha256').update(content).update(binary ? JSON.stringify(vectors) : '').digest('base64');
        let cid = contentIds.get(key);
        if (cid === undefined) {
          cid = contentIds.size;
          contentIds.set(key, cid);
          insertContent.run(cid, content);
          if (binary) {
            for (const [stream, value] of vectors) {
              insertVector.run(cid, stream, Buffer.from(value as string, 'base64'));
            }
          }
        }
        insertPrimitive.run(
          ord, id, rest.kind,
          bundle.sourceId ?? null, bundle.bundleId ?? null, bundle.bundleVersion ?? null,
          JSON.stringify(bundle), cid
        );
      }
      writeSearchView(db, primitives, header.vectorEncoding as PersistedVectorEncoding | undefined, idx.stats());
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
    delete header.search;
    const vectors = new Map<number, [string, string][]>();
    for (const row of db.prepare('SELECT cid, stream, data FROM vectors ORDER BY rowid').iterate() as Iterable<{ cid: number; stream: string; data: Uint8Array }>) {
      const value = Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength).toString('base64');
      const streams = vectors.get(row.cid) ?? [];
      streams.push([row.stream, value]);
      vectors.set(row.cid, streams);
    }
    const rows = db.prepare(
      'SELECT p.id, p.bundle, p.cid, c.data FROM primitives p JOIN contents c USING (cid) ORDER BY p.ord'
    ).all() as { id: string; bundle: string; cid: number; data: string }[];
    const primitives = rows.map((row) => {
      const primitive = toPrimitive(row) as PersistedPrimitive;
      for (const [stream, value] of vectors.get(row.cid) ?? []) {
        if (stream === LEGACY_STREAM) {
          primitive.embedding = value;
        } else {
          primitive.embeddings = { ...primitive.embeddings, [stream]: value };
        }
      }
      return primitive;
    });
    return PrimitiveIndex.fromJSON({ ...header, primitives });
  } finally {
    db.close();
  }
}

/**
 * Reassemble a primitive from its `primitives` row joined with its content.
 * @param row Row with the primitive id, bundle JSON and content JSON.
 * @param row.id Primitive id.
 * @param row.bundle Bundle reference as JSON.
 * @param row.data Content as JSON.
 */
export function toPrimitive(row: { id: string; bundle: string; data: string }): Primitive {
  return { id: row.id, bundle: JSON.parse(row.bundle) as Primitive['bundle'], ...JSON.parse(row.data) as Omit<Primitive, 'id' | 'bundle'> };
}

/**
 * Ordinals of the latest version of every bundle, in the order that breaks
 * ranking ties: rating, bundle id, path, then index order.
 * @param primitives Persisted primitives in index order.
 */
function searchDocuments(primitives: PersistedPrimitive[]): number[] {
  const latest = new Map<string, string>();
  for (const { bundle } of primitives) {
    const key = `${bundle.sourceId}\u0000${bundle.bundleId}`;
    const current = latest.get(key);
    if (current === undefined || (compareSemverIfValid(bundle.bundleVersion, current) ?? 0) >= 0) {
      latest.set(key, bundle.bundleVersion);
    }
  }
  const docs = [...primitives.keys()].filter((ord) => {
    const { bundle } = primitives[ord];
    return latest.get(`${bundle.sourceId}\u0000${bundle.bundleId}`) === bundle.bundleVersion;
  });
  return docs.toSorted((a, b) => {
    const pa = primitives[a];
    const pb = primitives[b];
    return (pb.rating ?? 0) - (pa.rating ?? 0)
      || pa.bundle.bundleId.localeCompare(pb.bundle.bundleId)
      || pa.path.localeCompare(pb.path)
      || a - b;
  });
}

/**
 * Embedding streams of a primitive as {@link PrimitiveIndex.fromJSON} restores them.
 * @param p Persisted primitive.
 */
function recordStreams(p: PersistedPrimitive): Record<string, PersistedVector> {
  const streams = { ...p.embeddings };
  if (p.embedding !== undefined && streams.combined === undefined) {
    streams.combined = p.embedding;
  }
  return streams;
}

/**
 * Persisted vector as i8 bytes: a float32 scale followed by int8 components.
 * Vectors stored in another encoding are quantized.
 * @param value Persisted vector.
 * @param encoding Persisted vector encoding, if any.
 */
function toI8(value: PersistedVector, encoding: PersistedVectorEncoding | undefined): Buffer {
  if (encoding === 'i8-base64') {
    return Buffer.from(value as string, 'base64');
  }
  const vector = encoding ? decodeVector(value as string, encoding) : new Float32Array(value as number[]);
  return Buffer.from(encodeVector(vector, 'i8-base64'), 'base64');
}

const bytes = (array: ArrayBufferView): Uint8Array => new Uint8Array(array.buffer, array.byteOffset, array.byteLength);

function writeSearchView(
  db: import('node:sqlite').DatabaseSync,
  primitives: PersistedPrimitive[],
  encoding: PersistedVectorEncoding | undefined,
  stats: SqliteSearchMeta['stats']
): void {
  const docs = searchDocuments(primitives);
  const n = docs.length;
  const streams = n === 0 ? [] : Object.keys(recordStreams(primitives[docs[0]]));
  const kinds = new Map<string, number>();
  const tags = new Map<string, number>();
  const bundles = new Map<string, number>();
  const intern = (map: Map<string, number>, key: string): number => map.get(key) ?? map.set(key, map.size).size - 1;
  const docKind = new Uint32Array(n);
  const docBundle = new Uint32Array(n);
  const tagOffsets = new Uint32Array(n + 1);
  const docTags: number[] = [];
  const lens = new Uint32Array(SEARCHABLE_FIELDS.length * n);
  const fieldTotals = SEARCHABLE_FIELDS.map(() => 0);
  const postings = SEARCHABLE_FIELDS.map(() => new Map<string, number[]>());
  let dim = 0;
  const vectors = new Map<string, { matrix: Int8Array; scales: Float32Array }>();
  const bundleList: Primitive['bundle'][] = [];

  for (const [doc, ord] of docs.entries()) {
    const p = primitives[ord];
    docKind[doc] = intern(kinds, p.kind);
    const bundleKey = [p.bundle.sourceId, p.bundle.bundleId, p.bundle.bundleVersion].join('\u0000');
    if (!bundles.has(bundleKey)) {
      bundleList.push(p.bundle);
    }
    docBundle[doc] = intern(bundles, bundleKey);
    for (const tag of p.tags) {
      docTags.push(intern(tags, tag));
    }
    tagOffsets[doc + 1] = docTags.length;
    const fields = tokenizeFields(p);
    for (const [f, field] of SEARCHABLE_FIELDS.entries()) {
      const tokens = fields[field];
      lens[f * n + doc] = tokens.length;
      fieldTotals[f] += tokens.length;
      const tf = new Map<string, number>();
      for (const token of tokens) {
        tf.set(token, (tf.get(token) ?? 0) + 1);
      }
      for (const [term, count] of tf) {
        const list = postings[f].get(term);
        if (list) {
          list.push(doc, count);
        } else {
          postings[f].set(term, [doc, count]);
        }
      }
    }
    const record = recordStreams(p);
    if (Object.keys(record).join('\u0000') !== streams.join('\u0000')) {
      throw new Error(`Primitive ${p.id} does not have the embedding streams ${streams.join(', ') || '(none)'}`);
    }
    for (const stream of streams) {
      const i8 = toI8(record[stream], encoding);
      if (doc === 0) {
        dim = i8.length - 4;
        vectors.set(stream, { matrix: new Int8Array(n * dim), scales: new Float32Array(n) });
      }
      if (i8.length - 4 !== dim) {
        throw new Error(`Primitive ${p.id} has a ${String(i8.length - 4)}-dimension ${stream} vector, expected ${String(dim)}`);
      }
      const { matrix, scales } = vectors.get(stream)!;
      scales[doc] = i8.readFloatLE(0);
      matrix.set(new Int8Array(i8.buffer, i8.byteOffset + 4, dim), doc * dim);
    }
  }

  const insertPosting = db.prepare('INSERT INTO postings (field, term, data) VALUES (?, ?, ?)');
  for (const [f, field] of SEARCHABLE_FIELDS.entries()) {
    for (const [term, list] of postings[f]) {
      insertPosting.run(field, term, bytes(Uint32Array.from(list)));
    }
  }
  const insertBlob = db.prepare('INSERT INTO blobs (name, data) VALUES (?, ?)');
  insertBlob.run('doc.ord', bytes(Uint32Array.from(docs)));
  insertBlob.run('doc.kind', bytes(docKind));
  insertBlob.run('doc.bundle', bytes(docBundle));
  insertBlob.run('doc.tagOffsets', bytes(tagOffsets));
  insertBlob.run('doc.tags', bytes(Uint32Array.from(docTags)));
  insertBlob.run('doc.lens', bytes(lens));
  for (const [stream, { matrix, scales }] of vectors) {
    insertBlob.run(`vec.${stream}`, bytes(matrix));
    insertBlob.run(`scale.${stream}`, bytes(scales));
  }
  const search: SqliteSearchMeta = {
    docCount: n, fieldTotals, kinds: [...kinds.keys()], tags: [...tags.keys()], bundles: bundleList, streams, dim, stats
  };
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('search', JSON.stringify(search));
}
