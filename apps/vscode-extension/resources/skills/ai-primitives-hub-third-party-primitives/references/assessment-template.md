# Assessment report template

Use this structure for the report to the collection author, and copy the
provenance and decision tables into the collection README. Keep "verified" and
"assumed" apart. Never write "approved" unless the legal and security functions
have approved, and then name who approved and when.

```markdown
# <Collection name>: third-party assessment

Status: **Review candidate — not approved for use.**
Assessed on <date> by <who>, for <intended use, e.g. internal team use in a corporate setting>.

## Provenance

| Item | Upstream | Pinned commit | Path | License (SPDX) | Decision |
|---|---|---|---|---|---|
| <skill> | https://github.com/<owner>/<repo> | [<short sha>](https://github.com/<owner>/<repo>/tree/<sha>) | skills/<skill> | Apache-2.0 | Candidate with mitigations |

## License

- <item>: <license>, read from `<file>` at `<sha>`. Obligations: <notices, change marking>. Met by: <README section>.
- Dependencies with their own terms: <runtime, binary, model, service> — <status>.
- Excluded: <item> — <reason, e.g. no license found>.

## Security

- Scanner: `ai-primitives-hub security scan <paths> --include-doc-files --ignore-trust none` — <counts by severity>; triage: <summary>. If it failed: <command, error, CLI and Node versions>; status "pending scanner run".
- Manual review: <files reviewed>; network destinations: <hosts>; data sent: <what>; telemetry: <default, opt-out>.
- Mitigations: <each mitigation and where it is documented>.

## Verified, assumed, not checked

- Verified: <facts with the command or file that shows them>.
- Assumed: <assumptions>.
- Not checked: <gaps, e.g. runtime behavior, hosted service terms>.

## Blocking items and pending approvals

- <item> — owner: <legal or open-source office | security | collection author>.

## Upstream license texts

<full license text and NOTICE content for each vendored item>
```
