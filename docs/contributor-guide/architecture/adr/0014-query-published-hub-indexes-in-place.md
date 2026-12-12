# ADR-0014: Query Published Hub Indexes in Place

**Status:** Proposed

## Context

[ADR-0013](./0013-published-hub-index-generations.md) publishes one Hub index
generation for every client. That index holds every eligible version of each
collection, so it grows with both the number of sources and their release
history. The live test Hub index already has 17,332 primitives in 1,252
bundle versions of 257 bundles, and the JSON file is about 60 MB. Clients
parse the whole file and build the search structures in memory before the
first query: one CLI search takes about 3 s and 630 MB. That cost grows
linearly with the catalog. Most of the records are older versions that search
should not return.

## Decision

1. **Publish a SQLite search database next to the JSON index.** The generation
   manifest lists it as an optional `searchDb` artifact (name, size, SHA-256).
   It has the same identity as the JSON index (Hub, source revision, search
   profile and embedding model). `index pull` prefers it when the runtime
   provides `node:sqlite`, and otherwise installs the JSON index.
2. **Query it in place.** Clients open the database read-only and search it
   without materializing the index. Postings, document statistics, facets and
   int8 vectors are stored ready to score. Clients detect the format from the
   file content, so callers keep using one index path.
3. **Store shared content once.** Versions of a bundle that have the same
   primitive content and vectors share a row. Producers reuse the tokens and
   embeddings of unchanged content.
4. **Rank the latest version of each bundle.** Both engines (SQLite and JSON)
   search only the latest version of each source and bundle, with the same
   scores. Every version remains available by primitive ID for exact
   installation.

## Consequences

- On the live index, the SQLite database is half the size of the JSON index
  (30 MB vs 60 MB). A CLI search process takes about 0.9 s and 190 MB, against
  2.8 s and 630 MB for JSON. Opening the database and running a hybrid query
  take a few milliseconds in-process.
- `node:sqlite` is experimental in Node 22 and logs a warning. It works under
  the VS Code 1.105 extension host. Runtimes without it keep the JSON path.
- Searches no longer return older versions of a bundle, and version history
  no longer skews BM25 statistics.
- Queries are synchronous. At about 100 times the current number of sources,
  hybrid queries exceed 50 ms and need a worker thread, approximate vector
  search or scoped replication.
- Local sources (ADR-0013) are harvested into a small SQLite overlay next to
  the pinned publication, never into it. Search scores both with their combined
  statistics, so results equal one index over the union. Only the overlay is
  rebuilt. An overlay built for another profile or overlapping the base is
  ignored until the next rebuild.
