# Testing Guide

How to run tests in the AI Primitives Hub extension.

> **For test writing patterns** (style, helpers, anti-patterns, deduplication rules), see [`test/AGENTS.md`](../../apps/vscode-extension/test/AGENTS.md). This file covers commands and tooling only.

## Testing Architecture

The regular extension suites use a **two-tier** test layout:

| Tier | Location | Runs In | Purpose |
|------|----------|---------|---------|
| Unit / Property / E2E (mocked) | `test/{services,adapters,commands,ui,utils,storage,e2e}/**/*.test.ts` | Node.js with `vscode` mocked via `test/mocha.setup.js` | Pure logic, data flow, multi-component workflows |
| Integration (real VS Code) | `test/suite/**/*.test.ts` | Electron via `test/runExtensionTests.js` | Extension activation, command registration, UI wiring |

These TypeScript tests compile to `test-dist/` first (`pnpm run compile-tests`) — Mocha runs the compiled JS.
Build the packages before running them (`pnpm -C packages -r build`): the extension compiles
against them, and the collection-validation parity suite in `test:unit` runs the built CLI and
fails when `packages/cli/dist` is missing.
Separate opt-in acceptance campaigns exercise complete workflows in real environments.

## Quick Start

```bash
# All tests (unit + integration)
LOG_LEVEL=ERROR pnpm test

# Unit / property / e2e only (no VS Code host)
LOG_LEVEL=ERROR pnpm run test:unit

# Integration tests (real VS Code)
pnpm run test:integration

# Single file (auto-compiles)
pnpm run test:one -- test/services/bundle-installer.test.ts

# Coverage
pnpm run test:coverage            # all tests
pnpm run test:coverage:unit       # unit only, c8 html report
pnpm run test:coverage:integration # integration only
```

Use `LOG_LEVEL=ERROR` to suppress debug output.

## Test Directory Layout

```
test/
├── acceptance/         # Opt-in real VS Code acceptance tests
├── adapters/           # Adapter unit tests
├── commands/           # Command handler tests
├── services/           # Service layer tests
├── storage/            # Storage tests
├── ui/                 # UI component tests
├── utils/              # Utility tests
├── e2e/                # Multi-component workflow tests (mocked VS Code)
├── suite/              # Real VS Code integration tests
├── fixtures/           # Test data and mock responses
├── helpers/            # Shared test utilities
├── mocks/              # Mock implementations
├── mocha.setup.js      # Mocks `require('vscode')` before tests load
└── vscode-mock.js      # VS Code API mock implementation
```

## Test Types

| Type | Suffix | Purpose |
|------|--------|---------|
| Unit | `.test.ts` | Single component |
| Property | `.property.test.ts` | Invariant testing with `fast-check` |
| E2E | `test/e2e/*.test.ts` | Multi-component workflows (mocked VS Code) |
| Integration | `test/suite/*.test.ts` | Real VS Code extension host |
| Acceptance | `test/acceptance/` and live test runners | End-to-end workflows in real environments |

## Acceptance Testing

These opt-in campaigns run separately from the regular suites. They verify
user-facing workflows in real VS Code, using local fixtures or live services.

### Editor views

From the repository root:

```bash
pnpm -C apps/vscode-extension run compile
pnpm -C apps/vscode-extension run test:acceptance:editor-views
```

The test opens isolated VS Code windows for hub, collection, and empty fixtures,
and checks the actual sidebar views. It requires an installed VS Code and a display;
set `VSCODE_EXECUTABLE_PATH` if VS Code is installed elsewhere. The non-hub cases
also set the contributable-hub context to test that it does not expose the hub view.

### Live replica consumers

From the repository root, `pnpm run test:live:replica-consumers` runs the live
Artifactory CLI and VS Code consumer campaign with isolated install directories.
The optional `APH_LIVE_ARTIFACTORY_CREDENTIAL_REF` setting must be an uppercase
environment-variable name and cannot be `HOME`, `USERPROFILE`, `XDG_CONFIG_HOME`
or `XDG_CACHE_HOME`. The runner rejects these names before token resolution so
credential injection cannot replace its isolated storage roots.

## Debugging

```bash
LOG_LEVEL=DEBUG pnpm run test:one -- test/path/to/test.ts

# Capture for analysis
LOG_LEVEL=ERROR pnpm test 2>&1 | tee test.log | tail -20
```

## Coverage

```bash
pnpm run test:coverage:unit    # c8 html output in coverage/
```

Coverage reports are written to the `coverage/` directory.

## Security Scanner Testing

Scanner coverage lives in `packages/core/test/domain/security/`,
`packages/infra/test/security/`, `packages/app/test/security/`,
`packages/cli/test/commands/security-scan.test.ts`, and the extension's scanner
tests. Run focused package tests with `pnpm -C packages/<package> exec vitest run <test-path>`.
The isolated-engine and CLI scanner tests use the built worker. On a clean
checkout, build the shared packages first:

```bash
pnpm --filter @ai-primitives-hub/core --filter @ai-primitives-hub/infra --filter @ai-primitives-hub/app --filter @ai-primitives-hub/cli build
pnpm -C packages/infra exec vitest run test/security/isolated-security-scan-engine.test.ts
```

Use synthetic credentials only, and cover positive cases, near misses,
redaction, limits, worker isolation, cancellation, and report writes.
See [Security Scanner Maintenance](./security-scanner-maintenance.md).

## Agent Skill Evals

The extension bundles three agent skills in `apps/vscode-extension/resources/skills/`:
`ai-primitives-hub`, `ai-primitives-hub-collection-migration` and
`ai-primitives-hub-third-party-primitives`. Their evaluation cases are in
`evals/skills/<skill-name>/`; they are run with the Copilot `skill-eval-runner`
skill, not by the test suites above. When you change a skill or the docs it cites,
update and run its evals as described in the
[skill eval README](../../evals/skills/ai-primitives-hub/README.md), which also
covers the sibling skills.

## What These Suites Do Not Cover

Everything above is automated. The paths a person still has to walk by hand — installing the published extension on a clean machine, authenticating against real GitHub, confirming Copilot and Kiro actually recognize what was installed, publishing a collection through a real runner, upgrading from the previous major — are covered manually.

Start with the [Golden Path Test Cases](./testing/golden-path.md): three chained scenarios that every release must pass on both the extension and the CLI. 
The [Full Test Plan](./testing/test-plan.md) holds all 19 plans for area-by-area coverage when a PR touches something specific.

## See Also

- [`test/AGENTS.md`](../../apps/vscode-extension/test/AGENTS.md) — Test writing patterns, helpers, anti-patterns
- [`test/e2e/AGENTS.md`](../../apps/vscode-extension/test/e2e/AGENTS.md) — E2E-specific guidance
- [Development Setup](./development-setup.md) — Environment setup
- [Golden Path Test Cases](./testing/golden-path.md) — The three mandatory manual scenarios, and the release gate
- [Full Test Plan](./testing/test-plan.md) — All 19 plans, for area-by-area manual coverage
- [Testing SSH Remote](./testing/ssh-remote.md) — Testing in a VS Code remote SSH scenario
