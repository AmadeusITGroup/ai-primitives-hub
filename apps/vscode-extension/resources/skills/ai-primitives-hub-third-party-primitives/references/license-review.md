# License review

This review prepares evidence for the organization's legal or open-source office.
It is not legal advice and it does not approve anything. When in doubt, escalate.

Assume a corporate setting: the content is used for company work and distributed
to colleagues through release assets.

## The question to answer

Treat the bundle like a proprietary product with open-source dependencies. The
collection repository carries the company's license (often internal use only),
and each vendored item is a third-party component distributed inside it. For each
component, answer:

> Does its license allow it to be redistributed, possibly modified, inside a
> proprietary, internally distributed package, and can we meet its conditions?

- **Yes, with conditions we can meet** → candidate; record the conditions.
- **Only with extra conditions or uncertainty** (copyleft scope, share-alike,
  no-derivatives, custom terms) → flag as a risk and escalate before integration.
- **No** (no license, non-commercial, personal use only, terms that forbid the
  combination) → exclude now; do not integrate.

The combination must work as a whole: a component that is fine on its own can
still be incompatible with the collection's license or with another component.

## 1. Find the license evidence at the pinned commit

Read license files from the pinned commit, not from a branch or the web page of
the repository's default branch. With the submodule at `vendor/<name>` and the
pinned commit `<sha>`:

```bash
# License, notice and credits files anywhere in the upstream tree
git -C vendor/<name> ls-tree -r --name-only <sha> \
  | grep -iE '(^|/)(licen[cs]e|copying|notice|copyright|patents|credits|third[-_]party)[^/]*$'

# Read one of them
git -C vendor/<name> show <sha>:LICENSE

# License declarations in skill frontmatter and package manifests in the selected paths
git -C vendor/<name> grep -n -iE '^\s*license:|"license"\s*:' <sha> -- <selected paths>
```

Before the submodule exists, inspect a temporary clone outside the collection
repository instead.

Record, for each selected path:

| Evidence | Where to look |
|---|---|
| Repository license | Root `LICENSE`, `LICENSE.md`, `COPYING` |
| Closer license | A license file inside or above the selected directory |
| Declared license | `license` in `SKILL.md` frontmatter, `package.json`, `plugin.json` |
| Notices | `NOTICE`, `CREDITS`, third-party notice files, copyright headers |
| Embedded third-party content | Vendored code, fonts, images, audio, video, datasets, model files |

The most specific evidence applies to a path, but never ignore the rest: a
subdirectory license does not cancel the root one unless upstream says so (for
example in its README or a `LICENSE` that lists per-directory terms). Record
every license that may apply and route the path by the most restrictive. If two
sources disagree (for example the repository is MIT but a `SKILL.md` says
`license: Proprietary`), or it is unclear which one governs, escalate.

## 2. Route the license

Use the SPDX identifier when there is one. The routes below decide what this
skill does next; the legal or open-source office decides whether the content may
be used.

| License family | Examples | Combination with a proprietary package | Route |
|---|---|---|---|
| None found | No license file, "all rights reserved", "free to use" without terms | No rights granted | **Exclude.** Only a written grant from the rights holder changes this |
| Permissive | MIT, BSD-2-Clause, BSD-3-Clause, Apache-2.0, ISC | Allowed with notice conditions | Candidate; record notice obligations; legal confirms |
| Weak copyleft | MPL-2.0, LGPL-2.1, LGPL-3.0, EPL-2.0 | Usually allowed; modified files stay under the same license | **Risk — escalate** before integration |
| Strong or network copyleft | GPL-2.0, GPL-3.0, AGPL-3.0 | Uncertain: may extend to the combined work | **Risk — escalate** before integration |
| Content licenses | CC-BY-4.0, CC-BY-SA-4.0 | CC-BY allowed with attribution; share-alike carries over to adaptations | **Escalate** before integration |
| Non-commercial | CC-BY-NC, CC-BY-NC-SA, CC-BY-NC-ND, "personal use only" | Company work is not non-commercial use, even internally | **Exclude**, unless a separate agreement exists |
| No-derivatives | CC-BY-ND | Commercial use and redistribution of the material *unchanged* are allowed, with attribution; sharing adaptations is not | **Escalate** before integration — see below |
| Source-available or custom | BUSL, Elastic, Commons Clause, bespoke terms | Depends on the terms | **Escalate** before integration |
| Dual or multiple | "MIT or Apache-2.0", different licenses per directory | Per part | Record each; escalate if any part is not permissive |

**No-derivatives is not an automatic exclusion.** Corporate use alone does not
rule it out. What matters is whether the planned packaging or changes create an
adaptation, so the question for the legal or open-source office is specific to
the case. Prepare it by listing every planned change to the selected files:

- **Likely unchanged:** files vendored byte-for-byte at their pinned paths and
  only placed in the bundle ZIP. CC 4.0 licenses also allow the technical
  modifications needed to use the material in other media and formats. Whether a
  given conversion counts as one is for the office to decide.
- **Likely an adaptation:** edits to the text, frontmatter or instructions;
  translation or merging with other content; partial extracts; and tool-driven
  rewrites of the content, such as a chatmode-to-agent conversion.

If the item can be used only after adapting it, treat it as excluded unless the
rights holder grants permission. Keep the attribution and the license notice
intact either way.

Also escalate when:

- the content will be modified (Apache-2.0, for example, requires modified files
  to carry prominent change notices);
- the content will be distributed outside the company;
- the upstream names, logos or trademarks appear in your collection's name or
  marketing;
- the license or notices changed between the previous and new pinned commits.

## 3. Check what the primitive depends on

The primitive's license does not cover what it tells the agent to use. For each
selected item, list and assess separately:

- **Runtimes and binaries** it installs or calls. Example: an FFmpeg skill's
  license does not cover FFmpeg itself, whose license depends on its build
  options and linked libraries.
- **Packages** it installs at runtime (`npm`, `pip`, `npx`, `uvx`, container images).
- **Models and datasets** it downloads.
- **Fonts, images, audio and video** it ships or fetches.
- **Hosted services** it calls, with their terms of service, data processing and
  account requirements.

Each of these needs its own license or terms review before use, even when the
primitive is MIT-licensed.

## 4. Meet the notice obligations in the bundle

Only content inside a bundled item reaches users, plus:

- **one** root-level `LICENSE`, `COPYING` or `NOTICE` file of the *collection*
  repository, stored in the bundle as `LICENSE`;
- the collection README given by `readme.path`;
- a `license` value in the deployment manifest, taken from the collection
  repository's `package.json` (`SEE LICENSE IN LICENSE` when unset).

A `skill` item ships its whole skill directory, so a license file inside it
travels with it. An upstream root license usually does not, because it sits
outside the skill directory. To meet the notice obligations:

1. Put the full upstream license text, required NOTICE content and copyright
   lines in the collection README, and say which items each one covers.
2. Say in the README that the collection repository's own license does not apply
   to the vendored items.
3. After `bundle build`, open the ZIP and confirm the README with these texts is
   present.

Never rely on a build of a collection repository that has no root license file.
That falls back to a legacy bundle without license evidence, whose manifest
defaults to `license: MIT` unless the collection or `package.json` sets one — a
wrong label for most vendored content. In a governed build, a `license` field in
the collection file does not change the manifest; only `package.json` does.

## 5. Record the result

For each selected path, record in the assessment:

- the license (SPDX identifier) and the file and commit it was read from;
- its route from the table above;
- obligations and how the bundle meets them;
- dependencies with their own terms, and their status;
- open questions for the legal or open-source office.
