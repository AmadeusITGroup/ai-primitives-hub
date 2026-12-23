/**
 * Pattern-based relevance evaluation for a live index.
 *
 * Motivation: the classic `eval.ts` harness uses frozen primitive IDs,
 * which works great for synthetic fixtures but breaks for live corpora
 * — IDs change every harvest when title/description/path shift. The
 * pattern harness expresses relevance as regex matchers over the
 * primitive's `title`, `bundleId`, and `sourceId` so the gold set is
 * resilient to content drift.
 *
 * Contract for a `PatternCase`:
 *   - `mustMatch[]`  — at least one hit in the top-k satisfies EVERY
 *                      pattern. Used for "the index is aware of X".
 *   - `shouldMatch[]`— bonus: each pattern that matches in top-k adds
 *                      to the soft score (for ranking-quality analysis).
 *
 * The returned report mirrors the `EvalReport` shape so downstream
 * tooling (markdown renderers, CI gates) can treat both harnesses
 * uniformly.
 * @module search/eval-pattern
 */

import type {
  PrimitiveIndex,
} from './primitive-index';
import type {
  Primitive,
  SearchQuery,
  SearchResult,
} from './types';

/**
 * Runs one query. `index eval` passes the shared `searchIndex` path, so the
 * report reflects the search profile and relevance floors users get.
 */
export type PatternSearcher = (query: SearchQuery) => SearchResult | Promise<SearchResult>;

export interface RelevancePattern {
  /** RegExp source matched against primitive.title (case-insensitive). */
  title?: string;
  /** RegExp source matched against primitive.bundle.bundleId. */
  bundleId?: string;
  /** RegExp source matched against primitive.bundle.sourceId. */
  sourceId?: string;
  /** RegExp source matched against primitive.kind. */
  kind?: string;
}

export interface PatternCase {
  id: string;
  query: SearchQuery;
  /** Top-k considered for must-match assertions. Default: 3. */
  k?: number;
  /** Every mustMatch pattern must be satisfied by at least one top-k hit. */
  mustMatch: RelevancePattern[];
  /** Each shouldMatch pattern satisfied adds to the soft score. */
  shouldMatch?: RelevancePattern[];
}

export interface PatternCaseReport {
  id: string;
  query: SearchQuery;
  /** Number of `mustMatch` patterns satisfied by top-k. Full pass = mustMatch.length. */
  mustSatisfied: number;
  mustTotal: number;
  /** Soft score: fraction of shouldMatch patterns satisfied by top-k. */
  soft: number;
  /** The top-k primitives returned (title, bundle, source) for inspection. */
  topK: { rank: number; id: string; title: string; bundleId: string; sourceId: string; score: number }[];
  /** Pass = every mustMatch satisfied. */
  passed: boolean;
}

export interface PatternReport {
  /** Search profile that ranked the queries, when the searcher reports it. */
  searchProfileId?: string;
  perCase: PatternCaseReport[];
  aggregate: {
    passed: number;
    failed: number;
    passRate: number;
    meanSoft: number;
  };
}

/**
 * Match a single pattern against a primitive. Undefined pattern fields
 * are wildcards (they match anything).
 * @param p
 * @param pat
 */
export function matchPattern(p: Primitive, pat: RelevancePattern): boolean {
  const check = (source: string, src: string | undefined): boolean => {
    if (src === undefined) {
      return true;
    }
    return new RegExp(src, 'iu').test(source);
  };
  return (
    check(p.title, pat.title)
    && check(p.bundle.bundleId, pat.bundleId)
    && check(p.bundle.sourceId, pat.sourceId)
    && check(p.kind, pat.kind)
  );
}

