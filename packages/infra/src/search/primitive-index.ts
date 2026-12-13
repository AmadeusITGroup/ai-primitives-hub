/**
 * PrimitiveIndex — public API that composes harvester + tokenizer + BM25
 * + facet maps + persistence + shortlists + profile export.
 *
 * Deterministic by default (BM25 + facets); hybrid ranking only activates
 * when a queryEmbedding is provided and records carry embeddings.
 *
 * Ported unchanged from the reference branch's
 * `infra/src/search/primitive-index.ts` — zero import-path changes were
 * needed since every dependency (`harvester.ts`, `bm25-engine.ts`,
 * `tokenizer.ts`, `tuning.ts`, `types.ts`) already lives at the matching
 * relative path in our tree.
 * @module search/primitive-index
 */

import * as crypto from 'node:crypto';
import {
  compareSemverIfValid,
  isBundleRefInstalled,
  normalizeInstalledBundleKeys,
} from '@ai-primitives-hub/core';
import {
  harvest,
} from '../harvest/harvester';
import {
  Bm25Engine,
  type FieldTokens,
} from './bm25-engine';
import {
  buildEmbeddingTexts,
} from './embedding-text';
import {
  tokenize,
} from './tokenizer';
import {
  HYBRID_ALPHA,
  type SearchableField,
} from './tuning';
import type {
  BuildOptions,
  BundleProvider,
  IndexStats,
  MatchExplanation,
  Primitive,
  RefreshOptions,
  RefreshReport,
  SearchHit,
  SearchQuery,
  SearchResult,
  Shortlist,
} from './types';
import {
  PRIMITIVE_KINDS,
} from './types';
import {
  decodeVector,
  encodeVector,
  isLossyVectorEncoding,
  type PersistedVectorEncoding,
  toPersistedVectorEncoding,
} from './vector-codec';

/** Embedding metadata persisted with an embedded index. */
interface IndexEmbeddingsMeta {
  provider: string;
  dim: number;
  strategy?: string;
  embeddingStrategy?: string;
  /** Exact embedding model identity; absent in indexes written before it was recorded. */
  model?: string;
}

const PERSISTED_VECTOR_ENCODINGS = new Set<string>(['f32-base64', 'i8-base64']);

/**
 * Internal record for indexed primitives.
 * Contains the primitive, tokenized fields, and optional embeddings.
 */
interface InternalRecord {
  primitive: Primitive;
  fields: FieldTokens;
  /** Legacy single-vector embedding, kept for backward compatibility. */
  embedding?: Float32Array;
  /** Named embedding streams (e.g. combined, metadata, body). */
  embeddings?: Record<string, Float32Array>;
}

/**
 * Tokenize all searchable fields of a primitive.
 * @param p Primitive to tokenize.
 * @returns Tokenized fields for BM25 indexing.
 */
export function tokenizeFields(p: Primitive): FieldTokens {
  return {
    title: tokenize(p.title),
    tags: tokenize(p.tags.join(' ')),
    description: tokenize(p.description),
    bodyPreview: tokenize(p.bodyPreview)
  };
}

function getPrimitiveSearchSignature(p: Primitive): string {
  return [p.id, p.contentHash, getContentSignature(p)].join('\u0000');
}

/**
 * Key of the fields that tokens and embeddings derive from, so that versions
 * with unchanged content share them.
 * @param p Primitive.
 * @returns Content signature.
 */
function getContentSignature(p: Primitive): string {
  return [
    p.title,
    p.description,
    p.tags.join('\u0000'),
    p.bodyPreview,
    p.bodySummary ?? ''
  ].join('\u0000');
}

/**
 * Compute cosine similarity between two vectors.
 * @param a First vector.
 * @param b Second vector.
 * @returns Cosine similarity score between 0 and 1.
 */
