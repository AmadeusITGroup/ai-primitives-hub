# ADR-0009: Primitive Install Categories

**Status:** Accepted

## Context

Primitive kinds do not all have the same installation shape. Some are single
files, some are directory trees, and some are entries that must be merged into
a harness-owned configuration file. Treating them as one undifferentiated file
copy operation scattered special cases through the collection planner, the
writers, uninstall, verification and diagnostics.

That duplication had concrete effects: directory handling was repeated for
skills and plugins, repository-scope path matching could confuse similarly
prefixed directories, support information was maintained separately from the
layout data that actually controlled installation, and new kinds required
changes in several places. It also made it impossible to describe precisely
what "installed" means for configuration-backed primitives such as MCP
servers.

The install model therefore needs one small vocabulary for installation shape,
shared by the CLI and the VS Code extension, while keeping target-specific
knowledge in layout data and delivery-neutral use cases.

## Decision drivers

1. **Adding a kind must be cheap.** A new kind should primarily be data: its
   category, validation rules and target routing.
2. **One behaviour per shape.** Install, uninstall and verify should be shared
   for primitives with the same installation shape.
3. **Harness knowledge is data.** Target paths and capabilities belong in
   layout data consumed by shared code, not in target-specific copies of the
   same business rules.
4. **Ownership must be precise.** APH may modify shared harness configuration
   files only where it can later distinguish its own entries from foreign or
   user-edited entries.
5. **Layering holds.** Domain rules live in `core`, external-system adapters
   in `infra`, orchestration in `app`, and the CLI and extension remain thin
   delivery layers (ADR-0001).

## Alternatives considered

- **Keep per-kind installation logic.** Rejected: every new kind multiplies
  planner, writer, uninstall, verify and diagnostics branches, and the CLI and
  extension can drift apart.
- **Treat everything as files.** Rejected: it cannot represent directory units
  or entries merged into shared MCP/harness configuration files without losing
  ownership and uninstall semantics.
- **Implement behaviour per target.** Rejected: targets differ in location and
  format, but not in the fundamental shape of the primitive being installed.
  Per-target implementations would duplicate the same rules across adapters.

## Decision

1. **There are three primitive install categories.**

   | category | installation unit | uninstall unit | verification |
   |---|---|---|---|
   | `file` | one routed file | the recorded file | integrity of the recorded file |
   | `directory` | one routed directory tree | the recorded destination directory tree | integrity of the recorded tree |
   | `config` | owned entries merged into a target configuration file | only the entries recorded for the install | according to the install-record integrity model |

   The categories share preflight, conflict detection, rollback on failure,
   and the existing all-or-nothing installation default. Foreign files and
   foreign configuration entries are never silently adopted or removed. Any
   explicit overwrite mode remains a deliberate user choice rather than normal
   ownership inference.

2. **Kind → category is domain data in `core`.**

   | category | kinds |
   |---|---|
   | `file` | `prompt`, `instruction`, `chat-mode`, `agent`, `hook`, `steering`, `spec`, `command`, `rule`, `output-style`, `tool`, `knowledge`, `playbook` |
   | `directory` | `skill`, `plugin`, `power` |
   | `config` | `mcp-server` |

   Collection-level `mcpServers` are not a primitive kind, but use the
   `config` category as well. `spec` remains `file` until a collection-level
   convention for multi-file specification folders is defined. A plugin's root
   directory uses the `directory` category; projection of the plugin's
   constituent skills and MCP servers is a separate follow-up decision, not
   part of this ADR.

   Category is a property of the primitive's shape, not of a particular
   harness. Target-specific differences are represented as routing,
   capability or adaptation data; they do not redefine the category itself.
   This table is the target model; places where the implementation has not
   caught up are migration gaps, not evidence of a different decision.

3. **Directory identity has one rule.** The identity of a `directory` item is
   its source directory name. Packaging, install, update and uninstall use
   that same identity, so a directory primitive remains one indivisible unit.

