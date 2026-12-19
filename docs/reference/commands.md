# Command Reference

This document lists all VS Code commands provided by the AI Primitives Hub extension.

## Hub governance validation (CLI)

`ai-primitives-hub hub validate --governance [--config <path>] [--policy <path>] [--report-path <path>] [--check-sources] [--verbose] [-o <format>]`

`--policy` and `--report-path` also enable governance. The output formats are
text, json, yaml and ndjson; any error returns exit code 1, warnings alone 0.
Add `--base-ref <commit> --head-ref <commit>` or `--scope-file <path>` for
semantic source/profile scope (requires `--governance`). In Git mode, both default
and explicit `--policy` files are read from the merge base. Explicit policies must
resolve within the repository and exist at that commit; otherwise CFG001 fails.
Without Git refs, policies are loaded from the working tree. See
[hub governance](../author-guide/validation.md#hub-governance-cli) and the
[rule catalogue](../author-guide/rule-catalogue.md). No consumer workflow is included.

## Hub Replication (CLI)

`ai-primitives-hub hub replicate --source-hub owner/repo --target-root https://artifactory.example/repo`

Replication reads the source `hub-config.yml` at `--source-ref` and processes enabled `type: github` sources. A release is a candidate only when its name matches `<collectionid>-vX.Y.Z`, it contains one `deployment-manifest.yml` and one `<collectionid>.bundle.zip` (other differently named assets are allowed), and its manifest `id`/`version` match the release name. Noncompliant releases are excluded with warnings. Replication derives the stable ID `<owner>-<repo>[-<manifest.id>]` and accepts only SemVer versions. `--mode latest` (the default) selects the newest stable version for unpinned profile references, falling back to the highest prerelease only when no stable candidate exists; `--mode all` retains every verified release. A profile with any unresolved or unsupported bundle reference is excluded as a whole with a warning.

The command is metadata-only by default: it never downloads archives or publishes. Add `--publish --review` to opt into publication. Bundle objects and `index-v1.json` are written under `<target-root>/sources/replicated` and `hub-config.yml` at `<target-root>`; each object is checked with HEAD and SHA-256 before upload, and the write order is bundle objects, an immutable catalog generation, the compatibility `index-v1.json`, then `hub-config.yml`. The generated hub points to its exact catalog generation so overlapping runs cannot mix its profiles with another run's catalog. Existing objects with the same digest are resumed/skipped. Conflicting or unverifiable bundle objects fail closed by default. With `--allow-unverified-existing`, the CLI skips unverified bundles with warnings and omits them from the generated index. Any profile that references an unverified bundle is excluded as a whole. An unverifiable existing catalog generation still stops publication, with or without `--allow-unverified-existing`. Only the index and hub config may be refreshed after verified bundle publication: metadata creation uses If-None-Match and replacement requires a strong ETag with If-Match. Missing validators or concurrent-write precondition failures stop publication. GitHub reads retry transient failures with a bounded backoff; Artifactory uploads are not retried, so rerun the command to resume. When `--request-budget` is exhausted the command stops with a message to rerun with the same cache directory. Publication credentials are read from the environment variable named by `--publisher-credential-ref` (default `ARTIFACTORY_PUBLISHER_TOKEN`); `--target-credential-ref` only records the consumer reference in the generated hub config. Credentials never appear in logs, cache keys, URLs, or generated configuration.

`--cache-dir`, `--workers`, and `--request-budget` control persistent metadata/archive reuse, concurrency, and the GitHub request ceiling. Cache files are atomically written with directory mode 700 and file mode 600. No GitHub fallback client or `gh` CLI is used by production replication.

## Security Scanning

`ai-primitives-hub security scan [PATH...] [--ci] [--fail-on HIGH]`

Scans Markdown artifacts and Claude settings without executing them. Reports
are opt-in; secret evidence is redacted. See the [scanner reference](./security-scanner.md)
for options, failure policies, and exit codes.

| Command ID | Command Palette title |
|---|---|
| `promptregistry.securityScanFile` | Security Scan Current File |
| `promptregistry.securityScanWorkspace` | Security Scan Workspace |
| `promptregistry.securityShowLastReport` | Show Last Security Report |
| `promptregistry.securityClearDiagnostics` | Clear Security Diagnostics |

## Bundle Build (CLI)

```bash
ai-primitives-hub bundle build --collection-file collections/example.collection.yml --version 1.0.0
ai-primitives-hub bundle build --collection-file collections/example.collection.yml --version 1.0.0 --layout apm
ai-primitives-hub bundle build --collection-file collections/example.collection.yml --version 1.0.0 --eval-inputs ci/eval-inputs.json --release-tag example-v1.0.0
```

For a governed build, commit the collection manifest and its source files before
building. If a referenced item lives in a Git submodule, the build reads it and
its bundled resources from the exact commit pinned by the parent revision,
not from the submodule's current checkout. Initialize submodules with
`git submodule update --init --recursive` (or use `submodules: recursive` with
`actions/checkout`). Missing required submodules or pinned commits fail the
build; unrelated submodules do not need to be initialized. A submodule does
not replace the collection repository's root license evidence.

For CI, pass the paths from `git diff --name-only` to `collection affected`
using repeated `--changed-path` flags. A changed gitlink marks collections
that reference paths below it or bundle it as a skill resource as affected.
Detection does not require checking out or diffing the submodule itself.

`--layout aph` is the unchanged default. The experimental `--layout apm` keeps
source collection files and original Hub paths unchanged, adds installable
primitive mirrors under `.apm/`, and emits root `deployment-manifest.yml` and `apm.yml`. Both manifests
are also written beside the ZIP; structured output adds `apmManifestAsset`.
Hub primitive and provenance references remain unchanged; governed inventories
include the mirrors. Matching root APM metadata is validated but never installed
as a target primitive. Installation honors manifest-selected copies and avoids
installing unselected mirrors twice.

The initial APM layout packages prompts, instructions, agents/chatmodes and skills,
including skill resources, under ordinary, `.github/` or `.apm/` directories.
Nested/noncanonical native discovery and dependency/MCP translation limitations
produce warnings without dropping APH content. Unsupported kinds, empty
collections and mirror collisions fail explicitly. See
[APM layout validation](../author-guide/validation.md#experimental-aphapm-bundle-layout)
for metadata mapping and qualification limits. This CLI option does not change
the legacy npm collection builder or Artifactory replication.

`--eval-inputs <file>` optionally adds framework-neutral evaluation summaries
and report assets to the release. Inputs are keyed by collection and skill item;
summary, workspace, and report paths are relative to the inputs file and must
remain inside its directory. A summary file contains either a full summary
document or the item's summary object described in the
[eval summary guide](../author-guide/collection-scripts.md#evaluation-summaries-and-reports).
Any framework can provide this summary directly; the built-in converter accepts
`format: skill-eval` workspaces. Invalid inputs fail the build, while an absent
collection entry is allowed.

The summary is stored under `evals` in `deployment-manifest.yml`. Governed
bundles carry declared cases as non-installable metadata; reports are separate
release assets. Missing, unreadable, non-file, or smaller-than-1-KB reports are
skipped with a warning and leave `reportUrl` null. Summary hashes are checked
against the exact case bytes captured by the release planner, not a second
checkout read.
Use `--release-tag <tag>` to build a GitHub release download URL into the
summary; without a tag the report may still be emitted as an asset but has no
URL. A tag without `--eval-inputs` is ignored with a warning. See the [collection scripts guide](../author-guide/collection-scripts.md#evaluation-summaries-and-reports)
for the input formats and legacy asset behavior.
In JSON output, `evalsAssets` and `evalReportAssets` appear only when they
contain assets.

## Eval Summarize (CLI)

`ai-primitives-hub eval summarize --workspace <dir> --evals-file <file> --item-id <id> --harness <text> --framework-version <text> --out-file <file> [options]`

Convert skill-eval workspaces into a framework-neutral JSON summary usable as
`summary` in `bundle build --eval-inputs`. Repeat `--workspace` to aggregate
trials. Each corresponding iteration must contain the same set of case IDs;
their order may differ. Use `--up-to-iteration <N>` to limit iterations, `--activation <file>`
for activation data, `--report-url <https-url>` for a report URL, and
`--overwrite` to replace an existing output. `-o <format>` controls command
output (text, json, yaml or ndjson), not the summary file. Cases outside the
working directory have no `suite.sourcePath`.

Exit codes: 0 success, 1 input read failure, 64 invalid usage, 65 invalid eval
input or workspace, and 74 output I/O failure. Errors carry structured codes;
use `ai-primitives-hub explain <code>` for remediation. Missing inputs use
`FS.NOT_FOUND`, other input read failures use `FS.READ_FAILED`, and output
failures use `FS.WRITE_FAILED`. Unlike `index eval`, which evaluates search quality,
`eval summarize` summarizes skill evaluation results.

## Bundle Install (CLI)

`ai-primitives-hub install [bundle-id] [--from <dir> | --source <value>] [--target <target>] [--skip-unsupported] [--force]`

- `--from <dir>` installs a local bundle. Without a bundle id, the manifest `id` is accepted as-is; with a bundle id, it must match the manifest.
- `--source <value>` is looked up first as a source id (or name) in the active hub, then as a hub id (the hub's profiles name the source that carries the bundle), and only then used as a GitHub `owner/repo`. When none matches, the command fails with `BUNDLE.NOT_FOUND` and names the three lookups it tried. When none matches and the active hub (or the hub named by `--source`) exists but its configuration cannot be loaded, the command fails with `HUB.LOAD_FAILED`, naming the hub and the load error.
- At user and repository scope, an install refuses to overwrite a destination it does not own (`BUNDLE.DESTINATION_CONFLICT`): an unrecorded existing file, a file another bundle's record entry lists, or a file of the same bundle whose bytes changed since installation. An unchanged file already owned by the bundle is replaced normally. `--force` replaces all three. With `-o json`, the error lists the files in `errors[].context.conflictingFiles` (`path`, `reason`, and `owner` when a bundle records the file). A file another bundle listed moves to the installed bundle's entry, so uninstalling or updating the previous owner leaves it in place. The same applies to `profile install`, `profile activate`, `update` and record replay. Each replaced file is reported as a warning (`overwrote <path> (was owned by <bundle>)`); with `-o json`, `install` (including `--interactive` and `--lockfile`) and `update` without an install record also list them in `data.overwritten[]` (`path`, `reason`, `previousOwner`), and in `data.oldFile.overwritten[]` for bundles only an older `prompt-registry.*` file lists. Without `--force`, the error's hint says how to get past the conflict; a record or lockfile replay puts that hint on each failed entry (`data.failures[].hint`), and `update` adds it to the failure message (`; hint: ...`). A repository's `prompt-registry.lock.json` moves into the install record before it is replayed, so for a failed entry the hint says to install that bundle again with `--force` instead of re-running the replay. Legacy lockfile replay, legacy `update` and other record-less flows also need `--force` to replace an existing destination, but never replace a file another bundle's record entry lists, because they cannot move it; they do not infer ownership from older lockfile paths.
- A file a bundle's record entry lists under `declined` (the user chose to keep the file in place, in VS Code or because another bundle took it with `--force`) is left as it is by `install`, record replay, `update`, `profile install` and `profile activate`, without a conflict. Each one is reported as `kept <path> in place, as chosen earlier; --force replaces it`, and `install -o json` lists them in `data.declined`. `--force` writes them too and removes them from `declined`.
- When `install --force` takes a file another bundle's entry lists, that bundle's entry declines it, `heldBy` the installing bundle. Uninstalling the installing bundle later removes the file, warns `Removed <path>, which <bundle> (<tool>) also ships: install <bundle> again to restore it`, and clears that choice, so installing the earlier owner again writes the file without `--force`. This happens only when the uninstall removes the file. While another tool entry of the installing bundle still lists the file, it stays, and so does the choice. If the user edited the file, uninstall keeps it and the earlier owner's entry keeps declining it, without `heldBy`, so installing that bundle again still leaves it in place until `--force`.
- Relative configured repository roots are resolved against the command's working directory before writing files or checking record ownership.
- `install <bundle-id> --dry-run` (and `--from <dir> --dry-run`) plans the install against the target and the install record without writing or migrating anything. It fails as the install would: with `BUNDLE.DESTINATION_CONFLICT` and the same hint for a file in the way, and with `BUNDLE.UNSUPPORTED_CONTENT` for content the target cannot hold unless `--skip-unsupported` is set. Otherwise it exits 0 and lists the paths the install would write (`data.files`); with `--force`, the files it would replace under `Would replace:` and in `data.overwritten[]`; with `--skip-unsupported`, the items it would leave out under `Skipped:` and in `data.skipped[]`. It migrates an older `prompt-registry.*` lockfile in memory, so the files it lists count as recorded, as they will for the install; nothing is written.
- `install --source <hub-id> --interactive` reports a failure that stops the interactive install, such as a hub that cannot be loaded, as `HUB.INSTALL_FAILED`, naming the hub and the cause, and exits 1. An error that already carries its own code is reported with that code. A bundle that fails to install is written to stderr and the remaining bundles are still installed; the command then reports how many were installed (`Installed <n>/<total> bundles`) and exits 0.
- GitHub bundle ids may use the hub form `{owner}-{repo}-{manifestId}`, with or without a `-{version}` / `-v{version}` suffix. The repo prefix is compared case-insensitively; in this form the bundle name and any pinned version must match the manifest exactly. For compatibility, the earlier rule still applies too: an id equal to the manifest `id`, or ending in `-{manifestId}-{version}` / `-{manifestId}-v{version}` after any prefix, is accepted, so this check does not by itself confirm which repository a bundle came from. `profile activate` and `install --lockfile` (for GitHub lockfile sources) apply the same rule.
- An install is all-or-nothing by default: when the target cannot hold part of the bundle, it fails with `BUNDLE.UNSUPPORTED_CONTENT` and writes nothing. `--skip-unsupported` installs the items the target supports and lists each skipped item with its reason, in text output under `Skipped:` and in `-o json` as `data.skipped[]` (`path`, `code`, `reason`). The result has status `warning` and exits 0. When the target supports none of the bundle, the install still fails with `BUNDLE.UNSUPPORTED_CONTENT`. Skipped items are not recorded in the install record, so `uninstall` removes only what was installed. The flag works with `<bundle-id>`, `--from` and `--source <hub-id> --interactive`. It is refused with `--lockfile` (`USAGE.INVALID_FLAG`), because replay installs every recorded bundle in full. With `--dry-run`, it previews the partial install (see above). `profile activate` and `profile install` take the same flag (see below). `update` stays all-or-nothing: to pick up a new version of a partially installed bundle, run `install` again with `--skip-unsupported`.
- `install --source <hub-id> --interactive` installs each selected bundle and prints one summary: `data.installed` (count), `data.total`, `data.bundles[]` (`bundleId`, `version`) and `data.failures[]` (`bundleId`, `reason`). When some bundles fail, the others are still installed, the failures are listed, and the command exits 1 with status `warning`; when none installs, it fails with `HUB.INSTALL_FAILED`. With `-o json` the selection preview is written to stderr, so stdout holds a single envelope.
- `profile publish <profile-id> --hub <hub-id>` fails with `CONFIG.INVALID_PROFILE_YAML` and exits 1 when the profile file is empty, is not a YAML mapping, or is not valid YAML; the error names the file and, for invalid YAML, includes the parser message.
- `profile install <profile-id>` installs a profile's bundles as ordinary installs, without activating it: no activation state is saved, active profiles stay active, and `profile deactivate` does not remove them (use `uninstall`). Repository and user targets record them in the install record (`data.records[]`); workspace targets keep the older lockfile. `--hub`, `--target`, `--dry-run`, `--force` and `--skip-unsupported` work as for `profile activate`; `--force` follows the `install` rule above, including for a bundle already installed at the same version.
  - A bundle already recorded for the tool at the same version is listed under `Already installed:`. A version change is listed under `Installed:` and removes files the new version no longer ships.
  - Two targets of one tool at one level are refused with `USAGE.INVALID_FLAG` before anything is written.
  - When a `required: true` bundle installs on no target, the command fails with `HUB.REQUIRED_BUNDLE_MISSING` and removes the bundles it added; earlier installs and updated entries stay. Shared destinations are restored to their state before the batch unless a retained install or update still uses them; a restored file that a new bundle took from another bundle with `--force` is listed in that bundle's entry again. A failed `profile activate` does the same. An unexpected error, such as an unwritable record, is undone the same way and reported as `FS.PROFILE_INSTALL_FAILED`. A file it cannot remove is named in the error and keeps its entry.
  - The record does not say which command installed a bundle, so deactivating an active profile that lists the same bundle removes it.
- `profile activate` fails with `HUB.REQUIRED_BUNDLE_MISSING` when a bundle the profile marks `required: true` is installed on none of the targets. The error names each such bundle with its install error, the activation is rolled back, and no profile is left active (the previously active profile stays deactivated). When every such error is a destination conflict (`BUNDLE.DESTINATION_CONFLICT`: a file the install record does not list, for example from an earlier release, a file another bundle owns, or a file edited after install), the error counts those files, lists them in `errors[].context.conflictingFiles` of the `-o json` output (`path`, `reason`, and `owner` when a bundle records the file), and the hint points to `--force`; the same applies to `profile install`. When the command completes with failures instead (exit 1, see below), a failure caused by existing files lists them in `data.failures[].conflicts` (`path`, `reason`, and `ownerBundleId` for a file another bundle owns). A failed bundle marked `required: false`, or a required bundle that failed on only some targets, is listed under `Failures:` and the command exits 1 with the profile active. Each `data.failures[]` entry also has the error `code` when the failure has one.
  - `--skip-unsupported` (`profile activate` and `profile install`): each bundle installs the items each target supports, as `install --skip-unsupported` does, instead of failing on that target. Skipped items are listed under `Skipped:` and in `-o json` as `data.skipped[]` (`bundleId`, `target`, `path`, `code`, `reason`), with one warning each, and the status is `warning`. The record lists only what was written. A bundle installed in part counts as installed, also when it is `required: true`; a bundle the target supports none of still fails. Without the flag, when every required bundle that failed did so because a target cannot hold some of its items, the hint points to `--skip-unsupported`. A replay of the record installs every entry in full, so it fails for a bundle installed in part; run the profile command again with the flag instead.
  - Failed activation and profile-install rollback share the first-seen destination state across targets, including existing local-only exclusions. Recovery attempts every destination; incomplete recovery is reported alongside the original failure. Repair any reported files or activation state before retrying.

### Choosing a target

`install`, `uninstall` and `update` take `--target <name>`. Without it they use the only configured target. With none or several, `install` fails with `USAGE.MISSING_FLAG` listing the targets, before writing anything, while `update` and `uninstall --bundle` let the install record decide (below). `.ai-primitives-hub/target-state.json` (the last used target) is no longer used; while it exists, the hint says so.

When no target is inferred, the install record decides:

- **`update`** updates every recorded tool at the level through its own configured target; a tool with no target is reported in `skipped`.
- **`uninstall --bundle <bundle-id>`** uses the configured target of the bundle's tool (the first by name, noted in `warnings`). It fails with `USAGE.MISSING_FLAG` when there is none, and is refused for a bundle recorded for several tools. A lone `unknown` entry is removed and its files are kept.

The level comes from `--lockfile` (`update` only), then `--scope`, then the default rule of `status`: the repository record at the git root (or an older `prompt-registry.*` file there), else the user record. **In a repository with neither, they act on the user level**; pass `--scope repository` or `--target`. With no entry for the action, `--target` is required. Bundles only in a not-yet-migrated older file do not decide: pass `--target` once to migrate the level (`update` reports them as failed when the record has other entries). A record replay (`install --lockfile <record>`, or a bare `install`) needs no target.

`init` creates no install record; until the first repository install, `status` and a bare `install` use the user record.

### Where files land

`install`, `install --lockfile`, `profile activate` and `update` place a bundle by its manifest when the manifest's `prompts:` list names the files (`file:` and `type:`), wherever the files sit in the bundle (for example under `.github/`):

- Each item goes to the target layout's route for its type: `skill` → `skills/`, `instructions` → `instructions/`, `prompt` → `prompts/`, `agent` and `chatmode` → `agents/`. Each target maps those routes to its own folders; Kiro, for example, puts instructions and prompts in `steering/`.
- A skill's whole directory is copied to `skills/<id>/`. Any other item is renamed to `<id>.<type>.md` (for example `<id>.instructions.md`). A trailing type marker in the id is dropped first, so the id `rules.instructions` gives `rules.instructions.md`, not `rules.instructions.instructions.md`. A missing `type:` is detected from the file name and tags.
- Entries that are not files, such as `mcpServers`, are not placed this way; see [MCP servers](#mcp-servers). Entries whose `type:` is not one of the five above, and bundle files no item lists, keep the path-based routing below.
- When the target cannot place an item (its type is excluded by the target's `--allowed-kinds`, the layout has no route for it, or an earlier item already uses its destination, such as ids `alpha` and `alpha.instructions` of type `instructions`), the install fails with `BUNDLE.UNSUPPORTED_CONTENT` and writes nothing, unless `--skip-unsupported` is set, which skips the item instead (see above).
- A skill item's `file:` may name the skill directory (`skills/<name>`) or a file in it (`skills/<name>/SKILL.md`); either way only that skill's directory is copied. Skills may be grouped in folders below `skills/`: for `skills/<group>/<name>/SKILL.md`, the skill's directory is the folder holding `SKILL.md` (`<name>`), not `<group>`.
- Re-installing or updating a bundle that is already in the install record removes the files of the previous install that the new one no longer writes (for example a `prompts/x.md` that is now placed as `prompts/x.prompt.md`), compared by installed location.

Bundles whose manifest lists no items keep path-based routing: a file is installed under the target route matching its bundle path prefix (for example `prompts/`, `skills/`), with its name unchanged.

The install record lists each written file by its path relative to the level root (the git root, or your home folder) with its checksum; `uninstall` removes them, except files you edited or another entry still lists. The older 2.0.0 lockfile (workspace scope) keeps bundle-relative `path` entries and, for manifest-placed items, `installedPath`, which `uninstall` and `profile deactivate` remove; entries without it are removed by path routing.

Repository-scope VS Code and Copilot CLI targets keep their own `.github/` writer and are not affected.

Files stored executable in the bundle (a committed `100755` file is archived as `0755`) are installed executable by `install`, `install --lockfile`, `profile activate` and `update`, on every target and at both scopes, including the `.github/` writer. Execute permission is added wherever read permission is granted, so the result follows your umask (`0644` becomes `0755`). Every other file keeps the default mode, and an update that ships a file as non-executable clears its execute bits. `install --from <dir>` takes the bit from the files on disk. The install record stores `mode` for executable files only. On Windows, and on filesystems that do not allow the mode change (for example vfat/exFAT mounts), the mode is ignored without an error. Bundles that the hub assembles itself from `skills` and `awesome-copilot` sources record every file as non-executable, so their scripts are installed without the execute bit.

### Repository install record

At repository scope, installs are recorded in a format `3.0.0` file at the git root:

- `ai-primitives-hub.lock.json` (commit) or `ai-primitives-hub.local.lock.json` (local-only, listed in `.git/info/exclude`).
- One entry per bundle and tool: installing for `vscode` and `kiro` keeps both, and another version replaces that tool's entry, also when the bundle id ends with its version.
- An unreadable record stops the command with a `RECORD.*` error (exit 1) before anything is written; see `ai-primitives-hub explain <code>`.
- Older `prompt-registry*.lock.json` files are migrated first; see [Migrating older records](#migrating-older-records).
- Text output ends with `Record: <level> <path>`; `-o json` adds `level` and `records` (`data.lockfile` for `install`).

Commands:

- `uninstall` removes the target's entry and its files, keeps files another entry lists or that you edited (with a warning), and deletes an empty record. Without `--target` it is refused when several tools have the bundle. `uninstall --lockfile <record> --target <name>` removes only that target's entries.
- `update` updates every tool that has the bundle through its own target; `--target` narrows it to one. Tools that share files, such as `vscode` and `vscode-insiders` in `.github/`, move to the same version (`alsoUpdated`). `unknown` entries and sources without an installable release are listed in `skipped`.
- `install --lockfile <record>`, or a bare `install` in a repository with a record, replays every recorded tool at its version, in the commit mode of the file holding it. `unknown` entries are listed in `needsReinstall`, entries without a matching target in `skipped`. `--force` is required to replace existing files whose ownership cannot be established from the applicable install record or legacy lockfile. `--dry-run` is refused; use `status`.
- If replay or update cannot persist an entry, its payload writes are rolled back to their previous bytes and executable state; rollback failures name the affected paths and preserve the original error. If a sibling-record save fails after the target record was saved, the previous target record is restored before payload rollback. If record restoration itself fails, the new payload is retained to match the saved target record, and the error asks you to repair the records. This is best effort, not an atomic transaction. Merged MCP configuration is not covered by payload rollback: inspect the tool's MCP file after a failed record write.
- `status` lists one row per bundle and tool; `-o json` gives `level`, `records` and `entries`. It compares each entry's files with their recorded checksums: a file that is missing or edited since the install is listed under its entry (`missing:` or `edited:`) and in `entries[].changedFiles[]` (`path`, `state`: `missing` or `modified`), with one warning per entry and status `warning`. The `installed-files` check of `doctor` reports the same files, and names the bundles listed only in an older `prompt-registry.*` lockfile, whose files it does not check. Installing the bundle again restores missing files; edited ones need `--force`.
- A recorded source is used through the matching configured source (active hub first, then `source add`). Otherwise the recorded copy is used without credentials, and a `local` folder outside the repository is skipped.

A source from a shared hub records it as `hubId`. The top-level `hubs` map keeps the hub's import reference (`name`, `type`, `location`, and `ref` or `configFile`, never a credential) under a readable id such as `hub:github:github.com/acme/hub#main`, the same on every machine. Sources added with `source add`, and hubs that are only a local path, get none; unused `hubs` entries are dropped. A source belongs to one hub: installing it from another hub fails with `RECORD.HUB_CONFLICT` before anything is written. `status` shows `hub <id>` per entry.

The VS Code extension uses the same record under its editor's tool (`vscode`, `vscode-insiders`, `kiro` or `windsurf`):

- It changes only its own tool's entries. Changing another tool's entry shows `RECORD.CLI_MANAGED` with the CLI command to use; a bundle installed only for another tool can still be installed for this editor.
- Updates keep files you edited, move tools that share files together, and leave each tool one version. The repository view lists one item per bundle.
- It migrates the older files before its first change, as the CLI does.
- "Clean Up Stale Repository Bundles" offers entries whose files are all missing (never `unknown` ones) and removes only the entries.

### MCP servers

A bundle's `mcpServers` go into the tool's MCP file at the install level, such as `.vscode/mcp.json`, `.kiro/settings/mcp.json` or `~/.kiro/settings/mcp.json`. They are named `ai-primitives-hub:<owner>:<repo>:<collection>:<server>`, and `${env:VAR}` stays unresolved.

- The record lists the servers each entry wrote (`mcpServers[]`: `config`, `name`, `item`, `checksum`), since the file also holds servers you added yourself.
- Uninstall removes only the entry's servers. A server you changed is kept and reported (toggling `disabled` is not a change), and a server another entry lists stays. The file is deleted only when no server is left.
- Update removes servers the new version dropped and rewrites the rest.
- A server name already in the file and not recorded fails with `RECORD.MCP_CONFLICT` before any of the bundle's files are written, unless its definition is the one being installed, as a failed install leaves it. A file that is not plain JSON is never rewritten: install fails with `RECORD.MCP_CONFIG_UNREADABLE`, uninstall warns.
- An MCP file whose folder, or whose own symlink, leads outside the level root is refused with `RECORD.PATH_OUTSIDE_ROOT`. A rewrite keeps the file's permission bits.
- A tool with no MCP file at the level, such as Windsurf at repository level, gets no servers, with a warning.
- The record replaces the extension's `prompt-registry-mcp-tracking.json`: the first change at a level moves tracked servers into their entries and deletes the file. Servers with no entry, and user-level servers under WSL, stay tracked there.

### User install record

User installs are recorded in one file per machine, shared by the CLI and every VS Code profile: `$XDG_CONFIG_HOME/ai-primitives-hub/ai-primitives-hub.user.lock.json` (default `~/.config/ai-primitives-hub/`; on Windows `%USERPROFILE%\.config\ai-primitives-hub\`). It has the repository format, with paths relative to your home folder.

- User-scope `install`, `uninstall`, `update` and `install --lockfile` use it, as do `status` and a bare `install` outside a repository with a record.
- A bundle installed from one VS Code profile is installed for every profile. Each tool keeps one version, and uninstall keeps files you edited.
- A target folder outside your home folder, also through a symlink, is refused with `RECORD.PATH_OUTSIDE_ROOT` before anything is written.
- The CLI's old user lockfile, `ai-primitives-hub.lock.json` in the same folder, is imported once and never changed; workspace-scope targets still use it.
- Under WSL remote, and for linked `local-skills`, the extension keeps per-profile records.
- The CLI and the extension each read `XDG_CONFIG_HOME` from their own environment: a VS Code started from the Dock or Start menu does not see a value set only in your shell. The extension logs the path it uses.

### Migrating older records

For upgrade and rollback, see [Upgrading to 0.3.0: install records](../migration-guide.md#upgrading-to-030-install-records).

The first command that changes a level moves its older records into the new ones. Read-only commands (`status`, `doctor`, `update --dry-run`, `install --lockfile <older file>`, the extension's listings) never migrate.

- **Repository level.** `prompt-registry.lock.json` and `prompt-registry.local.lock.json` at the git root are merged into `ai-primitives-hub.lock.json` and `ai-primitives-hub.local.lock.json`, then deleted, with no backup. Each bundle keeps one entry: the new record's wins, else the higher version, and the other is listed in `versionConflicts`.
- **User level.** The CLI's old user lockfile is imported once (`importedUserLockfileAt`). The extension moves the current profile's user installs in under its tool; nothing moves under WSL or for linked `local-skills`.
- **The `unknown` tool.** Older entries do not name their tool, so they are recorded under `unknown` and need a reinstall. Installing the bundle for a tool replaces that entry and keeps its files; uninstalling a bundle with only `unknown` entries keeps the files. The extension refuses to move or switch the commit mode of such a bundle.
- **Report.** The CLI prints `Migrated <level> record:` before `Record:` (`data.migration` in `-o json`); the extension shows one notification.
- **Errors.** An unreadable older file stops the command with `RECORD.MALFORMED` and nothing is written. One that cannot be deleted after the save gives `RECORD.WRITE_FAILED` and is deleted by the next change.
- **`profile activate`.** `profile activate` and `profile deactivate` use the record for repository and user targets; workspace targets keep the old lockfile. Deactivate removes a bundle at whatever version the record holds. Bundles activated by an older release become `unknown` entries, which deactivate keeps and lists (`data.unknown`). Two targets of one type at one level are refused with `USAGE.INVALID_FLAG`. Output ends with `Record:` per level; `-o json` adds `data.records` and `data.migrations`.

## Plugin Create (CLI)

`ai-primitives-hub plugin create <name> [--path <dir>] [--collection <id>] [--description <text>] [--version <version>] [--author <name>]`

Writes `<dir>/<name>/plugin.json` (default `plugins/<name>/plugin.json`), an Agent Plugins 1.0.0 manifest with `$schema`, `name`, `version` (default `1.0.0`), `description` (default `A <name> plugin`) and an object `author` (default: the `USER` environment variable, else `Your Name`). The manifest passes `collection validate` as written.

- `<name>` must be 1–64 characters of lowercase letters, digits, `.` and `-`, start and end with a letter or digit, and contain no `--` or `..`. An invalid name fails with `PRIMITIVE.INVALID_NAME` and a suggested valid name, and nothing is written.
- An existing `plugin.json` is never overwritten; the command fails with `PRIMITIVE.ALREADY_EXISTS`.
- `--collection <id>` adds a `kind: plugin` item to `collections/<id>.collection.yml`. The collection is read before anything is written, so a missing or unreadable collection fails with `FS.COLLECTION_UPDATE_FAILED` and writes nothing. If writing the collection fails, the files the command created are removed.

See [Plugin Items](../author-guide/collection-schema.md#plugin-items) for the plugin layout.

## Security Rate (CLI)

`ai-primitives-hub security rate [path] [--findings <report.json>] [--fail-on <level>] [--report-json <file>] [--report-markdown <file>] [--overwrite] [-o <format>]`

Rates the collections (or skills) of a source checkout from a security scan: each bundle and the source get a 0-100 score, a risk band and a pass/fail gate. Without `--findings` the checkout is scanned with the [security scanner](./security-scanner.md), with the same rules as `security scan`; with `--findings` the findings of a scan report are rated instead.

- **Scan.** The checkout is scanned recursively for `.md` and `.markdown` files, documentation files included (they cost fewer points, see Score). Repository suppressions (`.markdown.ignore`) are ignored, so a rated repository cannot tune its own rating. An incomplete scan (for example an unreadable file) is reported and exits 65; no report file is written, so an incomplete scan never leaves a passing report behind.
- **Findings input.** `--findings` is the `--report-json` of `security scan`, or any JSON object with a `findings` array, or a bare array. Each finding needs `ruleId` (or `rule_id`), `file` and `severity` (`CRITICAL`, `HIGH`, `MEDIUM`, `LOW` or `INFO`); `confidence` (default `HIGH`), `title`, `line` and `recommendedFix` (or `recommended_fix`) are optional. Entries that lack a required field are skipped and counted in the output. Absolute `file` paths inside the checkout are made relative to it. A file that is not valid JSON, has no findings array, has entries but none usable, or is a report with `complete: false` exits 65. Findings whose path lies outside the checkout are ignored. `PATH` must be an existing directory, otherwise the command exits 64.
- **Bundles.** With `collections/*.collection.yml`, each collection is one bundle made of its collection file, its items (a `skill` or `plugin` item brings its whole folder) and its readme. Otherwise each `skills/<name>/SKILL.md` folder is a bundle. With neither, the whole repository is rated as one unit. `--collections-path` and `--skills-path` change the folders; paths that leave the checkout and symlinks are ignored with a warning.
- **Score.** Each finding costs points: severity (`CRITICAL` 40, `HIGH` 20, `MEDIUM` 8, `LOW` 3, `INFO` 0) times confidence (`HIGH` 1, `MEDIUM` 0.5, `LOW` 0.25) times the file context (primitive files 1, documentation 0.25, vendored code 0.1). The rules `INJ-002`, `HKS-008` and `MD-001`, which often match documentation, count 0.25. Repeats of the same rule in the same file count 1, 0.5, then 0.25. A bundle scores `round(100 * exp(-penalty / 40))`. The source score is the average of its bundles.
- **Risk.** `low` from 90, `medium` from 70, `high` from 40, otherwise `critical`.
- **Gate.** `--fail-on` (default `CRITICAL`; `none` disables) fails when any bundle scores below `CRITICAL` 40, `HIGH` 70, `MEDIUM` 90 or `LOW` 100. The exit code is 1 when the gate fails, 0 when it passes, 64 for invalid options, 65 for an incomplete scan or unreadable findings, and 74 for a failed write.
- **Reports.** `--report-json` writes `security-rating-report.json` (schema `security-rating-report.schema.json`, `schemaVersion` 1) and `--report-markdown` a summary suited to a job summary or pull-request comment. Existing files are not replaced unless `--overwrite` is set, and neither file is written when either already exists. The two paths must differ. `--repository` and `--commit` default to `GITHUB_REPOSITORY` and `GITHUB_SHA`; `--tag` defaults to `GITHUB_REF_NAME` only when `GITHUB_REF_TYPE` is `tag`, otherwise it is empty. `--scanner-name` records which scanner produced the findings (default `ai-primitives-hub-security`, or `unspecified` with `--findings`). `-o json|yaml|ndjson` prints the report in the standard envelope.
## Doctor Diagnostics (CLI)

`ai-primitives-hub doctor diagnostics [--primitives [--kinds <csv>] [--targets <csv>] [--scopes <csv>]] [--retain-workspace] [-v] [-o <format>]`

Without `--primitives`, the command runs an end-to-end smoke test in a throwaway workspace whose home, XDG and temp directories are sandboxed. With `--primitives`, it runs the primitive install matrix instead: fixture bundles are validated and built, then installed with `install --from` on every target type at user and repository scope, and uninstalled after a successful install. The bundles are:

- one bundle per primitive kind, including a spec-compliant Agent Plugin (root `plugin.json` with `$schema`, a nested skill, a root `mcp.json` and an executable script that uses `${PLUGIN_ROOT}`);
- two mixed-kind bundles: a portable mix (prompt, instruction, agent, skill, plugin, hook) and one with every kind. On a target that supports only some of a bundle's kinds, the expected outcome is a partial install of the supported items. The run installs with the default all-or-nothing behaviour, not the opt-in `install --skip-unsupported` ([#550](https://github.com/AmadeusITGroup/ai-primitives-hub/issues/550)), so these cases are a known gap;
- invalid plugin bundles (missing `$schema`, invalid `name`, string `author`, `plugin.json` outside the plugin root). They are never installed: each passes only when `collection validate` and `bundle build` both reject it with the documented message and no archive is written.

Beyond placement and clean uninstall, the run checks that a rejected install lists exactly the items of the kinds the target does not support, that executable files stay executable in the archive and after install (not applicable on Windows, which has no executable bit), and that an installed plugin's skills and MCP servers are projected for the target with `${PLUGIN_ROOT}` resolved.

- `--kinds`, `--targets` and `--scopes` (`user`, `repository`) take comma-separated values and narrow the cases. They are only valid with `--primitives`. A mixed bundle runs only when every kind it contains is selected. An unknown value, an empty list or a filter that matches no case fails with `USAGE.INVALID_FLAG` before anything is written.
- Each bundle and case is reported as `pass`, `known-gap` (a failure the product is known to have today, matched exactly) or `fail`. A known gap names the GitHub issue that tracks its fix, when there is one (`issue` in the JSON report). Known gaps that no longer occur are listed as unused (`[WARN]` in text output) and do not fail the run.
- A bundle's `I0` check carries the kind/route mismatch warnings of `collection validate` (see [Kind and Path](../author-guide/validation.md#kind-and-path)) as `warnings`; text output prints each one as a `warning:` line under its bundle. They do not change the outcome.
- The exit code is 0 when nothing fails, 1 otherwise. `-o json|yaml|ndjson` prints the full report; `--retain-workspace` keeps the workspace for inspection.

## Primitive governance (CLI)

`ai-primitives-hub primitive validate <path>... [--kind <kind>] [--policy <path>] [--report-path <path>] [-o <format>]`

This command always uses governance; `skill validate` remains legacy validation.
Paths are files or recursively searched directories inside the current repository
root. Kinds are `skill`, `agent`, `prompt`, `instruction` and `mcp-server`; filenames
are inferred unless `--kind` is supplied. Output formats are text, JSON, YAML and
NDJSON. Errors or report-write failures exit 1; warnings alone exit 0.

Add `--base-ref <commit> --head-ref <commit>` for PR mode, with full Git history
and the PR head checked out. Paths become optional (default: whole repository).
`--config <path>` selects the hub config for changed-source discovery (default:
`hub-config.yml`). Enabled GitHub sources added or modified by the PR are downloaded;
their collection-referenced primitives are checked regardless of profiles, including
arbitrarily named MCP files declared by item kind. Shared items are checked once
per path/kind; unreferenced files and unchanged sources are excluded. Downloads
reuse existing GitHub authentication, do not execute code and fail closed.

`PTH001` rejects missing or out-of-root paths and escaping/broken symlinks.
`MCP003` rejects invalid transport/input structures; `BOD001` warns on empty
Markdown bodies. Reports mark uninspected kinds **Not applicable**. See
[primitive validation](../author-guide/validation.md#primitive-governance-cli),
[safety checks](../author-guide/validation.md#primitive-safety-and-content-checks)
and the [rule catalogue](../author-guide/rule-catalogue.md).

## Bundle Management

### Collection governance (CLI)

`ai-primitives-hub collection validate --governance [--root <dir>] [--collection-file <path>...]`

Use `--policy <path>`, `--report-path <path>`, `--markdown-path <path>` and
`-o text|json|yaml|ndjson` for configuration and reports. `--check-releases
--repository owner/repo` enables publication verification (COL002); `--check-sources
[--config hub-config.yml] --repository owner/repo` verifies ownership against the
central `.config/sources/collection-index.yml`, relative to the directory containing
that hub config (COL004), without scanning other sources. Both files must come
from the same trusted registry revision.
Missing or malformed registry data fails the check; there is no remote-scan fallback.
`--base-ref <commit> --head-ref <commit>` enables PR scope and requires the head
checked out and full history. Default and explicit policies come from the merge
base; missing explicit policies and outside-repository paths fail CFG001.
Changed enabled GitHub hub sources are downloaded
and their collections validated. See [Collection Governance (CLI)](../author-guide/validation.md#collection-governance-cli).

| Command | Title | Description |
|---------|-------|-------------|
| `promptRegistry.viewBundle` | View Bundle Details | View detailed information about a bundle |
| `promptRegistry.updateBundle` | Update Bundle | Update a specific bundle to the latest version |
| `promptRegistry.uninstallBundle` | Uninstall Bundle | Remove an installed bundle |
| `promptRegistry.checkBundleUpdates` | Check for Bundle Updates | Check if updates are available for a bundle |
| `promptRegistry.updateAllBundles` | Update All Bundles | Update all installed bundles to their latest versions |
| `promptRegistry.manualCheckForUpdates` | Check for Updates (Manual) | Manually trigger an update check |
| `promptRegistry.enableAutoUpdate` | Enable Auto-Update | Enable automatic updates for a bundle |
| `promptRegistry.disableAutoUpdate` | Disable Auto-Update | Disable automatic updates for a bundle |

## Index & Search

| Command | Title | Description |
|---------|-------|-------------|
| `promptRegistry.searchPrimitives` | Search Primitives | Search indexed prompts, instructions, chat modes, agents, and skills |
| `promptRegistry.rebuildPrimitiveIndex` | Rebuild Primitive Index | Rebuild the shared primitive index from enabled sources, with progress in a notification and the AI Primitives Hub output channel |

Primitive search reads only a pre-built local index. It does not synchronize sources or rebuild the index. **Rebuild Primitive Index** is the explicit lifecycle operation that may access configured sources; it reports harvest, indexing, and embedding milestones in the **AI Primitives Hub** output channel and shows a completion or failure notification.

## Scope Management

Commands for managing bundle installation scope. These are available via context menu on installed bundles in the Registry Explorer.

| Command | Title | Description |
|---------|-------|-------------|
| `promptRegistry.moveToRepositoryCommit` | Move to Repository (Commit) | Move a user-scoped bundle to repository scope, tracked in Git |
| `promptRegistry.moveToRepositoryLocalOnly` | Move to Repository (Local Only) | Move a user-scoped bundle to repository scope, excluded from Git |
| `promptRegistry.moveToUser` | Move to User | Move a repository-scoped bundle to user scope |
| `promptRegistry.switchToLocalOnly` | Switch to Local Only | Change a repository bundle from commit to local-only mode |
| `promptRegistry.switchToCommit` | Switch to Commit | Change a repository bundle from local-only to commit mode |
| `promptRegistry.cleanupStaleLockfileEntries` | Clean Up Stale Repository Bundles | Remove install record entries whose files no longer exist |

### Move to Repository

Migrates a bundle from user scope to repository scope.

**Commands:**
- `promptRegistry.moveToRepositoryCommit` — Files tracked in version control
- `promptRegistry.moveToRepositoryLocalOnly` — Files excluded via `.git/info/exclude`

**Parameters:**
- `bundleId` — The ID of the bundle to move

**Requirements:** A workspace must be open.

### Move to User

Migrates a bundle from repository scope to user scope.

**Command:** `promptRegistry.moveToUser`

**Parameters:**
- `bundleId` — The ID of the bundle to move

The bundle becomes available across all workspaces after migration.

### Switch Commit Mode

Changes how a repository-scoped bundle interacts with Git.

**Commands:**
- `promptRegistry.switchToLocalOnly` — Exclude files from Git (adds to `.git/info/exclude`)
- `promptRegistry.switchToCommit` — Track files in Git (removes from `.git/info/exclude`)

**Parameters:**
- `bundleId` — The ID of the bundle

### Clean Up Stale Repository Bundles

Removes repository install record entries whose files no longer exist in the repository.

**Command:** `promptRegistry.cleanupStaleLockfileEntries`

This is useful when bundle files have been manually deleted but the install record still lists them. The command:
1. Migrates older `prompt-registry` files first, then finds entries whose files are all missing (never `unknown` or file-less entries)
2. Shows a confirmation dialog with the count of stale entries
3. Removes confirmed stale entries from the install record, without deleting files

## Source Management

| Command | Title | Description |
|---------|-------|-------------|
| `promptRegistry.addSource` | Add Source | Add a new bundle source |
| `promptRegistry.editSource` | Edit Source | Modify an existing source configuration |
| `promptRegistry.removeSource` | Remove Source | Delete a source from the registry |
| `promptRegistry.syncSource` | Sync Source | Synchronize bundles from a specific source |
| `promptRegistry.syncAllSources` | Sync All Sources | Synchronize bundles from all configured sources |
| `promptRegistry.toggleSource` | Toggle Source Enabled/Disabled | Enable or disable a source |

## Profile Management

| Command | Title | Description |
|---------|-------|-------------|
| `promptRegistry.createProfile` | Create New Profile | Create a new bundle profile |
| `promptRegistry.editProfile` | Edit Profile | Modify an existing profile |
| `promptRegistry.activateProfile` | Activate Profile | Activate a profile to install its bundles |
| `promptRegistry.deactivateProfile` | Deactivate Profile | Deactivate a profile |
| `promptRegistry.deleteProfile` | Delete Profile | Remove a profile |
| `promptRegistry.exportProfile` | Export Profile | Export a profile to a file |
| `promptRegistry.importProfile` | Import Profile | Import a profile from a file |
| `promptRegistry.listProfiles` | List All Profiles | Display all available profiles |
| `promptRegistry.toggleProfileView` | Toggle Favorites View | Switch between profile views |
| `promptRegistry.toggleProfileFavorite` | Toggle Favorite | Mark or unmark a profile as favorite |

## Hub Management

| Command | Title | Description |
|---------|-------|-------------|
| `promptregistry.importHub` | Import Hub | Import a hub configuration |
| `promptregistry.listHubs` | List Hubs | Display all configured hubs |
| `promptregistry.syncHub` | Sync Hub | Synchronize with a hub |
| `promptregistry.deleteHub` | Delete Hub | Remove a hub configuration |
| `promptregistry.switchHub` | Switch Hub | Switch to a different hub |
| `promptregistry.exportHubConfig` | Export Hub Configuration | Export hub configuration to a file |
| `promptregistry.openHubRepository` | Open Hub Repository | Open the hub's repository in a browser |
| `promptregistry.contributeToHub` | Contribute to Hub (Fork, Clone & Open Visual Editor) | Fork and clone the active GitHub-connected hub, check out a branch, and open `hub-config.yml` in the Visual Editor (Artifactory hubs are read-only and excluded) |
| `promptregistry.openHubVisualEditor` | Open Hub Configuration in Visual Editor | Open `hub-config.yml` in the Visual Master-Detail Custom Editor |
| `promptregistry.validateHubConfig` | Validate Hub Configuration (Sources, Catalogs & Profiles) | Run static and deep source/bundle validation on `hub-config.yml` |
| `promptregistry.touchHubUpdatedAt` | Hub Config: Update Timestamp (updatedAt) | Update `metadata.updatedAt` in `hub-config.yml` to the current ISO-8601 timestamp |
| `promptregistry.addHubSource` | Hub Config: Add Source | Guided wizard to add a source to `hub-config.yml` |
| `promptregistry.discoverHubSourceBundles` | Hub Config: Discover Source Bundles | Probe a hub source and cache its discovered bundle catalog |
| `promptregistry.addHubProfile` | Hub Config: Add Profile | Guided wizard to add a profile to `hub-config.yml` |
| `promptregistry.addHubProfileBundle` | Hub Config: Add Bundle to Profile | Pick or add a bundle to a hub profile with automatic source-type prefixing |
| `promptregistry.submitHubPullRequest` | Hub Config: Commit & Create Pull Request | Commit `hub-config.yml`, push to fork, and open a Pull Request against the upstream hub repository |
| `promptregistry.refreshHubPullRequestStatus` | Hub Config: Refresh Pull Request Status | Refresh the active Pull Request and CI check-run status |
| `promptregistry.openHubPullRequest` | Hub Config: Open Pull Request in Browser | Open the active Pull Request or upstream hub repository in the browser |

## Hub Profile Management

| Command | Title | Description |
|---------|-------|-------------|
| `promptregistry.listHubProfiles` | List Hub Profiles | Display profiles from a hub |
| `promptregistry.browseHubProfiles` | Browse Hub Profiles | Browse available hub profiles |
| `promptregistry.viewHubProfile` | View Hub Profile | View details of a hub profile |
| `promptregistry.activateHubProfile` | Activate Hub Profile | Activate a hub profile |
| `promptregistry.deactivateHubProfile` | Deactivate Hub Profile | Deactivate a hub profile |
| `promptregistry.showActiveProfiles` | Show Active Hub Profiles | Display currently active hub profiles |
| `promptregistry.checkForUpdates` | Check Hub Profile for Updates | Check for updates to a hub profile |
| `promptregistry.viewProfileChanges` | View Hub Profile Changes | View changes in a hub profile |
| `promptregistry.syncProfileNow` | Sync Hub Profile Now | Immediately sync a hub profile |
| `promptregistry.reviewAndSyncProfile` | Review and Sync Hub Profile | Review changes before syncing |
| `promptregistry.viewSyncHistory` | View Hub Profile Sync History | View synchronization history |
| `promptregistry.rollbackProfile` | Rollback Hub Profile | Revert to a previous profile state |
| `promptregistry.clearSyncHistory` | Clear Hub Profile Sync History | Clear the sync history |

## Collection & Validation

| Command | Title | Description |
|---------|-------|-------------|
| `promptRegistry.createCollection` | Create New Collection | Create a new prompt collection |
| `promptRegistry.validateCollections` | Validate Collections | Validate collection YAML files including file references and duplicate detection |
| `promptRegistry.validateApm` | Validate APM Package | Validate an APM package |
| `promptRegistry.listCollections` | List All Collections | Display all collections |
| `promptregistry.contributeToCollection` | Contribute to Collection (Fork, Clone & Open Visual Editor) | Fork and clone a GitHub-backed collection repository from a Marketplace tile or Explorer item, check out a branch, and open the target `.collection.yml` in the Visual Collection Editor (Artifactory sources are read-only and excluded) |
| `promptregistry.openCollectionVisualEditor` | Open Collection in Visual Editor | Open a `.collection.yml` manifest in the Visual Master-Detail Custom Editor |
| `promptregistry.openCollectionYamlBeside` | Collection: Open Split YAML View | Open the raw `.collection.yml` file in a split editor beside the Visual Collection Editor |
| `promptregistry.createNewCollectionVisual` | Collection: Create New Collection (Visual) | Create a new `.collection.yml` manifest (with starter README) and open it in the Visual Collection Editor |
| `promptregistry.duplicateCollectionVisual` | Collection: Duplicate Collection | Duplicate an existing collection under a new ID |
| `promptregistry.deleteCollectionVisual` | Collection: Delete Collection | Delete a `.collection.yml` manifest from the workspace |
| `promptregistry.addCollectionItemVisual` | Collection: Create or Add Primitive Item | Open the Visual Collection Editor on the Create/Add Primitive wizard |
| `promptregistry.scaffoldMissingCollectionFile` | Collection: Create Missing Referenced File | Scaffold a missing referenced item or README file on disk from template |
| `promptregistry.openCollectionItemFile` | Collection: Open Referenced Primitive File | Open a collection item's referenced primitive file beside the active editor |
| `promptregistry.bumpCollectionVersion` | Collection: Bump Version (Patch / Minor / Major) | Increment a collection's semantic version (`patch`, `minor`, or `major`) |
| `promptregistry.submitCollectionPullRequest` | Collection: Commit & Create Pull Request | Validate collections, stage modified `.collection.yml` and primitive files, push to fork, and open a Pull Request against upstream |
| `promptregistry.refreshCollectionPullRequestStatus` | Collection: Refresh Pull Request Status | Refresh the active collection Pull Request and CI check-run status |
| `promptregistry.openCollectionPullRequest` | Collection: Open Pull Request in Browser | Open the active collection Pull Request or upstream repository in the browser |

## Scaffolding & Resources

| Command | Title | Description |
|---------|-------|-------------|
| `promptRegistry.scaffoldProject` | Scaffold Project | Create a new project from a template |
| `promptRegistry.addResource` | Add Resource | Add a prompt, instruction, agent, or skill |

### Cross-Platform Path Handling

The scaffold command normalizes path separators to forward slashes before checking for the `templates/scaffolds` directory, ensuring correct template resolution on Windows where backslash separators are used.

## Settings & Configuration

| Command | Title | Description |
|---------|-------|-------------|
| `promptRegistry.exportSettings` | Export Settings | Export extension settings to a file |
| `promptRegistry.importSettings` | Import Settings | Import extension settings from a file |
| `promptRegistry.openSettings` | Open Settings | Open extension settings |

## Authentication & Access

| Command | Title | Description |
|---------|-------|-------------|
| `promptregistry.forceGitHubAuth` | Force GitHub Authentication | Force re-authentication with GitHub |

## Utilities

| Command | Title | Description |
|---------|-------|-------------|
| `promptregistry.openItemRepository` | Open Repository | Open an item's repository in a browser |
| `promptRegistry.resetFirstRun` | Reset First Run | Reset first-run state to re-trigger hub selection dialog |

## See Also

- [Settings Reference](./settings.md) — Extension configuration options
- [Getting Started](../user-guide/getting-started.md) — Installation and first steps
