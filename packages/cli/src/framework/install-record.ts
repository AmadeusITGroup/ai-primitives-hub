/**
 * Install record wiring for the CLI: builds the record store and service,
 * selects the record a command acts on and gates record sources. User level
 * records into the shared user record and only reads the old user lockfile.
 * Writing helpers migrate their level's old files before the first record
 * change; reads, workspace scope and an old-format `--lockfile` never migrate.
 * @module framework/install-record
 */
import * as path from 'node:path';
import {
  assertUserFolderInsideHome,
  createInstallRecordServices,
  type DeclinedDestination,
  declinedDestinationsOf,
  destinationOwnersOf,
  findLockfile,
  type InstallRecordService,
  type InstallRecordServices,
  type Lockfile,
  type LockfileSourceEntry,
  type McpConfigFile,
  type McpServerToWrite,
  migrateLevel,
  type MigrationReport,
  orderConfiguredSources,
  prepareMcpServers,
  PreviewRecordFs,
  readLockfile,
  type RecordHubInput,
  recordHubsOf,
  recordIdentityOf,
  type RecordInstallInput,
  type RecordInstallResult,
  type RecordSelection,
  type RecordSourceInput,
  type RecordStore,
  type ReleasedRecordFile,
  resolveExcludeFile,
  resolveLayoutAsync,
  resolveMcpLayoutConfig,
  resolveUserConfigPaths,
  resolveUserHome,
  selectRecord,
  skippedItemsOf,
  type StatusRow,
  type TargetLayout,
  toRecordHub,
} from '@ai-primitives-hub/app';
import {
  describeRecordError,
  expandPath,
  IMPORTED_USER_LOCKFILE_FIELD,
  type InstallationScope,
  type InstallDestinationConflict,
  type InstallDestinationOwner,
  type InstallDestinationWritePolicy,
  isRecordError,
  matchKindRoute,
  type RecordedMcpServer,
  type RecordFs,
  type RecordLevel,
  type RecordLocation,
  RegistryError,
  type RegistrySource,
  type RepositoryExclusion,
  resolveMcpConfigPath,
  type SkippedItem,
  type Target,
  TARGET_TYPES,
  type TargetLayoutsConfig,
  type TargetType,
  type TokenProvider,
  UNKNOWN_TOOL_NAME,
} from '@ai-primitives-hub/core';
import {
  defaultLayouts,
  FileSystemLayoutConfigLoader,
  GitInfoExclude,
  NodeRecordFs,
  resolveUserConfigDir,
  StaticTokenProvider,
  XdgAppStorage,
} from '@ai-primitives-hub/infra';
import {
  CLI_VERSION,
} from '../version';
import type {
  Context,
} from './context';
import {
  resolveCommandTarget,
} from './error';
import {
  createHubManager,
} from './hub-manager';
import type {
  TargetOverrides,
} from './target';

/** Writer stamp for records written by the CLI. */
export const CLI_RECORD_GENERATED_BY = `ai-primitives-hub-cli@${CLI_VERSION}`;

/**
 * The env a target writer expands `~` against: at user scope `HOME` is the
 * user level's home, so it matches the pre-write folder check.
 * @param env - CLI environment.
 * @param scope - Effective scope of the target.
 */
export const writerEnv = (env: Record<string, string | undefined>, scope: InstallationScope): Record<string, string | undefined> =>
  (scope === 'user' ? { ...env, HOME: resolveUserHome(env) } : env);

/** A repository install whose record files were loaded and checked before writing. */
export interface PreparedRepositoryRecord {
  /** The file the install is recorded in, from the commit mode. */
  location: RecordLocation;
  /** All record files at this level, used to determine current file ownership. */
  locations: readonly RecordLocation[];
  service: InstallRecordService;
  /** Workspace root the writer installs into (where merged MCP config files sit). */
  workspaceRoot: string;
  /** `info/exclude` section for local-only files; absent at user level. */
  exclusion?: RepositoryExclusion;
  /** What the migration run before this action did; absent when there was nothing to migrate. */
  migration?: MigrationReport;
  /** Layout layers, built-in first, for the tool's MCP file; the built-in layout alone when absent. */
  layers?: TargetLayoutsConfig[];
}

/**
 * Ownership policy from the files already listed by this install level's records.
 * @param service
 * @param locations
 * @param bundleId
 * @param version
 * @param force
 * @param releasedOwners
 */
export const installDestinationWritePolicy = async (
  service: PreparedRepositoryRecord['service'],
  locations: readonly RecordLocation[],
  bundleId: string,
  version: string,
  force = false,
  releasedOwners: readonly InstallDestinationOwner[] = []
): Promise<InstallDestinationWritePolicy> => {
  const owners = await installDestinationOwners(service, locations);
  return {
    bundleId,
    bundleIdentity: recordIdentityOf(bundleId, version),
    force,
    owners,
    releasedOwners
  };
};

/**
 * The destinations behind a `BUNDLE.DESTINATION_CONFLICT` error, from
 * either the writers' or `writeBundleSafely`'s conflict error.
 * @param err Error thrown by the install.
 * @returns The conflicts, or `undefined` for any other error.
 */
export function destinationConflictsOf(err: unknown): InstallDestinationConflict[] | undefined {
  if (!(err instanceof Error) || (err as { code?: unknown }).code !== 'BUNDLE.DESTINATION_CONFLICT') {
    return undefined;
  }
  const conflicts = (err as { conflicts?: unknown }).conflicts;
  return Array.isArray(conflicts) ? [...conflicts as InstallDestinationConflict[]] : undefined;
}

/**
 * Conflicts as the `conflictingFiles` error context of `-o json`, sorted by path.
 * @param conflicts Conflicting destinations.
 * @returns One `{ path, reason, owner? }` per conflict.
 */
export const conflictingFilesOf = (conflicts: readonly InstallDestinationConflict[]): { path: string; reason: string; owner?: string }[] => conflicts
  .map((c) => ({ path: c.path, reason: c.reason, ...(c.ownerBundleId === undefined ? {} : { owner: c.ownerBundleId }) }))
  .toSorted((a, b) => (a.path < b.path ? -1 : (a.path > b.path ? 1 : 0)));

/**
 * The `conflictingFiles` error context for a `BUNDLE.DESTINATION_CONFLICT` error; empty for any other error.
 * @param err Error thrown by the install.
 */
export const conflictingFilesContext = (err: unknown): { conflictingFiles?: ReturnType<typeof conflictingFilesOf> } => {
  const conflicts = destinationConflictsOf(err);
  return conflicts === undefined ? {} : { conflictingFiles: conflictingFilesOf(conflicts) };
};

/** How to get past `BUNDLE.DESTINATION_CONFLICT`, for every conflict reason. */
export const DESTINATION_CONFLICT_HINT = 'Re-run with `--force` to overwrite these files; save any local edits first. '
  + 'Files owned by another bundle then belong to this one.';

/**
 * Hint for a write that failed on its destinations, or `undefined` for any other failure.
 * @param cause - The error the write failed with.
 * @param takesOverOwned - Whether the command records the files it takes from another bundle, or cannot move
 *   them and so never replaces them (a command working on an older lockfile).
 * @param action - What the command does, for the hint on another bundle's files, e.g. `a replay of this lockfile`.
 */
export const destinationConflictHint = (cause: unknown, takesOverOwned: boolean, action: string): string | undefined => {
  const { code, conflicts } = (cause ?? {}) as { code?: unknown; conflicts?: unknown };
  if (code !== 'BUNDLE.DESTINATION_CONFLICT' || !Array.isArray(conflicts)) {
    return undefined;
  }
  if (takesOverOwned) {
    return DESTINATION_CONFLICT_HINT;
  }
  const owners = [...new Set((conflicts as InstallDestinationConflict[])
    .filter((conflict) => conflict.reason === 'owned-by-another-bundle')
    .map((conflict) => conflict.ownerBundleId ?? 'another bundle'))].toSorted();
  if (owners.length === 0) {
    return 'Re-run with `--force` to overwrite these files; save any local edits first.';
  }
  const forOwned = `Files owned by ${owners.join(', ')} are not replaced by ${action}, even with \`--force\`: `
    + 'uninstall that bundle first, or install this bundle with `install --force`, which moves them to it.';
  return (conflicts as InstallDestinationConflict[]).every((conflict) => conflict.reason === 'owned-by-another-bundle')
    ? forOwned
    : `${forOwned} Re-run with \`--force\` to overwrite the other files; save any local edits first.`;
};

/**
 * The policy for an install that records its files: with `--force` it also
 * takes files another bundle records, and the record moves them to this bundle.
 * @param policy - From {@link installDestinationWritePolicy}.
 */
export const takingOverOwnedFiles = (policy: InstallDestinationWritePolicy): InstallDestinationWritePolicy =>
  ({ ...policy, takeOverOwned: policy.force === true });

