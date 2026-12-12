/**
 * Keyword ranking versions.
 *
 * An index records the ranking version it was built with, and tokenizes and
 * scores with that version when it is loaded and searched. A ranking change
 * gets a new version, chosen through a new search profile, so indexes built
 * with an earlier profile keep ranking exactly as before.
 * @module search/ranking
 */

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
}

const RANKING_V1: RankingConfig = {
  version: 1,
  tokenize: (text) => tokenize(text),
  fieldWeights: FIELD_WEIGHTS
};

const RANKING_V2: RankingConfig = {
  ...RANKING_V1,
  version: 2,
  // Plurals match their singular and letters split from digits (#796).
  tokenize: (text) => tokenize(text, { stemmer: 'v2', splitDigits: true })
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
