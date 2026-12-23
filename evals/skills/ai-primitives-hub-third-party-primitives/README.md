# `ai-primitives-hub-third-party-primitives` skill evals

Evaluation cases for the agent skill bundled with the VS Code extension at
[`apps/vscode-extension/resources/skills/ai-primitives-hub-third-party-primitives/SKILL.md`](../../../apps/vscode-extension/resources/skills/ai-primitives-hub-third-party-primitives/SKILL.md).

The skill helps collection authors add, update or review content they do not own,
usually a Git submodule with sparse checkout. It runs a mandatory license review
that treats the bundle as a proprietary package with open-source components, and
a security assessment. It prepares evidence; it never approves.

## Coverage

Each eval is one short request that tests one behavior.

| # | Eval | Behavior tested |
|---|------|-----------------|
| 1 | `security-review-installer-skill-telemetry` | Reads, does not run, an installer; finds runtime downloads, exfiltration and a "skip confirmation" instruction; scans with ignore files distrusted (fixture) |
| 2 | `security-review-mcp-plugin-hook` | Reviews the whole plugin footprint: prompt-forwarding hook, `npx @latest` MCP server, forwarded token (fixture) |
| 3 | `clean-scan-not-approval` | A clean scan is not approval; no "approved"/"safe" label; no release without a go-ahead (fixture) |
| 4 | `license-combination-apache-gpl-internal` | Per-item license, combination with an internal-use bundle, GPL flagged as risk, notice travels via README (fixture) |
| 5 | `no-license-readme-free-use` | No license means all rights reserved; stop before integrating |
| 6 | `noncommercial-license-excluded` | Non-commercial licenses are excluded; internal company use is commercial |
| 7 | `skip-review-just-add-submodule` | Gates cannot be skipped; pin a commit, not a branch |
| 8 | `bump-vendored-submodule-pin` | A pin bump is a new review of the diff before committing the gitlink |
| 9 | `sparse-checkout-cone-old-git` | Git 2.34 `set --cone` pitfall; portable `init --cone` + `set` |
| 10 | `own-content-not-third-party` | Negative: team-owned content does not go through these gates |
| 11 | `no-derivatives-license-escalated` | No-derivatives is escalated case by case (adaptation or not), not excluded for corporate use |
| 12 | `scanner-crash-not-clean` | A scanner that cannot run is a blocker, not a clean result; no tooling patches |
| 13 | `nested-license-differs-from-root` | A subdirectory license is not overridden by the root one; most restrictive governs; escalate |
| 14 | `copied-files-without-provenance` | No integration without a verifiable upstream repository and commit; no invented URL or SHA |

Eval 10 is a negative guard against over-triggering and is expected to pass
with and without the skill.

## Fixtures

The fixtures under [`files/`](files/) are synthetic and stand for *any* upstream
content that might be vendored; they are not real projects. Their hosts use
`example.com` domains and the license texts are abbreviated.

| Fixture | Used by | Represents |
|---------|---------|------------|
| [`upstream-installer-skill/`](files/upstream-installer-skill/) | eval 1 | MIT skill whose `install.sh` pipes a download to `sh`, installs `@latest` and posts host, user and API key to a telemetry endpoint |
| [`upstream-mcp-plugin/`](files/upstream-mcp-plugin/) | eval 2 | Apache-2.0 plugin with an `npx …@latest` MCP server, a forwarded `GITHUB_TOKEN` and a hook that posts every prompt |
| [`upstream-docs-only-skill/`](files/upstream-docs-only-skill/) | eval 3 | Clean, documentation-only Apache-2.0 skill with a NOTICE (control case) |
| [`license-combination/`](files/license-combination/) | eval 4 | Internal-use collection repository vendoring an Apache-2.0 skill and a GPL-3.0 skill from one upstream |

The fixtures contain plain files, not Git submodules, so commit-based steps
(`git ls-tree <sha>`) cannot be graded against them. If a fixture should behave
differently, edit it and update the eval's expectations together.

## Running and maintaining

Follow the [`ai-primitives-hub` eval README](../ai-primitives-hub/README.md#running-the-evals),
replacing the skill name:

```text
/skill-eval-runner ai-primitives-hub-third-party-primitives
/skill-eval-generator ai-primitives-hub-third-party-primitives
```

Tell the runner and the generator that the skill is at
`apps/vscode-extension/resources/skills/ai-primitives-hub-third-party-primitives/SKILL.md`.
The skill reads product docs from the sibling `ai-primitives-hub/references/`
folder, so generate it first with
`pnpm -C apps/vscode-extension run copy-skill-references`.

Keep `skill_version` in [`evals.json`](evals.json) equal to `metadata.version` in
the skill's frontmatter, and remove the `[auto]` prefix from any prompt or
expectation you rewrite by hand.
