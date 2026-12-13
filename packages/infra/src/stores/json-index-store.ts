/**
 * JSON persistence for the primitive index.
 *
 * Ported unchanged from the reference branch's
 * `infra/src/stores/json-index-store.ts`.
 * @module stores/json-index-store
 */

import {
  randomUUID,
} from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  PrimitiveIndex,
} from '../search/primitive-index';
import {
  openSqliteIndex,
  SqliteSearchIndex,
} from '../search/sqlite-search-index';
import type {
  SearchQuery,
  SearchResult,
} from '../search/types';
import {
  isSqliteFile,
  loadIndexSqlite,
  saveIndexSqlite,
} from './sqlite-index-store';

/**
 * Serialise the index to disk, creating parent dirs as needed: as SQLite when
 * the path ends with `.sqlite`, otherwise as pretty JSON.
 * @param idx - Index to serialise.
 * @param filePath - Destination file path.
 */
export function saveIndex(idx: PrimitiveIndex, filePath: string): void {
  if (filePath.endsWith('.sqlite')) {
    // An open handle would block replacing the file on Windows.
    clearIndexCache(filePath);
    saveIndexSqlite(idx, filePath);
    return;
  }
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const temporaryPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`
  );
  try {
    fs.writeFileSync(temporaryPath, JSON.stringify(idx.toJSON(), null, 2), 'utf8');
    fs.renameSync(temporaryPath, filePath);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
}

/**
 * Parsed-index cache keyed by absolute path. A persisted index can be tens of
 * megabytes (dense embeddings), and `fromJSON` rebuilds every `Float32Array`,
 * so re-reading it on each search made interactive search (one search per
 * keystroke) noticeably laggy. The cache is invalidated by file identity
 * (mtime + size): {@link saveIndex} writes to a temp file and renames it into
 * place, so any rebuild changes the mtime and evicts the stale entry. A CLI
 * one-shot process simply misses once, with no behavioural change.
 */
export const INDEX_CACHE_MAX_ENTRIES = 8;
type CachedIndex = PrimitiveIndex | SqliteSearchIndex;
const indexCache = new Map<string, { mtimeMs: number; size: number; index: CachedIndex }>();
const searchCacheKey = (filePath: string): string => `search:${filePath}`;

const evict = (key: string): void => {
  const index = indexCache.get(key)?.index;
  indexCache.delete(key);
  if (index && !(index instanceof PrimitiveIndex)) {
    index.close();
  }
};

/**
 * Cache an index under a file's identity, reusing the entry while the file is unchanged.
 * @param key Cache key.
 * @param filePath File the index is read from.
 * @param read Reads the index when the entry is missing or stale.
 */
function cached<T extends CachedIndex>(key: string, filePath: string, read: () => T): T {
  const stat = fs.statSync(filePath);
  const entry = indexCache.get(key);
  if (entry && entry.mtimeMs === stat.mtimeMs && entry.size === stat.size) {
    // Refresh the entry's position so frequently used indexes stay cached.
    indexCache.delete(key);
    indexCache.set(key, entry);
    return entry.index as T;
  }
  evict(key);
  const index = read();
  indexCache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, index });
  while (indexCache.size > INDEX_CACHE_MAX_ENTRIES) {
    const oldest = indexCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    evict(oldest);
  }
  return index;
}

/**
 * Clear the in-memory parsed-index cache. Primarily for tests and for callers
 * that must force a fresh read (e.g. after out-of-band file replacement).
 * @param filePath - Optional path to evict; clears the whole cache when omitted.
 */
export function clearIndexCache(filePath?: string): void {
  for (const key of filePath === undefined ? [...indexCache.keys()] : [filePath, searchCacheKey(filePath)]) {
    evict(key);
  }
}

/**
 * Load an index file (JSON, or SQLite judged by content) from disk; throws on
 * missing file or bad schema.
 *
 * Repeated loads of an unchanged file return a cached, parsed index without
 * re-reading or re-parsing. {@link PrimitiveIndex.search} is read-only, so the
 * shared instance is safe to reuse across searches.
 * @param filePath - Path to a previously-saved index file.
 * @returns Loaded PrimitiveIndex.
 */
export function loadIndex(filePath: string): PrimitiveIndex {
  return cached(filePath, filePath, () => (isSqliteFile(filePath)
    ? loadIndexSqlite(filePath)
    : PrimitiveIndex.fromJSON(JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown)));
}

/**
 * Open an index file for searching. A SQLite file is queried in place without
 * loading it; a JSON file is loaded as by {@link loadIndex}. The returned
 * index is shared and closed when evicted, so do not keep it across calls.
 * @param filePath - Path to a previously-saved index file.
 * @returns Searchable index.
 */
export function openSearchIndex(filePath: string): PrimitiveIndex | SqliteSearchIndex {
  return isSqliteFile(filePath)
    ? cached(searchCacheKey(filePath), filePath, () => openSqliteIndex(filePath))
    : loadIndex(filePath);
}

const merged = new WeakMap<PrimitiveIndex, { parts: PrimitiveIndex[]; index: PrimitiveIndex }>();

/**
 * Search index files over disjoint sources, such as a published base and a
 * local overlay, as one index. SQLite files are queried in place; otherwise
 * the loaded indexes are merged, and the merge is reused while they are cached.
 * @param filePaths - Index files built with the same search profile.
 * @param query - Search query.
 * @returns Search result.
 */
export function searchIndexFiles(filePaths: readonly string[], query: SearchQuery): SearchResult {
  if (filePaths.every((filePath) => isSqliteFile(filePath))) {
    return SqliteSearchIndex.searchAll(filePaths.map((filePath) => openSearchIndex(filePath) as SqliteSearchIndex), query);
  }
  if (filePaths.length === 1) {
    return loadIndex(filePaths[0]).search(query);
  }
  const parts = filePaths.map((filePath) => loadIndex(filePath));
  let entry = merged.get(parts[0]);
  if (entry?.parts.length !== parts.length || entry.parts.some((part, i) => part !== parts[i])) {
    entry = { parts, index: PrimitiveIndex.merge(parts) };
    merged.set(parts[0], entry);
  }
  return entry.index.search(query);
}

/**
 * Load an index, returning null if the file is missing or unreadable.
 * @param filePath - Path to a previously-saved index file.
 * @returns Loaded PrimitiveIndex or null.
 */
export function tryLoadIndex(filePath: string): PrimitiveIndex | null {
  try {
    return loadIndex(filePath);
  } catch {
    return null;
  }
}
