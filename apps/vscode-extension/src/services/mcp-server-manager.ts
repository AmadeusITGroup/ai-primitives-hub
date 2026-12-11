import * as path from 'node:path';
import {
  mcpServerChecksumOf,
  prepareCopilotMcpDefinition,
  substituteMcpDefinition,
  writeMcpConfigText,
} from '@ai-primitives-hub/app';
import {
  isSameBundleIdentity,
} from '@ai-primitives-hub/core';
import {
  NodeRecordFs,
} from '@ai-primitives-hub/infra';
import * as fs from 'fs-extra';
import {
  McpConfiguration,
  McpInstallOptions,
  McpInstallResult,
  McpServerConfig,
  McpServersManifest,
  McpTrackingMetadata,
  McpUninstallResult,
  McpWorkspaceInstallOptions,
  VSCodeMcpInputDefinition,
} from '../types/mcp';
import {
  detectHostApp,
} from '../utils/host-app';
import {
  Logger,
} from '../utils/logger';
import {
  parseMcpConfig,
  serializeMcpConfig,
} from '../utils/mcp-config-format';
import type {
  McpConfigLocation,
} from '../utils/mcp-config-locator';
import {
  McpConfigLocator,
} from '../utils/mcp-config-locator';
import {
  McpConfigService,
} from './mcp-config-service';

/** A server of the tracking file, handed to the install record. */
export interface TrackedMcpServer {
  name: string;
  bundleId: string;
  /** Server name in the bundle. */
  item: string;
  /** Definition as in the MCP file now. */
  definition: unknown;
}

/** MCP servers as the install records list them, for the levels that have a record. */
export interface McpRecordOwnership {
  /** Whether a level's installs are kept in an install record; otherwise the tracking file is the only store. */
  usesRecord(level: 'user' | 'repository'): boolean;
  /** Whether the record of a level can list servers of this MCP file: the file is inside the level root. */
  holdsConfig(level: 'user' | 'repository', configPath: string, workspaceRoot?: string): Promise<boolean>;
  /** Server names the records list for an MCP file, with the bundle id of an entry listing each. */
  recordedServers(level: 'user' | 'repository', configPath: string, workspaceRoot?: string): Promise<Map<string, string>>;
  /** Give tracked servers to the record entries of their bundles; returns the names an entry took. */
  adopt(level: 'user' | 'repository', configPath: string, workspaceRoot: string | undefined, servers: readonly TrackedMcpServer[]): Promise<string[]>;
}

export class McpServerManager {
  // ===== Repository Scope Methods =====

  /**
   * Section header for AI Primitives Hub entries in .git/info/exclude
   */
  private static readonly GIT_EXCLUDE_SECTION_HEADER = '# Prompt Registry (local)';
  private readonly logger: Logger;
  private readonly configService: McpConfigService;
  private ownership: McpRecordOwnership | undefined;

  constructor() {
    this.logger = Logger.getInstance();
    this.configService = new McpConfigService();
  }

  // The level whose install record owns the servers; `undefined` when the tracking file does.
  private recordLevel(level: 'user' | 'repository' | undefined): 'user' | 'repository' | undefined {
    return level !== undefined && this.ownership?.usesRecord(level) === true ? level : undefined;
  }

  // As `recordLevel`, for an install into one MCP file: a file the record cannot list stays tracked.
  private async recordLevelFor(level: 'user' | 'repository' | undefined, configPath: string, workspaceRoot?: string): Promise<'user' | 'repository' | undefined> {
    const recorded = this.recordLevel(level);
    return recorded !== undefined && await (this.ownership as McpRecordOwnership).holdsConfig(recorded, configPath, workspaceRoot) ? recorded : undefined;
  }

  // Whether a server in the file is the one this install writes: a retry after a failed record finds it there.
  private static isSameServer(existing: unknown, written: unknown): boolean {
    return existing !== undefined && mcpServerChecksumOf(existing) === mcpServerChecksumOf(written);
  }

  private prepareServer(
    name: string,
    definition: McpServerConfig,
    bundleId: string,
    version: string,
    bundlePath: string,
    location: McpConfigLocation | undefined
  ): { definition: McpServerConfig; warning?: string } | { warning: string } {
    if (location?.copilotNative) {
      return prepareCopilotMcpDefinition(name, substituteMcpDefinition(definition, {
        bundleId, version, bundlePath, envPlaceholderStyle: location.envPlaceholderStyle
      }));
    }
    return {
      definition: this.configService.processServerDefinition(name, definition, bundleId, version, bundlePath, location?.envPlaceholderStyle)
    };
  }

  // Names an install may write over: listed by the record, or still tracked from an older install.
  private async ownedNames(level: 'user' | 'repository', configPath: string, tracking: McpTrackingMetadata, workspaceRoot?: string): Promise<Map<string, string>> {
    const owners = await (this.ownership as McpRecordOwnership).recordedServers(level, configPath, workspaceRoot);
    for (const [name, metadata] of Object.entries(tracking.managedServers)) {
      if (!owners.has(name)) {
        owners.set(name, metadata.bundleId);
      }
    }
    return owners;
  }