/**
 * Current file owners at a record level, with paths resolved against their record root.
 * @param service
 * @param locations
 */
export const installDestinationOwners = async (
  service: PreparedRepositoryRecord['service'],
  locations: readonly RecordLocation[]
): Promise<InstallDestinationOwner[]> => destinationOwnersOf(await service.listToolEntries(locations));

/**
 * Policy for a write with no prepared install record; existing paths are unrecorded.
 * @param bundleId
 * @param version
 * @param force
 */
export const unrecordedDestinationWritePolicy = (
  bundleId: string,
  version: string,
  force = false
): InstallDestinationWritePolicy => ({
  bundleId,
  bundleIdentity: recordIdentityOf(bundleId, version),
  force,
  owners: []
});

/**
 * The text lines of a migration report, printed before the `Record:` line.
 * @param report - The command's migration report, if one ran.
 */
export const renderMigration = (report: MigrationReport | undefined): string => {
  if (report === undefined) {
    return '';
  }
  const droppedFiles = report.droppedFiles.length;
  const droppedEntries = report.droppedEntries.length;
  const lines = [
    ...report.renamed.map((renamed) => `  renamed ${renamed.from} → ${renamed.to}`),
    ...report.mergedFrom.map((merged) => `  merged ${merged}`),
    ...report.needsReinstall.map((entry) => `  needs reinstall: ${entry.bundleId}@${entry.version} (tool unknown)`),
    ...report.versionConflicts.map((conflict) => `  version conflict: ${conflict.bundleId} kept ${conflict.kept}, dropped ${conflict.dropped}`),
    ...(droppedFiles > 0 ? [`  dropped ${String(droppedFiles)} file path${droppedFiles === 1 ? '' : 's'}`] : []),
    ...(droppedEntries > 0 ? [`  dropped ${String(droppedEntries)} already-recorded entr${droppedEntries === 1 ? 'y' : 'ies'}`] : []),
    ...report.warnings.map((warning) => `  warning: ${warning}`)
  ];
  return lines.length === 0 ? '' : `Migrated ${report.level} record:\n${lines.join('\n')}\n`;
};

/** What `recordRepositoryInstall` records. */
export interface RepositoryInstallToRecord {
  bundleId: string;
  version: string;
  /** The target's type. */
  tool: string;
  source: RecordSourceInput;
  /** The hub named by `source.hubId`. */
  hub?: RecordHubInput;
  /** The writer's `written` list, absolute paths. */
  writtenPaths: readonly string[];
  /** The installed bundle: its manifest id, recorded as the bundle name, and its files, for `integrity` and `sourcePath`. */
  bundle?: InstalledBundleContent;
  /** The bundle's MCP servers, written into the tool's MCP file and recorded; absent keeps the servers already recorded. */
  mcp?: BundleMcpServers;
  /** Conflicting files the writer replaced (`--force`); paths another bundle recorded move to this bundle. */
  overwritten?: readonly InstallDestinationConflict[];
  /** Files the bundle ships that it left in place by the user's choice, absolute; absent keeps the recorded ones it did not write. */
  declined?: readonly DeclinedDestination[];
  /** Files the replaced entry lists that this install left in place unwritten; they stay recorded as they were. */
  keepFiles?: readonly string[];
  /** Bundle items left out because the target cannot hold them; absent keeps the recorded ones. */
  skipped?: readonly RecordedSkip[];
}

/** A bundle item an install left out, as the record keeps it. */
export type RecordedSkip = Pick<SkippedItem, 'path' | 'code'>;

/**
 * The record's form of the items an install left out.
 * @param skipped - The write's skipped content.
 */
export const recordedSkipsOf = (skipped: readonly { path: string; code: string }[]): RecordedSkip[] =>
  skipped.map(({ path: bundlePath, code }) => ({ path: bundlePath, code }));

/**
 * The bundle paths the bundle's entries for the tool skipped at this level (#772):
 * a later install, replay or update leaves them out without `--skip-unsupported`.
 * @param prepared - The level's record files; none without a record.
 * @param bundleId - Bundle being installed.
 * @param version - Its version.
 * @param tool - The target's type.
 */
export const recordedSkips = async (
  prepared: Pick<PreparedRepositoryRecord, 'service' | 'locations'> | undefined,
  bundleId: string,
  version: string,
  tool: string
): Promise<string[]> => (prepared === undefined
  ? []
  : skippedItemsOf(await prepared.service.listToolEntries(prepared.locations), bundleId, version, tool));

/**
 * The destinations the bundle's entries for the tool declined at this level,
 * under its key or another key of the same identity, as absolute paths.
 * @param prepared - The level's record files; none without a record.
 * @param bundleId - Bundle being installed.
 * @param version - Its version.
 * @param tool - The target's type.
 */
export const declinedDestinations = async (
  prepared: Pick<PreparedRepositoryRecord, 'service' | 'locations'> | undefined,
  bundleId: string,
  version: string,
  tool: string
): Promise<DeclinedDestination[]> => (prepared === undefined
  ? []
  : declinedDestinationsOf(await prepared.service.listToolEntries(prepared.locations), bundleId, version, tool));

/** The choices a level's entries recorded when they were read, looked up as {@link declinedDestinations} and {@link recordedSkips} do. */
export interface RememberedChoices {
  declined: (bundleId: string, version: string, tool: string) => DeclinedDestination[];
  skipped: (bundleId: string, version: string, tool: string) => string[];
}

/**
 * Read the files a target's record entries declined and the items they
 * skipped now, for an install after those entries are removed, as when a
 * profile is activated again. Reads without writing; a record that cannot
 * be read remembers nothing, and the uninstall that follows reports it.
 * @param ctx - CLI context.
 * @param target - Effective target.
 * @returns The lookups.
 */
export const rememberChoices = async (ctx: Context, target: Target): Promise<RememberedChoices> => {
  const prepared = await prepareUninstallForTarget(ctx, target, { dryRun: true }).catch(() => undefined);
  const entries = prepared === undefined ? [] : await prepared.service.listToolEntries(prepared.locations).catch(() => []);
  return {
    declined: (bundleId, version, tool) => declinedDestinationsOf(entries, bundleId, version, tool),
    skipped: (bundleId, version, tool) => skippedItemsOf(entries, bundleId, version, tool)
  };
};

/**
 * The remembered declines that still hold after the removal: a file declined
 * in favour of another bundle that is gone now was released by that bundle's uninstall.
 * @param ctx - CLI context.
 * @param declined - Declines read before the removal.
 * @returns Those still to honour.
 */
export const stillDeclined = async (ctx: Context, declined: readonly DeclinedDestination[]): Promise<DeclinedDestination[]> => {
  const kept: DeclinedDestination[] = [];
  for (const item of declined) {
    if (item.heldBy === undefined || await ctx.fs.exists(item.path)) {
      kept.push(item);
    }
  }
  return kept;
};

/**
 * One warning per destination an install left in place because the user declined it.
 * @param declined - Absolute destinations.
 */
export const declinedWarnings = (declined: readonly string[]): string[] =>
  declined.map((destination) => `kept ${destination} in place, as chosen earlier; --force replaces it`);

/**
 * Paths another bundle recorded that an install replaced, so the record moves them to the installed bundle.
 * @param overwritten - The writer's `overwritten` list.
 */
const takenOverPaths = (overwritten: readonly InstallDestinationConflict[] | undefined): string[] =>
  (overwritten ?? []).filter((conflict) => conflict.reason === 'owned-by-another-bundle').map((conflict) => conflict.path);

/**
 * One warning per file an install replaced with `--force`.
 * @param overwritten - The writer's `overwritten` list.
 * @returns Warning lines, sorted by path.
 */
export const overwriteWarnings = (overwritten: readonly InstallDestinationConflict[] | undefined): string[] =>
  (overwritten ?? []).toSorted((a, b) => (a.path < b.path ? -1 : (a.path > b.path ? 1 : 0))).map((conflict) => {
    switch (conflict.reason) {
      case 'owned-by-another-bundle': {
        return `overwrote ${conflict.path} (was owned by ${conflict.ownerBundleId ?? 'another bundle'})`;
      }
      case 'modified-managed-file': {
        return `overwrote ${conflict.path} (modified after ${conflict.ownerBundleId ?? 'the bundle'} installed it)`;
      }
      case 'unrecorded-file': {
        return `overwrote ${conflict.path} (not in the install record)`;
      }
    }
  });

/**
 * The `overwritten` entries of an install's JSON output.
 * @param overwritten - The writer's `overwritten` list.
 */
