# Shared-index consumer acceptance

This campaign launches a real VS Code extension host and the built CLI in an
isolated HOME, XDG cache, workspace, user-data directory and extensions
directory. It disables telemetry and update checks. Only VS Code input
dialogs needed for fixture setup are scripted; Playwright types into the real
Marketplace search box via a temporary loopback debugging port.

From the repository root, with Node 24, pnpm, an installed VS Code and a
display (or `xvfb-run -a` on Linux):

```sh
pnpm run test:acceptance:shared-index
```

## Latest release from a real Hub

Pass the repository URL to test its **latest stable GitHub release**, without
hard-coding a tag:

```sh
pnpm run test:acceptance:shared-index -- --hub-url https://github.com/OWNER/TEST-HUB
```

For private/internal repositories the runner needs read access. It uses
`APH_SHARED_INDEX_TOKEN`, then `GITHUB_TOKEN`, `GH_TOKEN`, and finally the
current `gh auth token` session — the same order as `index pull`. The
credential must also read the indexed source release assets.
`APH_SHARED_INDEX_HUB_URL` is the equivalent environment option; do not combine
live mode with `APH_SHARED_INDEX_FROM_1` or `APH_SHARED_INDEX_FROM_2`.

The latest release must have a `hub-index-*` tag and these assets:

- `manifest.json`, binding the index, configuration and catalog by size and SHA-256;
- `primitive-index.v2.json`, with compatible embeddings and exact release provenance;
- `hub-config.yml`, with telemetry omitted;
- `catalog.json`, binding source coverage and bundle versions to the same Hub and revision.

Live mode downloads and verifies the released configuration and catalog, imports
that configuration into isolated CLI/VS Code state, and pulls the exact resolved
release. It uses no synthetic sources or mocked GitHub responses. In real VS Code
it searches through the Marketplace input, installs a real indexed prompt
collection at repository and user scopes, and checks archive bytes, version,
checksums, scope records, Installed cards, uninstall cleanup and preservation of
unrelated content. A second pull must reuse the same generation; a repeated
Marketplace search must remain embedded, with published index bytes unchanged.
With `APH_SHARED_INDEX_KEEP=1`, the retained campaign includes
`live-acceptance-result.json` recording the tested release and installed version.

This verifies manual released-index consumption, not native automatic
release discovery or refresh in VS Code. The launcher downloads the released
Hub configuration asset before importing it as a local Hub; it does not import
the repository's potentially different configuration at the tag. Marketplace
catalog metadata still synchronizes from live sources. It does **not** yet
bootstrap all browsing metadata from `catalog.json`, suppress redundant base
harvests, merge local overlays, verify attestations, or test a transition to a
newly published generation. The synthetic campaign below retains its separate
generation-transition, corruption and rollback checks.

## Synthetic generation campaign

By default the campaign builds two small synthetic embedded indexes locally.
To exercise GitHub release downloads, run
`node apps/vscode-extension/test/acceptance/shared-index/fixtures.js <output-dir>`
after the build. Upload each generation's `manifest.json` and
`primitive-index.v2.json` to a separate prerelease in a test repository and
use the **exact** tags. Set `APH_SHARED_INDEX_TOKEN` to a read-only token for
that repository:

```sh
APH_SHARED_INDEX_FROM_1='github:OWNER/TEST-REPO@acceptance-shared-index-1' \
APH_SHARED_INDEX_FROM_2='github:OWNER/TEST-REPO@acceptance-shared-index-2' \
pnpm run test:acceptance:shared-index
```

Keep fixture tags outside the `hub-index-` discovery prefix so they cannot
become the default published index. This test does not verify attestation.
Never put private source content or tokens into release fixtures.

The CLI imports a synthetic local Hub and explicitly pulls generation one.
The extension imports the same Hub and syncs synthetic local catalog metadata
matching the index. The campaign searches through the Marketplace input,
then pulls generation two, checks CLI versions and Marketplace embedded-index
diagnostics, verifies pin/unpin selection against a separately rebuilt local
index, and rejects rollback and a corrupt publication. From the search result,
it installs and uninstalls the local fixture through the Marketplace at both
repository (commit mode) and user scopes. It checks the installed file's
contents, scope-specific record and checksum, Marketplace Installed state,
removal, and preservation of an unrelated file. The repository is an isolated
Git working tree; the test creates no commits.

Both indexed versions project onto a single Marketplace collection card. A
second scenario mocks only GitHub HTTP and supplies two release ZIPs with
different prompt contents. The catalog displays the latest version, but the
Marketplace search action displays and installs the matching historical
version. The test verifies its bytes, install record, and uninstall in both
scopes.

This is **not** an end-to-end test of automated refresh, generation in CI,
Artifactory, complete Marketplace catalog browsing, installation from a
replicated catalog, local source/profile overlays, or publication attestation.
Those paths still need implementation and acceptance coverage.

Set `VSCODE_EXECUTABLE_PATH` to select an installed VS Code executable.
Set `APH_SHARED_INDEX_OBSERVE_MS` to a number from 0 to 30000 to type slowly
into the Marketplace search box and pause for that many milliseconds after
each verified result. The Marketplace card uses local synthetic catalog
metadata, not a catalog generated from the published index.
Failed campaigns retain their temporary directory and print its path;
`APH_SHARED_INDEX_KEEP=1` also retains successful runs. Do not put credentials
or private source content in these fixtures.
