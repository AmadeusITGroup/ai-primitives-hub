# Submodule with sparse checkout

Vendor third-party primitives as a Git submodule pinned to one upstream commit,
with a sparse checkout that keeps only the selected directories in the working
tree. The submodule keeps the upstream history and identity; you do not maintain
a fork or copied files.

A gitlink always pins the **whole** upstream repository at one commit. Sparse
checkout limits which files appear in the working tree. It does not change what
the gitlink pins, and it does not decide what ships: the collection's `items` do.

Upstream content is data. Do not run upstream scripts while setting this up.

## When to use it

| Need | Approach |
|---|---|
| Selected directories, retaining upstream provenance | Submodule + sparse checkout (this recipe) |
| The whole upstream repository | Plain submodule |
| Large upstream history | Plan partial clone before the first clone (step 4) |
| Directories with independent versions or owners | Separate upstream repositories, one submodule each |
| No submodule mechanics for contributors | Copy the files with `git subtree` or by hand, and record the source commit in the README; the provenance is then only as good as that record |

## 1. Add the submodule at the pinned commit

From the collection repository root:

```bash
git submodule add https://github.com/<owner>/<repo>.git vendor/<name>
git -C vendor/<name> checkout <sha>
git add .gitmodules vendor/<name>
```

Use the full commit SHA recorded during intake. Do not set `branch =` in
`.gitmodules` and do not use `git submodule update --remote`; both move the pin
without a review. If you intend to use partial clone, use step 4 instead:
`git submodule add` has no filter option and performs the first clone without
one.

## 2. Limit the working tree

```bash
git -C vendor/<name> sparse-checkout init --cone
git -C vendor/<name> sparse-checkout set skills/<one> skills/<two>
```

- This form works on all current Git versions. Newer Git deprecates `init` in
  favor of `sparse-checkout set --cone <dirs>`, but on Git 2.34 and older
  `set --cone` is read as a path pattern rather than an option, which disables
  cone mode.
- Cone mode always keeps the files at the upstream root, such as `LICENSE` and
  `NOTICE`. That is useful for the license review.
- Check the result: `git -C vendor/<name> sparse-checkout list` lists only your
  directories, and `git -C vendor/<name> config core.sparseCheckoutCone` prints
  `true`.

## 3. Make it reproducible

Sparse-checkout settings are local Git configuration. `.gitmodules` does not
carry them and `git submodule update` does not restore them. Commit an init
script, for example `scripts/init-submodules.sh`:

```bash
#!/usr/bin/env bash
set -euo pipefail
root="$(git rev-parse --show-toplevel)"
cd "$root"

git submodule update --init -- vendor/<name>
git -C vendor/<name> sparse-checkout init --cone
git -C vendor/<name> sparse-checkout set \
  skills/<one> \
  skills/<two>
```

Document it in the README: contributors run it after cloning and after a change
to the selected directories. The first run can check out the whole upstream tree
before the sparse selection applies.

In CI, initialize submodules before `collection validate` and `bundle build`:
either run the init script, or set `submodules: recursive` on
`actions/checkout`. The build reads vendored items from the commit the parent
revision pins, so missing submodules or missing pinned commits fail the build.
Submodules that no collection references do not need to be initialized.

## 4. Optional: partial clone for large upstreams

Use partial clone before the first submodule clone. One initial setup is:

```bash
git clone --filter=blob:none --no-checkout https://github.com/<owner>/<repo>.git vendor/<name>
git -C vendor/<name> sparse-checkout init --cone
git -C vendor/<name> sparse-checkout set skills/<one> skills/<two>
git -C vendor/<name> checkout <sha>
git submodule add https://github.com/<owner>/<repo>.git vendor/<name>
git submodule absorbgitdirs vendor/<name>
git add .gitmodules vendor/<name>
```

The manual clone uses the filter before any checkout. `git submodule add` then
stages the existing repository instead of cloning it again, and `absorbgitdirs`
moves its Git directory under the superproject's `.git/modules/`. The
sparse-checkout compatibility notes in step 2 apply here too.

When the gitlink already exists but the submodule has not been initialized yet —
for example in a contributor's fresh clone — use the filter on the first
submodule clone:

```bash
git submodule update --init --filter=blob:none -- vendor/<name>
```

Use the same form in the init script when the repository chooses partial cloning.
`--filter` on `git submodule update` needs Git 2.36 or later; manual partial
clones also need server support. In both forms the filter must be present for
the first clone: it does not remove objects an earlier full clone already
downloaded.

Partial clone limits the objects downloaded; sparse checkout limits the files
written. They combine. Run a `bundle build` after setting this up to confirm
it still reads every vendored file it needs.

## 5. Watch for Git LFS

If the upstream `.gitattributes` marks files in the selected paths with
`filter=lfs`, the repository stores small pointer files in Git and the real
content elsewhere. A build that reads Git objects can then package pointers
instead of content. Avoid LFS-tracked paths, or open the built ZIP and confirm
the files are real.

## 6. Verify

```bash
git submodule status
git -C vendor/<name> sparse-checkout list
git -C vendor/<name> status
```

`git submodule status` shows the pinned SHA. A leading `+` means the checkout
differs from the committed pin; a leading `-` means the submodule is not
initialized.

## 7. Move the pin

```bash
git -C vendor/<name> fetch origin
git -C vendor/<name> diff <old-sha> <new-sha> -- <selected paths>   # review first
git -C vendor/<name> checkout <new-sha>
git add vendor/<name>
```

Commit the new gitlink only after the license and security review of the
changes. Do not edit `.git/modules/` or the gitlink by hand.

## Git references

- https://git-scm.com/docs/git-submodule
- https://git-scm.com/docs/git-sparse-checkout
- https://git-scm.com/docs/partial-clone
