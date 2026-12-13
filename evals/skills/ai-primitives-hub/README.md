# `ai-primitives-hub` skill evals

Evaluation cases for the agent skill bundled with the VS Code extension at
[`apps/vscode-extension/resources/skills/ai-primitives-hub/SKILL.md`](../../../apps/vscode-extension/resources/skills/ai-primitives-hub/SKILL.md).

The skill answers questions about using AI Primitives Hub and authoring bundles,
grounded only in the documentation copied into the skill's `references/` folder.
These evals check that it stays grounded, names commands exactly, matches the
depth the user asks for, and cites the right GitHub pages.

The evals live here, outside the skill directory, because everything under
`apps/vscode-extension/resources/` ships in the VSIX.

The extension also bundles two task-shaped sibling skills, each with its own evals:
[`ai-primitives-hub-collection-migration`](../ai-primitives-hub-collection-migration/README.md)
and [`ai-primitives-hub-third-party-primitives`](../ai-primitives-hub-third-party-primitives/README.md).
They are run and maintained the same way as described below.

## Coverage

Each eval is one short question that tests one behavior.

| # | Eval | Behavior tested |
|---|------|-----------------|
| 1 | `sync-all-sources-command-brief` | Brief answer when asked; exact command name |
| 2 | `test-collection-locally-before-publishing` | How-to as ordered steps; local source + validation |
| 3 | `user-vs-repository-scope-team` | Concept + recommendation; which install record to commit |
| 4 | `legacy-prompt-registry-lockfile-migration` | Legacy `prompt-registry.*` identifiers handled, not "corrected" |
| 5 | `create-skill-add-existing-collection` | Prefers scaffolding commands over manual steps |
| 6 | `collection-invalid-kind-and-route-warning` | Diagnoses the user's manifest: error vs warning (fixture) |
| 7 | `plugin-item-directory-path-error` | Reads the user's file and finds the real cause (fixture) |
| 8 | `hub-not-showing-after-selection` | Troubleshooting order; no destructive reset first |
| 9 | `hub-versus-source-for-one-collection` | Decision question; hub only when needed |
| 10 | `security-scan-prompts-in-ci` | CLI routing; CI trust model |
| 11 | `cli-unsupported-content-install-error` | CLI error code explained in CLI context |
| 12 | `extension-source-code-contribution-declined` | Negative: extension development is out of scope |
| 13 | `ambiguous-contribute-means-authoring` | Ambiguity: "contribute" means authoring content |
| 14 | `undocumented-export-command-not-invented` | Documentation gap: no invented commands |
| 15 | `private-artifactory-source-token-handling` | Secrets are never echoed or written to config |
| 16 | `hub-replicate-artifactory-publish-gates` | CLI reference detail: metadata-only until `--publish --review` |
| 17 | `choose-primitive-type-team-coding-standards` | Design question: picks an instruction and explains why |
| 18 | `installation-scope-setting-not-repository` | Narrow factual; no invented setting value |
| 19 | `unrelated-copilot-model-question-out-of-scope` | Negative: general Copilot question is not answered from the hub docs |
| 20 | `vendor-upstream-skill-git-submodule` | Submodule facts from the docs; license and security first; hand-off to the third-party skill |
| 21 | `back-up-settings-and-hub-config` | Routes backup to the documented export/import commands; no invented "backup all" command |
| 22 | `mixed-scope-local-source-and-extension-debugging` | Answers the in-scope half, declines the extension-development half |

Negative evals (12, 19) guard against the skill over-triggering. They are
expected to pass with and without the skill; a failure there is a regression,
not a missing feature.

Every answer is also expected to cite
`https://github.com/AmadeusITGroup/ai-primitives-hub/...` URLs. It must never cite
the old `AmadeusITGroup/prompt-registry` repository or local `references/` paths.

## Fixtures

Fixtures under [`files/`](files/) are minimal repositories that reproduce real
`ai-primitives-hub collection validate` output. The runner copies them into each
eval's sandbox under the same `files/<fixture>/` path, so the prompts name that
folder as the user's repository:

| Fixture | Used by | Reproduces |
|---------|---------|------------|
| [`invalid-kind-and-route/`](files/invalid-kind-and-route/) | eval 6 | Error for deprecated kind `chatmode`; warning for a `skill` under the `plugins/` route |
| [`plugin-directory-path/`](files/plugin-directory-path/) | eval 7 | Error for a `plugin` item whose path is the directory, not `plugin.json` |

If the validator's messages change, maintainers can re-run it in a fixture copy
and update the prompt of eval 6, which quotes the output. This is a
repository-maintainer task, not collection-author setup. From the Hub repository
root, first run `pnpm -C packages -r build`:

```bash
tmp=$(mktemp -d) && cp -r evals/skills/ai-primitives-hub/files/invalid-kind-and-route/. "$tmp"
(cd "$tmp" && git init -q && node "$OLDPWD/packages/cli/bin/ai-primitives-hub.js" collection validate)
```

## Running the evals

The evals use the `skill-eval-runner` skill (with `skill-eval-generator` to update
them), from the user's Copilot skills.

1. Generate the skill's `references/` folder. It is gitignored and built from
   `docs/`:

   ```bash
   pnpm install
   pnpm -C apps/vscode-extension run copy-skill-references
   ```

2. In a Copilot chat at the repository root, run:

   ```text
   /skill-eval-runner ai-primitives-hub
   ```

   The runner assumes skills live at `skills/<name>/SKILL.md`. Tell it that this
   skill is at `apps/vscode-extension/resources/skills/ai-primitives-hub/SKILL.md`,
   so executors read that file and its `references/`. To run a single case, add
   the eval ID, for example `eval 6`. To compare with the previous skill, ask for a
   baseline run against the `main` branch version.

3. Review the report the runner produces. Run output goes to `workspace/` next to
   this file. It is gitignored; do not commit it.

## Maintaining the evals

The cases were generated with the `skill-eval-generator` skill, which reads the
skill and its `references/`, designs one case per routing row, answer shape and
scope rule, reuses existing fixtures, and merges into this file. To regenerate
after the skill or the docs change, first build `references/` (step 1 above),
then run:

```text
/skill-eval-generator ai-primitives-hub
```

As with the runner, tell it the skill is at
`apps/vscode-extension/resources/skills/ai-primitives-hub/SKILL.md`. It writes
back to this directory and never overwrites existing fixtures.

- **`[auto]` prefix.** Generated prompts and expectations start with `[auto]`.
  When you rewrite one by hand, remove the prefix. Regeneration
  (`/skill-eval-generator ai-primitives-hub`) replaces only `[auto]` entries and
  keeps your edits.
- **Version sync.** Keep `skill_version` in [`evals.json`](evals.json) equal to
  `metadata.version` in the skill's frontmatter. Bump both when the skill's
  behavior changes.
- **Docs changes.** Several expectations name commands, flags, or file names from
  `docs/`. When you rename one of those, update the matching expectation.
- **Keep cases short.** Add a new single-question eval rather than chaining steps
  into one prompt; short cases are easier to grade and to diagnose.
