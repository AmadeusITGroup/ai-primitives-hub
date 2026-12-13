/**
 * Read-only search over a SQLite primitive index, queried in place.
 *
 * Opening reads only the dictionaries and per-document columns; postings are
 * read per query term, vectors on the first semantic query, and primitives
 * for the returned page. Ranking reproduces {@link PrimitiveIndex.search}
 * over the latest version of every bundle; {@link SqliteSearchIndex.get}
 * still resolves every stored version.
 * @module search/sqlite-search-index
 */

import {
  isBundleRefInstalled,
  normalizeInstalledBundleKeys,
} from '@ai-primitives-hub/core';
import {
  type SqliteSearchMeta,
  toPrimitive,
} from '../stores/sqlite-index-store';
import {
  tokenize,
} from './tokenizer';
import {
  BM25,
  FIELD_WEIGHTS,
  HYBRID_ALPHA,
  SEARCHABLE_FIELDS,
} from './tuning';
import type {
  IndexStats,
  MatchExplanation,
  Primitive,
  SearchHit,
  SearchQuery,
  SearchResult,
} from './types';

type Database = import('node:sqlite').DatabaseSync;
type Header = {
  hubId?: string;
  sourceRevision?: string | null;
  sourceRevisions?: Record<string, string>;
  searchProfileId?: string | null;
  embeddingsMeta?: { provider: string; dim: number; strategy?: string; embeddingStrategy?: string; model?: string } | null;
  search?: SqliteSearchMeta;
};

type PrimitiveRow = { id: string; bundle: string; data: string };

const POSTINGS_CACHE_SIZE = 4096;
const PRIMITIVE_ROW = 'SELECT p.id, p.bundle, c.data FROM primitives p JOIN contents c USING (cid)';

const sqlite = (): typeof import('node:sqlite') => process.getBuiltinModule('node:sqlite');

// Copies so that typed views are aligned regardless of the BLOB's offset.
const uint32 = (data: Uint8Array): Uint32Array => new Uint32Array(data.slice().buffer);

/**
 * Searchable view of a SQLite primitive index; see the module documentation.
 */
export class SqliteSearchIndex {
  private readonly postingsCache = new Map<string, Uint32Array>();
  private vectors?: Map<string, { matrix: Int8Array; scales: Float32Array; norms: Float64Array }>;
  private readonly lowerTags: string[];

  private constructor(
    private readonly db: Database,
    private readonly header: Header,
    private readonly meta: SqliteSearchMeta,
    private readonly columns: Record<'ord' | 'kind' | 'bundle' | 'tagOffsets' | 'tags' | 'lens', Uint32Array>
  ) {
    this.lowerTags = meta.tags.map((tag) => tag.toLowerCase());
  }

  private filter(query: SearchQuery): Uint8Array {
    const { kinds, bundles, tags, lowerTags } = { ...this.meta, lowerTags: this.lowerTags };
    const allowed = <T>(list: T[], values: string[] | undefined, key: (item: T, i: number) => string): Uint8Array | undefined => {
      if (!values || values.length === 0) {
        return undefined;
      }
      const set = new Set(values);
      return Uint8Array.from(list, (item, i) => (set.has(key(item, i)) ? 1 : 0));
    };
    const kindOk = allowed(kinds, query.kinds, (name) => name);
    const sourceOk = allowed(bundles, query.sources, (ref) => ref.sourceId);
    const bundleOk = allowed(bundles, query.bundles, (ref) => ref.bundleId);
    const tagOk = allowed(tags, query.tags?.map((tag) => tag.toLowerCase()), (_tag, i) => lowerTags[i]);
    let installedOk: Uint8Array | undefined;
    if (query.installedOnly) {
      const keys = query.installedBundleKeys && normalizeInstalledBundleKeys(query.installedBundleKeys);
      installedOk = Uint8Array.from(bundles, (ref) => (
        keys ? isBundleRefInstalled(ref, keys) : ref.installed
      )
        ? 1
        : 0);
    }

    const { kind, bundle, tagOffsets, tags: docTags } = this.columns;
    const candidates = new Uint8Array(this.meta.docCount);
    for (let doc = 0; doc < candidates.length; doc++) {
      if ((kindOk && !kindOk[kind[doc]])
        || (sourceOk && !sourceOk[bundle[doc]])
        || (bundleOk && !bundleOk[bundle[doc]])
        || (installedOk && !installedOk[bundle[doc]])) {
        continue;
      }
      if (tagOk && !docTags.subarray(tagOffsets[doc], tagOffsets[doc + 1]).some((tag) => tagOk[tag])) {
        continue;
      }
      candidates[doc] = 1;
    }
    return candidates;
  }

