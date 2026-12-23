# Security review

Third-party primitives get a stricter review than content your team writes.
You did not write them, they can change upstream, and agents act on them with the
user's permissions. The review produces a decision per item and the evidence for
the security function. It does not approve anything.

Do not execute upstream scripts, installers, launchers, hooks or MCP servers
during the review. Read them.

## 1. Inventory the bundled footprint

`skill` and `plugin` items ship the entire parent directory of their selected
path (`dirname(item.path)`). For example, a plugin item pointing at
`plugins/repo-helper/plugin.json` ships `plugins/repo-helper/`, including
sibling hooks, scripts and configuration. Other kinds ship their selected
file. List the full footprint, with file modes, at the pinned commit:

```bash
git -C vendor/<name> ls-tree -r <sha> -- <selected directories/files>
```

Use the same full directory paths for skill and plugin items in the scanner and
manual-review commands below; do not assess only `SKILL.md` or `plugin.json`.

Mark for manual review:

- files with mode `100755` (executable) and any `.sh`, `.ps1`, `.bat`, `.py`,
  `.js`, `.mjs`, `.ts`, `.rb` or `.go` file;
- binaries, archives and model or media files;
- hooks, `plugin.json`, `mcp.json` and other MCP server configurations;
- `.claude/settings*.json` and other agent configuration;
- symbolic links, and files that are Git LFS pointers (check `.gitattributes`
  for `filter=lfs`).

## 2. Run the static scanner

```bash
ai-primitives-hub security scan <selected directories/files> --include-doc-files --ignore-trust none
```

`--include-doc-files` also scans `README.md` and `CHANGELOG.md`, which agents may
read. Add `--report-json` or `--report-markdown` with a path to keep a report for
the assessment. `--ignore-trust none` keeps `.markdown.ignore` and
`.markdown-file.ignore` files inside the reviewed tree from hiding findings or
files; those files are third-party content too.

The scanner checks Markdown and supported Claude configuration statically. It
does not execute files, follow symbolic links, access the network, inspect
scripts or binaries, or replace human review. Its findings are leads:

- triage every CRITICAL and HIGH finding, and record whether it is a real risk,
  documentation of a risk, or a false positive, with the reason;
- do not suppress findings in the collection repository to make a scan pass;
- a clean scan does not show that the content is safe.

If the scanner fails to run, record the exact command, the error and the CLI
and Node versions. Do not install unrelated packages or edit the CLI to make it
run. Review every file of the footprint by hand (section 3), mark the item
"pending scanner run" in the assessment, and list the failed scan as a blocking
item. Fix the environment (for example `npm ci` with the declared CLI version
on a supported Node) and rerun before the item can become a candidate.

## 3. Review by hand

Read each marked file and the primitive's instructions. Search the selected paths
to find candidates quickly, then read the surrounding code:

```bash
git -C vendor/<name> grep -n -iE 'curl|wget|invoke-webrequest|https?://|fetch\(|requests\.|npx|pip|uvx|docker|telemetry|analytics|posthog|segment|sentry' <sha> -- <selected directories/files>
git -C vendor/<name> grep -n -iE 'api[_-]?key|token|secret|password|process\.env|os\.environ|\$env:' <sha> -- <selected directories/files>
```

| Area | What to look for |
|---|---|
| Code execution | Scripts the agent is told to run; a download piped straight into a shell; `eval`; shell commands built from user input |
| Supply chain | Packages installed without an exact version (for example through `npx`, `pip` or a global `npm` install), downloads at runtime, launchers that fetch a newer CLI than the pinned source |
| Network and data | Every destination host; what data is sent (code, files, prompts, recordings); uploads to hosted services |
| Telemetry | Usage events, analytics, crash reporting; whether they are on by default and how to opt out |
| Credentials | Environment variables or files read; tokens requested from the user; where they are stored or sent |
| File system | Writes outside the workspace; changes to shell profiles, Git config, editor or agent settings |
| Agent behavior | Instructions that widen tool permissions, disable confirmations, hide actions, override the agent's other rules, or read secrets |
| Hooks and MCP | Commands run automatically on agent events; servers started, with their commands, arguments and network access |

## 4. Decide per item

| Decision | When |
|---|---|
| Candidate | Nothing of concern, or only documented, low-impact behavior |
| Candidate with mitigations | Risks that the README and configuration can contain, for example telemetry with a documented opt-out, a required pinned binary, or a provider account. State each mitigation |
| Excluded | Unreviewable binaries, runtime code downloads that bypass the pin, undisclosed data transfer, instructions that weaken the agent's safeguards, or anything you could not assess |

Record for each item: the decision, the files reviewed, the scanner results and
their triage, network destinations, data sent, prerequisites and open questions
for the security function.

## 5. Recheck on every update

When the pinned commit changes, diff the selected paths and review every changed
or new file the same way:

```bash
git -C vendor/<name> diff --stat <old-sha> <new-sha> -- <selected paths>
git -C vendor/<name> diff <old-sha> <new-sha> -- <selected paths>
```