function reportCase(c: PatternCase, res: SearchResult): PatternCaseReport {
  const k = c.k ?? 3;
  const top = res.hits.slice(0, k);
  const topK = top.map((h, i) => ({
    rank: i,
    id: h.primitive.id,
    title: h.primitive.title,
    bundleId: h.primitive.bundle.bundleId,
    sourceId: h.primitive.bundle.sourceId,
    score: h.score
  }));

  // mustMatch: each pattern must be satisfied by at least one top-k hit.
  const mustSatisfied = c.mustMatch.filter((pat) => top.some((h) => matchPattern(h.primitive, pat))).length;

  // shouldMatch: fraction of patterns satisfied in top-k.
  const shouldMatch = c.shouldMatch ?? [];
  const softHits = shouldMatch.filter((pat) => top.some((h) => matchPattern(h.primitive, pat))).length;
  const soft = shouldMatch.length > 0 ? softHits / shouldMatch.length : 0;

  return {
    id: c.id,
    query: c.query,
    mustSatisfied,
    mustTotal: c.mustMatch.length,
    soft,
    topK,
    passed: mustSatisfied === c.mustMatch.length
  };
}

function caseQuery(c: PatternCase): SearchQuery {
  const k = c.k ?? 3;
  return { ...c.query, limit: Math.max(k, c.query.limit ?? k) };
}

function buildReport(perCase: PatternCaseReport[], searchProfileId: string | undefined): PatternReport {
  const passed = perCase.filter((r) => r.passed).length;
  const failed = perCase.length - passed;
  const meanSoft = perCase.length > 0 ? perCase.reduce((acc, r) => acc + r.soft, 0) / perCase.length : 0;
  return {
    ...(searchProfileId ? { searchProfileId } : {}),
    perCase,
    aggregate: {
      passed,
      failed,
      passRate: perCase.length > 0 ? passed / perCase.length : 0,
      meanSoft
    }
  };
}

/**
 * Run the pattern-based golden set against an index with keyword ranking.
 * Returns a report including per-case must/soft scores plus the top-k
 * primitives (for human inspection in CI logs or a markdown eval report).
 * @param index
 * @param cases
 */
export function runPatternEval(index: PrimitiveIndex, cases: PatternCase[]): PatternReport {
  return buildReport(cases.map((c) => reportCase(c, index.search(caseQuery(c)))), undefined);
}

/**
 * Run the pattern-based golden set through a searcher, such as the shared
 * `searchIndex` path, so embeddings and relevance floors are included.
 * @param search Runs one query.
 * @param cases Gold cases.
 * @returns The report, with the search profile the searcher used.
 */
export async function runPatternEvalWith(search: PatternSearcher, cases: PatternCase[]): Promise<PatternReport> {
  const perCase: PatternCaseReport[] = [];
  let searchProfileId: string | undefined;
  for (const c of cases) {
    const res = await search(caseQuery(c));
    // A query without text is a facet listing; its ranking says nothing about the profile.
    if (c.query.q?.trim()) {
      searchProfileId ??= res.searchProfileId;
    }
    perCase.push(reportCase(c, res));
  }
  return buildReport(perCase, searchProfileId);
}

/**
 * Render a pattern report as a compact markdown table (one row per
 * case). Easy to paste into a PR description or docs.
 * @param report
 */
export function renderPatternReportMarkdown(report: PatternReport): string {
  const lines: string[] = [
    '## Pattern-based eval report',
    '',
    ...(report.searchProfileId ? [`- Search profile: ${report.searchProfileId}`] : []),
    `- Cases: ${report.perCase.length}`,
    `- **Passed: ${report.aggregate.passed} / ${report.perCase.length}** (${(report.aggregate.passRate * 100).toFixed(1)}%)`,
    `- Failed: ${report.aggregate.failed}`,
    `- Mean soft score: ${(report.aggregate.meanSoft * 100).toFixed(1)}%`,
    '',
    '| # | Query | k | Must | Soft | Top-1 | Status |',
    '|---|-------|--:|-----:|-----:|-------|--------|'
  ];
  for (const [i, r] of report.perCase.entries()) {
    const q = r.query.q ?? '(filter-only)';
    const top = r.topK[0];
    const topStr = top ? `${top.title} (${top.bundleId})` : '—';
    const status = r.passed ? '✓' : '✗';
    const k = r.topK.length;
    lines.push(`| ${i + 1} | \`${q}\` | ${k} | ${r.mustSatisfied}/${r.mustTotal} | ${(r.soft * 100).toFixed(0)}% | ${topStr} | ${status} |`);
  }
  return lines.join('\n') + '\n';
}