export const overwrittenOutput = (
  overwritten: readonly InstallDestinationConflict[] | undefined
): { path: string; reason: InstallDestinationConflict['reason']; previousOwner?: string }[] =>
  (overwritten ?? []).map((conflict) => ({
    path: conflict.path,
    reason: conflict.reason,
    ...(conflict.reason === 'unrecorded-file' || conflict.ownerBundleId === undefined ? {} : { previousOwner: conflict.ownerBundleId })
  }));

/**
 * {@link overwriteWarnings} for a list already in its output form.
 * @param output - From {@link overwrittenOutput}.
 * @returns Warning lines, sorted by path.
 */
export const overwrittenOutputWarnings = (output: ReturnType<typeof overwrittenOutput> | undefined): string[] =>
  overwriteWarnings(output?.map(({ previousOwner, ...replaced }) =>
    (previousOwner === undefined ? replaced : { ...replaced, ownerBundleId: previousOwner })));

/** A bundle's MCP servers, from its deployment manifest, and what names them. */
export interface BundleMcpServers {
  /** The deployment manifest's `mcpServers`. */
  servers: Readonly<Record<string, unknown>> | undefined;
  manifestId: string;
  /** The deployment manifest's `repository`. */
  manifestRepository?: string;
  /** Repository of the source the bundle came from. */
  sourceRepository?: string;
  /** Environment, for the home and the VS Code user folder. */
  env: Readonly<Record<string, string | undefined>>;
}

/**
 * The MCP servers a deployment manifest declares, and what names them.
 * @param manifest - Validated deployment manifest.
 * @param manifest.id
 * @param env - Environment.
 * @param sourceRepository - Repository of the source the bundle came from.
 */
export const bundleMcpOf = (
  manifest: { id: string },
  env: Readonly<Record<string, string | undefined>>,
  sourceRepository?: string
): BundleMcpServers => {
  const fields = manifest as unknown as Record<string, unknown>;
  const servers = fields.mcpServers !== null && typeof fields.mcpServers === 'object' && !Array.isArray(fields.mcpServers)
    ? fields.mcpServers as Record<string, unknown>
    : undefined;
  const repository = typeof fields.repository === 'string'
    ? fields.repository
    : (fields.repository !== null && typeof fields.repository === 'object' && typeof (fields.repository as { url?: unknown }).url === 'string'
      ? (fields.repository as { url: string }).url
      : undefined);
  return {
    servers,
    manifestId: manifest.id,
    ...(repository === undefined ? {} : { manifestRepository: repository }),
    ...(sourceRepository === undefined ? {} : { sourceRepository }),
    env
  };
};

// VS Code's user folder, which holds its user-level `mcp.json`.
const vscodeUserDirOf = (env: Readonly<Record<string, string | undefined>>, tool: string, home: string): string => {
  const product = tool === 'vscode-insiders' ? 'Code - Insiders' : 'Code';
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', product, 'User');
  }
  if (process.platform === 'win32') {
    return path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), product, 'User');
  }
  return path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), product, 'User');
};

/** What {@link writeBundleMcpServers} and {@link checkBundleMcpServers} write: tool, workspace root, bundle and its servers. */
export interface BundleMcpInstall {
  /** The target's type. */
  tool: string;
  /** Workspace root; `${bundlePath}` at repository level. */
  workspaceRoot: string;
  bundleId: string;
  /** Installed version. */
  version: string;
  mcp: BundleMcpServers;
}

/**
 * The tool's MCP file at the record's level and the servers to write there.
 * @param location - Record file the install is recorded in.
 * @param install - Tool, workspace root, bundle and its servers.
 * @param layers - Layout layers, built-in first, as the payload writer resolves them.
 * @returns The file and servers, or a warning when the tool has no MCP file there.
 */
const planBundleMcp = (
  location: RecordLocation,
  install: BundleMcpInstall,
  layers: TargetLayoutsConfig[]
): { file: McpConfigFile; servers: McpServerToWrite[] } | { warnings: string[] } => {
  const names = Object.keys(install.mcp.servers ?? {});
  const layout = (TARGET_TYPES as readonly string[]).includes(install.tool)
    ? resolveMcpLayoutConfig(install.tool as TargetType, location.level, layers)
    : undefined;
  if (names.length === 0 || layout === undefined) {
    return { warnings: names.length === 0 ? [] : [`${install.tool} has no MCP file at ${location.level} level; MCP servers not installed: ${names.join(', ')}.`] };
  }
  const home = location.level === 'user' ? location.root : (install.mcp.env.HOME ?? location.root);
  const file = {
    path: path.normalize(resolveMcpConfigPath(layout, {
      HOME: home,
      USERPROFILE: home,
      workspaceRoot: install.workspaceRoot,
      vscodeUserDir: vscodeUserDirOf(install.mcp.env, install.tool, home)
    })),
    serversKey: layout.serversKey
  };
  const servers = prepareMcpServers({
    servers: install.mcp.servers,
    bundleId: install.bundleId,
    version: install.version,
    manifestId: install.mcp.manifestId,
    ...(install.mcp.manifestRepository === undefined ? {} : { manifestRepository: install.mcp.manifestRepository }),
    ...(install.mcp.sourceRepository === undefined ? {} : { sourceRepository: install.mcp.sourceRepository }),
    bundlePath: location.level === 'user' ? home : install.workspaceRoot,
    ...(layout.envPlaceholderStyle === undefined ? {} : { envPlaceholderStyle: layout.envPlaceholderStyle })
  });
  return { file, servers };
};

/**
 * Check that a bundle's MCP servers can be written, writing nothing; run before the bundle's files are written.
 * @param service - Record service.
 * @param location - Record file the install is recorded in.
 * @param install - Tool, workspace root, bundle and its servers.
 * @param layers - Layout layers, built-in first.
 * @throws {RegistryError} `RECORD.MCP_CONFLICT`, `RECORD.MCP_CONFIG_UNREADABLE` or `RECORD.PATH_OUTSIDE_ROOT`.
 */
export const checkBundleMcpServers = async (
  service: InstallRecordService,
  location: RecordLocation,
  install: BundleMcpInstall,
  layers: TargetLayoutsConfig[]
): Promise<void> => {
  const plan = planBundleMcp(location, install, layers);
  if ('file' in plan) {
    await service.checkMcpServers({ location, file: plan.file, servers: plan.servers });
  }
};

/**
 * Write a bundle's MCP servers into the tool's MCP file at the record's level.
 * A tool with no MCP file there gets none, with a warning.
 * @param service - Record service.
 * @param location - Record file the install is recorded in.
 * @param install - Tool, workspace root, bundle and its servers.
 * @param layers - Layout layers, built-in first.
 * @returns The servers to record, and warnings.
 * @throws {RegistryError} `RECORD.MCP_CONFLICT`, `RECORD.MCP_CONFIG_UNREADABLE` or `RECORD.PATH_OUTSIDE_ROOT`.
 */
export const writeBundleMcpServers = async (
  service: InstallRecordService,
  location: RecordLocation,
  install: BundleMcpInstall,
  layers: TargetLayoutsConfig[]
): Promise<{ mcpServers: RecordedMcpServer[]; warnings: string[] }> => {
  const plan = planBundleMcp(location, install, layers);
  if (!('file' in plan)) {
    return { mcpServers: [], warnings: plan.warnings };
  }
  return { mcpServers: await service.writeMcpServers({ location, file: plan.file, servers: plan.servers }), warnings: [] };
};

/**
 * Layout layers for a command: built-in, user and project, as the payload writer uses them.
 * @param ctx - CLI context.
 */
export const loadLayoutLayers = (ctx: Context): Promise<TargetLayoutsConfig[]> => createLayoutLoader(ctx).load();

/** What was installed, as the record describes it: the manifest id and the bundle's files by bundle path. */
export interface InstalledBundleContent {
  name: string;
  files: ReadonlyMap<string, Uint8Array>;
}

/** Outcome of `recordRepositoryInstall`. */
export interface RecordedRepositoryInstall {
  /** Absolute path of the record file written. */
  lockfile: string;
  /** Root-relative superseded files that were removed. */
  deleted: string[];
  /** Non-fatal problems: exclude-file updates and skipped deletions. */
  warnings: string[];
  /** Files `--force` took from other bundles' entries; `service.restoreReleased` gives them back on rollback. */
  released?: ReleasedRecordFile[];
}

/**
 * Re-raise a record error with the command name and its file in the message; code, hint and context are kept.
 * @param command - Message prefix.
 * @param error - A `RECORD.*` error.
 * @param written - Files already written, for an install that failed after the write.
 */
export const toCommandRecordError = (command: string, error: RegistryError, written?: readonly string[]): RegistryError => {
  let message = `${command}: ${describeRecordError(error)}`;
  if (written !== undefined && written.length > 0) {
    message += ` These files were written but are not recorded; run the install again to record them: ${written.join(', ')}`;
  }
  return new RegistryError({
    code: error.code,
    message,
    hint: error.hint,
    context: {
      ...error.context,
      ...(written !== undefined && written.length > 0 ? { written: [...written] } : {})
    },
    cause: error
  });
};

