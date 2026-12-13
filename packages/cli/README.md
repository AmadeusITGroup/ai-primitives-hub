# @ai-primitives-hub/cli

Thin Clipanion delivery adapter over `@ai-primitives-hub/app`. Depends on
`core`, `infra`, and `app`. Commands parse arguments, call into `app`, and
format output; shared business behavior belongs in the domain and application
packages.

Status: **active alpha CLI**. The package currently includes commands for
collections, primitives, bundle building, sources, Hubs, profiles, targets,
index/search/discovery, security scanning, installation, configuration, shell completion, and
doctor/diagnostics. Run the executable with `--help` for the commands present
in the installed version.

The package requires Node.js 24 or newer. See the
[current architecture overview](../../docs/contributor-guide/architecture.md)
for its relationship with the extension and shared packages.

## Experimental published indexes

`index pull --from github:OWNER/REPOSITORY` manually installs a published
index into the active Hub's cache. It also accepts a local directory or HTTPS
base URL; use `--token-env NAME` for the download credential and
`--verify-attestation OWNER/REPOSITORY` to require GitHub provenance. For HTTPS
and local sources, attestation uses the configured GitHub credentials separately.
Run the command again to check for a newer publication.

When the manifest lists a `searchDb` artifact and the runtime provides
`node:sqlite`, `index pull` installs that SQLite database instead of the JSON
index. Search then queries it in place rather than loading the whole index into
memory. Search ranks the latest version of each bundle; older versions stay
available by ID.

The index is pinned by default, so it takes precedence over locally harvested
indexes. Use `index pull --unpin` to prefer local harvests instead. While a
pin is active, `index harvest` without `--out-file` or `--sources-*` harvests
only the hub sources the pinned index lacks, into a local overlay, and
`index search` searches the pinned index and the overlay as one. Automatic
provider-aware refresh and Artifactory publication are not yet implemented. Released-state
harvesting selects the latest release of each collection by default. To retain
all eligible versions, use `index harvest --content-state released --all-versions`;
add `--include-prereleases` to include prereleases. All-version indexes use
version-qualified primitive IDs and cannot be substituted for an existing
latest-only index without considering saved primitive references. Released
harvesting reports a source as failed if a candidate release or referenced
file cannot be inspected, or if a bundle exceeds the 500-file harvest limit.
A failed released harvest leaves the previous output intact. When a search
hit carries GitHub release provenance, `index search --install` uses that
source's exact asset and verifies its checksum before writing files.

## Development

```bash
pnpm --filter @ai-primitives-hub/cli build
pnpm --filter @ai-primitives-hub/cli test
pnpm --filter @ai-primitives-hub/cli lint
```

### Qualify a bundle with stock APM

The opt-in qualification command provisions the pinned APM CLI `0.35.0`
through `uv`, tests its direct ZIP-install behavior, then extracts the archive
and runs the installer in dry-run mode against the package directory. APM's
local ZIP installer is for plugin bundles, so it is expected to reject this
Agent Package archive as a direct local bundle; the directory check verifies
that APM accepts the archive's package layout. This does not add APM to routine
builds, tests, or CI.

The qualification script uses the built infra package. After installing
workspace dependencies, build its package dependencies:

```bash
pnpm -C packages/core build
pnpm -C packages/infra build
```

```bash
pnpm --filter @ai-primitives-hub/cli qualify:apm-archive -- /path/to/bundle.zip
```

Requires `uv` and network access to resolve the pinned `apm-cli` package. The
command reports the APM version, exact commands, and both results.
