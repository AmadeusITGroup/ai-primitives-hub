# Getting Started

## Prerequisites

- VS Code 1.99.3+
- GitHub Copilot (for using prompts)

## Installation

Search "AI Primitives Hub" in VS Code Extensions (`Ctrl+Shift+X`) and click Install.

Alternatively, install directly from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=AmadeusITGroup.prompt-registry). You will be prompted to authenticate with GitHub — click Allow and sign in.

## First Launch: GitHub Account and Hub Selection

On first launch, AI Primitives Hub shows a welcome dialog to help you get started:

1. **GitHub Account** — If you have multiple GitHub accounts signed in to VS Code, AI Primitives Hub asks which one to use. Pick the account that has access to the hub or sources you need. If only one account is signed in, you can still add another from the same picker. Cancelling this step leaves the extension in a "Setup Not Complete" state; on the next launch you will see a "Would you like to resume?" prompt. You can also re-pick later by running the **AI Primitives Hub: Force GitHub Authentication** command (`promptregistry.forceGitHubAuth`) from the Command Palette.

2. **Hub Selector** — Choose from available hubs:
   - Pre-configured hubs (verified for availability)
   - Custom Hub URL (enter your own)
   - Skip for now (configure later)

3. **Automatic Setup** — When you select a hub:
   - The hub is imported and set as active
   - Sources defined in the hub are synced
   - The first profile is auto-activated (if available)
   - Awesome Copilot source is added automatically

4. **Ongoing Sync** — On each VS Code startup, the active hub is automatically synced to keep your configuration up-to-date.

To reset and re-trigger the first-run experience, open the Command Palette
(`Ctrl+Shift+P` on Windows/Linux or `Cmd+Shift+P` on macOS) and run
**AI Primitives Hub: Reset First Run (for Testing)**.

## Quick Start (5 minutes)

1. **Pick GitHub Account, then Select Hub** — Choose which GitHub account to use, then pick a hub from the welcome dialog (or skip)
2. **Open Marketplace** — Click the AI Primitives Hub icon in the Activity Bar
3. **Browse** — Search or filter by tags/source
4. **Install** — Click a bundle tile → Install
5. **Use** — Prompts appear in Copilot Chat as `/<bundle-id>-<prompt-id>`

Installed files location:
- **macOS**: `~/Library/Application Support/Code/User/prompts/`
- **Linux**: `~/.config/Code/User/prompts/`
- **Windows**: `%APPDATA%\Code\User\prompts\`

## Add Your Own Source

1. Registry Explorer → Add Source
2. Choose type: `github`, `local`, `awesome-copilot`, `local-awesome-copilot`, `apm`, or `local-apm`
3. Enter URL/path

## Ask Copilot About AI Primitives Hub

The extension contributes three agent skills to Copilot Chat. Copilot loads them when your question matches; you can also name them:

| Skill | Use it to |
|---|---|
| `ai-primitives-hub` | Ask how to use the extension and the CLI, or how to author collections, skills and hubs |
| `ai-primitives-hub-collection-migration` | Move a collection repository off `@prompt-registry/collection-scripts` or an outdated CLI onto the current scaffold |
| `ai-primitives-hub-third-party-primitives` | Add or update upstream content you do not own, such as a Git submodule, with a license review and security assessment |

The third-party skill prepares evidence for your legal and security reviewers; it does not approve content.

## See Also

- [Marketplace](./marketplace.md) — Browse and install bundles
- [Sources](./sources.md) — Configure prompt sources
- [Profiles and Hubs](./profiles-and-hubs.md) — Hub management
- [Troubleshooting](./troubleshooting.md) — Common issues