/**
 * Re-raise a record error for `install`, with its file in the message.
 * @param error - A `RECORD.*` error.
 * @param written - Files already written, for a failure after the write.
 */
export const toInstallRecordError = (error: RegistryError, written?: readonly string[]): RegistryError =>
  toCommandRecordError('install', error, written);

/**
 * Record store and service for one CLI command.
 * @param fs - Filesystem port.
 */
export const createRecordServices = (fs: RecordFs = new NodeRecordFs()): InstallRecordServices =>
  createInstallRecordServices({ generatedBy: CLI_RECORD_GENERATED_BY, fs });

/**
 * The shared user record location, rooted at home.
 * @param store - Record store.
 * @param env - Environment for the home and XDG folders.
 */
export const userRecordLocation = (store: RecordStore, env: Record<string, string | undefined>): RecordLocation =>
  store.resolveUser({ home: resolveUserHome(env), path: new XdgAppStorage(env).getPaths().userRecord });

/**
 * The layout config loader the CLI writers and record checks use.
 * @param ctx - CLI context.
 */
export const createLayoutLoader = (ctx: Context): FileSystemLayoutConfigLoader =>
  new FileSystemLayoutConfigLoader({ cwd: ctx.cwd(), fs: ctx.fs, userConfigDir: resolveUserConfigDir(ctx.env) });

/**
 * Whether a target's installs are kept in an install record (repository or user scope).
 * @param target - Effective target.
 */
export const usesInstallRecord = (target: Target): boolean => target.scope === 'repository' || target.scope === 'user';

/**
 * The `info/exclude` section the record store uses at a git root, also in a worktree.
 * @param ctx - CLI context.
 * @param fs - Record filesystem port.
 * @param gitRoot - Git root.
 * @returns The exclusion, or `undefined` without a trusted git directory.
 */
const recordExclusion = async (ctx: Context, fs: RecordFs, gitRoot: string): Promise<RepositoryExclusion | undefined> => {
  const excludeFile = await resolveExcludeFile(fs, gitRoot).catch(() => ({ warning: 'unreadable' }));
  return 'file' in excludeFile
    ? new GitInfoExclude({ fs: ctx.fs, workspaceRoot: gitRoot, excludePath: excludeFile.file })
    : undefined;
};

/** The repository record files a target acts on, and the one it records in. */
interface RepositoryRecords extends InstallRecordServices {
  /** Workspace root the writer installs into (where merged MCP config files sit). */
  workspaceRoot: string;
  /** The record files, committed first. */
  locations: readonly RecordLocation[];
  /** The file the target's commit mode names, or the first one given. */
  location: RecordLocation;
  /** The `info/exclude` section in the file the record store uses. */
  exclusion: RepositoryExclusion;
}

/**
 * Build the record services and locate the repository record files. Without
 * `given`, both files at the git root are loaded and checked first.
 * @param ctx - CLI context.
 * @param target - Repository-scope target.
 * @param fs - Filesystem port.
 * @param given - Record files already selected; both files at the git root otherwise.
 */
const openRepositoryRecords = async (
  ctx: Context,
  target: Target,
  fs: RecordFs,
  given?: readonly RecordLocation[]
): Promise<RepositoryRecords> => {
  const services = createRecordServices(fs);
  const workspaceRoot = target.rootPath ?? ctx.cwd();
  const { locations, location } = given === undefined || given.length === 0
    ? await services.store.loadRepository({ start: workspaceRoot, commitMode: target.commitMode })
    : { locations: given, location: given[0] };
  return {
    ...services,
    workspaceRoot,
    locations,
    location,
    exclusion: (await recordExclusion(ctx, fs, location.root)) ?? new GitInfoExclude({ fs: ctx.fs, workspaceRoot })
  };
};

/**
 * Load and check both repository record files, then migrate the old
 * `prompt-registry.*` files at the git root, before anything is written.
 * @param ctx - CLI context.
 * @param target - Repository-scope target.
 * @param fs - Filesystem port.
 * @throws {RegistryError} A `RECORD.*` error naming the file; nothing was written.
 */
export const prepareRepositoryRecord = async (
  ctx: Context,
  target: Target,
  fs: RecordFs = new NodeRecordFs()
): Promise<PreparedRepositoryRecord> => {
  try {
    const records = await openRepositoryRecords(ctx, target, fs);
    const migration = await migrateLevel({ store: records.store, fs, targets: records.locations, env: ctx.env });
    for (const location of records.locations) {
      await records.store.load(location);
    }
    return {
      location: records.location,
      locations: records.locations,
      service: records.service,
      workspaceRoot: records.workspaceRoot,
      exclusion: records.exclusion,
      layers: await loadLayoutLayers(ctx),
      ...(migration === undefined ? {} : { migration })
    };
  } catch (error) {
    throw isRecordError(error) ? toInstallRecordError(error) : error;
  }
};

// The layout a user-scope target writes with, and its base folder with `HOME` set to home.
const resolveUserTargetLayout = async (
  ctx: Context,
  target: Target,
  home: string
): Promise<{ layout: TargetLayout; baseDir: string }> => {
  const layout = await resolveLayoutAsync(target, createLayoutLoader(ctx));
  return { layout, baseDir: path.resolve(expandPath(layout.baseDir, { ...ctx.env, HOME: home })) };
};

/**
 * Load and check the shared user record and refuse a target folder outside
 * home before anything is written, then import the old user lockfile once.
 * @param ctx - CLI context.
 * @param target - User-scope target.
 * @param fs - Filesystem port.
 * @throws {RegistryError} A `RECORD.*` error naming the file or folder; nothing was written.
 */
export const prepareUserRecord = async (
  ctx: Context,
  target: Target,
  fs: RecordFs = new NodeRecordFs()
): Promise<PreparedRepositoryRecord> => {
  const { store, service } = createRecordServices(fs);
  try {
    const location = userRecordLocation(store, ctx.env);
    const home = location.root;
    await store.load(location);
    const { layout, baseDir } = await resolveUserTargetLayout(ctx, target, home);
    const routes = Object.values(layout.kindRoutes);
    const folders = new Set(routes.length === 0 ? [baseDir] : routes.map((route) => path.join(baseDir, route)));
    for (const folder of folders) {
      await assertUserFolderInsideHome(fs, home, folder);
    }
    const migration = await migrateLevel({ store, fs, targets: [location], env: ctx.env });
    await store.load(location);
    return {
      location,
      locations: [location],
      service,
      workspaceRoot: home,
      layers: await loadLayoutLayers(ctx),
      ...(migration === undefined ? {} : { migration })
    };
  } catch (error) {
    throw isRecordError(error) ? toInstallRecordError(error) : error;
  }
};

/**
 * Record a repository install, then remove the files it superseded. A supplied
 * rollback runs only when recording fails, before the new entry is committed.
 * @param prepared - From {@link prepareRepositoryRecord}.
 * @param install - What was installed.
 * @param rollback - Restore files written by this install if record persistence fails.
 * @throws {RegistryError} A `RECORD.*` error naming the file and the written files.
 */
export const recordRepositoryInstall = async (
  prepared: PreparedRepositoryRecord,
  install: RepositoryInstallToRecord,
  rollback?: () => Promise<void>
): Promise<RecordedRepositoryInstall> => {
  let change;
  const mcpWarnings: string[] = [];
  try {
    const mcp = install.mcp === undefined
      ? undefined
      : await writeBundleMcpServers(prepared.service, prepared.location, {
        tool: install.tool, workspaceRoot: prepared.workspaceRoot, bundleId: install.bundleId, version: install.version, mcp: install.mcp
      }, prepared.layers ?? [defaultLayouts]);
    mcpWarnings.push(...(mcp?.warnings ?? []));
    change = await prepared.service.recordInstall({
      location: prepared.location,
      bundleId: install.bundleId,
      version: install.version,
      tool: install.tool,
      source: install.source,
      ...(install.hub === undefined ? {} : { hub: install.hub }),
      sourceType: install.source.type,
      writtenPaths: install.writtenPaths,
      workspaceRoot: prepared.workspaceRoot,
      ...(install.bundle === undefined ? {} : { name: install.bundle.name, bundleFiles: install.bundle.files }),
      ...(mcp === undefined ? {} : { mcpServers: mcp.mcpServers }),
      takeOverPaths: takenOverPaths(install.overwritten),
      ...(install.declined === undefined ? {} : { declined: install.declined }),
      ...(install.keepFiles === undefined ? {} : { keepFiles: install.keepFiles }),
      ...(install.skipped === undefined ? {} : { skipped: install.skipped })
    });
  } catch (error) {
    if (isRecordError(error) && error.context?.payloadRollbackUnsafe === true) {
      throw toInstallRecordError(error);
    }
    try {
      await rollback?.();
    } catch (recoveryError) {
      const failureMessage = error instanceof Error ? error.message : String(error);
      const recoveryMessage = recoveryError instanceof Error ? recoveryError.message : String(recoveryError);
      throw new AggregateError(
        [error, recoveryError],
        `${failureMessage}; rolling back bundle files also failed: ${recoveryMessage}; files may remain: ${install.writtenPaths.join(', ')}`,
        { cause: error }
      );
    }
    throw isRecordError(error)
      ? toInstallRecordError(error, rollback === undefined ? install.writtenPaths : undefined)
      : error;
  }
  const removal = await prepared.service.deleteSuperseded(change);
  return {
    lockfile: prepared.location.path,
    deleted: removal.deleted,
    warnings: [...overwriteWarnings(install.overwritten), ...mcpWarnings, ...change.warnings, ...removal.warnings],
    ...(change.released === undefined ? {} : { released: change.released })
  };
};

