/**
 * Keyword ranking versions.
 *
 * An index records the ranking version it was built with, and tokenizes and
 * scores with that version when it is loaded and searched. A ranking change
 * gets a new version, chosen through a new search profile, so indexes built
 * with an earlier profile keep ranking exactly as before.
 * @module search/ranking
 */

import type {
  Bm25Scoring,
} from './bm25-engine';
import {
  tokenize,
} from './tokenizer';
import {
  FIELD_WEIGHTS,
  type SearchableField,
} from './tuning';

/** Ranking version recorded in an index. An index without one is version 1. */
export type RankingVersion = 1 | 2;

/** Everything a ranking version changes. */
export interface RankingConfig {
  version: RankingVersion;
  /** Turns field text and queries into terms. */
  tokenize: (text: string | undefined | null) => string[];
  /** Weight of each searchable field. */
  fieldWeights: Readonly<Record<SearchableField, number>>;
  /** How field matches combine (see `Bm25Scoring`). */
  scoring: Bm25Scoring;
  /** Index the whole body as the `body` field. The index stores its terms. */
  indexBody: boolean;
  /**
   * Index bundle-level tags as their own `bundleTags` field and leave them out
   * of the `tags` field and the embedding text, which then puts the
   * description before the tags.
   */
  separateBundleTags: boolean;
  /**
   * How a keyword score is scaled to [0, 1] before it is mixed with embedding
   * similarity. `max` divides by the best keyword score of the query, so the
   * best keyword match gets the full keyword weight however weak it is.
   * `saturate` maps a score s to s / (s + k), so a weak match stays weak.
   * Keyword-only ranking always uses `max`.
   */
  keywordScale: { kind: 'max' } | { kind: 'saturate'; k: number };
}

const RANKING_V1: RankingConfig = {
  version: 1,
  tokenize: (text) => tokenize(text),
  fieldWeights: FIELD_WEIGHTS,
  scoring: 'per-field',
  indexBody: false,
  separateBundleTags: false,
  keywordScale: { kind: 'max' }
};

const RANKING_V2: RankingConfig = {
  ...RANKING_V1,
  version: 2,
  // Plurals match their singular and letters split from digits (#796).
  tokenize: (text) => tokenize(text, { stemmer: 'v2', splitDigits: true }),
  // Fields scored together, so a term in several fields is not counted once per field (#788).
  scoring: 'bm25f',
  // The whole body at a low weight, so text past the 400-character preview can be found (#789).
  indexBody: true,
  // A broad bundle tag no longer outweighs a primitive's own description (#790).
  separateBundleTags: true,
  // A weak keyword match no longer gets the full keyword weight (#797).
  keywordScale: { kind: 'saturate', k: 6 },
  fieldWeights: { ...FIELD_WEIGHTS, body: 0.2, bundleTags: 0.5 }
};

/**
 * Resolve the ranking for a version recorded in an index.
 * @param version Recorded version; undefined means version 1.
 * @returns The ranking configuration.
 * @throws {Error} for a version this build does not know, so a newer index is
 *   not searched with the wrong ranking.
 */
export function getRankingConfig(version: number | undefined): RankingConfig {
  if (version === undefined || version === 1) {
    return RANKING_V1;
  }
  if (version === 2) {
    return RANKING_V2;
  }
  throw new Error(`Unsupported keyword ranking version: ${String(version)}. Update to search this index, or rebuild it.`);
}
