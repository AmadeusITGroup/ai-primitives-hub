# AI Primitives Hub Documentation

Marketplace and registry for Copilot prompt bundles in VS Code.

---

## 📖 For Users

- **[Getting Started](user-guide/getting-started.md)** — Installation and first steps
- **[Marketplace](user-guide/marketplace.md)** — Browsing and installing bundles
- **[Repository Installation](user-guide/repository-installation.md)** — Team-shared configurations via Git
- **[Sources](user-guide/sources.md)** — Managing bundle sources
- **[Profiles and Hubs](user-guide/profiles-and-hubs.md)** — Profile and Hub management
- **[Configuration](user-guide/configuration.md)** — Extension settings and telemetry
- **[Security Scanning](user-guide/security-scanning.md)** — Markdown findings, suppressions, and CI gates
- **[Troubleshooting](user-guide/troubleshooting.md)** — Common issues

---

## ✍️ For Collection Authors

- **[Creating Collections](author-guide/creating-source-bundle.md)** — How to create collections
- **[Creating a Hub](author-guide/creating-a-hub.md)** — Why, when, and how to publish a Hub
- **[Adding Sources to Hubs](author-guide/adding-profile-source-to-hub.md)** — Maintain existing Hubs
- **[Collection Scripts](author-guide/collection-scripts.md)** — Shared npm package for validation and building
- **[Collection Schema](author-guide/collection-schema.md)** — YAML schema reference
- **[Validation](author-guide/validation.md)** — Validating collections
- **[Governance Rule Catalogue](author-guide/rule-catalogue.md)** — Available governance rules and policy floors
- **[Publishing](author-guide/publishing.md)** — Publishing to registries

---

## 🔧 For Contributors

- **[Development Setup](contributor-guide/development-setup.md)** — Local dev environment
- **[Elastic Search Local Setup](contributor-guide/elastic-search-local-setup.md)** — Running ES locally with Docker/Podman
- **[Architecture](contributor-guide/architecture.md)** — System overview
  - [Adapters](contributor-guide/architecture/adapters.md)
  - [Authentication](contributor-guide/architecture/authentication.md)
  - [Installation Flow](contributor-guide/architecture/installation-flow.md)
  - [Update System](contributor-guide/architecture/update-system.md)
  - [UI Components](contributor-guide/architecture/ui-components.md)
  - [MCP Integration](contributor-guide/architecture/mcp-integration.md)
  - [Scaffolding](contributor-guide/architecture/scaffolding.md)
  - [Validation](contributor-guide/architecture/validation.md)
  - [Security Scanner](contributor-guide/architecture/security-scanner.md)
  - [Architecture decisions](contributor-guide/architecture/adr/adr-index.md)
    - [ADR-0009: Primitive Install Categories](contributor-guide/architecture/adr/0009-primitive-install-categories.md)
    - [ADR-0013: Published Hub Index Generations](contributor-guide/architecture/adr/0013-published-hub-index-generations.md)
    - [ADR-0014: Query Published Hub Indexes in Place](contributor-guide/architecture/adr/0014-query-published-hub-indexes-in-place.md)
- **[Core Flows](contributor-guide/core-flows.md)** — Key system flows
- **[Testing](contributor-guide/testing.md)** — Testing strategy
- **[Testing SSH Remote](contributor-guide/testing/ssh-remote.md)** — SSH testing
- **[Validation](contributor-guide/validation.md)** — Local validation commands
- **[Coding Standards](contributor-guide/coding-standards.md)** — Style guide
- **[Visual Collection Editor Specification](contributor-guide/spec-collection-visual-editor.md)** — Visual collection authoring & GitHub PR workflow
- **[Releasing](contributor-guide/releasing.md)** — Release process
- **[Security Scanner Maintenance](contributor-guide/security-scanner-maintenance.md)** — Rule-pack maintenance and validation
- **[Golden Path Test Cases](contributor-guide/testing/golden-path.md)** — The three mandatory manual scenarios, and the release gate
- **[Full Test Plan](contributor-guide/testing/test-plan.md)** — All 19 plans, for area-by-area manual coverage
- **[Testing User-Scoped Customization Discovery in WSL](contributor-guide/testing/wsl-user-scope-customization-discovery.md)** — WSL path analysis and cross-harness test matrix

---

## 📋 Reference

- **[Commands](reference/commands.md)** — VS Code commands
- **[Settings](reference/settings.md)** — Extension settings
- **[Security Scanner](reference/security-scanner.md)** — CLI options, reports, and exit codes
- **[Security Detection Rules](reference/security-rules.md)** — Implemented rule catalogue, applicability, and policy defaults
- **[Adapter API](reference/adapter-api.md)** — Custom adapters
- **[Hub Schema](reference/hub-schema.md)** — Hub configuration
- **[Hub Replication](reference/hub-replication.md)** — Replicating GitHub release bundles to Artifactory

---

## Additional Resources

- [CONTRIBUTING.md](../CONTRIBUTING.md) — Contribution guidelines
- [CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md) — Community standards
- [SECURITY.md](../SECURITY.md) — Security policy