/**
 * Refuse an install whose MCP servers cannot be written, before the bundle's files are written.
 * @param prepared - From {@link prepareRecordForTarget}; `undefined` for a target that keeps the old lockfile.
 * @param install - Bundle, version, tool and its servers.
 * @param install.bundleId - Bundle id.
 * @param install.version - Version to install.
 * @param install.tool - The target's type.
 * @param install.mcp - The bundle's servers.
 * @throws {RegistryError} `RECORD.MCP_CONFLICT`, `RECORD.MCP_CONFIG_UNREADABLE` or `RECORD.PATH_OUTSIDE_ROOT`, as `install` reports it.
 */
export const checkRepositoryInstallMcp = async (
  prepared: PreparedRepositoryRecord | undefined,
  install: { bundleId: string; version: string; tool: string; mcp: BundleMcpServers }
): Promise<void> => {
  if (prepared === undefined) {
    return;
  }
  try {
    await checkBundleMcpServers(prepared.service, prepared.location, { ...install, workspaceRoot: prepared.workspaceRoot }, prepared.layers ?? [defaultLayouts]);
  } catch (error) {
    throw isRecordError(error) ? toInstallRecordError(error) : error;
  }
};

/** Both repository record files, loaded and checked for an uninstall. */
export interface PreparedRepositoryUninstall {
  /** The file named by the commit mode; `recordUninstall` reads both files from its root. */
  location: RecordLocation;
  /** Every record file of the level the uninstall reads. */
  locations: readonly RecordLocation[];
  service: InstallRecordService;
  /** The target's type. */
  tool: string;
  /** `info/exclude` section local-only files are listed in; absent at user level. */
  exclusion?: RepositoryExclusion;
  /** Bundles with an entry for `tool` in either file, sorted, with their recorded paths. */
  entries: Map<string, string[]>;
  /** User level only: per bundle, paths the old user lockfile still lists; kept on uninstall until it is imported. */
  keepPaths?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Bundles whose only entry at the level is `unknown`; a plain uninstall removes it and keeps its files. */
  loneUnknown?: ReadonlySet<string>;
  /** `true` at user level once the old user lockfile was imported: the old store is not read. */
  ignoresOldStore?: boolean;
  /** What the migration run before this action did; absent when there was nothing to migrate. */
  migration?: MigrationReport;
}

/** Outcome of `recordRepositoryUninstall`. */
export interface RecordedRepositoryUninstall {
  /** Absolute path of the record file the entry was removed from (it may now be deleted). */
  lockfile: string;
  /** Root-relative files that were removed. */
  removed: string[];
  /** Root-relative files kept: another entry still lists them, or they were changed or missing since the install. */
  kept: string[];
  /** Names of the MCP servers removed from the tool's MCP file. */
  mcpServersRemoved: string[];
  /** Non-fatal problems: skipped deletions or a record file that could not be removed. */
  warnings: string[];
}

/** What each uninstall prepare supplies; {@link toPreparedUninstall} adds the rest. */
type PreparedUninstallParts = Omit<PreparedRepositoryUninstall, 'loneUnknown' | 'migration'> & { migration?: MigrationReport | undefined };

/**
 * Add the lone `unknown` bundles and the migration report to an uninstall prepare.
 * @param parts - What the prepare supplies.
 */
const toPreparedUninstall = async (parts: PreparedUninstallParts): Promise<PreparedRepositoryUninstall> => {
  const { migration, ...rest } = parts;
  return {
    ...rest,
    loneUnknown: new Set((await parts.service.findLoneUnknown(parts.locations)).keys()),
    ...(migration === undefined ? {} : { migration })
  };
};

/**
 * Load, check and migrate the repository record files before anything is removed.
 * Bundles not in `entries` fall back to the old store.
 * @param ctx - CLI context.
 * @param target - Repository-scope target.
 * @param options - Record files already selected (`uninstall --lockfile`) and the preview flag.
 * @param options.locations - The selected record files.
 * @param options.dryRun - `true` for `--dry-run`, which migrates only in memory and writes nothing.
 * @param diskFs - Filesystem port.
 * @throws {RegistryError} A `RECORD.*` error naming the file; nothing was removed.
 */
export const prepareRepositoryUninstall = async (
  ctx: Context,
  target: Target,
  options: { locations?: readonly RecordLocation[]; dryRun?: boolean } = {},
  diskFs: RecordFs = new NodeRecordFs()
): Promise<PreparedRepositoryUninstall> => {
  // A dry run migrates in memory, so it sees the files older lockfiles list as the install will.
  const fs = options.dryRun === true ? new PreviewRecordFs(diskFs) : diskFs;
  try {
    const { store, service, locations, location, exclusion } = await openRepositoryRecords(ctx, target, fs, options.locations);
    const given = options.locations !== undefined && options.locations.length > 0;
    const migrated = given ? undefined : await migrateLevel({ store, fs, targets: locations, env: ctx.env });
    const migration = options.dryRun === true ? undefined : migrated;
    return await toPreparedUninstall({
      location,
      locations,
      service,
      tool: target.type,
      exclusion,
      entries: await service.entriesForTool(locations, target.type),
      migration
    });
  } catch (error) {
    throw isRecordError(error) ? toCommandRecordError('uninstall', error) : error;
  }
};

// Per bundle, the home-relative paths the old user lockfile lists, resolved as the old uninstall does.
const oldUserLockfilePaths = async (ctx: Context, target: Target, home: string): Promise<Map<string, Set<string>>> => {
  const out = new Map<string, Set<string>>();
  const lock = await readLockfile(resolveUserConfigPaths(ctx.env).userLockfile, ctx.fs);
  if (lock === null || Object.keys(lock.bundles).length === 0) {
    return out;
  }
  const { layout, baseDir } = await resolveUserTargetLayout(ctx, target, home);
  for (const [bundleId, entry] of Object.entries(lock.bundles)) {
    const paths = new Set<string>();
    for (const file of entry.files) {
      let absolute: string | undefined;
      if (file.installedPath === undefined) {
        const route = matchKindRoute(file.path, layout.kindRoutes);
        absolute = route === null ? undefined : path.join(baseDir, route.outPrefix, route.tail);
      } else {
        absolute = path.join(baseDir, file.installedPath);
      }
      if (absolute !== undefined) {
        paths.add(path.relative(home, path.resolve(absolute)).split(path.sep).join('/'));
      }
    }
    out.set(bundleId, paths);
  }
  return out;
};

/**
 * Load and check the shared user record and import the old user lockfile
 * once before anything is removed. Bundles not recorded there fall back to
 * the old user lockfile.
 * @param ctx - CLI context.
 * @param target - User-scope target.
 * @param options - Preview flag.
 * @param options.dryRun - `true` for `--dry-run`, which migrates only in memory and writes nothing.
 * @param diskFs - Filesystem port.
 * @throws {RegistryError} A `RECORD.*` error naming the file; nothing was removed.
 */
export const prepareUserUninstall = async (
  ctx: Context,
  target: Target,
  options: { dryRun?: boolean } = {},
  diskFs: RecordFs = new NodeRecordFs()
): Promise<PreparedRepositoryUninstall> => {
  // A dry run migrates in memory, so it sees the files the old user lockfile lists as the install will.
  const fs = options.dryRun === true ? new PreviewRecordFs(diskFs) : diskFs;
  const { store, service } = createRecordServices(fs);
  try {
    const location = userRecordLocation(store, ctx.env);
    await store.load(location);
    const migrated = await migrateLevel({ store, fs, targets: [location], env: ctx.env });
    const migration = options.dryRun === true ? undefined : migrated;
    const { record } = await store.load(location);
    const entries = await service.entriesForTool([location], target.type);
    // Once the old user lockfile was imported, the user level no longer reads it.
    const imported = record[IMPORTED_USER_LOCKFILE_FIELD] !== undefined;
    const keepPaths = entries.size === 0 || imported ? new Map<string, Set<string>>() : await oldUserLockfilePaths(ctx, target, location.root);
    return await toPreparedUninstall({
      location,
      locations: [location],
      service,
      tool: target.type,
      entries,
      keepPaths,
      ignoresOldStore: imported,
      migration
    });
  } catch (error) {
    throw isRecordError(error) ? toCommandRecordError('uninstall', error) : error;
  }
};