  private postings(field: string, term: string): Uint32Array {
    const key = `${field}\u0000${term}`;
    let list = this.postingsCache.get(key);
    if (list) {
      this.postingsCache.delete(key);
    } else {
      const row = this.db.prepare('SELECT data FROM postings WHERE field = ? AND term = ?').get(field, term) as { data: Uint8Array } | undefined;
      list = row ? uint32(row.data) : new Uint32Array(0);
      if (this.postingsCache.size >= POSTINGS_CACHE_SIZE) {
        this.postingsCache.delete(this.postingsCache.keys().next().value!);
      }
    }
    this.postingsCache.set(key, list);
    return list;
  }

  /**
   * Raw BM25 scores of the candidates of `query` under shared corpus statistics.
   * @param query Search query.
   * @param terms Distinct query terms.
   * @param idfs IDF per searchable field and term.
   * @param avgLens Average length per searchable field.
   * @param seedAll Whether unmatched candidates are ranked too.
   */
  private score(query: SearchQuery, terms: string[], idfs: number[][], avgLens: number[], seedAll: boolean): {
    candidates: Uint8Array; ranked: Uint32Array; raw: Float64Array; maxScore: number; explanations?: Map<number, MatchExplanation[]>;
  } {
    const n = this.meta.docCount;
    const candidates = this.filter(query);
    const raw = new Float64Array(n);
    const matched = new Uint8Array(n);
    const explanations = query.explain ? new Map<number, MatchExplanation[]>() : undefined;
    for (const [f, field] of SEARCHABLE_FIELDS.entries()) {
      for (const [t, term] of terms.entries()) {
        const idf = idfs[f][t];
        const list = idf === 0 ? new Uint32Array(0) : this.postings(field, term);
        for (let i = 0; i < list.length; i += 2) {
          const doc = list[i];
          if (!candidates[doc]) {
            continue;
          }
          const tf = list[i + 1];
          const norm = 1 - BM25.b + BM25.b * (this.columns.lens[f * n + doc] / avgLens[f]);
          const contribution = FIELD_WEIGHTS[field] * idf * ((tf * (BM25.k1 + 1)) / (tf + BM25.k1 * norm));
          raw[doc] += contribution;
          matched[doc] = 1;
          if (explanations) {
            explanations.set(doc, [...explanations.get(doc) ?? [], { field, term, weight: FIELD_WEIGHTS[field], contribution }]);
          }
        }
      }
    }
    let maxScore = 0;
    const ranked: number[] = [];
    for (const [doc, candidate] of candidates.entries()) {
      if (candidate && (seedAll || matched[doc])) {
        ranked.push(doc);
        maxScore = Math.max(maxScore, raw[doc]);
      }
    }
    return { candidates, ranked: Uint32Array.from(ranked), raw, maxScore, explanations };
  }

  private primitiveAt(doc: number): Primitive {
    return parsePrimitive(this.db.prepare(`${PRIMITIVE_ROW} WHERE p.ord = ?`).get(this.columns.ord[doc]) as PrimitiveRow);
  }

  /**
   * Final scores of `docs`, mirroring `PrimitiveIndex.computeScore`.
   * @param docs Ranked document numbers.
   * @param raw Raw BM25 score per document number.
   * @param maxScore Highest raw BM25 score among `docs`.
   * @param query Search query.
   */
  private finalScores(docs: Uint32Array, raw: Float64Array, maxScore: number, query: SearchQuery): Float64Array {
    const ranking = query.ranking ?? 'bm25';
    const { streams } = this.meta;
    let bm25Weight = HYBRID_ALPHA;
    let semantic: { stream: string; weight: number; vector: Float32Array }[] = [];
    if (ranking === 'multi' && query.queryEmbeddings && streams.length > 0) {
      const vectors = query.queryEmbeddings;
      const matching = streams.filter((stream) => vectors[stream]);
      const weights = query.embeddingWeights ?? {};
      bm25Weight = matching.length === 0 ? 1 : weights.bm25 ?? HYBRID_ALPHA;
      const total = matching.reduce((sum, stream) => sum + (weights[stream] ?? 0), 0);
      const defaultWeight = total > 0 ? 0 : (1 - bm25Weight) / matching.length;
      semantic = matching.map((stream) => ({ stream, weight: weights[stream] ?? defaultWeight, vector: vectors[stream] }));
    } else if (ranking === 'hybrid' && query.queryEmbedding && streams.includes('combined')) {
      semantic = [{ stream: 'combined', weight: 1 - HYBRID_ALPHA, vector: query.queryEmbedding }];
    }
    const final = Float64Array.from(docs, (doc) => bm25Weight * (maxScore > 0 ? raw[doc] / maxScore : 0));
    for (const { stream, weight, vector } of semantic) {
      this.addCosines(docs, final, stream, weight, vector);
    }
    return final;
  }

