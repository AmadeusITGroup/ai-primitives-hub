/**
 * Bundle Installer Service
 * Handles extracting and installing bundle files
 *
 * Architecture Note:
 * - Remote bundles use the unified architecture: adapter.downloadBundle() -> installFromBuffer()
 * - Each adapter (GitHub, HTTP, Local, etc.) handles its own download logic and authentication
 * - This service focuses on extraction, validation, and installation from Buffer
 * - The install() method is only used for local file:// URLs
 * - The downloadFile() method has been removed as downloads are now handled by adapters
 */

import {
  createHash,
} from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  promisify,
} from 'node:util';
import {
  type DeclinedDestination,
  declinedDestinationsOf,
  destinationOwnersOf,
  findModifiedFiles,
  InstallPipeline,
  InstallPipelineError,
  type LocatedToolEntry,
  type RecordHubInput,
  recordIdentityOf,
  type RecordInstallResult,
  type RecordSourceInput,
  type SiblingSync,
  writerGroupFor,
} from '@ai-primitives-hub/app';
import type {
  BundleDownloader,
  BundleExtractor,
  BundleResolver,
  BundleSpec,
  ExtractedFiles,
  Installable,
  InstallDestinationConflict,
  McpServersKey,
  RecordedMcpServer,
  RecordLocation,
  Target,
  TargetType,
  TargetWriter,
  TargetWriteResult,
} from '@ai-primitives-hub/core';
import {
  isRecordError,
  parseGitHubOwnerRepo,
  relativeInside,
  resolveMcpServerKey,
} from '@ai-primitives-hub/core';
import {
  ZipBundleExtractor,
} from '@ai-primitives-hub/infra';
import * as yaml from 'js-yaml';
import * as vscode from 'vscode';
import {
  RegistryStorage,
} from '../storage/registry-storage';
import type {
  McpInstallResult,
  McpServerNaming,
} from '../types/mcp';
import {
  Bundle,
  DeploymentManifest,
  InstallationScope,
  InstalledBundle,
  InstallOptions,
  RepositoryCommitMode,
} from '../types/registry';
import {
  chooseDestinationConflicts,
  type DestinationConflictChoice,
} from '../ui/destination-conflict-prompt';
import {
  getSkillName,
} from '../utils/copilot-file-type-utils';
import {
  ensureDirectory,
} from '../utils/file-integrity-service';
import {
  detectHostApp,
} from '../utils/host-app';
import {
  Logger,
} from '../utils/logger';
import {
  resolveContainedPath,
} from '../utils/path-safety';
import {
  getWorkspaceRoot,
} from '../utils/scope-selection-ui';
import {
  checkPathExists,
} from '../utils/symlink-utils';
import {
  ExtensionRecordAdapter,
} from './extension-record-adapter';
import {
  McpServerManager,
} from './mcp-server-manager';
import {
  RepositoryScopeService,
} from './repository-scope-service';
import {
  DestinationChoices,
  IScopeService,
} from './scope-service';
import {
  ScopeServiceFactory,
} from './scope-service-factory';
import {
  UserScopeService,
} from './user-scope-service';

const writeFile = promisify(fs.writeFile);
const readFile = promisify(fs.readFile);
const readdir = promisify(fs.readdir);
const lstat = promisify(fs.lstat);
const unlink = promisify(fs.unlink);
const rmdir = promisify(fs.rmdir);
const symlink = promisify(fs.symlink);

/** A repository install prepared before any file is written. */
interface PreparedRepositoryInstall {
  workspaceRoot: string;
  /** Record file the entry is recorded in. */
  location: RecordLocation;
  /** Configured source the entry records. */
  source: RecordSourceInput;
  /** The source's shareable hub. */
  hub?: RecordHubInput;
  /** Root-relative files of the replaced host entries modified or missing before the write. */
  modified: ReadonlySet<string>;
}

/** An in-place repository update: the old entry, read before the write. */
export interface RepositoryUpdateInPlace {
  /** Bundle id of the installed version; the new version may carry another id. */
  previousBundleId: string;
  /** File holding the host entry, when the record has one. */
  location?: RecordLocation;
  /** Root-relative paths of the old entry modified or missing before the write. */
  modified: ReadonlySet<string>;
  /** Bundle id whose MCP servers the update removes, once the user has answered about files in the way. */
  replacedMcpServersOf?: string;
}

/** A user install on the shared user record, prepared before any file is written. */
interface PreparedUserInstall {
  location: RecordLocation;
  /** Configured source the entry records. */
  source: RecordSourceInput;
  /** The source's shareable hub. */
  hub?: RecordHubInput;
  /** Bundle id of the installed version an update replaces, when the user record has its host entry. */
  previousBundleId?: string;
  /** Home-relative paths of the replaced host entries that were modified or missing before the write. */
  modified: ReadonlySet<string>;
  /** Absolute paths of the replaced host entries' files that are unchanged, which the sync may rewrite. */
  owned: ReadonlySet<string>;
  /** Ids of the replaced host entries, any version of the bundle. */
  replacedBundleIds: string[];
  /** Ids whose profile installation the install replaces, any version of the bundle. */
  profileEntryIds: string[];
}

/** The installed bundle as the record describes it: the manifest id and the bundle's files by bundle path. */
interface InstalledContent {
  name: string;
  files: ReadonlyMap<string, Uint8Array>;
  /** The MCP servers the install wrote; absent when the install does not handle MCP servers. */
  mcp?: InstalledMcpServers;
}

/** MCP servers an install wrote into the host tool's MCP file. */
interface InstalledMcpServers {
  /** The MCP file; absent when nothing was written. */
  file?: { path: string; serversKey: McpServersKey };
  /** Server names with the bundle item each came from. */
  servers: { name: string; item: string }[];
}

/** What {@link BundleInstaller.recordHostInstall} records, at either level. */
interface HostInstallToRecord {
  location: RecordLocation;
  /** Configured source the entry records. */
  source: RecordSourceInput;
  /** The source's shareable hub. */
  hub?: RecordHubInput;
  /** Root the written paths are recorded against: the workspace folder, or home. */
  workspaceRoot: string;
  written: readonly string[];
  /** Writer-group siblings brought along; repository level only. */
  syncSiblings?: (tool: string) => boolean;
  /** The installed bundle's manifest id and files: the record's bundle name, `integrity` and `sourcePath`s. */
  content?: InstalledContent;
  /**
   * The host entry an update replaces when the bundle id changes. With
   * `deleteFilesNow` (repository) its files go with the entry; otherwise with
   * the superseded files after both saves (user).
   */
  previous?: { bundleId: string; location: RecordLocation; deleteFilesNow: boolean };
  /** Root-relative paths that were modified or missing before the write; never deleted. */
  modified: ReadonlySet<string>;
  /** Files the bundle left in place by the user's choice, absolute; absent keeps the recorded ones it did not write. */
  declined?: readonly { path: string; heldBy?: string }[];
  /** Files the user chose to replace although another bundle recorded them; they move to this bundle. */
  takeOverPaths?: readonly string[];
}

/** What the user chose for the files in the way of a repository install, for the write and the record. */
interface RepositoryDestinations {
  choices: DestinationChoices;
  record: Pick<HostInstallToRecord, 'declined' | 'takeOverPaths'>;
  /** Kept files to open next to the bundle's version once installed (#761). */
  merge: { path: string; source: string }[];
}

/**
 * Bundle Installer
 */
export class BundleInstaller {
  private readonly logger: Logger;
  private readonly copilotSync: UserScopeService;
  private readonly mcpManager: McpServerManager;
  private readonly storage: RegistryStorage;
  private readonly targetType: TargetType;
  private readonly records: ExtensionRecordAdapter;

  /**
   * Create a new BundleInstaller.
   * @param context - VS Code extension context.
   * @param targetType - Host editor target type, also the recorded tool; detected by default.
   * @param records - Shared install record adapter; built over the stored sources by default.
   */
  constructor(private readonly context: vscode.ExtensionContext, targetType?: TargetType, records?: ExtensionRecordAdapter) {
    this.logger = Logger.getInstance();
    this.copilotSync = new UserScopeService(context);
    this.mcpManager = new McpServerManager();
    this.storage = new RegistryStorage(context);
    this.targetType = targetType ?? detectHostApp();
    this.records = records ?? new ExtensionRecordAdapter({ sources: { listSources: () => this.storage.getSources() }, hostTool: this.targetType });
    this.mcpManager.setRecordOwnership(this.records.mcpOwnership());
  }

  /**
   * Get the appropriate scope service for the given scope
   * @param scope
   */
  private getScopeService(scope: InstallationScope): IScopeService {
    if (scope === 'repository') {
      return this.getRepositoryScopeService();
    }
    return ScopeServiceFactory.create(scope, this.context);
  }