/**
 * Load and check the install record a target installs into, before anything is written.
 * @param ctx - CLI context.
 * @param target - Effective target.
 * @returns The prepared record; `undefined` for a target that keeps the old lockfile.
 * @throws {RegistryError} A `RECORD.*` error naming the file or folder; nothing was written.
 */
export const prepareRecordForTarget = async (ctx: Context, target: Target): Promise<PreparedRepositoryRecord | undefined> => {
  if (!usesInstallRecord(target)) {
    return undefined;
  }
  return target.scope === 'repository' ? prepareRepositoryRecord(ctx, target) : prepareUserRecord(ctx, target);
};

/**
 * Refuse, before any file is written, a source the record holds from another hub.
 * @param prepared - From {@link prepareRecordForTarget}; nothing is checked without it.
 * @param source - Source to record.
 * @param hub - The hub named by `source.hubId`.
 * @throws {RegistryError} `RECORD.HUB_CONFLICT`, or any `RECORD.*` load error.
 */
export const checkRecordSourceHub = async (
  prepared: PreparedRepositoryRecord | undefined,
  source: RecordSourceInput,
  hub: RecordHubInput | undefined
): Promise<void> => {
  if (prepared !== undefined) {
    await prepared.service.checkSourceHub(prepared.location, source, hub);
  }
};

/**
 * Load and check the install record a target uninstalls from, before anything is removed.
 * @param ctx - CLI context.
 * @param target - Effective target.
 * @param options - Selected files and the preview flag.
 * @param options.locations - Repository level only: record files selected by `--lockfile`.
 * @param options.dryRun - `true` for `--dry-run`, which migrates only in memory and writes nothing.
 * @returns The prepared record; `undefined` for a target that keeps the old lockfile.
 * @throws {RegistryError} A `RECORD.*` error naming the file; nothing was removed.
 */
export const prepareUninstallForTarget = async (
  ctx: Context,
  target: Target,
  options: { locations?: readonly RecordLocation[]; dryRun?: boolean } = {}
): Promise<PreparedRepositoryUninstall | undefined> => {
  if (!usesInstallRecord(target)) {
    return undefined;
  }
  return target.scope === 'repository'
    ? prepareRepositoryUninstall(ctx, target, options)
    : prepareUserUninstall(ctx, target, { dryRun: options.dryRun });
};

/**
 * The tool's other keys of the bundle's identity, such as an older versioned key a merge left next to it.
 * @param prepared - The level's record files, loaded and checked.
 * @param bundleId - Recorded key being uninstalled.
 * @throws {RegistryError} A `RECORD.*` error naming the file.
 */
export const otherKeysOfIdentity = async (prepared: PreparedRepositoryUninstall, bundleId: string): Promise<string[]> => {
  const rows = (await prepared.service.listEntries(prepared.locations)).filter((row) => row.tool === prepared.tool);
  const own = rows.find((row) => row.bundleId === bundleId);
  if (own === undefined) {
    return [];
  }
  const identity = recordIdentityOf(bundleId, own.version);
  return [...new Set(rows
    .filter((row) => row.bundleId !== bundleId && recordIdentityOf(row.bundleId, row.version) === identity)
    .map((row) => row.bundleId))];
};

/**
 * Remove one bundle's entry for the target's type, then delete its files except
 * those another entry lists or that changed since the install (each kept with a warning).
 * @param prepared - From {@link prepareRepositoryUninstall}.
 * @param bundleId - Bundle to uninstall.
 * @throws {RegistryError} `RECORD.ENTRY_NOT_FOUND` or another `RECORD.*` error naming the file.
 */
