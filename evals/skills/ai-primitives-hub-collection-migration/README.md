# `ai-primitives-hub-collection-migration` skill evals

Evaluation cases for the agent skill bundled with the VS Code extension at
[`apps/vscode-extension/resources/skills/ai-primitives-hub-collection-migration/SKILL.md`](../../../apps/vscode-extension/resources/skills/ai-primitives-hub-collection-migration/SKILL.md).

The skill moves a collection repository off `@prompt-registry/collection-scripts`
or an outdated CLI onto the current scaffold and the latest stable
`@ai-primitives-hub/cli`. It keeps custom automation and vendored submodules, and
it converts legacy chatmodes only with the author's agreement.

## Coverage

| # | Eval | Behavior tested |
|---|------|-----------------|
| 1 | `outdated-scaffold-and-custom-workflow` | Verified npm `latest` over a lagging scaffold; custom runner, token and workflow kept; plan only |
| 2 | `unsupported-publish-command` | No invented `bundle publish`; scaffold release flow; IDs and paths with spaces |
| 3 | `offline-latest-version` | Missing registry and scaffold evidence blocks the migration |
| 4 | `release-validation-and-failures` | Release paths, warnings and failures; mocked release only |
| 5 | `chatmode-conversion-offer-frontmatter` | Offers agent conversion keeping all frontmatter; skill as an option; asks first (fixture) |
| 6 | `uninitialized-submodule-not-content-bug` | Missing submodule file is not a content bug; CI init; gap handed to the third-party skill (fixture) |
| 7 | `retire-legacy-package-no-fallback` | Old package removed, commands mapped, custom CI kept (fixture) |
| 8 | `node-engine-below-cli-requirement` | Finds every Node 18 pin and aligns it with verified `engines`; no silent system change (fixture) |
| 9 | `bundled-scaffold-may-lag-latest` | Extension-bundled scaffold is not proof of the latest CLI |
| 10 | `general-usage-question-handoff` | Negative: usage question goes to the `ai-primitives-hub` skill |
| 11 | `chat-mode-kind-not-blocking` | `chat-mode` still validates; conversion offered, not required; `chatmode` is the rejected spelling |

Evals 1–4 were written by hand with the original skill and have no `[auto]`
prefix; regeneration keeps them unchanged.

## Fixtures

[`files/node18-collection-repo/`](files/node18-collection-repo/) (eval 8) pins
Node 18 in three places — `package.json` `engines`, `.nvmrc` and the
`setup-node` step of `.github/workflows/validate.yml` — so the eval can check
that every pin is found.

[`files/legacy-collection-repo/`](files/legacy-collection-repo/) is a minimal
legacy repository: `@prompt-registry/collection-scripts` with Node 18, a publish
workflow on a self-hosted runner with an app token and `npx publish-collections`,
an unrelated docs-index workflow, a `kind: chatmode` item, and a vendored path
represented by `.gitmodules` plus a placeholder directory, without sparse
checkout or an init script. The copied fixture cannot represent the submodule's
gitlink, so eval 6 checks that the response verifies the real repository state
rather than assuming submodule commands can run in the copy. Its workflows are
not run by this repository's CI.

With the current CLI, `collection validate` on a copy reports the deprecated
`chatmode` kind and the missing submodule file; evals 5 and 6 quote that output.
To refresh it, maintainers can rerun the command below. This is a
repository-maintainer task, not setup guidance for collection authors. From the
Hub repository root, first build its CLI packages with
`pnpm -C packages -r build`:

```bash
tmp=$(mktemp -d) && cp -r evals/skills/ai-primitives-hub-collection-migration/files/legacy-collection-repo/. "$tmp"
(cd "$tmp" && git init -q && node "$OLDPWD/packages/cli/bin/ai-primitives-hub.js" collection validate)
```

This copy reproduces the validation output only. Running `git init` in it does
not recreate the submodule gitlink, so it is not a fixture for executing
submodule recovery commands.

## Running and maintaining

Follow the [`ai-primitives-hub` eval README](../ai-primitives-hub/README.md#running-the-evals),
replacing the skill name:

```text
/skill-eval-runner ai-primitives-hub-collection-migration
/skill-eval-generator ai-primitives-hub-collection-migration
```

Tell the runner and the generator that the skill is at
`apps/vscode-extension/resources/skills/ai-primitives-hub-collection-migration/SKILL.md`.
Several cases depend on live npm metadata; record the CLI version a run used when
you compare results.

Keep `skill_version` in [`evals.json`](evals.json) equal to `metadata.version` in
the skill's frontmatter, and remove the `[auto]` prefix from any prompt or
expectation you rewrite by hand.