  /**
   * Decide what to do with the files in the way of a repository install,
   * before anything is written. Files the bundle declined earlier stay
   * declined; files of this bundle edited since its install are replaced,
   * as before (an update asks about them first); any other file in the way
   * is shown to the user, who chooses to replace or keep each one.
   * @param bundle - Bundle being installed.
   * @param repoService - Repository scope service of the workspace.
   * @param installDir - Extracted bundle folder.
   * @param prepared - The prepared repository install.
   * @param previousBundleId - The id of the entry an update replaces, when it differs.
   * @throws {Error} When the user cancels.
   */
  private async chooseRepositoryDestinations(
    bundle: Bundle,
    repoService: RepositoryScopeService,
    installDir: string,
    prepared: PreparedRepositoryInstall,
    previousBundleId?: string
  ): Promise<RepositoryDestinations> {
    const root = prepared.location.root;
    const replaces = previousBundleId === undefined || previousBundleId === bundle.id ? [] : [previousBundleId];
    const earlier = await repoService.declinedFor(bundle.id, bundle.version);
    const forcePaths = [...prepared.modified].map((file) => path.resolve(root, ...file.split('/')));
    const conflicts = await repoService.planConflicts(bundle.id, bundle.version, installDir, {
      forcePaths,
      declinedPaths: earlier.map((item) => item.path),
      replaces
    });
    const destinations = await this.askDestinations(bundle, conflicts, root, forcePaths, earlier);
    return { ...destinations, choices: { ...destinations.choices, replaces } };
  }

  /**
   * The user scope counterpart of {@link chooseRepositoryDestinations}, for the
   * prompt files the user record and the Copilot folders hold.
   * @param bundle - Bundle being installed.
   * @param installDir - Extracted bundle folder.
   * @param prepared - The prepared user install.
   * @throws {Error} When the user cancels.
   */
  private async chooseUserDestinations(bundle: Bundle, installDir: string, prepared: PreparedUserInstall): Promise<RepositoryDestinations> {
    const root = prepared.location.root;
    const entries = await this.records.listUserEntries();
    const replaced = new Set(prepared.replacedBundleIds);
    const identity = recordIdentityOf(bundle.id, bundle.version);
    const owners = destinationOwnersOf(entries).filter((owner) => owner.identity !== identity && !replaced.has(owner.bundleId));
    const earlier = declinedDestinationsOf(entries, bundle.id, bundle.version, this.records.hostTool);
    const forcePaths = [...prepared.modified].map((file) => path.resolve(root, ...file.split('/')));
    const conflicts = await this.copilotSync.planConflicts(bundle.id, installDir, owners, {
      forcePaths,
      declinedPaths: earlier.map((item) => item.path),
      owned: prepared.owned
    });
    return this.askDestinations(bundle, conflicts, root, forcePaths, earlier);
  }

  /**
   * Ask the user about the files in the way, if any, and turn the answer into
   * the write's choices and what the record keeps.
   * @param bundle - Bundle being installed.
   * @param conflicts - Files in the way.
   * @param root - Folder the paths are shown relative to.
   * @param forcePaths - Destinations already to replace.
   * @param earlier - Destinations the bundle declined earlier.
   * @throws {Error} When the user cancels.
   */
  private async askDestinations(
    bundle: Bundle,
    conflicts: readonly (InstallDestinationConflict & { source?: string })[],
    root: string,
    forcePaths: readonly string[],
    earlier: readonly DeclinedDestination[]
  ): Promise<RepositoryDestinations> {
    let choice: DestinationConflictChoice<InstallDestinationConflict & { source?: string }> = { replace: [], keep: [] };
    if (conflicts.length > 0) {
      const answer = await chooseDestinationConflicts(bundle.name, conflicts, root);
      if (answer === undefined) {
        throw new Error(`Installation cancelled: ${conflicts.length === 1 ? 'a file' : `${conflicts.length} files`} of ${bundle.name} ${conflicts.length === 1 ? 'is' : 'are'} in the way`);
      }
      choice = answer;
    }
    const kept = choice.keep.map((conflict) => ({
      path: conflict.path,
      ...(conflict.reason === 'owned-by-another-bundle' && conflict.ownerBundleId !== undefined ? { heldBy: conflict.ownerBundleId } : {})
    }));
    return {
      choices: {
        bundleId: bundle.id,
        version: bundle.version,
        forcePaths: [...forcePaths, ...choice.replace.map((conflict) => conflict.path)],
        declinedPaths: [...earlier, ...kept].map((item) => item.path)
      },
      record: {
        declined: [...earlier, ...kept],
        takeOverPaths: choice.replace.filter((conflict) => conflict.reason === 'owned-by-another-bundle').map((conflict) => conflict.path)
      },
      merge: (choice.merge ?? []).flatMap((conflict) => conflict.source === undefined ? [] : [{ path: conflict.path, source: conflict.source }])
    };
  }

