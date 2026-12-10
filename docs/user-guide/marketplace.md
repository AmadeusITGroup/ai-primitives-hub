# Marketplace

Open it from the Activity Bar, or open the Command Palette (`Ctrl+Shift+P` on
Windows/Linux or `Cmd+Shift+P` on macOS) and run
**AI Primitives Hub: Focus On Marketplace View**.

## Browsing

- **Search** — Filter by name, description, tags, and indexed primitive content
- **Filter by Type** — Prompts, Instructions, Chat Modes, Agents
- **Filter by Tags** — Multiple tags use OR logic
- **Filter by Source** — Search the dropdown by source name or ID, then select a source to show its bundles
- **Installed Only** — Show only installed bundles

If no active hub is configured, the Marketplace shows a hub setup banner
even when a manually added source already provides skills or bundles.
For previously completed or interrupted setup, click **Configure Hub** to choose
a hub. The banner appears after your existing skill and bundle cards.
Adding a standalone source does not configure a hub. The banner is cleared once
a hub is active and setup is complete.
If a hub is already active but setup was interrupted, the banner acknowledges
the configured hub; click **Configure Hub** to resume setup.

The marketplace builds the primitive index on demand when you search. To start a
rebuild explicitly, open the Command Palette and run **AI Primitives Hub:
Rebuild Primitive Index**. The index is also rebuilt automatically after source
syncs and bundle installation changes. `awesome-copilot` and
`awesome-copilot-plugin` sources are intentionally excluded from primitive
indexing; they remain available to the regular bundle catalog.

## Installing

1. Click bundle tile to view details
2. Click **Install** (or **Update** if newer version exists)
3. Badge shows "✓ Installed" with version

## Updates

- **Check for updates:** Right-click a bundle and select **Check for Updates**.
- **Update all:** Open the Command Palette (`Ctrl+Shift+P` on Windows/Linux or
  `Cmd+Shift+P` on macOS) and run **AI Primitives Hub: Update All Bundles**.
- If the same bundle is installed in more than one scope, choose which
  installation to update. The Marketplace and bundle commands show the same
  choice when updating or uninstalling by bundle ID.
- Installing a specific version reuses the existing installation's scope; if
  the bundle is installed in multiple scopes, choose which installation to
  target.

Auto-update settings in `File → Preferences → Settings → AI Primitives Hub`:

| Setting | Default |
|---------|---------|
| `updateCheck.enabled` | `true` |
| `updateCheck.frequency` | `daily` |
| `updateCheck.autoUpdate` | `false` |

## Uninstalling

Marketplace → Installed checkbox → Click bundle → Uninstall. If the bundle is
installed in multiple scopes, choose which installation to remove.

## See Also

- [Sources](./sources.md) — Add prompt sources
- [Configuration](./configuration.md) — Extension settings
