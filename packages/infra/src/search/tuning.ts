/**
 * Tunable knobs for ranking. Kept in a single file so the eval harness can
 * reason about changes.
 *
 * Ported unchanged from the reference branch's `infra/src/search/tuning.ts`.
 * @module search/tuning
 */

/**
 * Field weights for BM25 scoring.
 * Higher weights give more importance to matches in that field.
 */
export const FIELD_WEIGHTS = {
  title: 3,
  tags: 2,
  description: 1.5,
  bodyPreview: 1,
  /** The whole body; indexed only by keyword ranking versions that set a weight for it. */
  body: 0,
  /** Bundle-level tags, when a ranking version separates them from the primitive's own tags. */
  bundleTags: 0
} as const;

/**
 * BM25 hyperparameters. k1 controls TF saturation, b controls length norm.
 */
export const BM25 = {
  k1: 1.2,
  b: 0.75
} as const;

/**
 * Default mix for hybrid ranking (bm25 weight, embedding cosine weight).
 */
export const HYBRID_ALPHA = 0.6;

/**
 * Searchable fields for the index.
 */
export type SearchableField = keyof typeof FIELD_WEIGHTS;

/**
 * List of all searchable fields.
 */
export const SEARCHABLE_FIELDS: SearchableField[] = ['title', 'tags', 'description', 'bodyPreview', 'body', 'bundleTags'];