  /**
   * Add `weight * max(0, cosine)` to each score, with the same float32 inputs
   * and float64 accumulation as `PrimitiveIndex`.
   * @param docs Ranked document numbers.
   * @param scores Scores parallel to `docs`.
   * @param stream Embedding stream.
   * @param weight Stream weight.
   * @param query Query vector.
   */
  private addCosines(docs: Uint32Array, scores: Float64Array, stream: string, weight: number, query: Float32Array): void {
    const { dim } = this.meta;
    if (query.length !== dim || dim === 0) {
      return;
    }
    const { matrix, scales, norms } = this.loadVectors().get(stream)!;
    let nb = 0;
    for (const value of query) {
      nb += value * value;
    }
    const queryNorm = Math.sqrt(nb);
    for (const [i, doc] of docs.entries()) {
      const scale = scales[doc];
      let dot = 0;
      for (let j = 0, base = doc * dim; j < dim; j++) {
        dot += Math.fround(matrix[base + j] * scale) * query[j];
      }
      const denom = Math.sqrt(norms[doc]) * queryNorm;
      scores[i] += weight * Math.max(0, denom === 0 ? 0 : dot / denom);
    }
  }

  private loadVectors(): NonNullable<SqliteSearchIndex['vectors']> {
    if (!this.vectors) {
      const { docCount, dim, streams } = this.meta;
      const blob = this.db.prepare('SELECT data FROM blobs WHERE name = ?');
      this.vectors = new Map(streams.map((stream) => {
        const raw = (blob.get(`vec.${stream}`) as { data: Uint8Array }).data;
        const matrix = new Int8Array(raw.buffer, raw.byteOffset, raw.byteLength);
        const scales = new Float32Array((blob.get(`scale.${stream}`) as { data: Uint8Array }).data.slice().buffer);
        const norms = new Float64Array(docCount);
        for (let doc = 0; doc < docCount; doc++) {
          let sum = 0;
          for (let i = doc * dim; i < (doc + 1) * dim; i++) {
            const value = Math.fround(matrix[i] * scales[doc]);
            sum += value * value;
          }
          norms[doc] = sum;
        }
        return [stream, { matrix, scales, norms }];
      }));
    }
    return this.vectors;
  }

  private facetCounts(candidates: Uint8Array): SearchResult['facets'] {
    const { kinds, bundles, tags } = this.meta;
    const kindCounts = new Uint32Array(kinds.length);
    const bundleCounts = new Uint32Array(bundles.length);
    const tagCounts = new Uint32Array(tags.length);
    const { kind, bundle, tagOffsets, tags: docTags } = this.columns;
    for (const [doc, candidate] of candidates.entries()) {
      if (candidate) {
        kindCounts[kind[doc]]++;
        bundleCounts[bundle[doc]]++;
        for (let t = tagOffsets[doc]; t < tagOffsets[doc + 1]; t++) {
          tagCounts[docTags[t]]++;
        }
      }
    }
    const sources: Record<string, number> = {};
    for (const [i, count] of bundleCounts.entries()) {
      if (count > 0) {
        sources[bundles[i].sourceId] = (sources[bundles[i].sourceId] ?? 0) + count;
      }
    }
    const named = (names: string[], counts: Uint32Array): Record<string, number> =>
      Object.fromEntries(names.flatMap((name, i) => (counts[i] > 0 ? [[name, counts[i]]] : [])));
    return { kinds: named(kinds, kindCounts), sources, tags: named(tags, tagCounts) };
  }