  /**
   * Open each kept file the user chose to merge next to the bundle's version
   * of it (#761): the bundle's file on the left, theirs on the right, where
   * they copy what they want. The install keeps their file either way.
   * @param bundle - Bundle installed.
   * @param merge - Kept files and the bundle's file for each.
   */
  private async openMerges(bundle: Bundle, merge: readonly { path: string; source: string }[]): Promise<void> {
    for (const file of merge) {
      try {
        await vscode.commands.executeCommand(
          'vscode.diff',
          vscode.Uri.file(file.source),
          vscode.Uri.file(file.path),
          `${path.basename(file.path)}: ${bundle.name} ↔ yours`,
          // A preview tab would be replaced by the next file's comparison.
          { preview: false }
        );
      } catch (error) {
        this.logger.warn(`Could not open ${file.path} next to the version from ${bundle.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** The repository scope service for the open workspace, wired to the shared record. */
  private getRepositoryScopeService(): RepositoryScopeService {
    const workspaceRoot = getWorkspaceRoot();
    if (!workspaceRoot) {
      throw new Error('Repository scope requires an open workspace. Please open a workspace and try again.');
    }
    return new RepositoryScopeService(workspaceRoot, this.storage, this.targetType, this.records);
  }

  /**
   * Show a `RECORD.*` error once and rethrow it; other errors pass through.
   * @param error - Anything thrown.
   * @param written - Files the writer wrote before the error.
   * @param root - Record root, for "Open file".
   */
  private rethrowRecordError(error: unknown, written: readonly string[] = [], root?: string): never {
    this.records.showRecordError(error, written, root);
    throw error;
  }

  /**
   * Check the configured source and load both record files before anything is written.
   * @param bundle - Bundle to install.
   * @param commitMode - Commit mode of the install.
   * @param inPlace - The old entry, for an update.
   */
  private async prepareRepositoryInstall(
    bundle: Bundle,
    commitMode: RepositoryCommitMode,
    inPlace?: RepositoryUpdateInPlace
  ): Promise<PreparedRepositoryInstall> {
    const workspaceRoot = getWorkspaceRoot();
    if (!workspaceRoot) {
      throw new Error('Repository scope requires an open workspace. Please open a workspace and try again.');
    }
    const { source, hub } = await this.records.buildRecordSource(bundle.sourceId);
    try {
      const location = inPlace?.location ?? await this.records.prepareInstall(workspaceRoot, commitMode);
      await this.records.checkSourceHub(location, source, hub);
      return { workspaceRoot, location, source, hub, modified: inPlace?.modified ?? await this.modifiedOfSameIdentity(workspaceRoot, bundle) };
    } catch (error) {
      this.rethrowRecordError(error);
    }
  }

  /**
   * Files of the host entries the install replaces, any version of the bundle, modified or missing now.
   * @param workspaceRoot - Workspace folder.
   * @param bundle - Bundle to install.
   */
  private async modifiedOfSameIdentity(workspaceRoot: string, bundle: Bundle): Promise<Set<string>> {
    const modified = new Set<string>();
    for (const located of await this.records.findHostEntries(workspaceRoot, bundle.id, bundle.version)) {
      for (const file of await findModifiedFiles(this.records.fs, located.location.root, located.entry.files)) {
        modified.add(file);
      }
    }
    return modified;
  }

  /**
   * Record the host tool's entry with the written files, bring writer-group
   * siblings along, then delete superseded files except modified ones.
   * Recording clears a migrated `unknown` entry and keeps its files.
   * @param bundle - Installed bundle.
   * @param prepared - Result of {@link prepareRepositoryInstall}.
   * @param written - Absolute paths the writer wrote.
   * @param routeKeys - Kinds the bundle wrote, as `kindRoutes` keys.
   * @param inPlace - The old entry, for an update.
   * @param content - The installed bundle's manifest id and files.
   * @param destinations
   */
  private async recordRepositoryInstall(
    bundle: Bundle,
    prepared: PreparedRepositoryInstall,
    written: readonly string[],
    routeKeys: readonly string[],
    inPlace?: RepositoryUpdateInPlace,
    content?: InstalledContent,
    destinations?: RepositoryDestinations['record']
  ): Promise<void> {
    const group = writerGroupFor(this.records.hostTool, routeKeys);
    const warnings = await this.recordHostInstall(bundle, {
      ...destinations,
      content,
      location: prepared.location,
      source: prepared.source,
      hub: prepared.hub,
      workspaceRoot: prepared.workspaceRoot,
      written,
      syncSiblings: (tool) => group.includes(tool),
      previous: inPlace?.location === undefined
        ? undefined
        : { bundleId: inPlace.previousBundleId, location: inPlace.location, deleteFilesNow: true },
      modified: prepared.modified
    }, (change) => {
      this.reportOutOfDateSiblings(bundle.id, change.siblings);
    });
    this.logWarnings(warnings);
    this.logger.debug(`Recorded ${bundle.id} for ${this.records.hostTool} in ${prepared.location.path}`);
  }

  /**
   * Record the host tool's entry at either level, remove the old id's entry on
   * an id change, run `beforeDelete`, then delete superseded files except modified ones.
   * @param bundle - Installed bundle.
   * @param input - Where and what to record.
   * @param beforeDelete - Runs after the saves, before the superseded files are deleted.
   * @throws {RegistryError} A `RECORD.*` error, after it was shown once.
   */
  /**
   * Run the file sync and record step of an install; when it fails, remove the
   * MCP servers the install wrote that no record entry lists, so nothing is left
   * that no record or tracking file knows.
   * @param location - Record file the install is recorded in.
   * @param mcp - The servers the install wrote.
   * @param step - Sync and record.
   */
  private async removingUnrecordedMcpServersOnFailure(location: RecordLocation, mcp: InstalledMcpServers | undefined, step: () => Promise<void>): Promise<void> {
    try {
      await step();
    } catch (error) {
      if (mcp?.file !== undefined && mcp.servers.length > 0) {
        try {
          const recorded = await this.records.service.recordedMcpServersIn(location, mcp.file.path);
          const unrecorded = mcp.servers.filter((server) => !recorded.has(server.name));
          const servers = await this.records.service.describeMcpServers(location.root, mcp.file, unrecorded);
          const removal = await this.records.service.removeRecordedMcpServers(location.root, servers);
          this.logWarnings(removal.warnings);
        } catch (cleanup) {
          this.logger.warn(`[BundleInstaller] Could not remove the MCP servers of the failed install: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`);
        }
      }
      throw error;
    }
  }

  /**
   * The MCP servers the record lists for the host entry an uninstall removes.
   * @param installed - Bundle being uninstalled.
   * @param userEntry - Its user record entry, at user level.
   */
  private async recordedHostMcpServers(installed: InstalledBundle, userEntry: LocatedToolEntry | undefined): Promise<RecordedMcpServer[]> {
    if (userEntry !== undefined) {
      return userEntry.entry.mcpServers ?? [];
    }
    const workspaceRoot = installed.scope === 'repository' ? getWorkspaceRoot() : undefined;
    if (workspaceRoot === undefined) {
      return [];
    }
    try {
      return (await this.records.findHostEntries(workspaceRoot, installed.bundleId))
        .filter((located) => located.bundleId === installed.bundleId)
        .flatMap((located) => located.entry.mcpServers ?? []);
    } catch {
      // The uninstall reports the record error itself.
      return [];
    }
  }

  /**
   * The MCP servers an install wrote, as the record lists them; `undefined` when
   * the install does not handle MCP servers or the MCP file is outside the level root.
   * @param root - Level root.
   * @param mcp - What the install wrote.
   */
  private async recordedMcpServersOf(root: string, mcp: InstalledMcpServers | undefined): Promise<RecordedMcpServer[] | undefined> {
    if (mcp === undefined) {
      return undefined;
    }
    if (mcp.file === undefined || mcp.servers.length === 0) {
      return [];
    }
    try {
      return await this.records.service.describeMcpServers(root, mcp.file, mcp.servers);
    } catch (error) {
      if (isRecordError(error, 'RECORD.PATH_OUTSIDE_ROOT')) {
        this.logger.warn(`MCP servers in ${mcp.file.path} are not recorded: the file is outside ${root}`);
        return undefined;
      }
      throw error;
    }
  }

  /**
   * Refuse a user-scope bundle whose items would be one file, from its archive,
   * before anything is removed or written.
   * @param bundle - Bundle to install.
   * @param bundleBuffer - Its archive.
   * @throws {TargetWriteCollisionError} Naming both items and the destination.
   */
  private async assertNoUserCollisions(bundle: Bundle, bundleBuffer: Buffer): Promise<void> {
    const files = await new ZipBundleExtractor().extract(bundleBuffer);
    const manifest = files.get('deployment-manifest.yml');
    if (manifest === undefined) {
      return;
    }
    const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'aph-update-check-'));
    try {
      for (const [entryPath, bytes] of files) {
        const outPath = resolveContainedPath(folder, entryPath, 'bundle file path');
        await ensureDirectory(path.dirname(outPath));
        await writeFile(outPath, Buffer.from(bytes));
      }
      await this.copilotSync.assertNoCollisions(bundle.id, folder);
    } finally {
      await fs.promises.rm(folder, { recursive: true, force: true });
    }
  }

  /**
   * Put back the bundle cache files an update replaced, and remove those it added.
   * @param replaced - Each written file with its earlier bytes, `null` for a new file.
   */
  private async restoreCacheFiles(replaced: ReadonlyMap<string, Buffer | null>): Promise<void> {
    for (const [file, bytes] of replaced) {
      await (bytes === null ? unlink(file) : writeFile(file, bytes)).catch((error: unknown) => {
        this.logger.warn(`Could not restore ${file} in the bundle cache: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }

  private async recordHostInstall(
    bundle: Bundle,
    input: HostInstallToRecord,
    beforeDelete?: (change: RecordInstallResult) => Promise<void> | void
  ): Promise<string[]> {
    const root = input.location.root;
    const tool = this.records.hostTool;
    const changes: RecordInstallResult[] = [];
    const warnings: string[] = [];
    try {
      const mcpServers = await this.recordedMcpServersOf(root, input.content?.mcp);
      const writtenPaths = new Set(input.written.map((written) => path.resolve(written)));
      const wasWritten = (file: string): boolean => writtenPaths.has(file);
      const change = await this.records.service.recordInstall({
        location: input.location,
        bundleId: bundle.id,
        version: bundle.version,
        tool,
        source: input.source,
        hub: input.hub,
        sourceType: input.source.type,
        writtenPaths: input.written,
        workspaceRoot: input.workspaceRoot,
        syncSiblings: input.syncSiblings,
        ...(input.content === undefined ? {} : { name: input.content.name, bundleFiles: input.content.files }),
        ...(mcpServers === undefined ? {} : { mcpServers }),
        ...(input.declined === undefined ? {} : { declined: input.declined }),
        // A file the sync could not write stays its owner's.
        ...(input.takeOverPaths === undefined ? {} : { takeOverPaths: input.takeOverPaths.filter((taken) => wasWritten(path.resolve(taken))) })
      });
      changes.push(change);
      warnings.push(...change.warnings);
      const previous = input.previous;
      if (previous !== undefined && previous.bundleId !== bundle.id
        && (await this.records.service.findEntries([previous.location], previous.bundleId, tool)).length > 0) {
        // Another bundle, not another version of it: recordInstall left the old id's host entry.
        if (previous.deleteFilesNow) {
          const removed = await this.records.service.uninstallEntry({
            location: previous.location, bundleId: previous.bundleId, tool, keep: input.modified
          });
          warnings.push(...removed.warnings);
        } else {
          const removed = await this.records.service.recordUninstall({ location: previous.location, bundleId: previous.bundleId, tool });
          changes.push(removed);
          warnings.push(...removed.warnings);
        }
      }
    } catch (error) {
      this.rethrowRecordError(error, input.written, root);
    }
    await beforeDelete?.(changes[0]);
    const removal = await this.records.service.deleteSupersededAfterAll(changes.map((change) => ({
      location: change.location,
      deletedFiles: change.deletedFiles.filter((file) => !input.modified.has(file)),
      ...(change.removedMcpServers === undefined ? {} : { removedMcpServers: change.removedMcpServers })
    }))).catch((error: unknown) => this.rethrowRecordError(error, [], root));
    return [...warnings, ...removal.warnings];
  }

  private logWarnings(warnings: readonly string[]): void {
    for (const warning of warnings) {
      this.logger.warn(`[BundleInstaller] ${warning}`);
    }
  }

  /**
   * The bundle's `unknown` entry when it is its only entry at the item's level.
   * @param installed - The item.
   * @throws {RegistryError} Any `RECORD.*` error from loading, after it was shown once.
   */
  private async findLoneUnknownEntry(installed: InstalledBundle): Promise<LocatedToolEntry | undefined> {
    try {
      if (installed.scope === 'repository') {
        const workspaceRoot = getWorkspaceRoot();
        return workspaceRoot ? await this.records.findLoneUnknownEntry(installed.bundleId, workspaceRoot) : undefined;
      }
      if (installed.scope === 'user' && installed.recordOrigin === 'install-record' && this.records.usesSharedUserRecord()) {
        return await this.records.findLoneUnknownEntry(installed.bundleId);
      }
      return undefined;
    } catch (error) {
      this.rethrowRecordError(error);
    }
  }

  /**
   * Remove a lone `unknown` entry and keep its files, since no tool is known to own them.
   * @param bundleId - Bundle id.
   * @param located - The `unknown` entry.
   */
  private async removeUnknownEntry(bundleId: string, located: LocatedToolEntry): Promise<void> {
    const root = located.location.root;
    const { kept, warnings } = await this.records.serialize(located.location.path, () =>
      this.records.service.removeUnknownEntry(located.location, bundleId)
    ).catch((error: unknown) => this.rethrowRecordError(error, [], root));
    this.logWarnings(warnings);
    const message = kept.length === 0
      ? `"${bundleId}" was removed from the install record. Its tool was unknown; it listed no files.`
      : `"${bundleId}" was removed from the install record. Its tool was unknown, so its files were kept: ${kept.join(', ')}`;
    this.logger.info(`[BundleInstaller] ${message}`);
    void vscode.window.showInformationMessage(message);
  }

  /**
   * Check the source, load the user record and refuse a user folder outside
   * home before anything is written; also read the host entry being replaced.
   * @param bundle - Bundle to install.
   * @param previousBundleId - Bundle id of the installed version, for an update.
   */
  private async prepareUserInstall(bundle: Bundle, previousBundleId?: string): Promise<PreparedUserInstall> {
    const { source, hub } = await this.records.buildRecordSource(bundle.sourceId);
    try {
      const location = await this.records.prepareUserInstall(this.copilotSync.userFolders());
      await this.records.checkSourceHub(location, source, hub);
      // Every host entry the install replaces: any version of the bundle, and the installed id of an update.
      const replaced = await this.records.findUserHostEntries(bundle.id, bundle.version);
      if (previousBundleId !== undefined && !replaced.some((located) => located.bundleId === previousBundleId)) {
        replaced.push(...await this.records.findUserHostEntries(previousBundleId));
      }
      const modified = new Set<string>();
      for (const located of replaced) {
        (await this.modifiedFilesOf(located)).forEach((file) => modified.add(file));
      }
      const owned = new Set(replaced.flatMap((located) => located.entry.files
        .filter((file) => !modified.has(file.path))
        .map((file) => path.resolve(located.location.root, ...file.path.split('/')))));
      const identity = recordIdentityOf(bundle.id, bundle.version);
      const profileEntryIds = (await this.storage.getInstalledBundles('user'))
        .filter((stored) => stored.bundleId === bundle.id || stored.bundleId === previousBundleId
          || recordIdentityOf(stored.bundleId, stored.version) === identity)
        .map((stored) => stored.bundleId);
      return {
        location,
        source,
        hub,
        previousBundleId: replaced.some((located) => located.bundleId === previousBundleId) ? previousBundleId : undefined,
        modified,
        owned,
        replacedBundleIds: [...new Set(replaced.map((located) => located.bundleId))],
        profileEntryIds: [...new Set(profileEntryIds)]
      };
    } catch (error) {
      this.rethrowRecordError(error);
    }
  }

  /**
   * Record the host tool's user entry, delete superseded files except modified
   * ones, then retire the profile installations it replaces, if any. Runs in
   * the user record's queue.
   * @param bundle - Installed bundle.
   * @param prepared - Result of {@link prepareUserInstall}.
   * @param written - Absolute paths the writer wrote.
   * @param content - The installed bundle's manifest id and files.
   * @param destinations
   */
  private async recordUserInstall(
    bundle: Bundle,
    prepared: PreparedUserInstall,
    written: readonly string[],
    content?: InstalledContent,
    destinations?: RepositoryDestinations['record']
  ): Promise<void> {
    const root = prepared.location.root;
    const warnings = await this.records.serialize(prepared.location.path, () => this.recordHostInstall(bundle, {
      ...destinations,
      content,
      location: prepared.location,
      source: prepared.source,
      hub: prepared.hub,
      workspaceRoot: this.records.home,
      written,
      previous: prepared.previousBundleId === undefined
        ? undefined
        : { bundleId: prepared.previousBundleId, location: prepared.location, deleteFilesNow: false },
      modified: prepared.modified
    }));
    this.logWarnings(warnings);
    // A file the user chose to keep is not this install's, but retiring the profile's copy must not delete it.
    const kept = (destinations?.declined ?? []).map((item) => item.path);
    for (const id of prepared.profileEntryIds) {
      await this.retireProfileEntry(id, root, kept);
    }
    // The profile's unsync reads its bundle cache, so the old versions' caches go last.
    for (const id of new Set([...prepared.replacedBundleIds, ...prepared.profileEntryIds])) {
      if (id !== bundle.id) {
        await this.removeBundleCache(id);
      }
    }
    this.logger.debug(`Recorded ${bundle.id} for ${this.records.hostTool} in ${prepared.location.path}`);
  }

  // Any tool's entry counts.
  private async userRecordListsUnder(location: RecordLocation, folder: string): Promise<boolean> {
    const listed = await this.records.listedPathsIn(location).catch((error: unknown) => this.rethrowRecordError(error, [], location.root));
    const relative = relativeInside(location.root, folder);
    return relative !== undefined && [...listed].some((file) => file.startsWith(`${relative}/`));
  }

  // Retire the profile's user installation, keeping files the user record lists.
  private async retireProfileEntry(bundleId: string, root: string, keepAlso: readonly string[] = []): Promise<void> {
    await this.records.retireProfileEntry(
      bundleId,
      (keep) => this.copilotSync.unsyncBundle(bundleId, { keep: new Set([...keep, ...keepAlso]) }),
      () => this.storage.removeInstallation(bundleId, 'user')
    ).catch((error: unknown) => this.rethrowRecordError(error, [], root));
  }

  private async removeBundleCache(bundleId: string, skipPath?: string): Promise<void> {
    const bundleCachePath = this.getInstallDirectory(bundleId, 'user');
    if (bundleCachePath !== skipPath && fs.existsSync(bundleCachePath)) {
      await this.removeDirectory(bundleCachePath);
      this.logger.debug(`Removed bundle cache directory: ${bundleCachePath}`);
    }
  }

  private async modifiedFilesOf(located: LocatedToolEntry | undefined): Promise<Set<string>> {
    return new Set(located === undefined ? [] : await findModifiedFiles(this.records.fs, located.location.root, located.entry.files));
  }

  /**
   * The host tool's user record entry for a user-scope item, or `undefined`
   * outside the shared user record or without a host entry.
   * @param installed - The item.
   * @param action - The action, for the refusal.
   * @throws {RegistryError} `RECORD.CLI_MANAGED` for another tool's item, or a `RECORD.*` error.
   */
  private async findUserRecordEntry(installed: InstalledBundle, action: 'uninstall' | 'update'): Promise<LocatedToolEntry | undefined> {
    if (installed.scope !== 'user' || !this.records.usesSharedUserRecord()) {
      return undefined;
    }
    try {
      if (installed.recordOrigin === 'install-record') {
        await this.records.assertUserHostTool(installed.bundleId, action);
      }
      return await this.records.findUserHostEntry(installed.bundleId);
    } catch (error) {
      this.rethrowRecordError(error);
    }
  }

  /**
   * Remove the host tool's user entry and its files except shared and modified
   * ones, retire the profile installation if any, then remove the bundle cache.
   * @param bundleId - Bundle id.
   * @param located - The host tool's user entry.
   */
  private async uninstallUserRecordEntry(bundleId: string, located: LocatedToolEntry): Promise<void> {
    const root = located.location.root;
    const result = await this.records.serialize(located.location.path, async () => {
      try {
        return await this.records.service.uninstallEntry({ location: located.location, bundleId, tool: this.records.hostTool });
      } catch (error) {
        this.rethrowRecordError(error, [], root);
      }
    });
    this.logWarnings(result.warnings);
    if ((await this.storage.getInstalledBundle(bundleId, 'user')) !== undefined) {
      await this.retireProfileEntry(bundleId, root, result.kept.map((file) => path.join(root, ...file.split('/'))));
    }
    await this.removeBundleCache(bundleId);
  }

  /**
   * Tell the user about tools sharing the bundle's files that are now out of date.
   * @param bundleId - Bundle id.
   * @param siblings - Siblings from `recordInstall`.
   */
  private reportOutOfDateSiblings(bundleId: string, siblings: readonly SiblingSync[]): void {
    const stale = siblings.filter((sibling) => !sibling.synced);
    if (stale.length === 0) {
      return;
    }
    const tools = stale.map((sibling) => `${sibling.tool} (${sibling.version})`).join(', ');
    const message = `"${bundleId}" is also installed for ${tools}, which shares its files and is now out of date. `
      + `Update it with the CLI: ai-primitives-hub update ${bundleId} --target <a ${stale[0].tool} target>`;
    this.logger.info(`[BundleInstaller] ${message}`);
    void vscode.window.showInformationMessage(message);
  }

  // ===== Helper Methods =====

  /**
   * Get installation directory for bundle
   * Repository scope bundles are installed in the workspace's bundle storage
   * @param bundleId
   * @param scope
   * @param _bundleName
   */
  private getInstallDirectory(bundleId: string, scope: InstallationScope, _bundleName?: string): string {
    let storageRoot: string;

    // Repository scope: install in extension global storage (NOT in the workspace)
    // The bundle cache/storage should remain in extension storage.
    // Only the actual content files (prompts, agents, etc.) are synced to .github/ directories
    // by RepositoryScopeService.syncBundle()
    if (scope === 'repository') {
      const workspaceFolders = vscode.workspace.workspaceFolders;
      if (!workspaceFolders || workspaceFolders.length === 0) {
        throw new Error('Repository scope requires an open workspace. Please open a workspace and try again.');
      }

      // Use global storage for bundle cache, same as user scope
      // This prevents polluting the repository with internal extension files
      storageRoot = this.context.globalStorageUri.fsPath;
    } else if (scope === 'user') {
      storageRoot = this.context.globalStorageUri.fsPath;
    } else {
      const workspaceStorage = this.context.storageUri?.fsPath;
      if (!workspaceStorage) {
        throw new Error('Workspace storage not available');
      }
      storageRoot = workspaceStorage;
    }

    return resolveContainedPath(path.join(storageRoot, 'bundles'), bundleId, 'bundle installation path');
  }

  /**
   * Check if a path is the .github directory or a subdirectory of it.
   * Used to prevent accidental removal of the .github folder which may contain
   * unrelated files like workflows, CODEOWNERS, etc.
   * @param dirPath - The directory path to check
   * @returns true if the path is .github or ends with /.github
   */
  private isGitHubDirectory(dirPath: string): boolean {
    const normalizedPath = path.normalize(dirPath);
    const baseName = path.basename(normalizedPath);

    // Check if the directory itself is named .github
    // This handles both "/path/to/.github" and ".github"
    return baseName === '.github';
  }

  /**
   * Remove directory recursively
   * Handles symbolic links safely by removing only the link, not the target
   * @param dir
   */
  private async removeDirectory(dir: string): Promise<void> {
    if (!fs.existsSync(dir)) {
      return;
    }

    const files = await readdir(dir);

    for (const file of files) {
      const filePath = path.join(dir, file);
      const stats = await lstat(filePath); // Use lstat to detect symbolic links

      if (stats.isSymbolicLink()) {
        // For symbolic links, remove only the link, not the target
        await unlink(filePath);
        this.logger.debug(`Removed symbolic link: ${filePath}`);
      } else if (stats.isDirectory()) {
        await this.removeDirectory(filePath);
      } else {
        await unlink(filePath);
      }
    }

    await rmdir(dir);
  }

  /**
   * Copy directory recursively
   * @param sourceDir
   * @param targetDir
   */
  private async copyDirectory(sourceDir: string, targetDir: string): Promise<void> {
    await ensureDirectory(targetDir);

    const entries = await readdir(sourceDir, { withFileTypes: true });

    for (const entry of entries) {
      const sourcePath = path.join(sourceDir, entry.name);
      const targetPath = path.join(targetDir, entry.name);

      if (entry.isDirectory()) {
        await this.copyDirectory(sourcePath, targetPath);
      } else if (entry.isFile()) {
        const content = await readFile(sourcePath);
        await writeFile(targetPath, content);
      }
    }
  }

  /**
   * Install MCP servers from manifest
   * @param bundleId
   * @param bundleVersion
   * @param installPath
   * @param manifest
   * @param scope
   * @param commitMode
   */
  /**
   * Surface an MCP installation failure to the user.
   *
   * Bundle installation deliberately continues when MCP setup fails, but the failure
   * must still be visible: the errors include cases the user has to act on, such as a
   * bundle whose servers need input values the host cannot prompt for, or a host with
   * no workspace-level MCP file. Logging alone left those silent, so the bundle
   * appeared to install cleanly while its MCP servers were missing.
   * @param bundleId - Bundle being installed.
   * @param errors - Errors reported by the MCP manager.
   */
  private notifyMcpInstallFailure(bundleId: string, errors: string[] | undefined): void {
    const detail = errors && errors.length > 0 ? errors.join(' ') : 'Unknown error.';
    this.logger.warn(`MCP server installation had issues: ${detail}`);
    void vscode.window.showWarningMessage(
      `MCP servers for "${bundleId}" were not installed. ${detail}`
    );
  }

  /**
   * Surface MCP warnings for an otherwise successful install.
   *
   * Only user-actionable warnings (e.g. "host cannot prompt for inputs") are shown
   * as notifications. Bundle-author concerns (auto-derived declarations) are logged
   * but not surfaced to the end user.
   * @param bundleId - Bundle being installed.
   * @param warnings - Warnings reported by the MCP manager.
   */
  private notifyMcpInstallWarnings(bundleId: string, warnings: string[] | undefined): void {
    if (!warnings || warnings.length === 0) {
      return;
    }

    const userActionable: string[] = [];
    const nonActionable: string[] = [];
    for (const w of warnings) {
      (w.includes('auto-derived') ? nonActionable : userActionable).push(w);
    }

    if (nonActionable.length > 0) {
      this.logger.warn(`MCP installation: ${nonActionable.join(' ')}`);
    }

    if (userActionable.length > 0) {
      const detail = userActionable.join(' ');
      this.logger.warn(`MCP installation warnings: ${detail}`);
      void vscode.window.showWarningMessage(`MCP servers for "${bundleId}" ${detail}`);
    }
  }

  private async installMcpServers(
    bundleId: string,
    bundleVersion: string,
    installPath: string,
    manifest: DeploymentManifest,
    scope: InstallationScope,
    commitMode?: RepositoryCommitMode,
    // What the server keys are built from: `ai-primitives-hub:<owner>:<repo>:<manifestId>:<server>`.
    naming: McpServerNaming = {}
  ): Promise<InstalledMcpServers> {
    if (!manifest.mcpServers || Object.keys(manifest.mcpServers).length === 0) {
      this.logger.debug(`No MCP servers to install for bundle ${bundleId}`);
      return { servers: [] };
    }
    const itemOf = new Map(Object.keys(manifest.mcpServers).map((item) => [resolveMcpServerKey({ ...naming, bundleId, serverName: item }), item]));
    const installedOf = (result: McpInstallResult): InstalledMcpServers => ({
      ...(result.config === undefined ? {} : { file: result.config }),
      servers: result.installedServers.map((name) => ({ name, item: itemOf.get(name) ?? name }))
    });

    this.logger.info(`Installing MCP servers for bundle ${bundleId}`);

    try {
      // Handle repository scope with workspace-specific installation
      if (scope === 'repository') {
        const workspaceRoot = getWorkspaceRoot();
        if (!workspaceRoot) {
          this.logger.warn(`Cannot install MCP servers for repository scope: no workspace root`);
          return { servers: [] };
        }

        const workspaceInstallationResult = await this.mcpManager.installServersToWorkspace(
          bundleId,
          bundleVersion,
          workspaceRoot,
          manifest.mcpServers,
          {
            commitMode: commitMode ?? 'commit',
            overwrite: false,
            skipOnConflict: false,
            ...naming
          },
          manifest.mcpInputs
        );

        if (workspaceInstallationResult.success) {
          this.logger.info(`Successfully installed ${workspaceInstallationResult.serversInstalled} MCP servers to workspace`);
        } else {
          this.notifyMcpInstallFailure(bundleId, workspaceInstallationResult.errors);
        }

        this.notifyMcpInstallWarnings(bundleId, workspaceInstallationResult.warnings);
        return installedOf(workspaceInstallationResult);
      }

      // Handle user/workspace scope with existing logic
      const result = await this.mcpManager.installServers(
        bundleId,
        bundleVersion,
        installPath,
        manifest.mcpServers,
        {
          scope,
          overwrite: false,
          skipOnConflict: false,
          ...naming
        },
        manifest.mcpInputs
      );

      if (result.success) {
        this.logger.info(`Successfully installed ${result.serversInstalled} MCP servers`);
      } else {
        this.notifyMcpInstallFailure(bundleId, result.errors);
      }

      this.notifyMcpInstallWarnings(bundleId, result.warnings);
      return installedOf(result);
    } catch (error) {
      this.logger.error(`Failed to install MCP servers for bundle ${bundleId}`, error as Error);
      // Don't fail the entire bundle installation if MCP installation fails
      return { servers: [] };
    }
  }

  /**
   * Uninstall MCP servers for a bundle
   * @param bundleId
   * @param scope
   */
  private async uninstallMcpServers(bundleId: string, scope: InstallationScope): Promise<void> {
    this.logger.info(`Uninstalling MCP servers for bundle ${bundleId}`);

    try {
      // Handle repository scope with workspace-specific uninstallation
      if (scope === 'repository') {
        const workspaceRoot = getWorkspaceRoot();
        if (!workspaceRoot) {
          this.logger.warn(`Cannot uninstall MCP servers for repository scope: no workspace root`);
          return;
        }

        const workspaceUninstallationResult = await this.mcpManager.uninstallServersFromWorkspace(bundleId, workspaceRoot);

        if (!workspaceUninstallationResult.success) {
          this.logger.warn(`MCP server uninstallation had issues: ${workspaceUninstallationResult.errors?.join(', ')}`);
        } else if (workspaceUninstallationResult.serversRemoved > 0) {
          this.logger.info(`Successfully uninstalled ${workspaceUninstallationResult.serversRemoved} MCP servers from workspace`);
        } else {
          this.logger.debug(`No MCP servers found for bundle ${bundleId} in workspace`);
        }
        return;
      }

      // Handle user/workspace scope with existing logic
      const result = await this.mcpManager.uninstallServers(bundleId, scope);

      if (!result.success) {
        this.logger.warn(`MCP server uninstallation had issues: ${result.errors?.join(', ')}`);
      } else if (result.serversRemoved > 0) {
        this.logger.info(`Successfully uninstalled ${result.serversRemoved} MCP servers`);
      } else {
        this.logger.debug(`No MCP servers found for bundle ${bundleId}`);
      }
    } catch (error) {
      this.logger.error(`Failed to uninstall MCP servers for bundle ${bundleId}`, error as Error);
      // Don't fail the entire bundle uninstallation if MCP uninstallation fails
    }
  }

  /**
   * Prompt user to confirm overwriting an existing skill
   * @param skillName Name of the skill
   * @param existingPath Path to the existing skill
   * @param existingIsSymlink Whether the existing skill is a symlink
   * @returns True if user confirms overwrite, false otherwise
   */
  private async promptOverwriteSkill(skillName: string, existingPath: string, existingIsSymlink: boolean): Promise<boolean> {
    const symlinkInfo = existingIsSymlink ? ' (symlink)' : '';
    const message = `A skill named '${skillName}' already exists${symlinkInfo}. Do you want to overwrite it?`;

    const result = await vscode.window.showWarningMessage(
      message,
      { modal: true },
      'Overwrite',
      'Cancel'
    );

    return result === 'Overwrite';
  }

  /**
   * Repository update in place, over the host entry.
   * @param installed - Installed version.
   * @param bundle - New version.
   * @param bundleBuffer - Downloaded bundle bytes.
   * @param sourceType - Source type of the new version.
   */
  private async updateRepositoryInPlace(
    installed: InstalledBundle,
    bundle: Bundle,
    bundleBuffer: Buffer,
    sourceType: string | undefined
  ): Promise<InstalledBundle> {
    const workspaceRoot = getWorkspaceRoot();
    if (!workspaceRoot) {
      throw new Error('Repository scope requires an open workspace. Please open a workspace and try again.');
    }
    // Check the source before anything is written, MCP config included.
    await this.records.buildSource(bundle.sourceId);
    let inPlace: RepositoryUpdateInPlace;
    try {
      const located = await this.records.findHostEntry(workspaceRoot, installed.bundleId, installed.version);
      inPlace = {
        previousBundleId: located?.bundleId ?? installed.bundleId,
        location: located?.location,
        modified: await this.modifiedFilesOf(located)
      };
    } catch (error) {
      this.rethrowRecordError(error);
    }
    return this.updateInPlace(
      installed,
      bundle,
      bundleBuffer,
      sourceType,
      { scope: 'repository', version: bundle.version, commitMode: inPlace.location?.commitMode ?? installed.commitMode },
      inPlace
    );
  }

  // Update over the installed host entry with no uninstall first.
  private async updateInPlace(
    installed: InstalledBundle,
    bundle: Bundle,
    bundleBuffer: Buffer,
    sourceType: string | undefined,
    options: InstallOptions,
    inPlace: RepositoryUpdateInPlace
  ): Promise<InstalledBundle> {
    // A source recorded from another hub is refused before the old MCP servers are removed.
    await this.checkUpdateSourceHub(bundle, options, inPlace);
    // MCP config entries are merged, not recorded: refresh them as before, after any question about files in the way.
    const updated = await this.installFromBuffer(bundle, bundleBuffer, options, sourceType, { ...inPlace, replacedMcpServersOf: installed.bundleId });
    this.logger.info('Bundle updated successfully');
    return updated;
  }

  /**
   * Refuse an update whose source is recorded from another hub, before anything changes.
   * @param bundle - New version.
   * @param options - Scope and commit mode of the update.
   * @param inPlace - The old entry.
   */
  private async checkUpdateSourceHub(bundle: Bundle, options: InstallOptions, inPlace: RepositoryUpdateInPlace): Promise<void> {
    const workspaceRoot = getWorkspaceRoot();
    const repository = options.scope === 'repository' && workspaceRoot !== undefined;
    if (!repository && !(options.scope === 'user' && this.records.usesSharedUserRecord())) {
      return;
    }
    const { source, hub } = await this.records.buildRecordSource(bundle.sourceId);
    try {
      const location = repository
        ? inPlace.location ?? await this.records.prepareInstall(workspaceRoot, options.commitMode ?? 'commit')
        : await this.records.prepareUserInstall(this.copilotSync.userFolders());
      await this.records.checkSourceHub(location, source, hub);
    } catch (error) {
      this.rethrowRecordError(error);
    }
  }

  /**
   * Create a RepositoryScopeService for the current workspace
   * Used by BundleScopeCommands for scope migration
   * @returns RepositoryScopeService or undefined if no workspace is open
   */
  public createRepositoryScopeService(): RepositoryScopeService | undefined {
    const workspaceRoot = getWorkspaceRoot();
    if (!workspaceRoot) {
      return undefined;
    }
    return new RepositoryScopeService(workspaceRoot, this.storage, this.targetType, this.records);
  }

  /**
   * Install a bundle from a Buffer (for adapters that create bundles on-the-fly)
   * @param bundle
   * @param bundleBuffer
   * @param options
   * @param sourceType
   * @param inPlace - For a repository update: the old entry, read before the write.
   *   For a user update on the shared user record, only `previousBundleId` and `replacedMcpServersOf` are read.
   */
  public async installFromBuffer(
    bundle: Bundle,
    bundleBuffer: Buffer,
    options: InstallOptions,
    sourceType?: string,
    inPlace?: RepositoryUpdateInPlace
  ): Promise<InstalledBundle> {
    this.logger.info(`Installing bundle from buffer: ${bundle.name} v${bundle.version}`);

    // Check if this is a skills bundle (Anthropic-style skills source)
    const isSkillsBundle = sourceType === 'skills' || sourceType === 'local-skills';
    // For repository scope we must still run through the standard sync/lockfile flow; only
    // user/workspace scopes should install directly into the Copilot skills directory.
    const installSkillsToCopilotDir = isSkillsBundle && options.scope !== 'repository';

    // Repository installs check the source and the record before any write.
    const repository = options.scope === 'repository'
      ? await this.prepareRepositoryInstall(bundle, options.commitMode ?? 'commit', inPlace)
      : undefined;
    // User installs on the shared user record do the same, skills included.
    const user = options.scope === 'user' && this.records.usesSharedUserRecord()
      ? await this.prepareUserInstall(bundle, inPlace?.previousBundleId)
      : undefined;

    // Bridge the extension's already-resolved Bundle + already-downloaded Buffer (the
    // adapter did both before calling this method, per the "unified architecture" note
    // at the top of this file) into InstallPipeline's resolve/download stages: both are
    // no-ops here, there is nothing left to resolve or fetch over the network.
    const spec: BundleSpec = {
      sourceId: bundle.sourceId,
      bundleId: bundle.id,
      bundleVersion: bundle.version
    };
    const target: Target = {
      name: 'vscode',
      type: 'vscode',
      scope: options.scope,
      commitMode: options.commitMode
    };

    const provenance = sourceType === 'artifactory'
      ? parseGitHubOwnerRepo(bundle.canonicalSource ?? bundle.repository ?? '')
      : null;
    const resolver: BundleResolver = {
      resolve: (): Promise<Installable> => Promise.resolve({
        ref: {
          sourceId: bundle.sourceId ?? 'unknown',
          sourceType: sourceType ?? 'unknown',
          bundleId: bundle.id,
          bundleVersion: bundle.version,
          installed: false
        },
        downloadUrl: '',
        inlineBytes: bundleBuffer,
        ...(provenance === null ? {} : { sourceRepoSlug: `${provenance.owner}/${provenance.repo}` })
      })
    };

    const downloader: BundleDownloader = {
      download: (installable: Installable) => {
        const bytes = installable.inlineBytes ?? new Uint8Array();
        return Promise.resolve({
          bytes,
          sha256: createHash('sha256').update(bytes).digest('hex')
        });
      }
    };

    const zipExtractor = new ZipBundleExtractor();
    const extractor: BundleExtractor = {
      extract: async (bytes: Uint8Array): Promise<ExtractedFiles> => {
        const files = await zipExtractor.extract(bytes);
        if (files.has('deployment-manifest.yml')) {
          return files;
        }

        // For local bundles (like awesome-copilot), deployment-manifest.yml is optional.
        // Synthesize a minimal manifest from the bundle info so the pipeline's validate
        // stage (core's validateManifest) still has an id/version/name to check.
        this.logger.info(`No deployment-manifest.yml found for ${bundle.id}, creating minimal manifest`);
        const fallbackManifest = {
          id: bundle.id,
          version: bundle.version,
          name: bundle.name || bundle.id,
          common: {
            directories: [],
            files: [],
            include_patterns: ['**/*'],
            exclude_patterns: []
          },
          bundle_settings: {
            include_common_in_environment_bundles: true,
            create_common_bundle: true,
            compression: 'none',
            naming: {
              environment_bundle: bundle.id
            }
          },
          metadata: {
            manifest_version: '1.0',
            description: bundle.description || bundle.name || bundle.id,
            author: 'awesome-copilot',
            last_updated: new Date().toISOString()
          }
        };
        const augmented = new Map(files);
        augmented.set('deployment-manifest.yml', new TextEncoder().encode(yaml.dump(fallbackManifest)));
        return augmented;
      }
    };

    let installDir = '';
    // The files the writer got: what the record describes as the installed bundle.
    let installedFiles: ExtractedFiles | undefined;
    // A user update writes into the folder its symlinks serve: what it replaced there, null for a new file.
    const replacedInCache = new Map<string, Buffer | null>();

    const writer: TargetWriter = {
      write: async (_target: Target, files: ExtractedFiles): Promise<TargetWriteResult> => {
        installedFiles = files;
        const written: string[] = [];

        if (installSkillsToCopilotDir) {
          // Skills bundles install directly to Copilot skills directory for user/workspace scopes.
          // Find the skill directory by locating a SKILL.md entry in the bundle.
          const skillEntry = [...files.keys()].find((p) => path.posix.basename(p).toLowerCase() === 'skill.md');
          if (!skillEntry) {
            throw new Error('Skills directory not found in bundle');
          }

          const skillDir = path.posix.dirname(skillEntry);
          const skillName = getSkillName(skillEntry) ?? path.posix.basename(skillDir);

          const copilotScope = options.scope === 'workspace' ? 'workspace' : 'user';
          const skillsBaseDir = this.copilotSync.getCopilotSkillsDirectory(copilotScope);
          await ensureDirectory(skillsBaseDir);
          installDir = resolveContainedPath(skillsBaseDir, skillName, 'skill installation path');

          this.logger.debug(`[BundleInstaller] Skills bundle detected, installing to: ${installDir}`);

          // Copy skill files directly to ~/.copilot/skills/{skill-name}
          const skillEntryPrefix = `${skillDir}/`;
          const skillEntries = [...files.entries()].filter(([p]) => p.startsWith(skillEntryPrefix));
          if (skillEntries.length === 0) {
            throw new Error(`Skill directory not found in bundle: ${skillDir}`);
          }

          // Check for existing skill using checkPathExists to detect broken symlinks.
          // A user install writes over a skill folder the user record lists, without a prompt or removal.
          const existingEntry = await checkPathExists(installDir);
          if (existingEntry.exists && !(user && (inPlace || await this.userRecordListsUnder(user.location, installDir)))) {
            // For broken symlinks, we can safely remove without prompting
            if (existingEntry.isBroken) {
              await fs.promises.unlink(installDir);
              this.logger.debug(`Removed broken symlink: ${installDir}`);
            } else {
              const shouldOverwrite = await this.promptOverwriteSkill(skillName, installDir, existingEntry.isSymbolicLink);
              if (!shouldOverwrite) {
                throw new Error(`Installation cancelled: skill '${skillName}' already exists`);
              }
              await this.removeDirectory(installDir);
            }
          }

          for (const [entryPath, bytes] of skillEntries) {
            const outPath = resolveContainedPath(
              installDir,
              entryPath.slice(skillEntryPrefix.length),
              'bundle file path'
            );
            await ensureDirectory(path.dirname(outPath));
            await writeFile(outPath, Buffer.from(bytes));
            written.push(outPath);
          }
        } else {
          // Standard bundles: copy all extracted files into the bundle cache directory.
          if (options.scope === 'repository') {
            this.logger.info(`[BundleInstaller] Installing repository scope bundle to global storage: bundles/${bundle.id}`);
          }
          installDir = this.getInstallDirectory(bundle.id, options.scope, bundle.name);
          // A repository update extracts into a clean folder, so a file the new version dropped is not
          // copied back. A user update keeps the folder: its symlinks point into it until the update is recorded.
          if (inPlace !== undefined && options.scope === 'repository') {
            await this.removeDirectory(installDir);
          }
          await ensureDirectory(installDir);
          this.logger.debug(`Installation directory: ${installDir}`);

          for (const [entryPath, bytes] of files) {
            const outPath = resolveContainedPath(installDir, entryPath, 'bundle file path');
            if (inPlace !== undefined && options.scope === 'user' && !replacedInCache.has(outPath)) {
              replacedInCache.set(outPath, await readFile(outPath).catch(() => null));
            }
            await ensureDirectory(path.dirname(outPath));
            await writeFile(outPath, Buffer.from(bytes));
            written.push(outPath);
          }
        }

        this.logger.debug('Files copied to installation directory');
        return { written, skipped: [] };
      },
      remove: async (_target: Target, filePath: string): Promise<void> => {
        if (installDir.length > 0) {
          await unlink(resolveContainedPath(installDir, filePath, 'bundle file path')).catch(() => undefined);
        }
      }
    };

    const pipeline = new InstallPipeline({
      resolver,
      downloader,
      extractor,
      writerFactory: () => writer,
      skipManifestIdValidation: sourceType === 'artifactory'
    });

    try {
      const outcome = await pipeline.run(spec, target);
      const manifest = outcome.manifest as unknown as DeploymentManifest;
      let installedMcp: InstalledMcpServers | undefined;
      const contentOf = (): InstalledContent | undefined =>
        installedFiles === undefined ? undefined : { name: outcome.manifest.id, files: installedFiles, ...(installedMcp === undefined ? {} : { mcp: installedMcp }) };

      // Create installation record
      const installed: InstalledBundle = {
        bundleId: bundle.id,
        version: bundle.version,
        installedAt: new Date().toISOString(),
        scope: options.scope,
        profileId: options.profileId,
        installPath: installDir,
        manifest: manifest,
        sourceId: bundle.sourceId,
        sourceType: sourceType,
        commitMode: options.scope === 'repository' ? (options.commitMode ?? 'commit') : undefined
      };

      // Step 9: Install MCP servers if defined (skip for skills bundles)
      if (installSkillsToCopilotDir) {
        this.logger.debug('Skills bundle - skipping MCP servers and Copilot sync (already installed to ~/.copilot/skills/)');
        if (inPlace?.replacedMcpServersOf !== undefined) {
          await this.uninstallMcpServers(inPlace.replacedMcpServersOf, options.scope);
        }
        if (user) {
          // The user record is the store of this install: RegistryStorage is not written.
          await this.recordUserInstall(bundle, user, outcome.write.written);
          installed.recordOrigin = 'install-record';
        }
      } else {
        // Ask about the files in the way before anything is written, MCP servers included: cancelling then leaves nothing behind.
        const repoService = repository === undefined ? undefined : this.getRepositoryScopeService();
        const repositoryDestinations = repository === undefined || repoService === undefined
          ? undefined
          : await this.chooseRepositoryDestinations(bundle, repoService, installDir, repository, inPlace?.previousBundleId);
        const userDestinations = user === undefined
          ? undefined
          : await this.chooseUserDestinations(bundle, installDir, user).catch(async (error: unknown) => {
            // Cancelled: the installed symlinks serve the old version again, as the record still says.
            await this.restoreCacheFiles(replacedInCache);
            throw error;
          });
        if (options.scope === 'user' && user === undefined) {
          // Without the shared user record (WSL) nothing is planned, but two items on one place are still refused (#779).
          await this.copilotSync.assertNoCollisions(bundle.id, installDir);
        }
        if (inPlace?.replacedMcpServersOf !== undefined) {
          await this.uninstallMcpServers(inPlace.replacedMcpServersOf, options.scope);
        }
        // Skills bundles going through repository scope should still skip MCP servers
        if (!isSkillsBundle) {
          installedMcp = await this.installMcpServers(
            bundle.id,
            bundle.version,
            installDir,
            manifest,
            options.scope,
            options.commitMode,
            {
              manifestId: outcome.manifest.id,
              manifestRepository: typeof outcome.manifest.repository === 'string' ? outcome.manifest.repository : undefined,
              sourceRepository: bundle.repository
            }
          );
          this.logger.debug('MCP servers installation completed');
        }

        // Step 10: Sync to appropriate scope directory (skills for repository scope must run through this)
        // Pass commitMode explicitly to syncBundle to avoid timing issues:
        // The installation record hasn't been saved to RegistryStorage yet at this point,
        // so RepositoryScopeService can't look up commitMode from storage.
        if (repository && repoService !== undefined && repositoryDestinations !== undefined) {
          // Step 11: record the written files in the shared install record.
          const destinations = repositoryDestinations;
          await this.removingUnrecordedMcpServersOnFailure(repository.location, installedMcp, async () => {
            const written = await repoService.syncBundle(bundle.id, installDir, { commitMode: options.commitMode, destinations: destinations.choices });
            await this.recordRepositoryInstall(bundle, repository, written, repoService.routeKeysFor(manifest), inPlace, contentOf(), destinations.record);
          });
          await this.openMerges(bundle, destinations.merge);
        } else if (user && userDestinations !== undefined) {
          // The user record is the store of this install: RegistryStorage is not written.
          const destinations = userDestinations;
          await this.removingUnrecordedMcpServersOnFailure(user.location, installedMcp, async () => {
            const written = await this.copilotSync.syncBundle(bundle.id, installDir, {
              commitMode: options.commitMode, owned: user.owned, destinations: destinations.choices
            });
            await this.recordUserInstall(bundle, user, written, contentOf(), destinations.record);
          });
          await this.openMerges(bundle, destinations.merge);
          installed.recordOrigin = 'install-record';
        } else {
          await this.getScopeService(options.scope).syncBundle(bundle.id, installDir, { commitMode: options.commitMode });
        }
        this.logger.debug(`Synced to ${options.scope} scope`);
      }

      this.logger.info(`Bundle installed successfully from buffer: ${bundle.name}`);
      return installed;
    } catch (error) {
      this.logger.error('Bundle installation from buffer failed', error as Error);
      if (error instanceof InstallPipelineError) {
        throw new Error(error.message.replace(/^(resolve|download|extract|validate|write) failed: /, ''));
      }
      throw error;
    }
  }

  /**
   * Uninstall a bundle. At repository scope, and at user scope when the shared
   * user record holds the host tool's entry, shared and modified files are kept.
   * A lone `unknown` entry is removed and its files kept.
   * @param installed
   * @throws {RegistryError} A `RECORD.*` error, after it was shown once.
   */
  public async uninstall(installed: InstalledBundle): Promise<void> {
    this.logger.info(`Uninstalling bundle: ${installed.bundleId}`);

    try {
      const unknown = await this.findLoneUnknownEntry(installed);
      if (unknown !== undefined) {
        await this.removeUnknownEntry(installed.bundleId, unknown);
        return;
      }

      const mcpLevel = installed.scope === 'repository' ? 'repository' : (installed.scope === 'user' ? 'user' : undefined);
      const mcpRoot = installed.scope === 'repository' ? getWorkspaceRoot() : undefined;
      // Tracked servers move to their record entries first, so the record removes them with the entry.
      if (mcpLevel !== undefined) {
        await this.mcpManager.migrateTrackingToRecord(mcpLevel, mcpRoot);
      }
      const userEntry = await this.findUserRecordEntry(installed, 'uninstall');
      const recordedMcp = await this.recordedHostMcpServers(installed, userEntry);
      if (recordedMcp.length === 0) {
        // A bundle no record entry holds the servers of: only the tracking file knows them.
        await this.uninstallMcpServers(installed.bundleId, installed.scope);
        this.logger.debug('MCP servers uninstalled');
      }
      const forgetMcp = async (): Promise<void> => {
        if (mcpLevel !== undefined && recordedMcp.length > 0) {
          await this.mcpManager.afterRecordRemoval(recordedMcp.map((server) => server.name), mcpLevel, mcpRoot);
        }
      };

      if (userEntry !== undefined) {
        await this.uninstallUserRecordEntry(installed.bundleId, userEntry);
        await forgetMcp();
        this.logger.info('Bundle uninstalled successfully');
        return;
      }

      // Unsync from appropriate scope directory (repository: the record entry and its files)
      const scopeService = this.getScopeService(installed.scope);
      await scopeService.unsyncBundle(installed.bundleId);
      await forgetMcp();
      this.logger.debug(`Removed from ${installed.scope} scope`);

      // Remove installation directory (bundle cache)
      // For repository scope, the installPath may point to .github which is NOT the bundle cache.
      // The actual bundle cache is in extension global storage under bundles/{bundleId}.
      // We should only remove the bundle cache directory, not the .github directory.
      if (installed.installPath && fs.existsSync(installed.installPath)) {
        if (installed.scope === 'repository' && this.isGitHubDirectory(installed.installPath)) {
          // Skip removal of .github directory - unsyncBundle already handled removing synced files
          // and we don't want to remove unrelated files (workflows, CODEOWNERS, etc.)
          this.logger.debug(`Skipping removal of .github directory: ${installed.installPath}`);

          // Remove the actual bundle cache from global storage instead
          await this.removeBundleCache(installed.bundleId, installed.installPath);
        } else {
          await this.removeDirectory(installed.installPath);
          this.logger.debug(`Removed directory: ${installed.installPath}`);
        }
      }

      this.logger.info('Bundle uninstalled successfully');
    } catch (error) {
      this.logger.error('Bundle uninstallation failed', error as Error);
      this.records.showRecordError(error);
      throw error;
    }
  }

  /**
   * Update a bundle. At repository scope it runs in place and keeps modified files.
   * @param installed
   * @param bundle
   * @param bundleBuffer
   * @param sourceType
   * @deprecated - RegistryManager should handle updates directly using downloadBundle() + installFromBuffer()
   */
  public async update(
    installed: InstalledBundle,
    bundle: Bundle,
    bundleBuffer: Buffer,
    sourceType?: string
  ): Promise<InstalledBundle> {
    this.logger.info(`Updating bundle: ${installed.bundleId} to v${bundle.version}`);

    try {
      const resolvedSourceType = sourceType ?? installed.sourceType;
      const unknown = await this.findLoneUnknownEntry(installed);
      if (unknown !== undefined) {
        // A host-tool install clears the migrated `unknown` entry and keeps its files.
        const updated = await this.installFromBuffer(
          bundle,
          bundleBuffer,
          { scope: installed.scope, version: bundle.version, commitMode: unknown.location.commitMode, profileId: installed.profileId },
          resolvedSourceType
        );
        this.logger.info('Bundle updated successfully');
        return updated;
      }
      if (installed.scope === 'repository') {
        return await this.updateRepositoryInPlace(installed, bundle, bundleBuffer, resolvedSourceType);
      }
      if (await this.findUserRecordEntry(installed, 'update') !== undefined) {
        // In place over the user record's host entry, like a repository update.
        return await this.updateInPlace(
          installed,
          bundle,
          bundleBuffer,
          resolvedSourceType,
          { scope: 'user', version: bundle.version, profileId: installed.profileId },
          { previousBundleId: installed.bundleId, modified: new Set() }
        );
      }

      if (installed.scope === 'user' && resolvedSourceType !== 'skills' && resolvedSourceType !== 'local-skills') {
        // Refused here rather than after the uninstall, so the installed version stays.
        await this.assertNoUserCollisions(bundle, bundleBuffer);
      }
      // Uninstall old version
      await this.uninstall(installed);

      // Install new version using the unified architecture
      const newInstalled = await this.installFromBuffer(
        bundle,
        bundleBuffer,
        {
          scope: installed.scope,
          version: bundle.version,
          commitMode: installed.commitMode
        },
        resolvedSourceType
      );

      this.logger.info('Bundle updated successfully');
      return newInstalled;
    } catch (error) {
      this.logger.error('Bundle update failed', error as Error);
      throw error;
    }
  }

  /**
   * Install a local skill using a symlink instead of copying
   * This is used for local-skills sources to maintain a live link to the source directory
   * @param bundle
   * @param skillName Name of the skill
   * @param sourcePath Path to the source skill directory
   * @param options Installation options
   * @returns The installed bundle record
   */
  public async installLocalSkillAsSymlink(
    bundle: Bundle,
    skillName: string,
    sourcePath: string,
    options: InstallOptions
  ): Promise<InstalledBundle> {
    this.logger.info(`Installing local skill as symlink: ${skillName}`);

    try {
      // Get the skills directory
      const skillsDir = this.copilotSync.getCopilotSkillsDirectory('user');
      await ensureDirectory(skillsDir);

      const installDir = path.join(skillsDir, skillName);

      // Check for existing skill using checkPathExists to detect broken symlinks
      // fs.existsSync() returns false for broken symlinks, which would cause EEXIST errors
      const existingEntry = await checkPathExists(installDir);
      if (existingEntry.exists) {
        const existingIsSymlink = existingEntry.isSymbolicLink;

        // For broken symlinks, we can safely remove without prompting
        if (existingEntry.isBroken) {
          await unlink(installDir);
          this.logger.debug(`Removed broken symlink: ${installDir}`);
        } else {
          const shouldOverwrite = await this.promptOverwriteSkill(skillName, installDir, existingIsSymlink);
          if (!shouldOverwrite) {
            throw new Error(`Installation cancelled: skill '${skillName}' already exists`);
          }

          // Remove existing (symlink or directory)
          if (existingIsSymlink) {
            await unlink(installDir);
            this.logger.debug(`Removed existing symlink: ${installDir}`);
          } else {
            await this.removeDirectory(installDir);
            this.logger.debug(`Removed existing directory: ${installDir}`);
          }
        }
      }

      // Create symlink to the source directory
      try {
        await symlink(sourcePath, installDir, 'dir');
        this.logger.info(`Created symlink: ${installDir} -> ${sourcePath}`);
      } catch (symlinkError) {
        // Symlink failed (maybe Windows or permissions), fall back to copy
        this.logger.warn(`Symlink creation failed, falling back to copy: ${symlinkError}`);
        await this.copyDirectory(sourcePath, installDir);
        this.logger.info(`Copied directory: ${sourcePath} -> ${installDir}`);
      }

      // Create a minimal manifest for the installation record
      const manifest: DeploymentManifest = {
        common: {
          directories: [`skills/${skillName}`],
          files: [],
          include_patterns: ['**/*'],
          exclude_patterns: []
        },
        bundle_settings: {
          include_common_in_environment_bundles: true,
          create_common_bundle: true,
          compression: 'none',
          naming: {
            environment_bundle: bundle.id
          }
        },
        metadata: {
          manifest_version: '1.0',
          description: bundle.description || bundle.name || bundle.id,
          author: 'local-skills',
          last_updated: new Date().toISOString()
        }
      };

      // Create installation record
      const installed: InstalledBundle = {
        bundleId: bundle.id,
        version: bundle.version,
        installedAt: new Date().toISOString(),
        scope: options.scope,
        profileId: options.profileId,
        installPath: installDir,
        manifest: manifest,
        sourceId: bundle.sourceId,
        sourceType: 'local-skills'
      };

      this.logger.info(`Local skill installed successfully as symlink: ${skillName}`);
      return installed;
    } catch (error) {
      this.logger.error(`Failed to install local skill as symlink: ${skillName}`, error as Error);
      throw error;
    }
  }

  /**
   * Uninstall a skill that was installed as a symlink
   * Only removes the symlink, not the original source directory
   * @param installed The installed bundle record
   */
  public async uninstallSkillSymlink(installed: InstalledBundle): Promise<void> {
    if (installed.recordOrigin === 'install-record') {
      // A local skill installed from a buffer is held by the user record, not linked.
      await this.uninstall(installed);
      return;
    }
    this.logger.info(`Uninstalling skill symlink: ${installed.bundleId}`);

    try {
      if (!installed.installPath) {
        this.logger.debug(`Skill path not specified: ${installed.bundleId}`);
        return;
      }

      // Use checkPathExists to detect broken symlinks
      // fs.existsSync() returns false for broken symlinks, leaving orphaned broken symlinks
      const existingEntry = await checkPathExists(installed.installPath);

      if (!existingEntry.exists) {
        this.logger.debug(`Skill path does not exist: ${installed.installPath}`);
        return;
      }

      if (existingEntry.isSymbolicLink) {
        // Remove the symlink (works for both valid and broken symlinks)
        await unlink(installed.installPath);
        if (existingEntry.isBroken) {
          this.logger.info(`Removed broken symlink: ${installed.installPath}`);
        } else {
          this.logger.info(`Removed symlink: ${installed.installPath}`);
        }
      } else {
        // It's a regular directory (fallback from failed symlink), remove it
        await this.removeDirectory(installed.installPath);
        this.logger.info(`Removed directory: ${installed.installPath}`);
      }
    } catch (error) {
      this.logger.error(`Failed to uninstall skill symlink: ${installed.bundleId}`, error as Error);
      throw error;
    }
  }
}