function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) {
    return 0;
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const [i, element] of a.entries()) {
    dot += element * b[i];
    na += element * element;
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Generate a random ID with a prefix.
 * @param prefix ID prefix.
 * @returns Random ID string.
 */
function randomId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * PrimitiveIndex — BM25-powered search index for agentic primitives.
 * Supports text search via BM25 and optional hybrid search with embeddings.
 */
/**
 * Predicate selecting the latest version of every bundle, the only one search
 * ranks; equal or unordered versions resolve to the last in index order.
 * @param bundles Bundles of the indexed primitives, in index order.
 */
export function latestBundleVersions(bundles: Iterable<Primitive['bundle']>): (bundle: Primitive['bundle']) => boolean {
  const key = (bundle: Primitive['bundle']): string => `${bundle.sourceId}\u0000${bundle.bundleId}`;
  const latest = new Map<string, string>();
  for (const bundle of bundles) {
    const current = latest.get(key(bundle));
    if (current === undefined || (compareSemverIfValid(bundle.bundleVersion, current) ?? 0) >= 0) {
      latest.set(key(bundle), bundle.bundleVersion);
    }
  }
  return (bundle) => latest.get(key(bundle)) === bundle.bundleVersion;
}

export class PrimitiveIndex {
  private records: InternalRecord[] = [];
  private byId = new Map<string, number>(); // primitiveId → records idx
  private searchable = new Set<number>(); // records of the latest bundle versions
  private bm25!: Bm25Engine;
  private facets!: {
    kind: Map<string, Set<number>>;
    source: Map<string, Set<number>>;
    bundle: Map<string, Set<number>>;
    tag: Map<string, Set<number>>;
    installed: Set<number>;
  };

  private readonly shortlists = new Map<string, Shortlist>();
  private meta: {
    schemaVersion: number;
    builtAt: string;
    hubId?: string;
    sourceRevision?: string;
    sourceRevisions?: Record<string, string>;
    searchProfileId?: string;
    embeddingsMeta?: IndexEmbeddingsMeta;
    vectorEncoding?: PersistedVectorEncoding;
  } = { schemaVersion: 1, builtAt: new Date().toISOString(), hubId: 'my-hub-id' };

  /**
   * Check whether embeddings from a previous index are compatible with the
   * requested embedding provider and strategy.
   * @param prev
   * @param opts
   */
  private canReuseEmbeddingsFrom(prev: PrimitiveIndex | undefined, opts: BuildOptions): boolean {
    if (!prev || !opts.embeddings || !prev.meta.embeddingsMeta) {
      return false;
    }
    const requestedProvider = opts.embeddings.name ?? 'custom';
    const requestedStrategy = opts.embeddingStrategy ?? 'single';
    const requestedProfile = opts.searchProfileId ?? inferSearchProfileId(opts);
    if (
      requestedProfile !== undefined
      && prev.meta.searchProfileId !== undefined
      && prev.meta.searchProfileId !== requestedProfile
    ) {
      return false;
    }
    const prevMeta = prev.meta.embeddingsMeta;
    const prevStrategy = prevMeta.embeddingStrategy ?? 'single';
    // Vectors from another (or an unrecorded) model are not comparable.
    if (opts.embeddings.model !== undefined && prevMeta.model !== opts.embeddings.model) {
      return false;
    }
    // Quantized vectors are only reused into an index persisted the same way.
    if (isLossyVectorEncoding(prev.meta.vectorEncoding)
      && prev.meta.vectorEncoding !== this.persistedVectorEncoding(opts)) {
      return false;
    }
    return prevMeta.provider === requestedProvider
      && prevMeta.dim === opts.embeddings.dim
      && prevStrategy === requestedStrategy;
  }

  /**
   * Persisted vector encoding requested by `opts`, else the current one.
   * @param opts Build options.
   */
  private persistedVectorEncoding(opts: BuildOptions): PersistedVectorEncoding | undefined {
    return opts.vectorEncoding === undefined
      ? this.meta.vectorEncoding
      : toPersistedVectorEncoding(opts.vectorEncoding);
  }

  /**
   * Compute changes between current index and new primitives.
   * @param nextById Map of new primitives by ID.
   * @returns Change summary with added, updated, removed, and unchanged counts.
   */
  private computeChanges(
    nextById: Map<string, Primitive>
  ): { added: string[]; updated: string[]; removed: string[]; unchanged: number } {
    const added: string[] = [];
    const updated: string[] = [];
    const removed: string[] = [];
    let unchanged = 0;

    for (const [id, prim] of nextById) {
      const oldIdx = this.byId.get(id);
      if (oldIdx === undefined) {
        added.push(id);
      } else if (getPrimitiveSearchSignature(this.records[oldIdx].primitive) === getPrimitiveSearchSignature(prim)) {
        unchanged++;
      } else {
        updated.push(id);
      }
    }
    for (const id of this.byId.keys()) {
      if (!nextById.has(id)) {
        removed.push(id);
      }
    }

    return { added, updated, removed, unchanged };
  }

  /**
   * Clean up shortlists by removing deleted primitives.
   * @param removedIds IDs of removed primitives.
   */
  private cleanupShortlists(removedIds: string[]): void {
    if (removedIds.length === 0) {
      return;
    }
    const removedSet = new Set(removedIds);
    for (const sl of this.shortlists.values()) {
      const before = sl.primitiveIds.length;
      sl.primitiveIds = sl.primitiveIds.filter((p) => !removedSet.has(p));
      if (sl.primitiveIds.length !== before) {
        sl.updatedAt = new Date().toISOString();
      }
    }
  }

  /**
   * Build a PrimitiveIndex from a BundleProvider.
   * @param provider Bundle provider to harvest primitives from.
   * @param opts Build options.
   * @returns Built PrimitiveIndex.
   */
  public static async buildFrom(
    provider: BundleProvider,
    opts: BuildOptions = {}
  ): Promise<PrimitiveIndex> {
    const idx = new PrimitiveIndex();
    let bundleCount = 0;
    const failedSourceIds = new Set<string>();
    const primitives = await harvest(provider, {
      maxFilesPerBundle: opts.maxFilesPerBundle,
      onBundle: (ref, produced): void => {
        bundleCount += 1;
        opts.onBundle?.(ref, produced);
        opts.onLog?.(`harvested bundle ${ref.bundleId} (${produced} primitive${produced === 1 ? '' : 's'})`);
      },
      onError: (ref, err): void => {
        const message = err instanceof Error ? err.message : String(err);
        if (ref?.sourceId && !message.startsWith('not a primitive candidate:')) {
          failedSourceIds.add(ref.sourceId);
        }
        opts.onHarvestError?.(ref, err);
        opts.onLog?.(`harvest error for bundle ${ref?.bundleId ?? 'unknown'}: ${message}`);
      }
    });
    if ('getSourceErrors' in provider && typeof (provider as { getSourceErrors?: unknown }).getSourceErrors === 'function') {
      for (const { sourceId } of (provider as { getSourceErrors: () => readonly { sourceId: string }[] }).getSourceErrors()) {
        failedSourceIds.add(sourceId);
      }
    }
    if (primitives.length > 0) {
      opts.onLog?.(`harvested ${primitives.length} primitive${primitives.length === 1 ? '' : 's'} from ${bundleCount} bundle${bundleCount === 1 ? '' : 's'}`);
    }
    const effectiveSourceRevisions = opts.sourceRevisions && failedSourceIds.size > 0
      ? Object.fromEntries(
        Object.entries(opts.sourceRevisions).filter(([sourceId]) => !failedSourceIds.has(sourceId))
      )
      : opts.sourceRevisions;
    await idx.reset(primitives, {
      ...opts,
      sourceRevisions: effectiveSourceRevisions
    });
    return idx;
  }

  /**
   * Build a new index from primitives synchronously.
   * Does not support embedding providers; use {@link buildFromPrimitives}
   * when embeddings are required.
   * @param primitives List of primitives to index.
   * @param opts Build options.
   * @returns Built PrimitiveIndex.
   */
  public static fromPrimitives(
    primitives: Primitive[],
    opts: BuildOptions = {}
  ): PrimitiveIndex {
    const idx = new PrimitiveIndex();
    // Use synchronous reset path when building from primitives directly
    idx.resetSync(primitives, opts);
    return idx;
  }

  /**
   * Build a new index from primitives, optionally embedding them.
   * @param primitives List of primitives to index.
   * @param opts Build options.
   * @returns Built PrimitiveIndex.
   */
  public static async buildFromPrimitives(
    primitives: Primitive[],
    opts: BuildOptions = {}
  ): Promise<PrimitiveIndex> {
    const idx = new PrimitiveIndex();
    await idx.reset(primitives, opts);
    return idx;
  }

  /**
   * Reset the index with new primitives.
   * @param primitives List of primitives to index.
   * @param opts Build options.
   */
  private async reset(primitives: Primitive[], opts: BuildOptions): Promise<void> {
    this.resetSync(primitives, opts);
    if (opts.embeddings) {
      const log = opts.onLog;
      const provider = opts.embeddings.name ?? 'custom';
      const strategy = opts.embeddingStrategy ?? 'single';
      const expectedStreams = strategy === 'dual' ? ['metadata', 'body'] : ['combined'];
      const recordsToEmbed = this.records.filter((r) =>
        !expectedStreams.every((stream) => r.embeddings?.[stream]?.length === opts.embeddings!.dim)
      );
      const reusedRecords = this.records.length - recordsToEmbed.length;

      if (recordsToEmbed.length > 0) {
        log?.(
          `computing ${strategy} embeddings with ${provider} (dim=${opts.embeddings.dim}) `
          + `for ${recordsToEmbed.length} primitive${recordsToEmbed.length === 1 ? '' : 's'} `
          + `(reusing ${reusedRecords}) — this may take a while...`
        );

        const textsByStream: Record<string, string[]> = {};
        const slotsByStream: Record<string, number[]> = {};
        const streamNames: string[] = [];
        for (const r of recordsToEmbed) {
          const texts = buildEmbeddingTexts(r.primitive, strategy);
          for (const [name, text] of Object.entries(texts)) {
            if (!textsByStream[name]) {
              textsByStream[name] = [];
              slotsByStream[name] = [];
              streamNames.push(name);
            }
            textsByStream[name].push(text);
          }
        }
        // Embed each distinct text once; bundle versions often repeat content.
        for (const name of streamNames) {
          const unique = new Map<string, number>();
          slotsByStream[name] = textsByStream[name].map((text) => unique.get(text) ?? unique.set(text, unique.size).size - 1);
          textsByStream[name] = [...unique.keys()];
        }

        const batchSize = 32;
        const vectorsByStream: Record<string, Float32Array[]> = {};
        const startMs = Date.now();
        for (const name of streamNames) {
          const texts = textsByStream[name];
          const vectors: Float32Array[] = [];
          for (let done = 0; done < texts.length; done += batchSize) {
            const batch = texts.slice(done, done + batchSize);
            const batchVectors = await opts.embeddings.embed(batch);
            vectors.push(...batchVectors);
          }
          vectorsByStream[name] = vectors;
        }

        recordsToEmbed.forEach((r, i) => {
          const embeddings: Record<string, Float32Array> = {};
          for (const name of streamNames) {
            embeddings[name] = vectorsByStream[name][slotsByStream[name][i]];
          }
          r.embeddings = embeddings;
          // Keep the legacy single-vector field populated for older callers.
          if (embeddings.combined) {
            r.embedding = embeddings.combined;
          } else if (streamNames.length === 1) {
            r.embedding = embeddings[streamNames[0]];
          }
        });

        log?.(
          `computed ${streamNames.reduce((n, name) => n + textsByStream[name].length, 0)} embeddings `
          + `(reused ${reusedRecords * expectedStreams.length}) (${strategy}) in ${Date.now() - startMs}ms`
        );
      } else {
        log?.(`reused all ${reusedRecords * expectedStreams.length} embeddings (${strategy}) in 0ms`);
      }

      this.meta.embeddingsMeta = {
        provider,
        dim: opts.embeddings.dim,
        strategy: 'summary',
        embeddingStrategy: strategy,
        ...(opts.embeddings.model === undefined ? {} : { model: opts.embeddings.model })
      };
    }
  }

  /**
   * Synchronous reset without embeddings support.
   * Used by fromPrimitives which doesn't need async embedding loading.
   * @param primitives List of primitives to index.
   * @param opts Build options.
   */
  private resetSync(primitives: Primitive[], opts: BuildOptions): void {
    const startedAt = Date.now();
    const log = opts.onLog;

    // Carry over unchanged sources from previousIndex when a selective source
    // harvest was performed (changedSourceIds + sourceRevisions).
    let combinedPrimitives = primitives;
    if (opts.previousIndex && opts.changedSourceIds && opts.sourceRevisions) {
      const activeSources = new Set(Object.keys(opts.sourceRevisions));
      const carriedPrimitives = opts.previousIndex.records
        .map((r) => r.primitive)
        .filter((p) => activeSources.has(p.bundle.sourceId) && !opts.changedSourceIds!.has(p.bundle.sourceId));
      combinedPrimitives = [...carriedPrimitives, ...primitives];
    }

    const count = combinedPrimitives.length;
    log?.(`indexing ${count} primitive${count === 1 ? '' : 's'}...`);

    // Deduplicate by primitiveId; when multiple versions of the same bundle are
    // passed, retain the newer semver version rather than letting an older
    // trailing version overwrite the latest primitive.
    const byId = new Map<string, Primitive>();
    for (const p of combinedPrimitives) {
      const existing = byId.get(p.id);
      if (!existing || shouldReplacePrimitive(existing, p)) {
        byId.set(p.id, p);
      }
    }

    const reusableByContent = new Map<string, InternalRecord>();
    const reuseEmbeddings = this.canReuseEmbeddingsFrom(opts.previousIndex, opts);
    if (opts.previousIndex) {
      for (const prevRecord of opts.previousIndex.records) {
        reusableByContent.set(getContentSignature(prevRecord.primitive), prevRecord);
      }
    }

    this.records = Array.from(byId.values()).map((primitive) => {
      const reusable = reusableByContent.get(getContentSignature(primitive));
      if (reusable) {
        return {
          primitive,
          fields: reusable.fields,
          ...(reuseEmbeddings && reusable.embedding ? { embedding: reusable.embedding } : {}),
          ...(reuseEmbeddings && reusable.embeddings ? { embeddings: reusable.embeddings } : {})
        };
      }
      return {
        primitive,
        fields: tokenizeFields(primitive)
      };
    });
    this.byId = new Map(this.records.map((r, i) => [r.primitive.id, i]));

    log?.('building BM25 index and facet maps...');
    this.rebuildBm25();
    this.rebuildFacets();
    this.meta = {
      ...this.meta,
      schemaVersion: 1,
      builtAt: new Date().toISOString(),
      hubId: opts.hubId ?? this.meta.hubId,
      sourceRevision: opts.sourceRevision ?? this.meta.sourceRevision,
      sourceRevisions: opts.sourceRevisions ? { ...opts.sourceRevisions } : this.meta.sourceRevisions,
      searchProfileId: opts.searchProfileId ?? (opts.embeddings ? inferSearchProfileId(opts) : 'bm25-v1'),
      embeddingsMeta: opts.embeddings ? this.meta.embeddingsMeta : undefined,
      vectorEncoding: this.persistedVectorEncoding(opts)
    };
    log?.(`built BM25 index and facet maps in ${Date.now() - startedAt}ms`);
  }

  /**
   * Rebuild the BM25 index from current records.
   */
  private rebuildBm25(): void {
    const isLatest = latestBundleVersions(this.records.map((r) => r.primitive.bundle));
    this.searchable = new Set(this.records.flatMap((r, i) => (isLatest(r.primitive.bundle) ? [i] : [])));
    this.bm25 = new Bm25Engine(
      this.records.map((r, i) => (this.searchable.has(i) ? { id: r.primitive.id, fields: r.fields } : undefined))
    );
  }

  /**
   * Rebuild facet maps from current records.
   */
  private rebuildFacets(): void {
    const kind = new Map<string, Set<number>>();
    const source = new Map<string, Set<number>>();
    const bundle = new Map<string, Set<number>>();
    const tag = new Map<string, Set<number>>();
    const installed = new Set<number>();
    for (let i = 0; i < this.records.length; i++) {
      const p = this.records[i].primitive;
      addTo(kind, p.kind, i);
      addTo(source, p.bundle.sourceId, i);
      addTo(bundle, p.bundle.bundleId, i);
      for (const t of p.tags) {
        addTo(tag, t.toLowerCase(), i);
      }
      if (p.bundle.installed) {
        installed.add(i);
      }
    }
    this.facets = { kind, source, bundle, tag, installed };
  }

  /**
   * Filter records based on query facets.
   * @param query Search query with facet filters.
   * @returns Set of record indices matching the filters.
   */
  private filter(query: SearchQuery): Set<number> {
    let candidates = this.searchable;
    candidates = intersectFacet(candidates, this.facets.kind, query.kinds);
    candidates = intersectFacet(candidates, this.facets.source, query.sources);
    candidates = intersectFacet(candidates, this.facets.bundle, query.bundles);
    candidates = intersectFacet(candidates, this.facets.tag, query.tags, true);
    if (query.installedOnly) {
      if (query.installedBundleKeys) {
        const installedKeys = normalizeInstalledBundleKeys(query.installedBundleKeys);
        const installed = new Set<number>();
        for (const [index, record] of this.records.entries()) {
          if (isBundleRefInstalled(record.primitive.bundle, installedKeys)) {
            installed.add(index);
          }
        }
        candidates = intersectSets(candidates, installed);
      } else {
        candidates = intersectSets(candidates, this.facets.installed);
      }
    }
    return candidates;
  }

  /**
   * Whether the query carries embedding vectors for semantic ranking.
   * When true, every filtered candidate must be scored so a semantically
   * similar primitive can be retrieved even with no lexical token overlap.
   * @param query Search query.
   * @returns True if hybrid/multi query embeddings are present.
   */
  private hasEmbeddingQuery(query: SearchQuery): boolean {
    if (query.ranking === 'hybrid') {
      return !!query.queryEmbedding;
    }
    if (query.ranking === 'multi') {
      return !!query.queryEmbeddings && Object.keys(query.queryEmbeddings).length > 0;
    }
    return false;
  }

  /**
   * Populate zero scores for filtered candidates.
   * @param scores Map of record indices to scores.
   * @param candidates Set of candidate record indices.
   */
  private populateZeroScores(scores: Map<number, number>, candidates: Set<number>): void {
    for (const idx of candidates) {
      if (!scores.has(idx)) {
        scores.set(idx, 0);
      }
    }
  }

  /**
   * Normalize scores to 0-1 range.
   * @param scores Map of record indices to scores.
   * @returns Maximum score before normalization.
   */
  private normalizeScores(scores: Map<number, number>): number {
    let maxScore = 0;
    for (const s of scores.values()) {
      if (s > maxScore) {
        maxScore = s;
      }
    }
    return maxScore;
  }

  /**
   * Compute final score from BM25 and optional cosine similarity.
   * @param raw Raw BM25 score.
   * @param maxScore Maximum BM25 score for normalization.
   * @param query Search query.
   * @param recordEmbeddings Named embedding streams for the record.
   * @param recordEmbedding Legacy single embedding vector.
   * @returns Final score between 0 and 1.
   */
  private computeScore(
    raw: number,
    maxScore: number,
    query: SearchQuery,
    recordEmbeddings: Record<string, Float32Array> | undefined,
    recordEmbedding: Float32Array<ArrayBufferLike> | undefined
  ): number {
    const bm25Norm = maxScore > 0 ? raw / maxScore : 0;
    const ranking = query.ranking ?? 'bm25';

    if (ranking === 'multi' && query.queryEmbeddings && recordEmbeddings) {
      const streams = Object.keys(recordEmbeddings).filter((k) => query.queryEmbeddings?.[k]);
      if (streams.length === 0) {
        return bm25Norm;
      }
      const providedWeights = query.embeddingWeights ?? {};
      const bm25Weight = providedWeights.bm25 ?? HYBRID_ALPHA;
      const streamWeightTotal = streams.reduce((sum, k) => sum + (providedWeights[k] ?? 0), 0);
      // If no per-stream weights are given, split the remaining budget evenly.
      const defaultStreamWeight = streamWeightTotal > 0 ? 0 : (1 - bm25Weight) / streams.length;
      let finalScore = bm25Weight * bm25Norm;
      for (const name of streams) {
        const weight = providedWeights[name] ?? defaultStreamWeight;
        const qe = query.queryEmbeddings[name];
        // Clamp to [0, 1]: a negative cosine means "unrelated", not "penalise".
        finalScore += weight * Math.max(0, cosine(recordEmbeddings[name], qe));
      }
      return finalScore;
    }

    const useHybrid = (ranking === 'hybrid') && !!query.queryEmbedding;
    const alpha = HYBRID_ALPHA;
    let hybridScore = alpha * bm25Norm;
    if (useHybrid) {
      const embedding = recordEmbedding ?? recordEmbeddings?.combined;
      if (embedding && query.queryEmbedding) {
        // Clamp to [0, 1]: a negative cosine means "unrelated", not "penalise".
        hybridScore += (1 - alpha) * Math.max(0, cosine(embedding, query.queryEmbedding));
      }
    }
    return hybridScore;
  }

  /**
   * Build a SearchHit from a record index and score.
   * @param idx Record index.
   * @param score Final score.
   * @param explanations Optional match explanations.
   * @returns SearchHit object.
   */
  private buildSearchHit(
    idx: number,
    score: number,
    explanations: Map<number, { field: SearchableField; term: string; weight: number; contribution: number }[]> | undefined
  ): SearchHit {
    return {
      primitive: this.records[idx].primitive,
      score,
      matches: explanations?.get(idx)?.map<MatchExplanation>((m) => ({
        field: m.field,
        term: m.term,
        weight: m.weight,
        contribution: m.contribution
      }))
    };
  }

  /**
   * Sort hits by score, then rating, then bundle ID, then path.
   * @param hits List of search hits.
   * @returns Sorted list of search hits.
   */
  private sortHits(hits: SearchHit[]): SearchHit[] {
    return hits.toSorted((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      const ra = a.primitive.rating ?? 0;
      const rb = b.primitive.rating ?? 0;
      if (rb !== ra) {
        return rb - ra;
      }
      if (a.primitive.bundle.bundleId !== b.primitive.bundle.bundleId) {
        return a.primitive.bundle.bundleId.localeCompare(b.primitive.bundle.bundleId);
      }
      return a.primitive.path.localeCompare(b.primitive.path);
    });
  }

  /**
   * Rank candidates based on the search query.
   * @param query Search query.
   * @param candidates Set of candidate record indices.
   * @returns Ranking result without facets or timing.
   */
  private rank(query: SearchQuery, candidates: Set<number>): Omit<SearchResult, 'facets' | 'tookMs'> {
    const qTokens = query.q ? tokenize(query.q) : [];
    const { scores, explanations } = this.bm25.score(qTokens, candidates, !!query.explain);

    // BM25 only inserts docs that matched a query term. For semantic ranking
    // we must additionally seed every filtered candidate with a zero base
    // score so a doc that is embedding-similar but shares no lexical token can
    // still be retrieved — otherwise the dense signal can only re-rank BM25
    // hits and true semantic recall is impossible.
    if (qTokens.length === 0 || this.hasEmbeddingQuery(query)) {
      this.populateZeroScores(scores, candidates);
    }

    const maxScore = this.normalizeScores(scores);
    const hits = this.buildHits(scores, maxScore, query, explanations);
    const sortedHits = this.applyRelevanceThreshold(this.sortHits(hits), query);

    const limit = query.limit ?? 20;
    const offset = query.offset ?? 0;
    return {
      total: sortedHits.length,
      hits: sortedHits.slice(offset, offset + limit)
    };
  }

  /**
   * Drop the long tail of weakly-related hits before the limit is applied.
   *
   * Semantic ranking seeds every filtered candidate with a base score (so
   * embedding-similar docs are recalled even without a lexical match), which
   * means an unfiltered result set is padded with near-zero noise. Callers set
   * an absolute floor ({@link SearchQuery.minScore}) and/or a floor relative to
   * the top hit ({@link SearchQuery.minRelativeScore}); the effective cut is the
   * larger of the two. Text searches may return no hits when none reaches the
   * configured floor. Queries without text are listings rather than relevance
   * searches, so their zero-score results are left untouched.
   * @param sortedHits Hits already ordered best-score-first.
   * @param query Search query carrying the optional relevance floors.
   * @returns The hits at or above the effective relevance floor.
   */
  private applyRelevanceThreshold(sortedHits: SearchHit[], query: SearchQuery): SearchHit[] {
    if (query.minScore === undefined && query.minRelativeScore === undefined) {
      return sortedHits;
    }
    if (sortedHits.length === 0) {
      return sortedHits;
    }
    const topScore = sortedHits[0].score;
    // Queries without text or embeddings are facet-only listings, so there is
    // no relevance signal to threshold against. Text and embedding searches
    // must be allowed to return no results when every hit is below the floor.
    if (!query.q?.trim() && !this.hasEmbeddingQuery(query)) {
      return sortedHits;
    }
    const relativeFloor = query.minRelativeScore === undefined
      ? 0
      : topScore * query.minRelativeScore;
    const threshold = Math.max(query.minScore ?? 0, relativeFloor);
    return sortedHits.filter((hit) => hit.score >= threshold);
  }

  /**
   * Build search hits from scores and explanations.
   * @param scores Map of record indices to scores.
   * @param maxScore Maximum score for normalization.
   * @param query Search query.
   * @param explanations Optional match explanations.
   * @returns List of search hits.
   */
  private buildHits(
    scores: Map<number, number>,
    maxScore: number,
    query: SearchQuery,
    explanations: Map<number, { field: SearchableField; term: string; weight: number; contribution: number }[]> | undefined
  ): SearchHit[] {
    const hits: SearchHit[] = [];
    for (const [idx, raw] of scores) {
      const rec = this.records[idx];
      const score = this.computeScore(
        raw,
        maxScore,
        query,
        rec.embeddings,
        rec.embedding
      );
      hits.push(this.buildSearchHit(idx, score, explanations));
    }
    return hits;
  }

  /**
   * Increment a count in a record.
   * @param map Record of counts.
   * @param key Key to increment.
   */
  private incrementCount(map: Record<string, number>, key: string): void {
    map[key] = (map[key] ?? 0) + 1;
  }

  /**
   * Count tags and update tag counts map.
   * @param tags List of tags.
   * @param tagCounts Map of tag counts.
   */
  private countTags(tags: string[], tagCounts: Record<string, number>): void {
    for (const t of tags) {
      this.incrementCount(tagCounts, t);
    }
  }

  /**
   * Compute facet counts for a set of candidates.
   * @param candidates Set of candidate record indices.
   * @returns Facet counts for kinds, sources, and tags.
   */
  private facetCounts(candidates: Set<number>): SearchResult['facets'] {
    const kinds: Record<string, number> = {};
    const sources: Record<string, number> = {};
    const tags: Record<string, number> = {};
    for (const idx of candidates) {
      const p = this.records[idx].primitive;
      this.incrementCount(kinds, p.kind);
      this.incrementCount(sources, p.bundle.sourceId);
      this.countTags(p.tags, tags);
    }
    return { kinds, sources, tags };
  }

  // --- Queries -----------------------------------------------------------

  /**
   * Per-source revision map stored in index metadata, when available.
   */
  public getSourceRevisions(): Readonly<Record<string, string>> | undefined {
    return this.meta.sourceRevisions ? { ...this.meta.sourceRevisions } : undefined;
  }

  /** Read search metadata without serializing primitives or embedding vectors. */
  public getSearchMetadata(): {
    hubId?: string;
    sourceRevision?: string;
    searchProfileId?: string;
    embeddingsMeta?: IndexEmbeddingsMeta;
  } {
    const { hubId, sourceRevision, searchProfileId, embeddingsMeta } = this.meta;
    return { hubId, sourceRevision, searchProfileId, embeddingsMeta: embeddingsMeta && { ...embeddingsMeta } };
  }

  /**
   * Verify that every record can be ranked using the expected embedding streams.
   * @param streams
   * @param dimension
   */
  public hasCompleteEmbeddings(streams: readonly string[], dimension: number): boolean {
    return this.records.every((record) => streams.every((stream) => {
      const vector = record.embeddings?.[stream];
      return vector?.length === dimension && vector.every((component) => Number.isFinite(component));
    }));
  }

  /**
   * Get a primitive by its ID.
   * @param primitiveId Primitive ID.
   * @returns Primitive or undefined if not found.
   */
  public get(primitiveId: string): Primitive | undefined {
    const idx = this.byId.get(primitiveId);
    return idx === undefined ? undefined : this.records[idx].primitive;
  }

  /**
   * Get all primitives in the index.
   * @returns Array of all primitives.
   */
  public all(): Primitive[] {
    return this.records.map((r) => r.primitive);
  }

  /**
   * Get index statistics.
   * @returns Index statistics including counts and metadata.
   */
  public stats(): IndexStats {
    const byKind: Record<string, number> = {};
    const bySource: Record<string, number> = {};
    const bundles = new Set<string>();
    for (const r of this.records) {
      byKind[r.primitive.kind] = (byKind[r.primitive.kind] ?? 0) + 1;
      bySource[r.primitive.bundle.sourceId] = (bySource[r.primitive.bundle.sourceId] ?? 0) + 1;
      bundles.add(`${r.primitive.bundle.sourceId}::${r.primitive.bundle.bundleId}`);
    }
    return {
      primitives: this.records.length,
      byKind,
      bySource,
      bundles: bundles.size,
      shortlists: this.shortlists.size,
      builtAt: this.meta.builtAt
    };
  }

  /**
   * Search the index for primitives matching the query.
   * @param query Search query with filters and options.
   * @returns Search results including hits, facets, and timing.
   */
  public search(query: SearchQuery): SearchResult {
    const t0 = Date.now();
    const filtered = this.filter(query);
    const result = this.rank(query, filtered);
    const hits = query.installedBundleKeys
      ? (() => {
        const installedKeys = normalizeInstalledBundleKeys(query.installedBundleKeys);
        return result.hits.map((hit) => ({
          ...hit,
          primitive: {
            ...hit.primitive,
            bundle: {
              ...hit.primitive.bundle,
              installed: isBundleRefInstalled(hit.primitive.bundle, installedKeys)
            }
          }
        }));
      })()
      : result.hits;
    return {
      ...result,
      hits,
      facets: this.facetCounts(filtered),
      tookMs: Date.now() - t0
    };
  }

  // --- Shortlists --------------------------------------------------------

  /**
   * Create a new shortlist.
   * @param name Shortlist name.
   * @param description Optional description.
   * @returns Created shortlist.
   */
  public createShortlist(name: string, description?: string): Shortlist {
    const now = new Date().toISOString();
    const sl: Shortlist = {
      id: randomId('sl'),
      name: name.trim() || 'Untitled',
      description,
      primitiveIds: [],
      createdAt: now,
      updatedAt: now
    };
    this.shortlists.set(sl.id, sl);
    return sl;
  }

  /**
   * List all shortlists sorted by creation time.
   * @returns Array of shortlists.
   */
  public listShortlists(): Shortlist[] {
    return Array.from(this.shortlists.values()).toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * Get a shortlist by ID.
   * @param id Shortlist ID.
   * @returns Shortlist or undefined if not found.
   */
  public getShortlist(id: string): Shortlist | undefined {
    return this.shortlists.get(id);
  }

  /**
   * Delete a shortlist by ID.
   * @param id Shortlist ID.
   * @returns True if the shortlist was deleted, false otherwise.
   */
  public deleteShortlist(id: string): boolean {
    return this.shortlists.delete(id);
  }

  /**
   * Add a primitive to a shortlist.
   * @param id Shortlist ID.
   * @param primitiveId Primitive ID to add.
   * @returns Updated shortlist.
   */
  public addToShortlist(id: string, primitiveId: string): Shortlist {
    const sl = this.shortlists.get(id);
    if (!sl) {
      throw new Error(`Unknown shortlist: ${id}`);
    }
    if (!this.byId.has(primitiveId)) {
      throw new Error(`Unknown primitive: ${primitiveId}`);
    }
    if (!sl.primitiveIds.includes(primitiveId)) {
      sl.primitiveIds.push(primitiveId);
      sl.updatedAt = new Date().toISOString();
    }
    return sl;
  }

  /**
   * Remove a primitive from a shortlist.
   * @param id Shortlist ID.
   * @param primitiveId Primitive ID to remove.
   * @returns Updated shortlist.
   */
  public removeFromShortlist(id: string, primitiveId: string): Shortlist {
    const sl = this.shortlists.get(id);
    if (!sl) {
      throw new Error(`Unknown shortlist: ${id}`);
    }
    const before = sl.primitiveIds.length;
    sl.primitiveIds = sl.primitiveIds.filter((p) => p !== primitiveId);
    if (sl.primitiveIds.length !== before) {
      sl.updatedAt = new Date().toISOString();
    }
    return sl;
  }

  // --- Refresh -----------------------------------------------------------

  /**
   * Refresh the index with new primitives from the provider.
   * @param provider Bundle provider to harvest primitives from.
   * @param opts Refresh options.
   * @returns Refresh report with change summary.
   */
  public async refresh(provider: BundleProvider, opts: RefreshOptions = {}): Promise<RefreshReport> {
    if (this.meta.embeddingsMeta && !opts.embeddings) {
      throw new Error('Refreshing an embedded index requires the embedding provider used to build it.');
    }
    const incoming = await harvest(provider, { maxFilesPerBundle: opts.maxFilesPerBundle });
    const nextById = new Map<string, Primitive>();
    for (const p of incoming) {
      const existing = nextById.get(p.id);
      if (!existing || shouldReplacePrimitive(existing, p)) {
        nextById.set(p.id, p);
      }
    }

    const changes = this.computeChanges(nextById);
    this.cleanupShortlists(changes.removed);

    await this.reset(Array.from(nextById.values()), {
      ...opts,
      previousIndex: opts.previousIndex ?? this
    });
    return { added: changes.added, updated: changes.updated, removed: changes.removed, unchanged: changes.unchanged };
  }

  // --- Persistence hooks (used by store.ts) ------------------------------

  /**
   * Serialize the index to JSON for persistence.
   * @returns JSON-serializable object.
   */
  public toJSON(): unknown {
    const encoding = this.meta.embeddingsMeta ? this.meta.vectorEncoding : undefined;
    const vector = (v: Float32Array): number[] | string => (encoding ? encodeVector(v, encoding) : Array.from(v));
    return {
      schemaVersion: encoding ? 2 : 1,
      builtAt: this.meta.builtAt,
      hubId: this.meta.hubId,
      sourceRevision: this.meta.sourceRevision ?? null,
      ...(this.meta.sourceRevisions ? { sourceRevisions: this.meta.sourceRevisions } : {}),
      searchProfileId: this.meta.searchProfileId ?? null,
      embeddingsMeta: this.meta.embeddingsMeta ?? null,
      ...(encoding ? { vectorEncoding: encoding } : {}),
      primitives: this.records.map((r) => {
        const entry: Record<string, unknown> = { ...r.primitive };
        if (r.embeddings && Object.keys(r.embeddings).length > 0) {
          entry.embeddings = Object.fromEntries(
            Object.entries(r.embeddings).map(([k, v]) => [k, vector(v)])
          );
        }
        // In schema 2 the legacy field would duplicate `embeddings.combined`; readers restore it.
        // Schema 1 keeps it for older readers.
        if (r.embedding && !(encoding && r.embeddings?.combined)) {
          entry.embedding = vector(r.embedding);
        }
        return entry;
      }),
      shortlists: Array.from(this.shortlists.values())
    };
  }

  /**
   * Combine indexes over disjoint sources into one, reusing their records and embeddings.
   * @param indexes Indexes built with the same search profile; the first supplies the metadata.
   * @returns Combined PrimitiveIndex.
   */
  public static merge(indexes: readonly PrimitiveIndex[]): PrimitiveIndex {
    const idx = new PrimitiveIndex();
    idx.records = indexes.flatMap((index) => index.records);
    idx.byId = new Map(idx.records.map((r, i) => [r.primitive.id, i]));
    idx.rebuildBm25();
    idx.rebuildFacets();
    idx.meta = {
      ...indexes[0].meta,
      sourceRevisions: Object.fromEntries(indexes.flatMap((index) => Object.entries(index.meta.sourceRevisions ?? {})))
    };
    return idx;
  }

  /**
   * Deserialize an index from JSON.
   * @param raw JSON object.
   * @returns PrimitiveIndex instance.
   */
  public static fromJSON(raw: unknown): PrimitiveIndex {
    const idx = new PrimitiveIndex();
    const data = raw as {
      schemaVersion: number;
      builtAt?: string;
      hubId?: string;
      sourceRevision?: string | null;
      sourceRevisions?: Record<string, string> | null;
      searchProfileId?: string | null;
      embeddingsMeta?: IndexEmbeddingsMeta | null;
      vectorEncoding?: string | null;
      primitives: (Primitive & { embedding?: number[] | string; embeddings?: Record<string, number[] | string> })[];
      shortlists?: Shortlist[];
    };
    if (data?.schemaVersion !== 1 && data?.schemaVersion !== 2) {
      throw new Error(`Unsupported primitive-index schemaVersion: ${String(data?.schemaVersion)}`);
    }
    const encoding = data.schemaVersion === 2 ? data.vectorEncoding : undefined;
    if (data.schemaVersion === 2 && (typeof encoding !== 'string' || !PERSISTED_VECTOR_ENCODINGS.has(encoding))) {
      throw new Error(`Unsupported primitive-index vectorEncoding: ${String(data.vectorEncoding)}`);
    }
    const vectorEncoding = encoding as PersistedVectorEncoding | undefined;
    const readVector = (v: number[] | string): Float32Array => {
      if (vectorEncoding) {
        if (typeof v !== 'string') {
          throw new TypeError(`Expected ${vectorEncoding} vectors`);
        }
        return decodeVector(v, vectorEncoding);
      }
      return new Float32Array(v as number[]);
    };
    const primitives = data.primitives.map((p) => {
      // Runtime validation: kind must be recognised.
      if (!PRIMITIVE_KINDS.includes(p.kind)) {
        throw new Error(`Invalid kind "${p.kind}" for primitive ${p.id}`);
      }
      return p;
    });
    idx.records = primitives.map((p) => {
      const embeddings: Record<string, Float32Array> = {};
      if (p.embeddings) {
        for (const [k, v] of Object.entries(p.embeddings)) {
          embeddings[k] = readVector(v);
        }
      }
      const embedding = p.embedding ? readVector(p.embedding) : embeddings.combined;
      if (embedding && !embeddings.combined) {
        embeddings.combined = embedding;
      }
      return {
        primitive: {
          id: p.id,
          bundle: p.bundle,
          kind: p.kind,
          path: p.path,
          title: p.title,
          description: p.description,
          tags: p.tags,
          authors: p.authors,
          applyTo: p.applyTo,
          tools: p.tools,
          model: p.model,
          bodyPreview: p.bodyPreview,
          bodySummary: p.bodySummary,
          contentHash: p.contentHash,
          rating: p.rating,
          updatedAt: p.updatedAt
        },
        fields: tokenizeFields(p),
        embedding,
        embeddings: Object.keys(embeddings).length > 0 ? embeddings : undefined
      };
    });
    idx.byId = new Map(idx.records.map((r, i) => [r.primitive.id, i]));
    idx.rebuildBm25();
    idx.rebuildFacets();
    idx.meta = {
      schemaVersion: 1,
      builtAt: data.builtAt ?? new Date(0).toISOString(),
      hubId: data.hubId,
      sourceRevision: data.sourceRevision ?? undefined,
      sourceRevisions: data.sourceRevisions ?? undefined,
      searchProfileId: data.searchProfileId ?? undefined,
      embeddingsMeta: data.embeddingsMeta ?? undefined,
      vectorEncoding
    };
    for (const sl of data.shortlists ?? []) {
      idx.shortlists.set(sl.id, { ...sl });
    }
    return idx;
  }
}

function inferSearchProfileId(opts: BuildOptions): string | undefined {
  if (opts.embeddings?.name !== 'ternlight-mini') {
    return undefined;
  }
  return opts.embeddingStrategy === 'dual'
    ? 'ternlight-dual-v1'
    : 'ternlight-single-v1';
}

function shouldReplacePrimitive(existing: Primitive, candidate: Primitive): boolean {
  if (existing.bundle.bundleVersion === candidate.bundle.bundleVersion) {
    return true;
  }
  const semverComparison = compareSemverIfValid(candidate.bundle.bundleVersion, existing.bundle.bundleVersion);
  return semverComparison === undefined ? true : semverComparison >= 0;
}

function addTo(map: Map<string, Set<number>>, key: string, idx: number): void {
  const s = map.get(key);
  if (s) {
    s.add(idx);
  } else {
    map.set(key, new Set([idx]));
  }
}

function intersectSets(a: Set<number>, b: Set<number>): Set<number> {
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  const out = new Set<number>();
  for (const v of small) {
    if (big.has(v)) {
      out.add(v);
    }
  }
  return out;
}

function intersectFacet(
  candidates: Set<number>,
  map: Map<string, Set<number>>,
  keys: string[] | undefined,
  lower = false
): Set<number> {
  if (!keys || keys.length === 0) {
    return candidates;
  }
  const union = new Set<number>();
  for (const raw of keys) {
    const key = lower ? raw.toLowerCase() : raw;
    const bucket = map.get(key);
    if (bucket) {
      for (const v of bucket) {
        union.add(v);
      }
    }
  }
  return intersectSets(candidates, union);
}

// Re-exports so consumers can `import from './primitive-index'`.

export { SEARCHABLE_FIELDS } from './tuning';
