# Collection Scripts Library

The AI Primitives Hub provides a shared npm package `@prompt-registry/collection-scripts` that contains all the scripts needed for building, validating, and publishing Copilot prompt collections.

## Installation

### Quick Setup

The `@prompt-registry/collection-scripts` package is now available on npmjs.com:

```bash
# Install the package
npm install @prompt-registry/collection-scripts
```

### GitHub Actions

In GitHub Actions, no special configuration is needed since the package is on npmjs:

```yaml
- name: Install dependencies
  run: npm ci
```

## Usage in Collection Repositories

### NPM Scripts

The scaffolded repositories automatically include the necessary npm scripts:

```json
{
  "scripts": {
    "validate": "validate-collections",
    "validate:verbose": "validate-collections --verbose",
    "build-collection-bundle": "build-collection-bundle",
    "publish-collections": "publish-collections",
    "list-collections": "list-collections",
    "compute-collection-version": "compute-collection-version",
    "skill:create": "create-skill",
    "build": "build-collection-bundle",
    "publish": "publish-collections"
  }
}
```

### Common Tasks

```bash
# Validate all collections
npm run validate

# Build a specific collection bundle
npm run build-collection-bundle -- --collection-file collections/my.collection.yml --version 1.0.0

# Publish affected collections (used in CI)
npm run publish-collections

# Create a new skill
npm run skill:create my-new-skill
```

## Evaluation Summaries and Reports

Both `build-collection-bundle` and `publish-collections` accept optional
evaluation inputs. For a direct build, pass `--eval-inputs <file>` and, when a
GitHub release is being prepared, `--release-tag <tag>`:

Eval inputs are trusted CI-produced files; TOCTOU races and hard links are not defended against.

```bash
npm run build-collection-bundle -- --collection-file collections/example.collection.yml \
  --version 1.0.0 --eval-inputs ci/eval-inputs.json --release-tag example-v1.0.0
```

For CI publishing, pass the same inputs file; `publish-collections` uses each
collection's computed release tag:

```bash
npm run publish-collections -- --eval-inputs ci/eval-inputs.json
```

The inputs file is JSON with `schemaVersion: 1` and a `collections` object keyed
by collection id. Each collection maps skill item ids to one of two inputs:

```json
{
  "schemaVersion": 1,
  "collections": {
    "example": {
      "demo": {
        "summary": "summaries/demo.json",
        "report": "reports/demo.html"
      }
    }
  }
}
```

`summary` points to either a full summary document (`schemaVersion` and
`items`, as produced by `eval summarize`) containing the requested item, or
that item's summary object (the value at `items.<item-id>`). The full document
matches the public schema at `packages/core/src/public/schemas/eval-summary.schema.json`.
The item must include the framework name and version. Any evaluation framework
can provide results without a Hub-specific converter.

For example, a summary item can contain:

```json
{
  "kind": "skill",
  "framework": { "name": "example-evaluator", "version": "1.0" },
  "suite": { "evalCount": 1, "sha256": "example-hash" },
  "latest": {
    "iteration": 1,
    "date": "2026-01-01",
    "evalsRun": 1,
    "harness": "example",
    "models": [],
    "passRate": { "withItem": 1, "baseline": null, "previous": null },
    "blindComparison": null,
    "usage": { "totalTokens": null, "durationSeconds": null },
    "reportUrl": null
  },
  "history": []
}
```

Readers ignore unknown summary fields. Additive fields retain `schemaVersion: 1`;
breaking changes require a new schema version. The contract accepts all primitive
kinds, although collection evaluation currently supports skills only.
An optional framework URL must use `https://`, with no whitespace or userinfo
and only a numeric port if one is specified.

The built-in `skill-eval` workspace converter is selected with the alternate
input form:

```json
{
  "schemaVersion": 1,
  "collections": {
    "example": {
      "demo": {
        "format": "skill-eval",
        "workspace": "workspaces/demo",
        "harness": "local-runner",
        "frameworkVersion": "1.0.0",
        "report": "reports/demo.html"
      }
    }
  }
}
```

Paths for summaries, workspaces, and reports are relative to the inputs file and
must resolve within its directory, including through symbolic links. The
`evals.path` in the collection manifest remains repository-root relative. A
missing collection entry is optional; unknown item ids, invalid summaries, and
unsupported formats fail the build. Input collection ids absent from the
readable repository collections are reported as warnings. Unreadable or invalid
collection files are skipped, with one warning that collection IDs could not be
fully verified; unmatched-ID warnings may therefore include false positives.
`--release-tag` without `--eval-inputs` is ignored with a warning.

The summary is embedded under `evals` in `deployment-manifest.yml`. Governed
bundles include declared cases at `metadata/evals/<item-id>/...` as non-
installable metadata; legacy builds emit the cases as separate assets, but
publishing requires a governed release.
Case bytes are captured by the release planner: governed builds use the release
revision, while legacy compatibility builds use their working-tree snapshot.
Summary hashes are checked against those exact planned bytes, not a second
checkout read.
Reports are also separate release assets, not ZIP contents. Reports smaller than
1 KB, missing reports, unreadable reports, and paths that are not regular files
are skipped with a warning and a null `reportUrl`. Otherwise a GitHub release
download URL is added when the repository and release tag are available.
Without a release tag or a GitHub origin, the report asset is still emitted but
the summary has no report URL and a warning is emitted.

## GitHub Actions Integration

The scaffolded GitHub Actions automatically use the npm package:

```yaml
- name: Validate collections
  run: npm run validate -- --output-markdown validation-comment.md

- name: Publish affected collections
  run: npx publish-collections
```

## VS Code Extension Integration

The AI Primitives Hub VS Code extension uses the same validation logic as the CLI tools, ensuring consistent behavior between the extension and command-line tools.

## Available Commands

| Command | Description |
|---------|-------------|
| `validate-collections` | Validate collection YAML files |
| `validate-skills` | Validate skill folders against Agent Skills spec |
| `build-collection-bundle` | Build a collection bundle ZIP |
| `compute-collection-version` | Compute next version from git tags |
| `detect-affected-collections` | Detect collections affected by file changes |
| `generate-manifest` | Generate deployment manifest |
| `publish-collections` | Build and publish affected collections |
| `list-collections` | List all collections in repo |
| `create-skill` | Create a new skill directory (interactive wizard) |

## Programmatic API

You can also use the library directly in your code:

```typescript
import {
  validateCollectionFile,
  validateAllCollections,
  listCollectionFiles,
  generateBundleId
} from '@prompt-registry/collection-scripts';

// Validate a single collection
const result = validateCollectionFile(repoRoot, 'collections/my.collection.yml');

// List all collections
const collections = listCollectionFiles(repoRoot);

// Generate a bundle ID
const bundleId = generateBundleId('owner/repo', 'my-collection', '1.0.0');
```

## Migration from Local Scripts

If you have an existing repository with local scripts:

1. Remove the `scripts/lib/` directory
2. Update `package.json` to include the npm dependency
3. Update npm scripts to use CLI commands directly
4. The GitHub Actions will automatically use the npm package via `npx`

## Benefits

- **Single Source of Truth**: All repositories use the same validation logic
- **Automatic Updates**: Bug fixes and improvements are available via npm updates
- **Consistency**: Identical behavior between CLI, CI/CD, and VS Code extension
- **Maintenance**: Centralized code reduces duplication and maintenance burden
