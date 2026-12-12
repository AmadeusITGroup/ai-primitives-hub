# Search Ranking Benchmark

The search ranking benchmark measures how well primitive search ranks the expected primitives for a fixed set of queries. Run it before and after a change to tokenization, scoring, harvesting or embeddings, and put both results in the PR.

## Run it

Build the shared packages, then run the benchmark from the repository root:

```bash
pnpm -C packages -r build
pnpm -C packages/app run bench:search-ranking
```

The first run fetches [`github/awesome-copilot`](https://github.com/github/awesome-copilot) at the commit pinned in the gold set and keeps it in the OS temp directory. Building the `ternlight-dual-v1` index embeds every primitive and takes about 20 seconds.

| Option | Effect |
|---|---|
| `--profile <ids>` | Comma-separated search profiles. Default: `bm25-v1,ternlight-dual-v1` |
| `--corpus <dir>` | Use an existing checkout of the corpus at the pinned commit |
| `--cache <dir>` | Where the corpus and indexes are kept |
| `--misses` | List the queries whose top result is not relevant |
| `--json` | Print the results as JSON |

## What it measures

The gold set, [`packages/app/scripts/search-ranking-gold.json`](../../../packages/app/scripts/search-ranking-gold.json), holds 56 hand-written queries: 23 keyword-style (`K`) and 33 natural-language (`N`). Each lists the primitives that answer it, by corpus path without the kind suffix, such as `skills/pytest-coverage`. A `*` matches any characters.

The benchmark builds an index per profile with `buildIndex` and runs each query through `searchIndex`, the same path the extension uses, so the profile's relevance floors apply. Relevance is binary:

| Metric | Meaning |
|---|---|
| nDCG@10 | Ranking quality of the first 10 results |
| MRR@10 | 1 / rank of the first relevant result in the first 10 |
| R@5 | Share of the relevant primitives in the first 5, out of at most 5 |
| P@1 | Share of queries whose first result is relevant |

It also reports nDCG@10 for keyword and natural-language queries separately, and the median time of one `searchIndex` call.

The corpus is laid out as one local bundle per folder (`agents`, `instructions`, `skills`).

## Ranking versions

An index records the keyword ranking version it was built with (`packages/infra/src/search/ranking.ts`) and tokenizes and scores with it when it is loaded. Ranking changes go into a new version, chosen through a new search profile (`bm25-v2`, `ternlight-single-v2`, `ternlight-dual-v2`), so indexes built with the `-v1` profiles keep their ranking. Searching an index with a profile of another ranking version fails with `PROFILE_MISMATCH`. Benchmark the old and new profiles together:

```bash
pnpm -C packages/app run bench:search-ranking -- --profile ternlight-dual-v1,ternlight-dual-v2
```

## Reading the results

The gold set is small and comes from one public source. Treat a difference of about 0.02 nDCG@10 as possible noise, and look at the changed queries with `--misses`.

When a change needs new expected results, add or edit queries in the gold set in their own commit. When the corpus commit moves, check that every expected primitive still exists: the benchmark warns about expected ids that match nothing.

## See Also

- [Testing Guide](../testing.md)
- [Primitive search quality epic (#787)](https://github.com/AmadeusITGroup/ai-primitives-hub/issues/787)
