# ADR-0013: Framework-Neutral Release Evaluation Metadata

**Status:** Accepted

## Context

Collection releases can carry evaluation results from different frameworks.
The separately published `lib` package also produces release assets.

## Decision

Use a kind-neutral, versioned summary contract. Readers ignore unknown fields;
breaking changes increment `schemaVersion`. Only skills support eval declarations
today. Ship declared cases as non-installable release metadata, not payload.
Keep `lib` release-format features in lockstep with the shared packages until
`lib` is retired.

Installers silently ignore invalid or unknown-version summaries and invalid
item eval declarations; this advisory metadata never blocks installation.
Producers continue to validate v1 summaries strictly. Consumers compiling the
deployment-manifest schema must first register the referenced eval-summary
schema.

## Alternatives Considered

- Skill-specific names were rejected in favor of neutral names that support
  future primitive kinds and evaluation frameworks.
- Embedding the summary schema was rejected in favor of a cross-file `$ref`
  to avoid duplicating the contract, at the cost of schema registration.

## Consequences

Producers can evolve independently within the compatibility policy. The
separate `lib` summary validator copy is covered by a parity test while `lib`
remains supported.
