# ADR-0013: Published Hub Index Generations

**Status:** Proposed

## Context

[ADR-0006](./0006-shared-semantic-cache-and-client-owned-state.md) lets the
CLI and VS Code share a local semantic cache, but each machine still has to
enumerate sources and embed the catalog on a cold start. Independent harvests
can also see different release inventories. Publishing only the embeddings
would not ensure that search results and installation refer to the same
collection version.

[ADR-0008](./0008-artifactory-hub-tree-distribution-channel.md) describes
Artifactory source catalogs and bundle distribution. This decision adds a
Hub-wide catalog and search generation; it does not replace source catalogs,
bundle manifests, or install records.

## Decision

1. **Build the Hub base once in CI.** A generation manifest binds the Hub and
   configuration revision, catalog, and precomputed search index to one
   released inventory. Include all eligible collection versions and their
   source identities and archive digests. Record source coverage, artifact
   digests, schema versions, and search profile and embedding-model identity.
   Do not advance the published generation if required sources could not be
   harvested or if resumed data does not match the recorded source revision.
2. **Publish the same immutable generation through both providers.** Expose it
   as GitHub release assets and as Artifactory Hub configuration artifacts.
   Advertise a generation only after all referenced artifacts are available
   and verified. Discovery can differ by provider; the generation contract
   does not. Use the configured channel and its credentials, not implicit
   cross-provider fallback.
3. **Share refresh and selection across CLI and VS Code.** Resolve the
   generation through the configured provider, then check Hub identity,
   integrity, compatibility, configured trust policy, and rollback before
   atomically activating it in the shared cache. Honor explicit compatible
   pins and retain the last known good generation on failed refresh. Search
   reads the selected generation without triggering a harvest. A usable
   published base replaces routine local rebuilding of that base. Installing
   from a search hit verifies the selected source, version, and archive digest
   rather than resolving `latest`.
4. **Keep local additions separate from published bytes.** Index locally
   added sources separately and combine those results with the base at query
   time without re-embedding it. Resolve local profiles against the combined
   catalog; profile edits alone do not rebuild the base. Published artifacts
   are read-only; mutable state such as shortlists stays separate.

## Consequences

- Clients using the same generation share the same base catalog. Local
  additions may differ, and semantic search still embeds the query on the
  client.
- CI takes on the shared harvest, artifact storage, and publication checks.
  Measure readiness, source requests, and client computation before claiming
  savings over per-client harvesting.
- [Issue #804](https://github.com/AmadeusITGroup/ai-primitives-hub/issues/804)
  tracks rollout. The initial slice covers released GitHub harvesting,
  manual pull and pinning, and exact GitHub installation. CI publication,
  provider-aware refresh, suppression of redundant base rebuilds, and local
  overlays remain follow-up work.