  /**
   * Open a SQLite index written by `saveIndexSqlite`.
   * @param filePath Path to the SQLite file.
   */
  public static open(filePath: string): SqliteSearchIndex {
    const db = new (sqlite().DatabaseSync)(filePath, { readOnly: true });
    try {
      const rows = db.prepare('SELECT key, value FROM meta').all() as { key: string; value: string }[];
      const header = Object.fromEntries(rows.map((row) => [row.key, JSON.parse(row.value) as unknown])) as Header;
      if (!header.search) {
        throw new Error(`${filePath} has no search view`);
      }
      const blob = db.prepare('SELECT data FROM blobs WHERE name = ?');
      const column = (name: string): Uint32Array => uint32((blob.get(`doc.${name}`) as { data: Uint8Array }).data);
      return new SqliteSearchIndex(db, header, header.search, {
        ord: column('ord'), kind: column('kind'), bundle: column('bundle'),
        tagOffsets: column('tagOffsets'), tags: column('tags'), lens: column('lens')
      });
    } catch (error) {
      db.close();
      throw error;
    }
  }

  /** Close the underlying database. */
  public close(): void {
    this.db.close();
  }

  /**
   * Get a primitive of any stored version.
   * @param primitiveId Primitive ID.
   */
  public get(primitiveId: string): Primitive | undefined {
    const row = this.db.prepare(`${PRIMITIVE_ROW} WHERE p.id = ?`).get(primitiveId) as PrimitiveRow | undefined;
    return row && parsePrimitive(row);
  }

  /**
   * Whether every search document has each stream at this dimension.
   * @param streams Required embedding streams.
   * @param dimension Required vector dimension.
   */
  public hasCompleteEmbeddings(streams: readonly string[], dimension: number): boolean {
    return this.meta.docCount === 0
      || (this.meta.dim === dimension && streams.every((stream) => this.meta.streams.includes(stream)));
  }

  /** Statistics of the whole index, every version included. */
  public stats(): IndexStats {
    return { ...this.meta.stats };
  }

  /** Per-source revision map, when available. */
  public getSourceRevisions(): Readonly<Record<string, string>> | undefined {
    return this.header.sourceRevisions ? { ...this.header.sourceRevisions } : undefined;
  }

  /** Search metadata, as {@link PrimitiveIndex.getSearchMetadata}. */
  public getSearchMetadata(): {
    hubId?: string;
    sourceRevision?: string;
    searchProfileId?: string;
    embeddingsMeta?: NonNullable<Header['embeddingsMeta']>;
  } {
    const { hubId, sourceRevision, searchProfileId, embeddingsMeta } = this.header;
    return {
      hubId,
      sourceRevision: sourceRevision ?? undefined,
      searchProfileId: searchProfileId ?? undefined,
      embeddingsMeta: embeddingsMeta ? { ...embeddingsMeta } : undefined
    };
  }

  /**
   * Search the latest version of every bundle.
   * @param query Search query.
   */
  public search(query: SearchQuery): SearchResult {
    return SqliteSearchIndex.searchAll([this], query);
  }