export const recordRepositoryUninstall = async (
  prepared: PreparedRepositoryUninstall,
  bundleId: string
): Promise<RecordedRepositoryUninstall> => {
  let result;
  try {
    result = await prepared.service.uninstallEntry({
      location: prepared.location,
      bundleId,
      tool: prepared.tool,
      // A file any old user lockfile entry lists stays on disk for it, whichever bundle that entry is.
      keep: prepared.keepPaths === undefined ? undefined : new Set([...prepared.keepPaths.values()].flatMap((paths) => [...paths]))
    });
  } catch (error) {
    throw isRecordError(error) ? toCommandRecordError('uninstall', error) : error;
  }
  const { change, deleted } = result;
  const warnings = [
    ...result.warnings,
    ...result.modified.map((file) => `Did not remove ${file}: it was changed after install.`),
    // A file this bundle took with --force from another installed bundle (#767).
    ...result.alsoShippedBy.map((shipped) => `Removed ${shipped.path}, which ${shipped.bundleId} (${shipped.tool}) also ships: `
      + `install ${shipped.bundleId} again to restore it.`)
  ];
  if (change.location.commitMode === 'local-only' && deleted.length > 0 && prepared.exclusion !== undefined) {
    // Drop the removed files' `info/exclude` entries, as the old uninstall did.
    try {
      await prepared.exclusion.remove(deleted.map((relative) => path.join(change.location.root, ...relative.split('/'))));
    } catch (error) {
      warnings.push(`Could not update .git/info/exclude: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return {
    lockfile: change.location.path,
    removed: deleted,
    kept: result.kept,
    mcpServersRemoved: result.mcpServersRemoved.map((server) => server.name),
    warnings
  };
};

/**
 * Remove a bundle's lone `unknown` entry and keep every file it listed.
 * @param prepared - Result of {@link prepareRepositoryUninstall} or {@link prepareUserUninstall}.
 * @param bundleId - Bundle whose only entry is `unknown`.
 * @throws {RegistryError} A `RECORD.*` error naming the file.
 */
export const recordUnknownUninstall = async (
  prepared: PreparedRepositoryUninstall,
  bundleId: string
): Promise<RecordedRepositoryUninstall> => {
  let result;
  try {
    result = await prepared.service.removeUnknownEntry(prepared.location, bundleId);
  } catch (error) {
    throw isRecordError(error) ? toCommandRecordError('uninstall', error) : error;
  }
  return {
    lockfile: result.change.location.path,
    removed: result.deleted,
    kept: result.kept,
    mcpServersRemoved: [],
    warnings: result.warnings
  };
};

/** What a command was given that fixes the record level. */
export interface RecordSelectionInput {
  /** Command name, the prefix of a `RECORD.*` error message. */
  command: string;
  /** `--lockfile <path>` as typed. */
  lockfile?: string;
  scope?: InstallationScope;
  /** `true` for an action that changes the record (update, replay): its level is migrated first. */
  write?: boolean;
}

/** A selected record with the store and service to act on it. */
export interface PreparedRecordSelection {
  selection: RecordSelection;
  store: RecordStore;
  service: InstallRecordService;
  fs: RecordFs;
  /** `info/exclude` section at the repository record's root, for the writers; absent at user level. */
  exclusion?: RepositoryExclusion;
  /** What the migration run for a `write` selection did; absent when nothing was migrated. */
  migration?: MigrationReport;
}

/**
 * Select the record a command acts on and load every selected file before
 * anything is written. With `input.write`, a level with a new record file is
 * migrated first and selected again.
 * @param ctx - CLI context.
 * @param input - Command name, `--lockfile`, `--scope` and `write`.
 * @param target - Resolved target, when the command has one.
 * @param fs - Filesystem port.
 * @throws {RegistryError} A `RECORD.*` error naming the command and the file; nothing was written.
 */
export const prepareRecordSelection = async (
  ctx: Context,
  input: RecordSelectionInput,
  target?: Target,
  fs: RecordFs = new NodeRecordFs()
): Promise<PreparedRecordSelection> => {
  const { store, service } = createRecordServices(fs);
  const userLockfile = resolveUserConfigPaths(ctx.env).userLockfile;
  const user = userRecordLocation(store, ctx.env);
  try {
    const select = (): Promise<RecordSelection> => selectRecord({
      store,
      fs,
      cwd: ctx.cwd(),
      given: {
        ...(input.lockfile === undefined || input.lockfile === '' ? {} : { lockfile: input.lockfile }),
        ...(input.scope === undefined ? {} : { scope: input.scope }),
        ...(target === undefined ? {} : { target: { scope: target.scope, rootPath: target.rootPath } })
      },
      findOldLockfile: (start) => findLockfile(start, ctx.fs, userLockfile),
      userLockfile,
      userRecord: user.path,
      home: user.root
    });
    let selection = await select();
    let migration: MigrationReport | undefined;
    if (input.write === true && selection.locations.length > 0) {
      const targets = selection.level === 'user' ? selection.locations : await store.resolveRepository({ start: selection.root });
      // A `--lockfile` record outside the git root is never migrated.
      if (targets[0].root === selection.root) {
        migration = await migrateLevel({ store, fs, targets, env: ctx.env });
        const migrated = await select();
        // An old file with no bundles leaves no record to infer the level from: keep the level and root selected.
        if (migrated.level === selection.level) {
          selection = migrated;
        } else {
          const { oldLockfile: _migrated, ...kept } = selection;
          selection = kept;
        }
      }
    }
    const exclusion = selection.level === 'repository' && selection.locations.length > 0
      ? await recordExclusion(ctx, fs, selection.root)
      : undefined;
    return {
      selection,
      store,
      service,
      fs,
      ...(exclusion === undefined ? {} : { exclusion }),
      ...(migration === undefined ? {} : { migration })
    };
  } catch (error) {
    throw isRecordError(error) ? toCommandRecordError(input.command, error) : error;
  }
};

/**
 * A record selection with its entries, for `update` and `uninstall <bundle-id>`;
 * with no target, the record decides which tools act.
 */
export interface RecordDecision {
  /** The typed `--lockfile` / `--scope`. */
  input: Omit<RecordSelectionInput, 'write'>;
  /** The target the selection was made for, when there is one. */
  target?: Target;
  /** The selection: `--lockfile`, then `--scope`, then the target or the default rule. */
  prepared: PreparedRecordSelection;
  /** Every (bundle, tool) entry of the selected 3.0.0 record files. */
  rows: StatusRow[];
}

/**
 * Select the record and list its entries; `options.write` migrates the level first.
 * @param ctx - CLI context.
 * @param input - Command name and the typed `--lockfile` / `--scope`.
 * @param options - Selection options.
 * @param options.write - `true` to migrate before selecting.
 * @param options.target - Effective target the level is selected for, when there is one.
 * @throws {RegistryError} A `RECORD.*` error naming the command and the file.
 */
export const prepareRecordDecision = async (
  ctx: Context,
  input: Omit<RecordSelectionInput, 'write'>,
  options: { write?: boolean; target?: Target } = {}
): Promise<RecordDecision> => {
  const { target } = options;
  const prepared = await prepareRecordSelection(ctx, { ...input, write: options.write === true }, target);
  const { selection, service } = prepared;
  try {
    const rows = selection.locations.length === 0 ? [] : await service.listEntries(selection.locations);
    return { input, ...(target === undefined ? {} : { target }), prepared, rows };
  } catch (error) {
    throw isRecordError(error) ? toCommandRecordError(input.command, error) : error;
  }
};

/**
 * The decision a real run acts on: selected again with `write`, so the level is migrated; a dry run keeps `decision`.
 * @param ctx - CLI context.
 * @param decision - The read-only decision.
 * @param options - Preview options.
 * @param options.dryRun - `true` for `--dry-run`.
 * @throws {RegistryError} A `RECORD.*` error naming the command and the file.
 */
export const migrateDecision = async (
  ctx: Context,
  decision: RecordDecision,
  options: { dryRun?: boolean } = {}
): Promise<RecordDecision> =>
  options.dryRun === true ? decision : prepareRecordDecision(ctx, decision.input, { write: true, target: decision.target });

/**
 * The distinct tools a bundle has entries for, in row order.
 * @param rows - Rows of a {@link RecordDecision}.
 * @param bundleId - Bundle id.
 */
export const recordedTools = (rows: readonly StatusRow[], bundleId: string): string[] =>
  [...new Set(rows.filter((row) => row.bundleId === bundleId).map((row) => row.tool))];

/** Outcome of {@link prepareUnknownUninstall}. */
export type PreparedUnknownUninstall =
  /** Still a lone `unknown` entry: remove it with {@link recordUnknownUninstall}. */
  | { uninstall: PreparedRepositoryUninstall }
  /** The migration changed the bundle's entries: decide again on this selection. */
  | { changed: RecordDecision };

/**
 * Prepare `uninstall <bundle-id>` of a lone `unknown` entry with no target; the level is migrated first unless `--dry-run`.
 * @param ctx - CLI context.
 * @param decision - The read-only decision that found the entry.
 * @param bundleId - Bundle to uninstall.
 * @param options - Preview options.
 * @param options.dryRun - `true` for `--dry-run`, which never migrates.
 * @throws {RegistryError} A `RECORD.*` error naming the file; nothing was removed.
 */
export const prepareUnknownUninstall = async (
  ctx: Context,
  decision: RecordDecision,
  bundleId: string,
  options: { dryRun?: boolean } = {}
): Promise<PreparedUnknownUninstall> => {
  const migrated = await migrateDecision(ctx, decision, options);
  const tools = recordedTools(migrated.rows, bundleId);
  if (tools.length !== 1 || tools[0] !== UNKNOWN_TOOL_NAME) {
    return { changed: migrated };
  }
  const { selection, service, migration } = migrated.prepared;
  try {
    const location = await service.holdingLocation(selection.locations, bundleId, UNKNOWN_TOOL_NAME);
    return {
      uninstall: await toPreparedUninstall({
        location: location ?? selection.locations[0],
        locations: selection.locations,
        service,
        tool: UNKNOWN_TOOL_NAME,
        entries: new Map(),
        migration
      })
    };
  } catch (error) {
    throw isRecordError(error) ? toCommandRecordError('uninstall', error) : error;
  }
};

/**
 * Configured sources by id for the source trust gate, in `orderConfiguredSources`
 * order. A hub that cannot be read contributes no source.
 * @param ctx - CLI context.
 */
export const configuredSources = async (ctx: Context): Promise<Map<string, RegistrySource>> =>
  (await configuredRecordSources(ctx)).configured;

/** Configured sources and hubs for a record replay or update. */
export interface ConfiguredRecordSources {
  /** Configured sources by id, in `orderConfiguredSources` order. */
  configured: Map<string, RegistrySource>;
  /** Every configured source, of any hub. */
  candidates: RegistrySource[];
  /** Shareable configured hubs by id. */
  hubs: Map<string, RecordHubInput>;
}

/**
 * Configured sources by id, every configured source and the shareable hubs.
 * A hub that cannot be read contributes no source.
 * @param ctx - CLI context.
 */
export const configuredRecordSources = async (ctx: Context): Promise<ConfiguredRecordSources> => {
  const manager = createHubManager({ ctx });
  // No readable active hub pointer: no source counts as the active hub's.
  const activeHubId = await manager.getActiveHubId().catch(() => null);
  const candidates = await manager.listSourcesAcrossAllHubs();
  const ordered = orderConfiguredSources(candidates, activeHubId);
  return {
    configured: new Map(ordered.map((source) => [source.id, source])),
    candidates,
    hubs: recordHubsOf(await manager.listHubs())
  };
};

/**
 * The shareable hub a configured source came from, from the CLI hub store.
 * @param ctx - CLI context.
 * @param source - Configured source.
 */
export const recordHubOf = async (ctx: Context, source: RegistrySource | undefined): Promise<RecordHubInput | undefined> => {
  const hubId = source?.hubId;
  if (hubId === undefined) {
    return undefined;
  }
  const hub = await createHubManager({ ctx }).getHub(hubId);
  return hub === null ? undefined : toRecordHub(hubId, hub.config.metadata.name, hub.reference);
};

/** Token provider that never returns a token. */
const NO_TOKENS: TokenProvider = new StaticTokenProvider('');

/**
 * The token provider for a planned entry: none for a source taken from the record.
 * @param tokens - The command's token provider.
 * @param fromRecordOnly - `true` when no configured source has the entry's id.
 */
export const tokensForRecordSource = (tokens: TokenProvider, fromRecordOnly: boolean): TokenProvider =>
  fromRecordOnly ? NO_TOKENS : tokens;

/** A planned (bundle, tool) entry, as {@link recordPlannedInstall} re-records it. */
export interface PlannedRecordInstall {
  bundleId: string;
  tool: string;
  /** The file that holds the entry. */
  location: RecordLocation;
  sourceId: string;
  /** Source decided by the trust gate, in the legacy lockfile shape. */
  source: LockfileSourceEntry;
  sourceType: string;
  /** The source's recorded hub id. */
  hubId?: string;
  /** The hub named by `hubId`, from the configured hubs. */
  hub?: RecordHubInput;
}

/**
 * Refuse a planned entry whose MCP servers cannot be written, before its writer runs.
 * @param service - Record service.
 * @param item - The planned entry.
 * @param target - Effective target that will write it.
 * @param ctx - CLI context.
 * @param version - Version to write.
 * @param mcp - The bundle's servers.
 * @throws {RegistryError} `RECORD.MCP_CONFLICT`, `RECORD.MCP_CONFIG_UNREADABLE` or `RECORD.PATH_OUTSIDE_ROOT`.
 */
export const checkPlannedInstallMcp = async (
  service: InstallRecordService,
  item: Pick<PlannedRecordInstall, 'bundleId' | 'tool' | 'location'>,
  target: Target,
  ctx: Context,
  version: string,
  mcp: BundleMcpServers
): Promise<void> => {
  const workspaceRoot = item.location.level === 'user' ? item.location.root : (target.rootPath ?? ctx.cwd());
  await checkBundleMcpServers(service, item.location, { tool: item.tool, workspaceRoot, bundleId: item.bundleId, version, mcp }, await loadLayoutLayers(ctx));
};

/**
 * Re-record a planned entry after its writer ran; {@link finishRecordRun} deletes superseded files.
 * @param service - Record service.
 * @param item - The planned entry.
 * @param target - Effective target that wrote it.
 * @param ctx - CLI context.
 * @param version - Version written.
 * @param written - The writer's `written` list.
 * @param syncSiblings - Which sibling entries to sync.
 * @param bundle - The installed bundle's manifest id and files.
 * @param mcp
 * @param rollback - Restore payload files when writing MCP configuration or the record fails.
 * @param overwritten - Conflicting files the writer replaced (`--force`); paths another bundle recorded move to this entry.
 * @param skipped - Bundle items the write left out; absent keeps the recorded ones.
 * @throws {RegistryError} A `RECORD.*` error naming the file.
 */
export const recordPlannedInstall = async (
  service: InstallRecordService,
  item: PlannedRecordInstall,
  target: Target,
  ctx: Context,
  version: string,
  written: readonly string[],
  syncSiblings: RecordInstallInput['syncSiblings'],
  bundle?: InstalledBundleContent,
  mcp?: BundleMcpServers,
  rollback?: () => Promise<void>,
  overwritten?: readonly InstallDestinationConflict[],
  skipped?: readonly RecordedSkip[]
): Promise<RecordInstallResult & { mcpWarnings: string[] }> => {
  // User level: home is the workspace root, as the user-scope install records it.
  const workspaceRoot = item.location.level === 'user' ? item.location.root : (target.rootPath ?? ctx.cwd());
  try {
    const mcpWrite = mcp === undefined
      ? undefined
      : await writeBundleMcpServers(service, item.location, { tool: item.tool, workspaceRoot, bundleId: item.bundleId, version, mcp }, await loadLayoutLayers(ctx));
    const change = await service.recordInstall({
      location: item.location,
      bundleId: item.bundleId,
      version,
      tool: item.tool,
      source: { sourceId: item.sourceId, ...item.source, ...(item.hubId === undefined ? {} : { hubId: item.hubId }) },
      ...(item.hub === undefined ? {} : { hub: item.hub }),
      sourceType: item.sourceType,
      writtenPaths: written,
      workspaceRoot,
      syncSiblings,
      ...(bundle === undefined ? {} : { name: bundle.name, bundleFiles: bundle.files }),
      ...(mcpWrite === undefined ? {} : { mcpServers: mcpWrite.mcpServers }),
      takeOverPaths: takenOverPaths(overwritten),
      ...(skipped === undefined ? {} : { skipped })
    });
    return { ...change, mcpWarnings: [...overwriteWarnings(overwritten), ...(mcpWrite?.warnings ?? [])] };
  } catch (error) {
    if (isRecordError(error) && error.context?.payloadRollbackUnsafe === true) {
      throw error;
    }
    try {
      await rollback?.();
    } catch (rollbackError) {
      const errorMessage = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);
      throw new Error(
        `${errorMessage(error)}; rolling back bundle files also failed: ${errorMessage(rollbackError)}; files may remain: ${written.join(', ')}`,
        { cause: error }
      );
    }
    throw error;
  }
};

/**
 * End a replay or update run: remove superseded files after every save, keeping still-listed ones.
 * @param service - Record service.
 * @param changes - Every record change of the run.
 * @returns The warnings of the saves and of the removal.
 */
export const finishRecordRun = async (
  service: InstallRecordService,
  changes: readonly (RecordInstallResult & { mcpWarnings?: string[] })[]
): Promise<string[]> => {
  const removal = await service.deleteSupersededAfterAll(changes);
  return [...changes.flatMap((change) => [...(change.mcpWarnings ?? []), ...change.warnings]), ...removal.warnings];
};

/** The selected level's old `prompt-registry.*` file and the bundles only it has. */
export interface OldFileOnlyBundles {
  lockPath: string;
  lock: Lockfile;
  /** Ids of the old file's bundles the record does not have at any version, in file order. */
  bundleIds: string[];
}

/**
 * The bundles only the old file has; the old code handles them, and the record wins for the others.
 * @param ctx - CLI context.
 * @param prepared - The command's record selection.
 * @returns `undefined` when there is no readable old file.
 */
export const oldFileOnlyBundles = async (ctx: Context, prepared: PreparedRecordSelection): Promise<OldFileOnlyBundles | undefined> => {
  const lockPath = prepared.selection.oldLockfile;
  const lock = lockPath === undefined ? null : await readLockfile(lockPath, ctx.fs);
  if (lockPath === undefined || lock === null) {
    return undefined;
  }
  const rows = await prepared.service.listEntries(prepared.selection.locations);
  const recordedIds = new Set(rows.map((row) => row.bundleId));
  const recordedIdentities = new Set(rows.map((row) => recordIdentityOf(row.bundleId, row.version)));
  const onlyOld = (bundleId: string): boolean =>
    !recordedIds.has(bundleId) && !recordedIdentities.has(recordIdentityOf(bundleId, lock.bundles[bundleId].version));
  return { lockPath, lock, bundleIds: Object.keys(lock.bundles).filter((bundleId) => onlyOld(bundleId)) };
};

/** How {@link prepareOldFileOnly} finds the target that writes the old-file-only bundles. */
export interface OldFileTargetInput {
  /** Command name, for the target errors. */
  command: string;
  /** Effective target to write with, used as is. */
  target?: Target;
  /** `--scope` / `--commit-mode` applied to an inferred target. */
  overrides?: TargetOverrides;
}

/** Old-file-only bundles with the target that writes them, or why no target could be found. */
export type OldFileOnlyPlan = OldFileOnlyBundles & ({ target: Target } | { reason: string });

/**
 * The old-file-only bundles and their target: the given one, else the only
 * configured one, with the overrides applied; else the missing-target reason.
 * @param ctx - CLI context.
 * @param prepared - The command's record selection.
 * @param resolve - Command name, the given target and the overrides.
 * @returns `undefined` when no bundle is only in the old file.
 */
export const prepareOldFileOnly = async (
  ctx: Context,
  prepared: PreparedRecordSelection,
  resolve: OldFileTargetInput
): Promise<OldFileOnlyPlan | undefined> => {
  const old = await oldFileOnlyBundles(ctx, prepared);
  if (old === undefined || old.bundleIds.length === 0) {
    return undefined;
  }
  if (resolve.target !== undefined) {
    return { ...old, target: resolve.target };
  }
  try {
    return { ...old, target: await resolveCommandTarget(ctx, resolve.command, undefined, resolve.overrides) };
  } catch (error) {
    return { ...old, reason: error instanceof Error ? error.message : String(error) };
  }
};

/** The `level` and `records` fields every record command reports. */
export interface RecordOutputFields {
  level: RecordLevel;
  /** Absolute paths of the record files the command read or wrote. */
  records: string[];
}

/**
 * The `level` and `records` JSON fields: the record files that exist, or the old file.
 * @param selection - The command's record selection.
 * @param fs - Filesystem port.
 * @param oldFileRead - The old file, when the command also read it.
 */
export const recordOutputFields = async (selection: RecordSelection, fs: RecordFs, oldFileRead?: string): Promise<RecordOutputFields> => {
  if (selection.locations.length === 0) {
    return { level: selection.level, records: selection.oldLockfile === undefined ? [] : [selection.oldLockfile] };
  }
  const existing: string[] = [];
  for (const location of selection.locations) {
    if (await fs.exists(location.path)) {
      existing.push(location.path);
    }
  }
  if (oldFileRead !== undefined) {
    existing.push(oldFileRead);
  }
  return { level: selection.level, records: existing.length > 0 ? existing : [selection.locations[0].path] };
};

/**
 * The `Record: <level> <path>` text line; several files are comma-separated.
 * @param fields - Output fields.
 */
export const renderRecordLine = (fields: RecordOutputFields): string =>
  `Record: ${fields.level} ${fields.records.join(', ')}\n`;