  /**
   * Describe servers that reference `${input:id}` when the host cannot resolve inputs.
   *
   * `inputs` and `${input:...}` are a VS Code Copilot feature. Other hosts receive the
   * placeholder as a literal value, so the server needs manual configuration after
   * installation. The caller surfaces this message as a warning while still writing
   * the server configuration.
   *
   * Returns `null` when no warning is needed, or a message describing what to do.
   * @param servers - Servers about to be installed.
   * @param supportsInputs - Whether the resolved host/scope resolves inputs.
   */
  private describeUnsupportedInputs(
    servers: Record<string, McpServerConfig>,
    supportsInputs: boolean
  ): string | null {
    if (supportsInputs) {
      return null;
    }
    const referenced = this.configService.collectInputReferences(servers);
    if (referenced.size === 0) {
      return null;
    }
    const ids = [...referenced].toSorted().join(', ');
    return `require the input value(s) ${ids}. `
      + 'Set the value(s) directly in the MCP configuration file after installing.';
  }

  /**
   * Re-enable duplicate servers after the original active server is removed.
   * This ensures at least one server remains active when duplicates exist.
   * @param scope
   * @param removedServerNames
   * @param owners - The bundle id owning each server, from the install record.
   */
  private async reEnableDuplicatesAfterRemoval(
    scope: 'user' | 'workspace',
    removedServerNames: string[],
    owners?: ReadonlyMap<string, string>
  ): Promise<void> {
    try {
      if (McpConfigLocator.getMcpConfigLocation(scope === 'workspace' ? 'repository' : 'user')?.copilotNative) {
        return;
      }
      const config = await this.configService.readMcpConfig(scope);
      let needsUpdate = false;

      // Find disabled servers that were duplicates of the removed servers
      for (const serverConfig of Object.values(config.servers)) {
        if (serverConfig.disabled && serverConfig.description?.includes('Duplicate of')) {
          const match = serverConfig.description.match(/Duplicate of ([^\s(]+)/);
          if (match && removedServerNames.includes(match[1])) {
            serverConfig.disabled = false;
            delete serverConfig.description;
            needsUpdate = true;
          }
        }
      }

      if (needsUpdate) {
        // Re-run duplicate detection to ensure only one is active per identity
        const { duplicatesDisabled, config: deduplicatedConfig } = await this.configService.detectAndDisableDuplicates(scope, owners);
        await this.configService.writeMcpConfig(deduplicatedConfig, scope);

        if (duplicatesDisabled.length > 0) {
          this.logger.info(`Re-enabled and re-evaluated duplicates: ${duplicatesDisabled.length} still disabled`);
        } else {
          this.logger.info(`Re-enabled duplicate servers after removal`);
        }
      }
    } catch (error) {
      this.logger.warn(`Failed to re-enable duplicates after removal: ${(error as Error).message}`);
    }
  }

  /**
   * Git-exclude pattern for the workspace MCP config file, relative to the
   * workspace root.
   *
   * Derived from the resolved config path rather than reassembling a folder plus a
   * hardcoded `mcp.json`, so hosts whose file is named differently (Claude Code's
   * root-level `.mcp.json`) are excluded correctly.
   *
   * Separators are forced to `/`: git exclude patterns require forward slashes and
   * treat `\` as an escape, so a Windows path would silently fail to match and the
   * config would be committed despite local-only mode.
   * @param workspaceRoot - Absolute workspace root.
   */
  private getWorkspaceMcpExcludePattern(workspaceRoot: string): string {
    const configPath = this.getWorkspaceMcpLocation(workspaceRoot).configPath;
    return path.relative(workspaceRoot, configPath).split(path.sep).join('/');
  }

  /**
   * Resolve the repository-scope MCP config location for a workspace.
   * Throws when the host IDE has no workspace-level MCP file, rather than
   * silently falling back to the user config.
   * @param workspaceRoot - Absolute workspace root.
   */
  private getWorkspaceMcpLocation(workspaceRoot: string): McpConfigLocation {
    const location = McpConfigLocator.getMcpConfigLocation('repository', detectHostApp(), workspaceRoot);
    if (!location) {
      throw new Error(
        'This IDE has no workspace-level MCP configuration file. Install to user scope instead.'
      );
    }
    return location;
  }

  /**
   * Get the path to the workspace MCP config file.
   * The filename comes from default-layouts.json, so hosts whose file is not
   * called `mcp.json` (e.g. Claude Code's root-level `.mcp.json`) resolve correctly.
   * @param workspaceRoot
   */
  private getWorkspaceMcpConfigPath(workspaceRoot: string): string {
    return this.getWorkspaceMcpLocation(workspaceRoot).configPath;
  }

  /**
   * Get the path to tracking metadata in a workspace
   * @param workspaceRoot
   */
  private getWorkspaceTrackingPath(workspaceRoot: string): string {
    return this.getWorkspaceMcpLocation(workspaceRoot).trackingPath;
  }

  /**
   * Get the path to .git/info/exclude
   * @param workspaceRoot
   */
  private getGitExcludePath(workspaceRoot: string): string {
    return path.join(workspaceRoot, '.git', 'info', 'exclude');
  }

  /**
   * Check if .git directory exists in workspace
   * @param workspaceRoot
   */
  private hasGitDirectory(workspaceRoot: string): boolean {
    return fs.existsSync(path.join(workspaceRoot, '.git'));
  }

  /**
   * Read MCP configuration from workspace mcp.json (handles both VS Code 'servers' and Kiro 'mcpServers' formats)
   * @param workspaceRoot
   */
  private async readWorkspaceMcpConfig(workspaceRoot: string): Promise<McpConfiguration> {
    // Resolve once: the location carries both the path and the server key.
    const location = this.getWorkspaceMcpLocation(workspaceRoot);
    const configPath = location.configPath;

    if (!await fs.pathExists(configPath)) {
      return { servers: {} };
    }

    try {
      const content = await fs.readFile(configPath, 'utf8');
      // Shared parse + normalize (see utils/mcp-config-format). Uses the JSONC
      // parser: workspace mcp.json files may legitimately contain comments and
      // trailing commas, which plain JSON.parse rejects.
      const { config, warnings } = parseMcpConfig(content, location.serversKey);
      if (warnings.length > 0) {
        this.logger.warn(`JSONC parse warnings in ${configPath}: ${warnings.join(', ')}`);
      }
      return config;
    } catch (error) {
      this.logger.error(`Failed to read workspace mcp.json from ${configPath}`, error as Error);
      throw new Error(`Failed to read workspace MCP configuration: ${(error as Error).message}`);
    }
  }

  /**
   * Write MCP configuration to workspace .vscode/mcp.json
   * @param workspaceRoot
   * @param config
   */
  private async writeWorkspaceMcpConfig(workspaceRoot: string, config: McpConfiguration): Promise<void> {
    // Resolve once: the location carries both the path and the server key.
    const location = this.getWorkspaceMcpLocation(workspaceRoot);
    const configPath = location.configPath;

    try {
      // Serialize using the IDE-specific top-level key ('servers' for VS Code, 'mcpServers' for Kiro etc.)
      // The key comes from default-layouts.json via McpConfigLocator.
      const serialized = serializeMcpConfig(config, location.serversKey);
      const content = JSON.stringify(serialized, null, 2);
      await writeMcpConfigText(new NodeRecordFs(), configPath, content);
      this.logger.info(`Workspace MCP configuration written to ${configPath}`);
    } catch (error) {
      this.logger.error(`Failed to write workspace mcp.json to ${configPath}`, error as Error);
      throw new Error(`Failed to write workspace MCP configuration: ${(error as Error).message}`);
    }
  }

  /**
   * Read tracking metadata from workspace
   * @param workspaceRoot
   */
  private async readWorkspaceTrackingMetadata(workspaceRoot: string): Promise<McpTrackingMetadata> {
    const trackingPath = this.getWorkspaceTrackingPath(workspaceRoot);

    if (!await fs.pathExists(trackingPath)) {
      return {
        managedServers: {},
        lastUpdated: new Date().toISOString(),
        version: '1.0.0'
      };
    }

    try {
      const content = await fs.readFile(trackingPath, 'utf8');
      return JSON.parse(content) as McpTrackingMetadata;
    } catch (error) {
      this.logger.error(`Failed to read workspace tracking metadata from ${trackingPath}`, error as Error);
      throw new Error(`Failed to read workspace tracking metadata: ${(error as Error).message}`);
    }
  }

  /**
   * Write tracking metadata to workspace
   * @param workspaceRoot
   * @param metadata
   */
  private async writeWorkspaceTrackingMetadata(workspaceRoot: string, metadata: McpTrackingMetadata): Promise<void> {
    const trackingPath = this.getWorkspaceTrackingPath(workspaceRoot);
    const trackingDir = path.dirname(trackingPath);

    await fs.ensureDir(trackingDir);

    metadata.lastUpdated = new Date().toISOString();

    try {
      const content = JSON.stringify(metadata, null, 2);
      await fs.writeFile(trackingPath, content, 'utf8');
      this.logger.debug(`Workspace tracking metadata written to ${trackingPath}`);
    } catch (error) {
      this.logger.error(`Failed to write workspace tracking metadata to ${trackingPath}`, error as Error);
      throw new Error(`Failed to write workspace tracking metadata: ${(error as Error).message}`);
    }
  }

  /**
   * Add path to .git/info/exclude under the AI Primitives Hub section
   * @param workspaceRoot
   * @param pathToExclude
   */
  private async addToGitExclude(workspaceRoot: string, pathToExclude: string): Promise<void> {
    if (!this.hasGitDirectory(workspaceRoot)) {
      this.logger.warn('[McpServerManager] No .git directory found, skipping git exclude');
      return;
    }

    try {
      const excludePath = this.getGitExcludePath(workspaceRoot);

      // Ensure .git/info directory exists
      await fs.ensureDir(path.dirname(excludePath));

      // Read existing content
      let content = '';
      if (await fs.pathExists(excludePath)) {
        content = await fs.readFile(excludePath, 'utf8');
      }

      // Check if path is already excluded
      if (content.includes(pathToExclude)) {
        this.logger.debug(`[McpServerManager] Path already in git exclude: ${pathToExclude}`);
        return;
      }

      // Find or create our section
      const sectionHeader = McpServerManager.GIT_EXCLUDE_SECTION_HEADER;
      const sectionIndex = content.indexOf(sectionHeader);

      if (sectionIndex === -1) {
        // Add new section at the end
        const newContent = content.trimEnd()
          + (content.length > 0 ? '\n\n' : '')
          + sectionHeader + '\n'
          + pathToExclude + '\n';
        await fs.writeFile(excludePath, newContent, 'utf8');
      } else {
        // Add to existing section
        const beforeSection = content.substring(0, sectionIndex);
        const afterHeaderIndex = sectionIndex + sectionHeader.length;
        const remainingContent = content.substring(afterHeaderIndex);

        // Find the end of our section (next section header or end of file)
        const nextSectionMatch = remainingContent.match(/\n#[^\n]+/);
        let sectionContent: string;
        let afterSection = '';

        if (nextSectionMatch && nextSectionMatch.index !== undefined) {
          sectionContent = remainingContent.substring(0, nextSectionMatch.index);
          afterSection = remainingContent.substring(nextSectionMatch.index);
        } else {
          sectionContent = remainingContent;
        }

        // Parse existing entries and add new one
        const existingEntries = new Set(
          sectionContent.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
        );
        existingEntries.add(pathToExclude);

        // Rebuild content
        const newSectionContent = Array.from(existingEntries).join('\n');
        const newContent = beforeSection.trimEnd()
          + (beforeSection.length > 0 ? '\n\n' : '')
          + sectionHeader + '\n'
          + newSectionContent + '\n'
          + afterSection;

        await fs.writeFile(excludePath, newContent.trim() + '\n', 'utf8');
      }

      this.logger.debug(`[McpServerManager] Added ${pathToExclude} to git exclude`);
    } catch (error) {
      this.logger.warn(`[McpServerManager] Failed to update git exclude: ${error}`);
      // Don't throw - git exclude is optional
    }
  }

  /**
   * Remove path from .git/info/exclude
   * @param workspaceRoot
   * @param pathToRemove
   */
  private async removeFromGitExclude(workspaceRoot: string, pathToRemove: string): Promise<void> {
    if (!this.hasGitDirectory(workspaceRoot)) {
      return;
    }

    try {
      const excludePath = this.getGitExcludePath(workspaceRoot);
      if (!await fs.pathExists(excludePath)) {
        return;
      }

      const content = await fs.readFile(excludePath, 'utf8');

      // Find our section
      const sectionHeader = McpServerManager.GIT_EXCLUDE_SECTION_HEADER;
      const sectionIndex = content.indexOf(sectionHeader);
      if (sectionIndex === -1) {
        return;
      }

      const beforeSection = content.substring(0, sectionIndex);
      const afterHeaderIndex = sectionIndex + sectionHeader.length;
      const remainingContent = content.substring(afterHeaderIndex);

      // Find the end of our section
      const nextSectionMatch = remainingContent.match(/\n#[^\n]+/);
      let sectionContent: string;
      let afterSection = '';

      if (nextSectionMatch && nextSectionMatch.index !== undefined) {
        sectionContent = remainingContent.substring(0, nextSectionMatch.index);
        afterSection = remainingContent.substring(nextSectionMatch.index);
      } else {
        sectionContent = remainingContent;
      }

      // Parse and filter entries
      const remainingEntries = sectionContent
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && line !== pathToRemove);

      // Rebuild content
      const newContent: string = remainingEntries.length === 0
        ? beforeSection.trimEnd() + afterSection
        : beforeSection.trimEnd()
          + (beforeSection.length > 0 ? '\n\n' : '')
          + sectionHeader + '\n'
          + remainingEntries.join('\n') + '\n'
          + afterSection;

      await fs.writeFile(excludePath, newContent.trim() + '\n', 'utf8');
      this.logger.debug(`[McpServerManager] Removed ${pathToRemove} from git exclude`);
    } catch (error) {
      this.logger.warn(`[McpServerManager] Failed to update git exclude: ${error}`);
    }
  }

  /**
   * Remove servers of earlier versions of the same bundle, so installing a
   * newer version on top of an older one (without an uninstall) replaces them.
   *
   * Keep until at least the next major release; remove once MCP install moves
   * to `app` (#648) or install-on-top uninstalls the previous version.
   * @param config - Host MCP config read for this install.
   * @param tracking - Tracking metadata read for this install; updated in place.
   * @param bundleId - Bundle being installed.
   * @returns The config without the superseded servers.
   */
  private removeSupersededServers(
    config: McpConfiguration,
    tracking: McpTrackingMetadata,
    bundleId: string
  ): McpConfiguration {
    const servers = { ...config.servers };
    let removed = false;
    for (const [serverName, metadata] of Object.entries(tracking.managedServers)) {
      // 'github' strips the trailing version from both ids, so any version of this bundle matches.
      if (isSameBundleIdentity(metadata.bundleId, 'github', bundleId, 'github')) {
        delete servers[serverName];
        delete tracking.managedServers[serverName];
        removed = true;
      }
    }
    return removed ? this.configService.removeOrphanedInputs({ ...config, servers }) : config;
  }

  public async installServers(
    bundleId: string,
    bundleVersion: string,
    bundlePath: string,
    serversManifest: McpServersManifest,
    options: McpInstallOptions,
    inputsManifest?: VSCodeMcpInputDefinition[]
  ): Promise<McpInstallResult> {
    const result: McpInstallResult = {
      success: false,
      serversInstalled: 0,
      installedServers: [],
      errors: [],
      warnings: []
    };

    try {
      if (Object.keys(serversManifest).length === 0) {
        this.logger.debug(`No MCP servers to install for bundle ${bundleId}`);
        result.success = true;
        return result;
      }

      this.logger.info(`Installing ${Object.keys(serversManifest).length} MCP servers for bundle ${bundleId}`);

      const location = McpConfigLocator.getMcpConfigLocation(
        options.scope === 'workspace' ? 'repository' : 'user'
      );
      const level = location === undefined ? undefined : await this.recordLevelFor(options.scope === 'user' ? 'user' : undefined, location.configPath);
      if (level !== undefined) {
        await this.migrateTrackingToRecord(level);
      }
      const tracking = await this.configService.readTrackingMetadata(options.scope);
      // With a record, the record's update removes servers a new version dropped.
      const owned = level === undefined || location === undefined ? undefined : await this.ownedNames(level, location.configPath, tracking);
      const existingConfig = owned === undefined
        ? this.removeSupersededServers(await this.configService.readMcpConfig(options.scope), tracking, bundleId)
        : await this.configService.readMcpConfig(options.scope);

      const serversToInstall: Record<string, McpServerConfig> = {};

      for (const [serverName, definition] of Object.entries(serversManifest)) {
        const prefixedName = this.configService.generatePrefixedServerName(bundleId, serverName, options);

        const prepared = this.prepareServer(serverName, definition, bundleId, bundleVersion, bundlePath, location);
        if (!('definition' in prepared)) {
          result.warnings?.push(prepared.warning);
          continue;
        }
        if (prepared.warning) {
          result.warnings?.push(prepared.warning);
        }
        const serverConfig = prepared.definition;

        serversToInstall[prefixedName] = serverConfig;
        if (owned !== undefined && (owned.has(prefixedName) || McpServerManager.isSameServer(existingConfig.servers[prefixedName], serverConfig))) {
          // Its own server, from this bundle or an earlier version: written over.
          delete existingConfig.servers[prefixedName];
        }

        if (owned === undefined) {
          tracking.managedServers[prefixedName] = {
            bundleId,
            bundleVersion,
            originalName: serverName,
            originalConfig: definition,
            installedAt: new Date().toISOString(),
            scope: options.scope
          };
        }
      }

      if (location?.copilotNative && Object.keys(serversToInstall).length === 0) {
        result.success = true;
        return result;
      }

      // See the note in installServersToWorkspace: hosts that cannot resolve
      // `${input:id}` still get the server written, with a warning instead of a hard
      // failure, so the user can supply the value manually.
      const supportsInputs = location?.supportsInputs ?? false;
      const unsupportedInputs = this.describeUnsupportedInputs(serversToInstall, supportsInputs);
      if (unsupportedInputs) {
        result.warnings?.push(unsupportedInputs);
      }

      const mergeResult = await this.configService.mergeServers(
        existingConfig,
        serversToInstall,
        options,
        inputsManifest,
        supportsInputs
      );

      result.warnings?.push(...mergeResult.warnings);

      if (mergeResult.conflicts.length > 0 && !options.skipOnConflict && !options.overwrite) {
        result.errors?.push(`Conflicts detected: ${mergeResult.conflicts.join(', ')}`);
        result.success = false;
        return result;
      }

      await this.configService.writeMcpConfig(mergeResult.config, options.scope);
      // Reported as soon as they are in the file, so a later failure still lets the caller record or remove them.
      result.installedServers = Object.keys(serversToInstall).filter((name) => !mergeResult.conflicts.includes(name));
      result.serversInstalled = result.installedServers.length;
      if (owned === undefined) {
        await this.configService.writeTrackingMetadata(tracking, options.scope);
      }
      if (location !== undefined) {
        result.config = { path: location.configPath, serversKey: location.serversKey };
      }

      if (!location?.copilotNative) {
        const owners = owned === undefined ? undefined : new Map([...owned, ...Object.keys(serversToInstall).map((name): [string, string] => [name, bundleId])]);
        const { duplicatesDisabled, config: deduplicatedConfig } = await this.configService.detectAndDisableDuplicates(options.scope, owners);
        if (duplicatesDisabled.length > 0) {
          await this.configService.writeMcpConfig(deduplicatedConfig, options.scope);
          const duplicateNames = duplicatesDisabled.map((d) => d.serverName).join(', ');
          result.warnings?.push(`Disabled ${duplicatesDisabled.length} duplicate server(s): ${duplicateNames}`);
          this.logger.info(`Disabled ${duplicatesDisabled.length} duplicate MCP servers: ${duplicateNames}`);
        }
      }

      result.success = true;

      this.logger.info(`Successfully installed ${result.serversInstalled} MCP servers for bundle ${bundleId}`);
    } catch (error) {
      this.logger.error(`Failed to install MCP servers for bundle ${bundleId}`, error as Error);
      result.errors?.push((error as Error).message);
      result.success = false;
    }

    return result;
  }

  public async uninstallServers(
    bundleId: string,
    scope: 'user' | 'workspace'
  ): Promise<McpUninstallResult> {
    const result: McpUninstallResult = {
      success: false,
      serversRemoved: 0,
      removedServers: [],
      errors: []
    };

    try {
      this.logger.info(`Uninstalling MCP servers for bundle ${bundleId}`);

      const removedServers = await this.configService.removeServersForBundle(bundleId, scope);

      result.serversRemoved = removedServers.length;
      result.removedServers = removedServers;
      result.success = true;

      if (removedServers.length === 0) {
        this.logger.debug(`No MCP servers found for bundle ${bundleId}`);
      } else {
        this.logger.info(`Successfully uninstalled ${removedServers.length} MCP servers for bundle ${bundleId}`);

        // Re-enable duplicates that were disabled due to the removed servers
        await this.reEnableDuplicatesAfterRemoval(scope, removedServers);
      }
    } catch (error) {
      this.logger.error(`Failed to uninstall MCP servers for bundle ${bundleId}`, error as Error);
      result.errors?.push((error as Error).message);
      result.success = false;
    }

    return result;
  }

  /**
   * Install MCP servers to a workspace (repository scope)
   * @param bundleId - Bundle identifier
   * @param bundleVersion - Bundle version
   * @param workspaceRoot - Path to workspace root
   * @param serversManifest - MCP servers to install
   * @param options - Installation options including commitMode
   * @param inputsManifest
   */
  public async installServersToWorkspace(
    bundleId: string,
    bundleVersion: string,
    workspaceRoot: string,
    serversManifest: McpServersManifest,
    options: McpWorkspaceInstallOptions,
    inputsManifest?: VSCodeMcpInputDefinition[]
  ): Promise<McpInstallResult> {
    const result: McpInstallResult = {
      success: false,
      serversInstalled: 0,
      installedServers: [],
      errors: [],
      warnings: []
    };

    try {
      if (Object.keys(serversManifest).length === 0) {
        this.logger.debug(`No MCP servers to install for bundle ${bundleId}`);
        result.success = true;
        return result;
      }

      this.logger.info(`Installing ${Object.keys(serversManifest).length} MCP servers for bundle ${bundleId} to workspace`);

      const workspaceLocation = this.getWorkspaceMcpLocation(workspaceRoot);
      const level = await this.recordLevelFor('repository', workspaceLocation.configPath, workspaceRoot);
      if (level !== undefined) {
        await this.migrateTrackingToRecord(level, workspaceRoot);
      }
      const tracking = await this.readWorkspaceTrackingMetadata(workspaceRoot);
      // With a record, the record's update removes servers a new version dropped.
      const owned = level === undefined ? undefined : await this.ownedNames(level, workspaceLocation.configPath, tracking, workspaceRoot);
      const existingConfig = owned === undefined
        ? this.removeSupersededServers(await this.readWorkspaceMcpConfig(workspaceRoot), tracking, bundleId)
        : await this.readWorkspaceMcpConfig(workspaceRoot);

      const serversToInstall: Record<string, McpServerConfig> = {};
      const conflicts: string[] = [];

      for (const [serverName, definition] of Object.entries(serversManifest)) {
        const prefixedName = this.configService.generatePrefixedServerName(bundleId, serverName, options);

        const prepared = this.prepareServer(serverName, definition, bundleId, bundleVersion, workspaceRoot, workspaceLocation);
        if (!('definition' in prepared)) {
          result.warnings?.push(prepared.warning);
          continue;
        }
        if (prepared.warning) {
          result.warnings?.push(prepared.warning);
        }
        const serverConfig = prepared.definition;

        // Check for conflicts; a server the record or the tracking lists, or one already as written, is this bundle's
        const isOwn = owned !== undefined
          && (owned.has(prefixedName) || McpServerManager.isSameServer(existingConfig.servers[prefixedName], serverConfig));
        if (existingConfig.servers[prefixedName] && !isOwn) {
          if (options.overwrite) {
            result.warnings?.push(`Overwriting existing server: ${prefixedName}`);
          } else if (options.skipOnConflict) {
            result.warnings?.push(`Skipping conflicting server: ${prefixedName}`);
            continue;
          } else {
            conflicts.push(prefixedName);
            continue;
          }
        }

        serversToInstall[prefixedName] = serverConfig;

        if (owned === undefined) {
          tracking.managedServers[prefixedName] = {
            bundleId,
            bundleVersion,
            originalName: serverName,
            originalConfig: definition,
            installedAt: new Date().toISOString(),
            scope: 'workspace'
          };
        }
      }

      // Check for unresolved conflicts
      if (conflicts.length > 0 && !options.skipOnConflict && !options.overwrite) {
        result.errors?.push(`Conflicts detected: ${conflicts.join(', ')}`);
        result.success = false;
        return result;
      }

      if (workspaceLocation.copilotNative && Object.keys(serversToInstall).length === 0) {
        result.success = true;
        return result;
      }

      // Hosts that cannot resolve `${input:id}` (e.g. Kiro) still get the server
      // written, because a present-but-unconfigured server is more useful than no
      // server at all — the user can fill the value in directly. We surface a warning
      // so they know the manual step is required.
      const supportsInputs = workspaceLocation.supportsInputs;
      const unsupportedInputs = this.describeUnsupportedInputs(serversToInstall, supportsInputs);
      if (unsupportedInputs) {
        result.warnings?.push(unsupportedInputs);
      }

      // Merge servers into existing config
      // Spread `existingConfig` first so unrelated top-level state in the host's file
      // survives the merge. See the equivalent note in McpConfigService.mergeServers.
      // Do not add bundle input declarations on hosts that cannot resolve them.
      // Preserve any existing declarations as part of the host config round-trip.
      const mergedInputs = supportsInputs
        ? this.configService.mergeInputs(existingConfig.inputs, inputsManifest)
        : existingConfig.inputs;

      // Auto-derive missing input declarations from ${input:id} references in the
      // newly-installed servers, using the shared helper in McpConfigService.
      // Skipped when the host does not resolve inputs: the declaration would be dead
      // weight in the file and can mislead the user into thinking a prompt will appear.
      let finalInputs = mergedInputs;
      if (supportsInputs) {
        const { inputs: derivedInputs, warnings: derivedWarnings } =
          this.configService.autoDeriveMissingInputs(serversToInstall, mergedInputs);
        finalInputs = derivedInputs;
        for (const w of derivedWarnings) {
          this.logger.warn(w);
        }
        result.warnings?.push(...derivedWarnings);
      }

      const mergedConfig: McpConfiguration = {
        ...existingConfig,
        servers: { ...existingConfig.servers, ...serversToInstall },
        tasks: existingConfig.tasks,
        inputs: finalInputs
      };

      // Write config and tracking
      await this.writeWorkspaceMcpConfig(workspaceRoot, mergedConfig);
      // Reported as soon as they are in the file, so a later failure still lets the caller record or remove them.
      result.installedServers = Object.keys(serversToInstall);
      result.serversInstalled = result.installedServers.length;
      if (owned === undefined) {
        await this.writeWorkspaceTrackingMetadata(workspaceRoot, tracking);
      }
      result.config = { path: workspaceLocation.configPath, serversKey: workspaceLocation.serversKey };

      // Handle git exclude for local-only mode
      if (options.commitMode === 'local-only') {
        await this.addToGitExclude(workspaceRoot, this.getWorkspaceMcpExcludePattern(workspaceRoot));
      }

      result.success = true;

      this.logger.info(`Successfully installed ${result.serversInstalled} MCP servers for bundle ${bundleId} to workspace`);
    } catch (error) {
      this.logger.error(`Failed to install MCP servers for bundle ${bundleId} to workspace`, error as Error);
      result.errors?.push((error as Error).message);
      result.success = false;
    }

    return result;
  }

  /**
   * Uninstall MCP servers from a workspace (repository scope)
   * @param bundleId - Bundle identifier
   * @param workspaceRoot - Path to workspace root
   */
  public async uninstallServersFromWorkspace(
    bundleId: string,
    workspaceRoot: string
  ): Promise<McpUninstallResult> {
    const result: McpUninstallResult = {
      success: false,
      serversRemoved: 0,
      removedServers: [],
      errors: []
    };

    try {
      this.logger.info(`Uninstalling MCP servers for bundle ${bundleId} from workspace`);

      const config = await this.readWorkspaceMcpConfig(workspaceRoot);
      const tracking = await this.readWorkspaceTrackingMetadata(workspaceRoot);
      const removedServers: string[] = [];

      // Find and remove servers for this bundle
      for (const [serverName, metadata] of Object.entries(tracking.managedServers)) {
        if (metadata.bundleId === bundleId) {
          if (config.servers[serverName]) {
            delete config.servers[serverName];
            removedServers.push(serverName);
          }
          delete tracking.managedServers[serverName];
        }
      }

      if (removedServers.length > 0) {
        const cleanedConfig = this.configService.removeOrphanedInputs(config);
        await this.writeWorkspaceMcpConfig(workspaceRoot, cleanedConfig);
        await this.writeWorkspaceTrackingMetadata(workspaceRoot, tracking);
        this.logger.info(`Removed ${removedServers.length} MCP servers for bundle ${bundleId} from workspace`);
      } else {
        this.logger.debug(`No MCP servers found for bundle ${bundleId} in workspace`);
      }

      // Check if we should clean up git exclude
      // Only remove from git exclude if no more managed servers exist
      const hasRemainingManagedServers = Object.keys(tracking.managedServers).length > 0;
      if (!hasRemainingManagedServers) {
        await this.removeFromGitExclude(workspaceRoot, this.getWorkspaceMcpExcludePattern(workspaceRoot));
      }

      result.serversRemoved = removedServers.length;
      result.removedServers = removedServers;
      result.success = true;
    } catch (error) {
      this.logger.error(`Failed to uninstall MCP servers for bundle ${bundleId} from workspace`, error as Error);
      result.errors?.push((error as Error).message);
      result.success = false;
    }

    return result;
  }

  /**
   * After the install record removed a bundle's servers: re-enable duplicates
   * they disabled, and drop the git exclude once no server of the file is left.
   * @param serverNames - Names the record removed.
   * @param level - Record level of the MCP file.
   * @param workspaceRoot - Workspace root, at repository level.
   */
  public async afterRecordRemoval(serverNames: readonly string[], level: 'user' | 'repository', workspaceRoot?: string): Promise<void> {
    if (this.ownership === undefined || this.recordLevel(level) === undefined) {
      return;
    }
    try {
      if (level === 'repository' && workspaceRoot !== undefined) {
        const location = this.getWorkspaceMcpLocation(workspaceRoot);
        const tracking = await this.readWorkspaceTrackingMetadata(workspaceRoot);
        const owners = await this.ownedNames(level, location.configPath, tracking, workspaceRoot);
        if (owners.size === 0) {
          await this.removeFromGitExclude(workspaceRoot, this.getWorkspaceMcpExcludePattern(workspaceRoot));
        }
        return;
      }
      if (level === 'user' && serverNames.length > 0) {
        const location = McpConfigLocator.getMcpConfigLocation('user');
        const owners = location === undefined
          ? undefined
          : await this.ownedNames(level, location.configPath, await this.configService.readTrackingMetadata('user'));
        await this.reEnableDuplicatesAfterRemoval('user', [...serverNames], owners);
      }
    } catch (error) {
      this.logger.warn(`[McpServerManager] Could not finish removing MCP servers: ${error}`);
    }
  }

  /**
   * Keep server ownership in the install records: installs then neither read
   * nor write the tracking file, which is migrated into the records and removed.
   * @param ownership - The install records' view of MCP servers.
   */
  public setRecordOwnership(ownership: McpRecordOwnership): void {
    this.ownership = ownership;
  }

  /**
   * Hand the servers of the tracking file to the install record entries of their
   * bundles, and remove the file once nothing is left in it. Servers no entry
   * takes stay tracked, so an older install still uninstalls them.
   * @param level - Record level of the MCP file.
   * @param workspaceRoot - Workspace root, at repository level.
   */
  public async migrateTrackingToRecord(level: 'user' | 'repository', workspaceRoot?: string): Promise<void> {
    if (this.ownership === undefined || this.recordLevel(level) === undefined || (level === 'repository' && workspaceRoot === undefined)) {
      return;
    }
    try {
      const location = level === 'repository'
        ? this.getWorkspaceMcpLocation(workspaceRoot as string)
        : McpConfigLocator.getMcpConfigLocation('user');
      if (location === undefined || !await fs.pathExists(location.trackingPath)) {
        return;
      }
      const tracking = level === 'repository'
        ? await this.readWorkspaceTrackingMetadata(workspaceRoot as string)
        : await this.configService.readTrackingMetadata('user');
      const config = level === 'repository'
        ? await this.readWorkspaceMcpConfig(workspaceRoot as string)
        : await this.configService.readMcpConfig('user');
      const present = Object.entries(tracking.managedServers)
        .filter(([name]) => Object.hasOwn(config.servers, name))
        .map(([name, metadata]) => ({ name, bundleId: metadata.bundleId, item: metadata.originalName, definition: config.servers[name] }));
      const taken = new Set(await this.ownership.adopt(level, location.configPath, workspaceRoot, present));
      for (const name of Object.keys(tracking.managedServers)) {
        if (taken.has(name) || !Object.hasOwn(config.servers, name)) {
          delete tracking.managedServers[name];
        }
      }
      if (Object.keys(tracking.managedServers).length === 0) {
        await fs.remove(location.trackingPath);
        this.logger.info(`[McpServerManager] Moved the MCP tracking of ${location.configPath} into the install record`);
      } else if (level === 'repository') {
        await this.writeWorkspaceTrackingMetadata(workspaceRoot as string, tracking);
      } else {
        await this.configService.writeTrackingMetadata(tracking, 'user');
      }
    } catch (error) {
      this.logger.warn(`[McpServerManager] Could not move the MCP tracking into the install record: ${error}`);
    }
  }
}