  /**
   * Search several indexes as one: BM25 statistics, score normalization,
   * thresholds, paging and facets span all of them. Ties keep index order.
   * @param indexes Indexes built with the same search profile, e.g. a published base and a local overlay.
   * @param query Search query.
   */
  public static searchAll(indexes: readonly SqliteSearchIndex[], query: SearchQuery): SearchResult {
    const t0 = Date.now();
    const n = indexes.reduce((sum, index) => sum + index.meta.docCount, 0);
    const avgLens = SEARCHABLE_FIELDS.map((_field, f) =>
      (n > 0 ? indexes.reduce((sum, index) => sum + index.meta.fieldTotals[f], 0) / n : 0) || 1);
    const terms = [...new Set(query.q ? tokenize(query.q) : [])];
    const idfs = SEARCHABLE_FIELDS.map((field) => terms.map((term) => {
      const df = indexes.reduce((sum, index) => sum + index.postings(field, term).length / 2, 0);
      return Math.max(Math.log(1 + (n - df + 0.5) / (df + 0.5)), 0);
    }));
    const seedAll = terms.length === 0 || hasEmbeddingQuery(query);
    const scored = indexes.map((index) => index.score(query, terms, idfs, avgLens, seedAll));
    const maxScore = scored.reduce((max, { maxScore: m }) => Math.max(max, m), 0);

    const offsets: number[] = [];
    const docs: number[] = [];
    const final: number[] = [];
    for (const [i, { ranked, raw }] of scored.entries()) {
      offsets.push(i === 0 ? 0 : offsets[i - 1] + indexes[i - 1].meta.docCount);
      docs.push(...ranked.map((doc) => offsets[i] + doc));
      final.push(...indexes[i].finalScores(ranked, raw, maxScore, query));
    }
    let threshold = -Infinity;
    if ((query.minScore !== undefined || query.minRelativeScore !== undefined) && docs.length > 0
      && (query.q?.trim() || hasEmbeddingQuery(query))) {
      const top = final.reduce((max, score) => Math.max(max, score), -Infinity);
      threshold = Math.max(query.minScore ?? 0, top * (query.minRelativeScore ?? 0));
    }
    const offset = query.offset ?? 0;
    const page = topHits(Uint32Array.from(docs), Float64Array.from(final), threshold, offset + (query.limit ?? 20));
    const installedKeys = query.installedBundleKeys && normalizeInstalledBundleKeys(query.installedBundleKeys);
    const hits = page.hits.slice(offset).map(({ doc, score }): SearchHit => {
      const i = offsets.findLastIndex((start) => start <= doc);
      const local = doc - offsets[i];
      const p = indexes[i].primitiveAt(local);
      return {
        primitive: installedKeys
          ? { ...p, bundle: { ...p.bundle, installed: isBundleRefInstalled(p.bundle, installedKeys) } }
          : p,
        score,
        matches: scored[i].explanations?.get(local)
      };
    });
    const facets: SearchResult['facets'] = { kinds: {}, sources: {}, tags: {} };
    for (const [i, index] of indexes.entries()) {
      for (const [facet, counts] of Object.entries(index.facetCounts(scored[i].candidates))) {
        const merged = facets[facet as keyof SearchResult['facets']];
        for (const [name, count] of Object.entries(counts)) {
          merged[name] = (merged[name] ?? 0) + count;
        }
      }
    }
    return { total: page.total, hits, facets, tookMs: Date.now() - t0 };
  }
}

/**
 * Whether the query carries embeddings for semantic ranking, as in `PrimitiveIndex`.
 * @param query Search query.
 */
function hasEmbeddingQuery(query: SearchQuery): boolean {
  if (query.ranking === 'hybrid') {
    return !!query.queryEmbedding;
  }
  return query.ranking === 'multi' && !!query.queryEmbeddings && Object.keys(query.queryEmbeddings).length > 0;
}

/**
 * The first `count` hits at or above `threshold`, by score then document
 * number, and how many hits reach the threshold.
 * @param docs Document numbers.
 * @param scores Scores parallel to `docs`.
 * @param threshold Minimum score.
 * @param count Number of hits wanted.
 */
function topHits(docs: Uint32Array, scores: Float64Array, threshold: number, count: number): {
  total: number; hits: { doc: number; score: number }[];
} {
  const before = (a: { doc: number; score: number }, b: { doc: number; score: number }): number => b.score - a.score || a.doc - b.doc;
  const hits: { doc: number; score: number }[] = [];
  let total = 0;
  for (const [i, doc] of docs.entries()) {
    const score = scores[i];
    if (score < threshold) {
      continue;
    }
    total++;
    const hit = { doc, score };
    if (hits.length === count && (count === 0 || before(hit, hits[count - 1]) >= 0)) {
      continue;
    }
    // Binary insertion keeps `hits` sorted; scanning in document order keeps ties stable.
    let lo = 0;
    let hi = hits.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (before(hits[mid], hit) <= 0) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    hits.splice(lo, 0, hit);
    if (hits.length > count) {
      hits.pop();
    }
  }
  return { total, hits };
}

function parsePrimitive(row: PrimitiveRow): Primitive {
  const { embedding: _embedding, embeddings: _embeddings, ...primitive } = toPrimitive(row) as Primitive & Record<string, unknown>;
  return primitive;
}

/**
 * Open a SQLite primitive index for in-place search.
 * @param filePath Path to the SQLite file.
 */
export function openSqliteIndex(filePath: string): SqliteSearchIndex {
  return SqliteSearchIndex.open(filePath);
}