4. **Support is derived from installation data.** Whether a kind is supported
   for a target and scope is derived from the resolved layout and declared
   target capabilities: an appropriate route for `file` and `directory`, or an
   appropriate configuration destination for `config`, plus any explicitly
   declared target adaptation requirement. Diagnostics, preflight and
   documentation must use the same derivation rather than maintaining an
   independent support matrix that can disagree with installation.

   A route alone does not prove harness consumption. Where a target can
   physically receive a file but is not known to interpret it as the intended
   primitive, diagnostics must not report that as native support. Existing
   file-copy behaviour may be retained during migration for compatibility,
   but such cases are explicit known gaps rather than silent success.

5. **`config` ownership is recorded in the install record.** The install
   record must contain enough information to remove exactly what APH wrote and
   to distinguish those entries from user-managed or foreign entries. The
   exact record layout, integrity fields and mutation rules are owned by
   ADR-0011 and ADR-0012 and are not redefined here.

6. **The shared implementation is layered.**

   - `core` owns categories, kind mappings, pure support derivation and port
     interfaces.
   - `infra` owns target layout data and adapters for filesystems, Git,
     configuration formats and harness-specific mechanisms.
   - `app` owns the category strategies and composes them in install,
     uninstall, update, verify and diagnostics use cases.
   - The CLI and VS Code extension select user intent and delegate to `app`;
     neither delivery layer owns category behaviour.

7. **The VS Code extension converges on the same model.** Extension scope
   services migrate onto the shared `app` install/uninstall use cases rather
   than growing parallel behaviour. Existing extension machine identifiers
   remain governed by ADR-0004; current install-record names and storage
   locations remain governed by ADR-0011.

8. **Target adaptations are exceptional.** Where a harness represents a
   primitive through a format the generic categories cannot express, a named
   target adaptation may be introduced behind a port. Such an adaptation must
   be evidence-based, owned and reversible through the same install-record
   model. It is not a licence to move business rules into `infra` or a
   delivery layer.

## Consequences

- **Positive:** adding a kind becomes a small domain-data change instead of a
  set of planner/writer/uninstall branches.
- **Positive:** directory primitives are packaged, installed, updated and
  removed as complete units, closing the class of path-prefix and partial-tree
  bugs.
- **Positive:** support claims can be tested against the same layout and
  capability data used by installation.
- **Positive:** MCP and other configuration-backed primitives have explicit
  ownership semantics instead of being treated as opaque copied files.
- **Negative:** `config` installation requires target-specific dialect data
  and careful merge/remove behaviour. This is inherent in modifying shared
  harness configuration safely.
- **Negative:** support reporting becomes more nuanced where a file route
  exists but harness consumption is unproven. That is intentional: silent
  inert installs must not be presented as native support.
- **Unaffected:** bundle and manifest formats, the all-or-nothing install
  default, opt-in `--skip-unsupported`, extension identifiers, and the install
  record file naming/layout decisions made by ADR-0011 and ADR-0012.

## Migration outline

The migration is intentionally incremental:

1. Introduce categories and kind mappings without changing install behaviour.
2. Route packaging, install and uninstall through the shared category rules.
3. Correct kind mappings and target routes where evidence shows the existing
   route is wrong or inert.
4. Implement the `config` category for MCP through the shared install-record
   model.
5. Migrate the VS Code extension onto the shared `app` use cases.
6. Add evidence-based target adaptations only where the generic categories
   cannot express a harness mechanism.

Plugin projection semantics, exact MCP dialects, generated server names,
plugin data directories, target-support matrices and detailed task breakdowns
are implementation or follow-up decision topics and are deliberately outside
this ADR.

## Related decisions

- [ADR-0001: Ports & Adapters Across the CLI and the VS Code Extension](./0001-ports-and-adapters-for-cli-and-extension.md)
- [ADR-0003: Primitive Index/Search/Harvest and Full Multi-Target Support In Scope](./0003-primitive-index-search-and-multi-target-in-scope.md)
- [ADR-0004: CLI-Only Rebrand — Keep Lockfile and Extension Identity Stable](./0004-cli-only-rebrand-keep-lockfile-and-extension-identity-stable.md)
- [ADR-0005: Universal, XDG-Based Application Storage Port](./0005-universal-xdg-based-app-storage.md)
- [ADR-0011: Shared `ai-primitives-hub` Install Records for the CLI and the Extension](./0011-ai-primitives-hub-install-records.md)
- [ADR-0012: Install Record File Layout for Every Harness and Scope](./0012-install-record-file-layout.md)
