/**
 * `profile` commands.
 *
 * Subcommands:
 *   profile list [--hub <id>]
 *   profile show <profileId>
 *   profile activate <profileId> [--hub <id>] [--target <name>...]
 *   profile deactivate
 *   profile current
 *   profile create <profileId> --name <name>
 *   profile edit <profileId>
 *   profile publish <profileId> --hub <id>
 *
 * The activation lifecycle (verify the profile, enforce one active
 * profile, save activation state, set the hub `active` flag) is app's
 * `activateProfile`/`deactivateProfile` (`registry/profile-lifecycle.ts`),
 * shared with the VS Code extension. The CLI supplies the
 * `ProfileLifecycleSync` that writes the bundles.
 *
 * Activation writes bundle files to every configured target (optionally
 * filtered via `--target`) with the same primitives as `install`. Repository
 * and user targets record bundles in the install record, as `install` and
 * `uninstall` do; workspace targets keep the older user lockfile. Activation
 * state is tracked only via `ProfileActivationStore`.
 */
import * as path from 'node:path';
import {
  activateProfile,
  batchInstallProfile,
  type BatchInstallProfileResult,
  checksumFiles,
  cleanupOrphanedSource,
  deactivateProfile,
  type DeclinedDestination,
  emptyLockfile,
  githubRepoSlugForSource,
  type HubConfigStore,
  type HubManager,
  type InstallRecordService,
  type Lockfile,
  type LockfileBundleEntry,
  type LockfileSourceEntry,
  mergeRollbackSnapshots,
  type MigrationReport,
  nothingPlacedWarning,
  type ProfileLifecycleDeps,
  readLockfile,
  type RecordHubInput,
  recordIdentityOf,
  type RecordSourceInput,
  type ReleasedRecordFile,
  removeBundleEntry,
  removeSupersededFiles,
  resolveUserConfigPaths,
  type SkippedBundleContent,
  type TargetWriter,
  toLockfileSourceEntry,
  toRecordSource,
  upsertBundleEntry,
  upsertSource,
  writeBundleForInstall,
  writeLockfile,
} from '@ai-primitives-hub/app';
import {
  type HttpClient,
  type HubProfile,
  type HubProfileBundle,
  type InstallDestinationConflict,
  isRecordError,
  type ProfileActivationState,
  type ProfileBundleSyncResult,
  type ProfileLifecycleSync,
  type RecordLevel,
  type RegistrySource,
  type Target,
  type TargetWriteSnapshot,
  type TokenProvider,
  validateManifest,
} from '@ai-primitives-hub/core';
import {
  HubStore,
  isGitHubAppAuthEnabled,
  ProfileActivationStore,
  rollbackAfterFailure,
} from '@ai-primitives-hub/infra';
import * as yaml from 'js-yaml';
import {
  bundleMcpOf,
  type BundleMcpServers,
  checkRepositoryInstallMcp,
  Command,
  conflictingFilesOf,
  type Context,
  createHttpClientAndTokens,
  createHubManager,
  declinedDestinations,
  declinedWarnings,
  DESTINATION_CONFLICT_HINT,
  destinationConflictsOf,
  failWith,
  formatOutput,
  installDestinationWritePolicy,
  type InstalledBundleContent,
  loadTargets,
  lockfilePathForTarget,
  Option,
  type OutputFormat,
  overwriteWarnings,
  type PreparedRepositoryRecord,
  prepareRecordForTarget,
  prepareRecordSelection,
  prepareUninstallForTarget,
  recordedSkips,
  recordedSkipsOf,
  recordHubOf,
  recordRepositoryInstall,
  recordRepositoryUninstall,
  RegistryError,
  rememberChoices,
  type RememberedChoices,
  renderMigration,
  renderRecordLine,
  requireActiveHubOrFail,
  resolveEffectiveTarget,
  stillDeclined,
  takingOverOwnedFiles,
  toCommandRecordError,
  unrecordedDestinationWritePolicy,
  usesInstallRecord,
} from '../framework';
import {
  createSourceAwareInstallDependencyCache,
  createWriterFactory,
  fetchFilesForSource,
  type SourceAwareInstallDependencyCache,
} from './install';
import {
  createWriterFactory as createUninstallWriterFactory,
  runUserScopeUninstall,
} from './uninstall';

/** A record file a profile command read or wrote for one target. */
export interface ProfileRecordFile {
  target: string;
  level: RecordLevel;
  /** Absolute path of the record file. */
  path: string;
}

/**
 * Re-wrap a record error under a profile command's name; the original error is used, since activation rolls back its files.
 * @param command - message prefix
 * @param error - any error
 */
const toProfileRecordError = (command: string, error: unknown): unknown => {
  if (!isRecordError(error)) {
    return error;
  }
  const original = isRecordError(error.cause)
    && (error.context?.payloadRollbackUnsafe !== true || error.cause.context?.payloadRollbackUnsafe === true)
    ? error.cause
    : error;
  return toCommandRecordError(command, original);
};

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The `Record: <level> <path>` lines, one per level, each file once.
 * @param records - record files per target
 */
const renderProfileRecordLines = (records: readonly ProfileRecordFile[]): string => {
  const byLevel = new Map<RecordLevel, string[]>();
  for (const record of records) {
    const paths = byLevel.get(record.level) ?? [];
    if (!paths.includes(record.path)) {
      paths.push(record.path);
    }
    byLevel.set(record.level, paths);
  }
  return [...byLevel].map(([level, paths]) => renderRecordLine({ level, records: paths })).join('');
};

/**
 * Bundle of HubManager + activation store + HTTP/token deps, as
 * returned by {@link buildHubMgr} and consumed by
 * {@link runProfileActivation}.
 */
export interface BuiltHubMgr {
  mgr: HubManager;
  activations: ProfileActivationStore;
  /** Hub config store (same directory as `mgr`'s), for app's profile lifecycle. */
  hubs: HubConfigStore;
  http: HttpClient;
  tokens: TokenProvider;
}

/**
 * Build HubManager and related instances.
 * @param ctx CLI context.
 * @param http HTTP client (optional test seam).
 * @param tokens Token provider (optional test seam).
 * @returns HubManager, activations store, HTTP client, and token provider.
 */
export const buildHubMgr = (ctx: Context, http?: HttpClient, tokens?: TokenProvider): BuiltHubMgr => {
  const [httpClient, tokenProvider] = createHttpClientAndTokens(http, ctx, tokens);
  const mgr = createHubManager({ ctx, http: httpClient, tokens: tokenProvider });
  // Activation state lives under `<hubsDir>/profile-activations/` — the same
  // base directory `HubStore` itself uses so `hub remove` can clean up any
  // activation files left behind for a removed hub (see infra's
  // `ProfileActivationStore` module doc).
  const hubsDir = resolveUserConfigPaths(ctx.env).hubs;
  return {
    mgr,
    activations: new ProfileActivationStore(hubsDir, ctx.fs),
    // `HubStore` keeps no cache, so this instance and the one inside `mgr`
    // always see the same files.
    hubs: new HubStore(hubsDir, ctx.fs),
    http: httpClient,
    tokens: tokenProvider
  };
};

/**
 * Resolve hub ID from options or active hub.
 * @param mgr Hub manager.
 * @param hubId Optional hub ID from options.
 * @returns Hub ID.
 */
const resolveHubId = async (mgr: HubManager, hubId?: string): Promise<string> => {
  if (hubId && typeof hubId === 'string') {
    return hubId;
  }
  const active = await mgr.getActiveHub();
  if (!active) {
    throw new RegistryError({
      code: 'HUB.NOT_FOUND',
      message: 'no active hub',
      hint: 'Run `ai-primitives-hub hub add` to import a hub, then `hub use <id>` to activate it.'
    });
  }
  return active.id;
};

/**
 * Context passed to profile command execute methods.
 */
interface ProfileCommandContext {
  ctx: Context;
  http?: HttpClient;
  tokens?: TokenProvider;
}

/**
 * Base class for profile commands with shared context.
 */
abstract class BaseProfileCommand extends Command {
  /**
   * Get the CLI context. This needs to be set by the CLI entry point.
   */
  public commandContext!: ProfileCommandContext;

  public output = Option.String('-o,--output');
  public hubId = Option.String('--hub');
}

/**
 * profile list - list profiles in a hub
 */
export class ProfileListCommand extends BaseProfileCommand {
  public static readonly paths = [['profile', 'list']];
  public static readonly usage = Command.Usage({
    description: 'List profiles in a hub.',
    category: 'Hub & Discovery',
    details: `
      Usage: ai-primitives-hub profile list [options]

      Options:
        --hub <hub-id>           Hub ID to list profiles from
        -o, --output <format>     Output format (text, json, yaml, ndjson)

      Examples:
        ai-primitives-hub profile list
        ai-primitives-hub profile list --hub my-hub
    `
  });

  public async execute() {
    const { ctx, http, tokens } = this.commandContext;
    const fmt = (this.output ?? 'text') as OutputFormat;
    const built = buildHubMgr(ctx, http, tokens);
    const mgr = built.mgr;

    let hubId: string;
    try {
      hubId = await resolveHubId(mgr, this.hubId);
    } catch (err) {
      if (err instanceof RegistryError) {
        return failWith(ctx, fmt, 'profile', err);
      }
      throw err;
    }

    const hubs = await mgr.listHubs();
    if (!hubs.some((h) => h.id === hubId)) {
      return failWith(ctx, fmt, 'profile', new RegistryError({
        code: 'HUB.NOT_FOUND',
        message: `profile list: hub "${hubId}" not found`,
        hint: 'Run `ai-primitives-hub hub list` to see available hubs.'
      }));
    }
    const all = await mgr.listSourcesAcrossAllHubs();
    const sourceCount = all.filter((s) => s.hubId === hubId).length;
    const active = await mgr.getActiveHub();
    const profiles = active?.id === hubId
      ? active.config.profiles.map((p) => ({
        id: p.id, name: p.name, bundles: p.bundles.length
      }))
      : [];
    formatOutput({
      ctx, command: 'profile.list', output: fmt, status: 'ok',
      data: { hubId, profiles, sourceCount },
      textRenderer: (d) => d.profiles.length === 0
        ? `No profiles in hub "${d.hubId}". Run \`ai-primitives-hub profile create <id> --name <name>\` to add one.\n`
        : d.profiles.map((p) => `${p.id}  ${p.name} (${String(p.bundles)} bundle${p.bundles === 1 ? '' : 's'})\n`).join('')
    });
    return 0;
  }
}

/**
 * profile show - show profile details
 */
export class ProfileShowCommand extends BaseProfileCommand {
  public static readonly paths = [['profile', 'show']];
  public static readonly usage = Command.Usage({
    description: 'Show details of a profile.',
    category: 'Hub & Discovery',
    details: `
      Usage: ai-primitives-hub profile show <profile-id> [options]

      Options:
        --hub <hub-id>           Hub ID containing the profile
        -o, --output <format>     Output format (text, json, yaml, ndjson)

      Examples:
        ai-primitives-hub profile show my-profile
        ai-primitives-hub profile show my-profile --hub my-hub
    `
  });

  public profileId = Option.String({ required: false });

  public async execute() {
    const { ctx, http, tokens } = this.commandContext;
    const fmt = (this.output ?? 'text') as OutputFormat;
    const built = buildHubMgr(ctx, http, tokens);
    const mgr = built.mgr;

    if (!this.profileId) {
      return failWith(ctx, fmt, 'profile', new RegistryError({
        code: 'USAGE.MISSING_FLAG',
        message: 'profile show: <profileId> required'
      }));
    }

    let hubId: string;
    try {
      hubId = await resolveHubId(mgr, this.hubId);
    } catch (err) {
      if (err instanceof RegistryError) {
        return failWith(ctx, fmt, 'profile', err);
      }
      throw err;
    }

    const active = await requireActiveHubOrFail(mgr, hubId, 'profile.show', ctx, fmt);
    if (typeof active === 'number') {
      return active;
    }
    const profile = active.config.profiles.find((p) => p.id === this.profileId);
    if (profile === undefined) {
      return failWith(ctx, fmt, 'profile', new RegistryError({
        code: 'BUNDLE.NOT_FOUND',
        message: `profile show: "${this.profileId}" not in hub "${hubId}"`,
        hint: 'Run `ai-primitives-hub profile list` to see available profiles.'
      }));
    }
    formatOutput({
      ctx, command: 'profile.show', output: fmt, status: 'ok',
      data: { hubId, profile },
      textRenderer: (d) => `${d.profile.name} (${d.profile.id})\n`
        + `  Bundles: ${String(d.profile.bundles.length)}\n`
        + d.profile.bundles.map((b) => `    - ${b.id}@${b.version} (source: ${b.source})\n`).join('')
    });
    return 0;
  }
}

/**
 * profile current - show currently active profile
 */
export class ProfileCurrentCommand extends BaseProfileCommand {
  public static readonly paths = [['profile', 'current']];
  public static readonly usage = Command.Usage({
    description: 'Show the currently active profile.',
    category: 'Hub & Discovery',
    details: `
      Usage: ai-primitives-hub profile current

      Examples:
        $ ai-primitives-hub profile current
    `
  });

  public async execute() {
    const { ctx, http, tokens } = this.commandContext;
    const fmt = (this.output ?? 'text') as OutputFormat;
    const built = buildHubMgr(ctx, http, tokens);

    const allActive = await built.activations.listAll();
    const active = allActive[0];
    if (!active) {
      formatOutput({
        ctx, command: 'profile.current', output: fmt, status: 'ok',
        data: { active: null },
        textRenderer: () => 'No active profile.\n'
      });
      return 0;
    }
    formatOutput({
      ctx, command: 'profile.current', output: fmt, status: 'ok',
      data: { active: { hubId: active.hubId, profileId: active.profileId } },
      textRenderer: (d) => `Active profile: ${d.active.profileId} (hub: ${d.active.hubId})\n`
    });
    return 0;
  }
}

/** How profile commands write each bundle, from their flags. */
export interface ProfileWriteOptions {
  /** Replace conflicting files, even ones another bundle owns (`--force`). */
  force?: boolean;
  /** Install the items a target supports and list the rest (`--skip-unsupported`). */
  skipUnsupported?: boolean;
}

/** An item a profile command left out of one bundle on one target (`--skip-unsupported`). */
export interface ProfileSkippedContent extends SkippedBundleContent {
  bundleId: string;
  target: string;
}

/**
 * The skipped items of one bundle on one target, for the output.
 * @param bundleId - Bundle the items belong to.
 * @param target - Target name.
 * @param skipped - Items the write left out.
 */
const profileSkipped = (bundleId: string, target: string, skipped: readonly SkippedBundleContent[] | undefined): ProfileSkippedContent[] =>
  (skipped ?? []).map((item) => ({ bundleId, target, ...item }));

/**
 * One warning per skipped item.
 * @param skipped - Skipped items.
 */
const skippedWarnings = (skipped: readonly ProfileSkippedContent[]): string[] =>
  skipped.map((item) => `skipped ${item.path} from ${item.bundleId} (${item.target}): ${item.reason}`);

/**
 * The `Skipped:` block of the text output; empty when nothing was skipped.
 * @param skipped - Skipped items.
 */
export const renderProfileSkipped = (skipped: readonly ProfileSkippedContent[] | undefined): string =>
  skipped === undefined || skipped.length === 0
    ? ''
    : `  Skipped:\n${skipped.map((item) => `    - ${item.bundleId} (${item.target}): ${item.path}: ${item.reason}\n`).join('')}`;

/**
 * Result of activating a single profile bundle against a single target.
 */
type ActivateBundleOutcome =
  | {
    ok: true;
    written: string[];
    rollbackSnapshots: TargetWriteSnapshot[];
    entry: LockfileBundleEntry;
    sourceEntry: LockfileSourceEntry;
    source: RecordSourceInput;
    hub?: RecordHubInput;
    bundle: InstalledBundleContent;
    mcp: BundleMcpServers;
    /** Conflicting files the write replaced (`--force`). */
    overwritten?: InstallDestinationConflict[];
    /** Destinations left in place because the user declined them. */
    declined: string[];
    /** Those destinations as the record keeps them. */
    declinedFiles: DeclinedDestination[];
    /** Items the target cannot hold, left out (`--skip-unsupported`). */
    skipped: SkippedBundleContent[];
  }
  | { ok: false; reason: string; code?: string; conflicts?: InstallDestinationConflict[] };

/**
 * One bundle that failed to install on one target.
 * `conflicts` lists the existing destinations that refused the write, when that was the cause.
 */
interface ProfileBundleFailure {
  bundleId: string;
  target: string;
  reason: string;
  /** Error code of the failure, when it has one (for example `BUNDLE.UNSUPPORTED_CONTENT`). */
  code?: string;
  conflicts?: InstallDestinationConflict[];
}

/**
 * Fetch, validate, and write one profile bundle into one target,
 * mirroring `install.ts`'s `performRemoteInstall` but sourced from an
 * already-resolved `RegistrySource` (from `HubManager.listSources`)
 * rather than a freshly-parsed bundle spec. Never throws.
 * @param bundleRef Bundle reference from the profile.
 * @param sources Sources configured on the profile's hub, keyed by source id.
 * @param target Target to write into.
 * @param writer Writer for this target (from `createWriterFactory`).
 * @param http HTTP client.
 * @param tokens Token provider.
 * @param ctx CLI context.
 * @param sourceAwareDependencyCache
 * @param record - The target's prepared install record; its MCP servers are checked before any file is written.
 * @param options - How to write the bundle.
 * @param remembered - Files the target's entries declined, and items they skipped, before a profile's bundles were removed.
 * @returns The written files and lockfile entries on success, or a failure reason.
 */
async function activateBundleForTarget(
  bundleRef: HubProfileBundle,
  sources: Record<string, RegistrySource>,
  target: Target,
  writer: TargetWriter,
  http: HttpClient,
  tokens: TokenProvider,
  ctx: Context,
  sourceAwareDependencyCache?: SourceAwareInstallDependencyCache,
  record?: PreparedRepositoryRecord,
  options: ProfileWriteOptions = {},
  remembered?: RememberedChoices
): Promise<ActivateBundleOutcome> {
  const force = options.force === true;
  const src = sources[bundleRef.source];
  if (!src) {
    return { ok: false, reason: `source "${bundleRef.source}" not found in hub` };
  }
  // Same record source as `install`, so the source trust gate sees one source.
  const hub = await recordHubOf(ctx, src).catch(() => undefined);
  const source = toRecordSource(src, src.id, hub);
  // The fetch entry keeps every recorded field, Artifactory's index file and auth included.
  const sourceEntry: LockfileSourceEntry = toLockfileSourceEntry(source);
  // `fetchFilesForSource` only reads `.version`/`.sourceId` off this
  // parameter — the rest are dummy values to satisfy `LockfileBundleEntry`'s
  // shape without fabricating a fake install history.
  const probeEntry: LockfileBundleEntry = {
    version: bundleRef.version,
    sourceId: src.id,
    sourceType: src.type,
    installedAt: '',
    files: []
  };
  try {
    const files = await fetchFilesForSource(
      sourceEntry,
      bundleRef.id,
      probeEntry,
      http,
      tokens,
      ctx,
      false,
      sourceAwareDependencyCache
    );
    if (files === null) {
      return { ok: false, reason: 'failed to fetch bundle files' };
    }
    const manifest = validateManifest(files, {
      // Artifactory identity is already bound to the resolved index entry during fetch.
      expectedId: src.type === 'artifactory' ? undefined : bundleRef.id,
      expectedVersion: bundleRef.version === 'latest' ? undefined : bundleRef.version,
      // Hub profiles name GitHub bundles `{owner}-{repo}-{manifestId}`.
      sourceRepoSlug: githubRepoSlugForSource(src)
    });
    const mcp = bundleMcpOf(manifest, ctx.env, src.type === 'github' ? src.url : undefined);
    // An MCP server another writer put in the tool's file refuses the bundle before any file is written.
    await checkRepositoryInstallMcp(record, { bundleId: bundleRef.id, version: manifest.version, tool: target.type, mcp });
    const conflictPolicy = record === undefined
      ? unrecordedDestinationWritePolicy(bundleRef.id, manifest.version, force)
      : takingOverOwnedFiles(await installDestinationWritePolicy(
        record.service, record.locations, bundleRef.id, manifest.version, force
      ));
    // Files the user kept in place are left alone, unless --force replaces them.
    const declinedFiles = force
      ? []
      : [
        ...await declinedDestinations(record, bundleRef.id, manifest.version, target.type),
        ...await stillDeclined(ctx, remembered?.declined(bundleRef.id, manifest.version, target.type) ?? [])
      ].filter((file, index, all) => all.findIndex((other) => other.path === file.path) === index);
    // Items the user skipped before are left out again, without the flag (#772).
    const skippedBefore = [...new Set([
      ...await recordedSkips(record, bundleRef.id, manifest.version, target.type),
      ...(remembered?.skipped(bundleRef.id, manifest.version, target.type) ?? [])
    ])];
    const { installableFiles: targetFiles, result, declined, skipped } = await writeBundleForInstall(
      writer,
      target,
      files,
      manifest,
      {
        skipUnsupported: options.skipUnsupported === true, conflictPolicy, declinedPaths: declinedFiles.map((file) => file.path), recordedSkips: skippedBefore
      }
    );
    const entry: LockfileBundleEntry = {
      version: manifest.version,
      sourceId: src.id,
      sourceType: src.type,
      installedAt: new Date().toISOString(),
      files: checksumFiles(targetFiles, result.writtenBundlePaths ?? targetFiles.keys(), result.installedPaths)
    };
    if (target.scope === 'repository') {
      entry.commitMode = target.commitMode ?? 'commit';
    }
    return {
      ok: true,
      written: result.written,
      rollbackSnapshots: result.rollbackSnapshots ?? [],
      entry,
      sourceEntry,
      source,
      ...(hub === undefined ? {} : { hub }),
      bundle: { name: manifest.id, files },
      mcp,
      ...(result.overwritten === undefined ? {} : { overwritten: result.overwritten }),
      declined,
      declinedFiles: declinedFiles.filter((file) => declined.includes(file.path)),
      skipped
    };
  } catch (err) {
    const conflicts = destinationConflictsOf(err);
    const code = (err as { code?: unknown } | undefined)?.code;
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
      ...(typeof code === 'string' && /^[A-Z]+\.[A-Z0-9_]+$/.test(code) ? { code } : {}),
      ...(conflicts === undefined ? {} : { conflicts })
    };
  }
}

/** A profile bundle deactivate kept because its record entry is `unknown`. */
export interface ProfileUnknownBundle {
  bundleId: string;
  target: string;
  /** Record file holding the entry. */
  lockfile: string;
}

/** What {@link deactivateProfileBundles} did. */
export interface ProfileDeactivationReport {
  /** Record files an entry was removed from. */
  records: ProfileRecordFile[];
  migrations: MigrationReport[];
  /** Bundles whose only entry is `unknown`: entry and files kept. */
  unknown: ProfileUnknownBundle[];
  warnings: string[];
}

/** A bundle a profile synced, with the version it was synced at when known. */
interface ProfileSyncedBundle {
  id: string;
  version?: string;
}

/**
 * Remove a profile's bundles from one repository or user target through the record uninstall path.
 * A bundle is matched by its id or, at any version of a versioned id, by its identity.
 * A bundle whose only entry is `unknown` is kept and reported, since its tool is not known.
 * @param ctx - CLI context
 * @param bundles - bundles the profile synced
 * @param target - effective repository or user target
 * @param report - report to fill in
 */
async function deactivateRecordTarget(
  ctx: Context,
  bundles: readonly ProfileSyncedBundle[],
  target: Target,
  report: ProfileDeactivationReport
): Promise<void> {
  const prepared = await prepareUninstallForTarget(ctx, target);
  if (prepared === undefined) {
    return;
  }
  if (prepared.migration !== undefined) {
    report.migrations.push(prepared.migration);
  }
  const rows = (await prepared.service.listEntries(prepared.locations)).filter((row) => row.tool === prepared.tool);
  const removed = new Set<string>();
  const files = new Set<string>();
  for (const bundle of bundles) {
    const identity = bundle.version === undefined ? bundle.id : recordIdentityOf(bundle.id, bundle.version);
    const keys = [...new Set(rows
      .filter((row) => row.bundleId === bundle.id || recordIdentityOf(row.bundleId, row.version) === identity)
      .map((row) => row.bundleId))];
    for (const key of keys.filter((candidate) => !removed.has(candidate))) {
      const recorded = await recordRepositoryUninstall(prepared, key);
      removed.add(key);
      files.add(recorded.lockfile);
      report.warnings.push(...recorded.warnings);
    }
    if (keys.length === 0 && prepared.loneUnknown?.has(bundle.id) === true
      && !report.unknown.some((kept) => kept.bundleId === bundle.id && kept.lockfile === prepared.location.path)) {
      report.unknown.push({ bundleId: bundle.id, target: target.name, lockfile: prepared.location.path });
    }
  }
  for (const file of files) {
    report.records.push({ target: target.name, level: prepared.location.level, path: file });
  }
}

/**
 * Remove every bundle in a profile activation state from every target, the inverse of the activate loop.
 * Best-effort: a target that fails becomes a warning.
 * @param ctx CLI context.
 * @param state Activation state recording which bundles were synced.
 * @param targets Targets to remove the profile's bundles from.
 */
async function deactivateProfileBundles(ctx: Context, state: ProfileActivationState, targets: Target[]): Promise<ProfileDeactivationReport> {
  const report: ProfileDeactivationReport = { records: [], migrations: [], unknown: [], warnings: [] };
  const syncedBundles = [...new Set(state.syncedBundles)].map((id): ProfileSyncedBundle => {
    const version = state.syncedBundleVersions?.[id];
    return version === undefined ? { id } : { id, version };
  });
  for (const configuredTarget of targets) {
    const target = resolveEffectiveTarget(ctx, configuredTarget);
    if (usesInstallRecord(target)) {
      try {
        await deactivateRecordTarget(ctx, syncedBundles, target, report);
      } catch (error) {
        report.warnings.push(`${target.name}: ${errorMessage(toProfileRecordError('profile deactivate', error))}`);
      }
      continue;
    }
    const lockPath = lockfilePathForTarget(ctx, target);
    const writer = createUninstallWriterFactory(ctx, {})(target);
    for (const bundleId of state.syncedBundles) {
      try {
        await runUserScopeUninstall(bundleId, lockPath, target, ctx, writer);
      } catch {
        // Best-effort cleanup.
      }
    }
  }
  return report;
}

/**
 * Result of {@link runProfileActivation}.
 */
export interface ProfileActivationResult {
  state: ProfileActivationState;
  written: Record<string, string[]>;
  failures: ProfileBundleFailure[];
  /** Install record files written. */
  records: ProfileRecordFile[];
  /** Migration reports of the levels migrated before the first write. */
  migrations: MigrationReport[];
  /** Items left out with `--skip-unsupported`. */
  skipped: ProfileSkippedContent[];
  /** Warnings for bundles that placed nothing on a target (#778); also in `warnings`. */
  nothingPlaced: string[];
  warnings: string[];
}

/**
 * Deactivate whatever profile(s) were previously active, then activate
 * `profile` through app's shared `activateProfile` lifecycle (the one the
 * VS Code extension uses), with a CLI sync that fetches and writes every
 * bundle to every target and updates each target's lockfile. The saved
 * activation state lists only bundles that were installed, at their
 * installed version. Shared by `ProfileActivateCommand` and `apply.ts`
 * (`apply` is, in effect, "re-activate whatever profile is currently
 * active").
 * @param ctx CLI context.
 * @param built HubManager + activation store + HTTP/token deps (from `buildHubMgr`).
 * @param hubId Hub the profile belongs to.
 * @param profile Profile to activate.
 * @param targets Targets to activate the profile on.
 * @param options How to write each bundle.
 * @returns The new activation state plus per-target written files and per-bundle failures.
 */
export async function runProfileActivation(
  ctx: Context,
  built: BuiltHubMgr,
  hubId: string,
  profile: HubProfile,
  targets: Target[],
  options: ProfileWriteOptions = {}
): Promise<ProfileActivationResult> {
  const effectiveTargets = targets.map((target) => resolveEffectiveTarget(ctx, target));
  // Before the prior profile is cleaned up, so a refused activation changes nothing.
  await refuseSameToolTargets(ctx, effectiveTargets);
  const lifecycle: ProfileLifecycleStores = { store: built.hubs, activationStore: built.activations };
  // The CLI's record of what is active is the activation store, not the hub
  // `active` flag that app's lifecycle scans (`hub sync` rewrites hub configs
  // and drops that flag). Deactivate every tracked profile first, including
  // this one when it is re-activated (`apply`), so bundles it no longer
  // lists are removed. Their migration reports and warnings join this output.
  // Read first: the deactivation removes the entries that keep the files the user declined and the items skipped.
  const remembered = new Map<string, RememberedChoices>();
  for (const target of effectiveTargets) {
    remembered.set(target.name, await rememberChoices(ctx, target));
  }
  const prior: ProfileDeactivationReport[] = [];
  for (const prev of await built.activations.listAll()) {
    prior.push(await deactivateTrackedProfile(ctx, lifecycle, prev, effectiveTargets));
  }

  const sync = createTargetProfileSync({
    ctx,
    built,
    lifecycle,
    profile,
    targets: effectiveTargets,
    options,
    sources: Object.fromEntries((await built.mgr.listSources(hubId)).map((s) => [s.id, s])),
    remembered
  });
  const result = await activateProfile({ ...lifecycle, profileSync: sync }, hubId, profile.id, { installBundles: true });
  // app's lifecycle logs and swallows install errors; the CLI surfaces them.
  // It saved the activation state and hub `active` flag before installing,
  // so undo this activation first instead of leaving the profile active.
  if (sync.report.error !== undefined || !result.success) {
    const missing = result.missingRequiredBundles ?? [];
    const failure = sync.report.error ?? (missing.length > 0
      ? requiredBundleMissingError('activate', hubId, profile.id, missing, sync.report.failures, undefined, options)
      : new RegistryError({
        code: 'HUB.ACTIVATION_FAILED',
        message: `profile activate: ${result.error ?? 'activation failed'}`,
        hint: 'Check that the hubs configuration directory is writable, then re-run the command.',
        context: { hubId, profileId: profile.id }
      }));
    if (isRecordError(failure) && failure.context?.payloadRollbackUnsafe === true) {
      throw failure;
    }
    return rollbackAfterFailure(failure, () => rollbackProfileActivation(ctx, lifecycle, hubId, profile.id, effectiveTargets, sync.report));
  }
  const state = await built.activations.get(hubId, profile.id);
  if (state === null) {
    throw new Error(`profile activate: no activation state recorded for "${profile.id}"`);
  }
  return {
    state,
    written: sync.report.written,
    failures: sync.report.failures,
    skipped: sync.report.skipped,
    nothingPlaced: sync.report.nothingPlaced,
    records: [...prior.flatMap((removed) => removed.records), ...sync.report.records],
    migrations: [...prior.flatMap((removed) => removed.migrations), ...sync.report.migrations],
    warnings: [
      ...prior.flatMap((removed) => [...removed.warnings, ...removed.unknown.map((kept) => unknownBundleWarning(kept))]),
      ...sync.report.warnings
    ]
  };
}

/**
 * The error `profile activate` and `profile install` report when a
 * `required: true` bundle was not installed.
 * @param verb Subcommand name, used in the message.
 * @param hubId Hub of the profile.
 * @param profileId Profile id.
 * @param missing Ids of the required bundles that were not installed.
 * @param failures Per-bundle/per-target install failures, for the reasons.
 * @param detail Optional sentence appended to the message.
 * @param options How the command wrote the bundles; without `skipUnsupported`, unsupported content points to it.
 * @returns The error.
 */
function requiredBundleMissingError(
  verb: 'activate' | 'install',
  hubId: string,
  profileId: string,
  missing: string[],
  failures: TargetProfileSyncReport['failures'],
  detail?: string,
  options: ProfileWriteOptions = {}
): RegistryError {
  const relevant = failures.filter((f) => missing.includes(f.bundleId));
  const suffix = detail === undefined ? '' : `. ${detail}`;
  const context = { hubId, profileId, missingRequiredBundles: missing };
  // Destination conflicts of any reason only need `--force`; say so instead of pointing at sources.
  const onlyConflicts = missing.every((id) => relevant.some((f) => f.bundleId === id))
    && relevant.every((f) => f.conflicts !== undefined && f.conflicts.length > 0);
  if (onlyConflicts) {
    const conflicts = relevant.flatMap((f) => f.conflicts ?? []);
    const paths = [...new Set(conflicts.map((c) => c.path))].toSorted();
    const files = (n: number): string => (n === 1 ? '1 file' : `${n} files`);
    const perBundle = relevant.map((f) => `${f.bundleId} (${f.target}): ${f.reason}`);
    const unrecorded = conflicts.some((c) => c.reason === 'unrecorded-file')
      ? ' Files not in the install record were installed by an earlier CLI or extension release, or by hand.'
      : '';
    return new RegistryError({
      code: 'HUB.REQUIRED_BUNDLE_MISSING',
      message: `profile ${verb}: required bundles were not installed: ${missing.join(', ')}. `
        + `${files(paths.length)} ${paths.length === 1 ? 'is' : 'are'} in the way: ${perBundle.join('; ')}${suffix}`,
      hint: DESTINATION_CONFLICT_HINT + unrecorded,
      context: {
        ...context,
        conflictingFiles: conflictingFilesOf(conflicts)
      }
    });
  }
  const reasons = relevant.map((f) => `${f.bundleId} (${f.target}): ${f.reason}`);
  // A target that cannot hold some items only needs `--skip-unsupported`, unless the command already had it.
  const onlyUnsupported = options.skipUnsupported !== true
    && missing.every((id) => relevant.some((f) => f.bundleId === id))
    && relevant.every((f) => f.code === 'BUNDLE.UNSUPPORTED_CONTENT');
  return new RegistryError({
    code: 'HUB.REQUIRED_BUNDLE_MISSING',
    message: `profile ${verb}: required bundles were not installed: ${missing.join(', ')}`
      + (reasons.length > 0 ? ` (${reasons.join('; ')})` : '')
      + suffix,
    hint: onlyUnsupported
      ? 'The targets named above have no place for some of these bundles\' items. Re-run with `--skip-unsupported` '
      + 'to install the items each target supports; the skipped items are listed.'
      : 'Fix the install error of each required bundle (source configured, reachable, and authenticated), '
        + 'then re-run the command. Bundles a profile can do without should be marked `required: false` in the hub.',
    context
  });
}

/**
 * The failure entry for a bundle that did not install on a target.
 * @param bundleId Bundle id.
 * @param target Target name.
 * @param outcome Failed install outcome.
 * @param outcome.reason
 * @param outcome.code
 * @param outcome.conflicts
 * @returns The failure, with its destination conflicts when there are any.
 */
function failureOf(
  bundleId: string,
  target: string,
  outcome: { reason: string; code?: string; conflicts?: InstallDestinationConflict[] }
): ProfileBundleFailure {
  return {
    bundleId,
    target,
    reason: outcome.reason,
    ...(outcome.code === undefined ? {} : { code: outcome.code }),
    ...(outcome.conflicts === undefined ? {} : { conflicts: outcome.conflicts })
  };
}

/** The stores app's profile lifecycle needs, without a registry sync. */
type ProfileLifecycleStores = Pick<ProfileLifecycleDeps, 'store' | 'activationStore'>;

/**
 * Remove a tracked profile's bundles from the targets, then clear its
 * activation state and hub `active` flag through app's lifecycle.
 * @param ctx CLI context.
 * @param lifecycle Hub config and activation stores.
 * @param state Activation state of the profile to deactivate.
 * @param targets Targets to remove the profile's bundles from.
 */
async function deactivateTrackedProfile(
  ctx: Context,
  lifecycle: ProfileLifecycleStores,
  state: ProfileActivationState,
  targets: Target[]
): Promise<ProfileDeactivationReport> {
  const report = await deactivateProfileBundles(ctx, state, targets);
  const result = await deactivateProfile(lifecycle, state.hubId, state.profileId);
  if (!result.success) {
    // The hub or profile no longer exists, so there is no flag to clear;
    // the activation state must still go.
    await lifecycle.activationStore.delete(state.hubId, state.profileId);
  }
  return report;
}

/**
 * Warning for a bundle kept because its record entry is `unknown`.
 * @param kept - the kept bundle
 */
const unknownBundleWarning = (kept: ProfileUnknownBundle): string =>
  `${kept.bundleId} (${kept.target}): kept, its entry in ${kept.lockfile} has tool unknown; `
  + `run \`ai-primitives-hub uninstall ${kept.bundleId}\` to remove the entry (its files are kept)`;

/**
 * The files taken with `--force` that a rollback put back to their earlier bytes, so they
 * can go back to their earlier entries. A file that still differs, or that a retained
 * install still uses, stays with the bundle that records it now.
 * @param ctx CLI context.
 * @param released Files taken from other bundles' entries.
 * @param snapshots State of the files before the run.
 * @param retained Absolute paths a retained install or update wrote.
 */
async function restoredReleases(
  ctx: Context,
  released: readonly ReleasedRecordFile[],
  snapshots: readonly TargetWriteSnapshot[],
  retained: ReadonlySet<string> = new Set()
): Promise<ReleasedRecordFile[]> {
  const kept = new Set([...retained].map((file) => path.resolve(file)));
  const restored: ReleasedRecordFile[] = [];
  for (const item of released) {
    const file = path.resolve(item.location.root, ...item.file.path.split('/'));
    const before = snapshots.find((snapshot) => path.resolve(snapshot.path) === file)?.bytes;
    if (before === undefined || before === null || kept.has(file) || !(await ctx.fs.exists(file))) {
      continue;
    }
    const current = await ctx.fs.readFileBytes(file);
    if (current.length === before.length && current.every((byte, index) => byte === before[index])) {
      restored.push(item);
    }
  }
  return restored;
}

/**
 * Best-effort undo of a failed activation: deactivate the profile from
 * the state app's lifecycle saved (removes the bundles recorded in target
 * lockfiles, clears the activation state and hub `active` flag), then roll
 * back any file the sync wrote that no lockfile recorded. Reports incomplete
 * recovery after attempting every target.
 * @param ctx CLI context.
 * @param lifecycle Hub config and activation stores.
 * @param hubId Hub the profile belongs to.
 * @param profileId Profile being activated.
 * @param targets Targets the activation wrote to.
 * @param report The sync's report (absolute paths written per target).
 */
async function rollbackProfileActivation(
  ctx: Context,
  lifecycle: ProfileLifecycleStores,
  hubId: string,
  profileId: string,
  targets: Target[],
  report: TargetProfileSyncReport
): Promise<void> {
  const failures: unknown[] = [];
  try {
    const state = await lifecycle.activationStore.get(hubId, profileId);
    if (state !== null) {
      await deactivateTrackedProfile(ctx, lifecycle, state, targets);
    }
  } catch (error) {
    failures.push(error);
  }
  for (const target of targets) {
    const written = report.written[target.name] ?? [];
    const writer = createWriterFactory(ctx, {})(target);
    if (written.length === 0 || writer.rollback === undefined) {
      continue;
    }
    try {
      await writer.rollback(target, written, report.rollbackSnapshots);
    } catch (error) {
      failures.push(error);
    }
  }
  for (const { service, files } of report.released) {
    try {
      await service.restoreReleased(await restoredReleases(ctx, files, report.rollbackSnapshots));
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, failures.map((error) => error instanceof Error ? error.message : String(error)).join('; '));
  }
}

/**
 * What the CLI's profile sync did, read back by {@link runProfileActivation}.
 */
interface TargetProfileSyncReport {
  written: Record<string, string[]>;
  rollbackSnapshots: TargetWriteSnapshot[];
  failures: ProfileBundleFailure[];
  /** Items left out with `--skip-unsupported`. */
  skipped: ProfileSkippedContent[];
  /** Warnings for bundles that placed nothing on a target (#778); also in `warnings`. */
  nothingPlaced: string[];
  records: ProfileRecordFile[];
  migrations: MigrationReport[];
  warnings: string[];
  /** Files `--force` took from other bundles' record entries, given back when the activation rolls back. */
  released: { service: InstallRecordService; files: ReleasedRecordFile[] }[];
  /** Unexpected error (e.g. a record or lockfile I/O error) that app's lifecycle would otherwise swallow. */
  error?: Error;
}

interface TargetProfileSyncOptions {
  ctx: Context;
  built: BuiltHubMgr;
  lifecycle: ProfileLifecycleStores;
  profile: HubProfile;
  targets: Target[];
  options: ProfileWriteOptions;
  sources: Record<string, RegistrySource>;
  /** Per target name, the files its entries declined and the items they skipped before the activation removed the prior profile's bundles. */
  remembered?: ReadonlyMap<string, RememberedChoices>;
}

/**
 * The CLI's `ProfileLifecycleSync` for app's `activateProfile`: installs
 * a profile's bundles onto every selected target (updating each target's
 * lockfile) and removes a deactivated profile's bundles from them.
 * @param opts Context, hub deps, profile, targets, and the hub's sources.
 * @returns The sync, plus the report it fills in.
 */
function createTargetProfileSync(
  opts: TargetProfileSyncOptions
): ProfileLifecycleSync & { report: TargetProfileSyncReport } {
  const report: TargetProfileSyncReport = {
    written: {}, rollbackSnapshots: [], failures: [], skipped: [], nothingPlaced: [], records: [], migrations: [], warnings: [], released: []
  };
  return {
    report,
    deactivateProfile: async (profileId) => {
      if (isRecordError(report.error) && report.error.context?.payloadRollbackUnsafe === true) {
        throw report.error;
      }
      const states = (await opts.built.activations.listAll()).filter((s) => s.profileId === profileId);
      for (const state of states) {
        await deactivateTrackedProfile(opts.ctx, opts.lifecycle, state, opts.targets);
      }
    },
    installBundles: async (items) => {
      try {
        return await installProfileBundles(opts, items.map((item) => item.bundleId), report);
      } catch (err) {
        const error = toProfileRecordError('profile activate', err);
        report.error = error instanceof Error ? error : new Error(String(error));
        throw report.error;
      }
    }
  };
}

/**
 * Refuse two targets of one tool at one level before anything changes, the
 * prior profile's cleanup included; nothing is migrated or written.
 * @param ctx - CLI context
 * @param targets - effective targets
 * @throws {RegistryError} `USAGE.INVALID_FLAG` naming both targets, or a `RECORD.*` error from loading.
 */
async function refuseSameToolTargets(ctx: Context, targets: readonly Target[]): Promise<void> {
  const owners = new Map<string, string>();
  for (const target of targets.filter((candidate) => usesInstallRecord(candidate))) {
    const { selection } = await prepareRecordSelection(ctx, { command: 'profile activate' }, target);
    const key = `${selection.level}\u0000${selection.root}\u0000${target.type}`;
    const owner = owners.get(key);
    if (owner !== undefined) {
      throw sameToolTargetsError(owner, target, selection.locations[0]?.path ?? selection.root);
    }
    owners.set(key, target.name);
  }
}

const sameToolTargetsError = (owner: string, target: Target, record: string, command = 'profile activate'): RegistryError => new RegistryError({
  code: 'USAGE.INVALID_FLAG',
  message: `${command}: targets "${owner}" and "${target.name}" both record ${target.type} bundles in ${record}`,
  hint: 'The install record keeps one entry per bundle and tool at a level. Pick one of them with --target.',
  context: { targets: [owner, target.name], tool: target.type, record }
});

/**
 * Prepare the install record of every repository and user target before any bundle is written.
 * Refuses two targets of one tool at one level, since the record keeps one entry per bundle and tool.
 * @param ctx - CLI context
 * @param targets - effective targets
 * @param command - message prefix
 * @returns The prepared record per target name; workspace targets have none.
 */
async function prepareProfileRecords(
  ctx: Context,
  targets: readonly Target[],
  command = 'profile activate'
): Promise<Map<string, PreparedRepositoryRecord>> {
  const prepared = new Map<string, PreparedRepositoryRecord>();
  const owners = new Map<string, string>();
  for (const target of targets) {
    const record = await prepareRecordForTarget(ctx, target);
    if (record === undefined) {
      continue;
    }
    const key = `${record.location.level}\u0000${record.location.root}\u0000${target.type}`;
    const owner = owners.get(key);
    if (owner !== undefined) {
      throw sameToolTargetsError(owner, target, record.location.path, command);
    }
    owners.set(key, target.name);
    prepared.set(target.name, record);
  }
  return prepared;
}

/**
 * Write the named profile bundles to every target and record them, noting per-bundle/per-target failures.
 * @param opts Sync options.
 * @param bundleIds Bundle ids to install, in profile order.
 * @param report Report to fill in.
 * @returns The bundles installed on at least one target, with their installed version.
 */
async function installProfileBundles(
  opts: TargetProfileSyncOptions,
  bundleIds: string[],
  report: TargetProfileSyncReport
): Promise<ProfileBundleSyncResult> {
  const { ctx, built } = opts;
  const bundleRefs = bundleIds
    .map((id) => opts.profile.bundles.find((b) => b.id === id))
    .filter((b): b is HubProfileBundle => b !== undefined);
  const synced = new Map<string, string>();
  const sourceAwareDependencyCache = isGitHubAppAuthEnabled(ctx.env)
    ? createSourceAwareInstallDependencyCache(built.http, ctx)
    : undefined;
  const records = await prepareProfileRecords(ctx, opts.targets);
  for (const record of records.values()) {
    if (record.migration !== undefined) {
      report.migrations.push(record.migration);
    }
  }

  for (const target of opts.targets) {
    const writer = createWriterFactory(ctx, {})(target);
    const written: string[] = [];
    // Filled as bundles are written, so a failed activation can roll back
    // files no record or lockfile kept.
    report.written[target.name] = written;
    const record = records.get(target.name);
    const lockPath = lockfilePathForTarget(ctx, target);
    // Workspace targets keep the older user lockfile, as `install` does.
    let lock: Lockfile | undefined = record === undefined
      ? await readLockfile(lockPath, ctx.fs) ?? emptyLockfile('ai-primitives-hub-cli')
      : undefined;

    for (const bundleRef of bundleRefs) {
      const outcome = await activateBundleForTarget(
        bundleRef,
        opts.sources,
        target,
        writer,
        built.http,
        built.tokens,
        ctx,
        sourceAwareDependencyCache,
        record,
        opts.options,
        opts.remembered?.get(target.name)
      );
      if (!outcome.ok) {
        report.failures.push(failureOf(bundleRef.id, target.name, outcome));
        continue;
      }
      written.push(...outcome.written);
      report.warnings.push(...declinedWarnings(outcome.declined));
      const skipped = profileSkipped(bundleRef.id, target.name, outcome.skipped);
      report.skipped.push(...skipped);
      report.warnings.push(...skippedWarnings(skipped));
      const nothingPlaced = nothingPlacedWarning(
        { id: bundleRef.id, version: outcome.entry.version }, target.name, outcome, outcome.mcp.servers !== undefined
      );
      if (nothingPlaced !== undefined) {
        report.nothingPlaced.push(nothingPlaced);
        report.warnings.push(nothingPlaced);
      }
      report.rollbackSnapshots = mergeRollbackSnapshots(
        report.rollbackSnapshots,
        outcome.rollbackSnapshots
      );
      if (lock !== undefined) {
        lock = upsertSource(upsertBundleEntry(lock, bundleRef.id, outcome.entry), outcome.entry.sourceId, outcome.sourceEntry);
        report.warnings.push(...overwriteWarnings(outcome.overwritten));
      } else if (record !== undefined) {
        const recorded = await recordRepositoryInstall(record, {
          bundleId: bundleRef.id,
          version: outcome.entry.version,
          tool: target.type,
          source: outcome.source,
          ...(outcome.hub === undefined ? {} : { hub: outcome.hub }),
          writtenPaths: outcome.written,
          bundle: outcome.bundle,
          mcp: outcome.mcp,
          overwritten: outcome.overwritten,
          declined: outcome.declinedFiles,
          skipped: recordedSkipsOf(outcome.skipped)
        });
        if (!report.records.some((file) => file.target === target.name && file.path === recorded.lockfile)) {
          report.records.push({ target: target.name, level: record.location.level, path: recorded.lockfile });
        }
        report.warnings.push(...recorded.warnings);
        if (recorded.released !== undefined) {
          report.released.push({ service: record.service, files: recorded.released });
        }
      }
      synced.set(bundleRef.id, outcome.entry.version);
    }
    if (lock !== undefined) {
      await writeLockfile(lockPath, lock, ctx.fs);
    }
  }
  return { synced: [...synced].map(([bundleId, version]) => ({ bundleId, version })) };
}

/**
 * Resolve the hub, the profile, and the targets a `profile activate` or
 * `profile install` acts on, reporting a usage error when one is missing.
 * @param ctx CLI context.
 * @param fmt Output format.
 * @param built HubManager + stores (from `buildHubMgr`).
 * @param verb Subcommand name, used in messages.
 * @param profileId `<profile-id>` argument.
 * @param hubIdOption `--hub` value.
 * @param targetsOption `--target` value (comma-separated names).
 * @returns The hub id, profile, and targets, or the exit code of the reported error.
 */
async function resolveProfileAndTargets(
  ctx: Context,
  fmt: OutputFormat,
  built: BuiltHubMgr,
  verb: 'activate' | 'install',
  profileId: string | undefined,
  hubIdOption: string | undefined,
  targetsOption: string | undefined
): Promise<number | { hubId: string; profile: HubProfile; targets: Target[] }> {
  if (!profileId) {
    return failWith(ctx, fmt, 'profile', new RegistryError({
      code: 'USAGE.MISSING_FLAG',
      message: `profile ${verb}: <profileId> required`,
      hint: 'Run `ai-primitives-hub profile list` to see available profile IDs.'
    }));
  }

  let hubId: string;
  try {
    hubId = await resolveHubId(built.mgr, hubIdOption);
  } catch (err) {
    if (err instanceof RegistryError) {
      return failWith(ctx, fmt, 'profile', err);
    }
    throw err;
  }

  const active = await requireActiveHubOrFail(built.mgr, hubId, `profile.${verb}`, ctx, fmt);
  if (typeof active === 'number') {
    return active;
  }
  const profile = active.config.profiles.find((p) => p.id === profileId);
  if (profile === undefined) {
    return failWith(ctx, fmt, 'profile', new RegistryError({
      code: 'BUNDLE.NOT_FOUND',
      message: `profile ${verb}: "${profileId}" not in hub "${hubId}"`,
      hint: 'Run `ai-primitives-hub profile list` to see available profiles.'
    }));
  }

  let targets = await loadTargets(ctx);
  if (targetsOption) {
    const wanted = new Set(targetsOption.split(',').map((s) => s.trim()).filter((s) => s.length > 0));
    targets = targets.filter((t) => wanted.has(t.name));
  }
  if (targets.length === 0) {
    return failWith(ctx, fmt, 'profile', new RegistryError({
      code: 'USAGE.MISSING_FLAG',
      message: `profile ${verb}: no targets configured`,
      hint: 'Run `ai-primitives-hub target add <name> --type <type>` to configure a target.'
    }));
  }
  return { hubId, profile, targets };
}

/**
 * profile activate - activate a profile
 */
export class ProfileActivateCommand extends BaseProfileCommand {
  public static readonly paths = [['profile', 'activate']];
  public static readonly usage = Command.Usage({
    description: 'Activate a profile on configured targets.',
    category: 'Hub & Discovery',
    details: `
      Usage: ai-primitives-hub profile activate <profile-id> [options]

      Options:
        --hub <hub-id>           Hub ID containing the profile
        --target <name>          Comma-separated target names to limit activation
        --force                  Replace conflicting files, even ones another bundle owns
        --skip-unsupported       Install the items each target supports and list the rest instead of failing the bundle
        --dry-run                Preview changes without applying
        -o, --output <format>     Output format (text, json, yaml, ndjson)

      Examples:
        ai-primitives-hub profile activate default
        ai-primitives-hub profile activate default --target vscode
        ai-primitives-hub profile activate default --dry-run
    `
  });

  public profileId = Option.String({ required: false });
  public targets = Option.String('--target');
  public force = Option.Boolean('--force', false);
  public skipUnsupported = Option.Boolean('--skip-unsupported', false);
  public dryRun = Option.Boolean('--dry-run', false);

  public async execute() {
    const { ctx, http, tokens } = this.commandContext;
    const fmt = (this.output ?? 'text') as OutputFormat;
    const built = buildHubMgr(ctx, http, tokens);

    const resolved = await resolveProfileAndTargets(ctx, fmt, built, 'activate', this.profileId, this.hubId, this.targets);
    if (typeof resolved === 'number') {
      return resolved;
    }
    const { hubId, profile, targets } = resolved;

    if (this.dryRun) {
      formatOutput({
        ctx, command: 'profile.activate', output: fmt, status: 'ok',
        data: {
          dryRun: true,
          hubId,
          profileId: profile.id,
          profileName: profile.name,
          bundles: profile.bundles.map((b) => b.id),
          targets: targets.map((t) => t.name)
        },
        textRenderer: (d) => `[dry-run] Would activate profile "${d.profileId}" from hub "${d.hubId}":\n`
          + `  Bundles: ${d.bundles.join(', ')}\n`
          + `  Targets: ${d.targets.join(', ')}\n`
          + 'Run without --dry-run to apply.\n'
      });
      return 0;
    }

    let activation: ProfileActivationResult;
    try {
      activation = await runProfileActivation(ctx, built, hubId, profile, targets, { force: this.force, skipUnsupported: this.skipUnsupported });
    } catch (err) {
      if (err instanceof RegistryError) {
        return failWith(ctx, fmt, 'profile', err);
      }
      throw err;
    }
    const { state, written, failures, skipped, nothingPlaced, records, migrations } = activation;
    const warnings = [...failures.map((f) => `${f.bundleId} (${f.target}): ${f.reason}`), ...activation.warnings];

    const status = failures.length === 0 && skipped.length === 0 && nothingPlaced.length === 0 ? 'ok' : 'warning';
    formatOutput({
      ctx, command: 'profile.activate', output: fmt, status,
      data: {
        hubId, profileId: profile.id, state, written, failures,
        ...(skipped.length > 0 ? { skipped } : {}),
        records,
        ...(migrations.length > 0 ? { migrations } : {})
      },
      warnings: warnings.length > 0 ? warnings : undefined,
      textRenderer: (d) => `Activated profile "${d.profileId}" from hub "${d.hubId}":\n`
        + `  Bundles: ${[...new Set(d.state.syncedBundles)].join(', ')}\n`
        + `  Targets: ${Object.keys(d.written).join(', ')}\n`
        + (d.failures.length > 0
          ? `  Failures:\n${d.failures.map((f) => `    - ${f.bundleId} (${f.target}): ${f.reason}\n`).join('')}`
          : '')
        + renderProfileSkipped(d.skipped)
        + (d.migrations ?? []).map((migration) => renderMigration(migration)).join('')
        + renderProfileRecordLines(d.records)
    });
    return failures.length === 0 ? 0 : 1;
  }
}

/** Outcome of {@link runProfileInstall}. */
interface ProfileInstallRunResult {
  result: BatchInstallProfileResult;
  /** Per-bundle/per-target install failures. */
  failures: TargetProfileSyncReport['failures'];
  /** Install record files written. */
  records: ProfileRecordFile[];
  /** Migration reports of the levels migrated before the first write. */
  migrations: MigrationReport[];
  /** Items left out with `--skip-unsupported`. */
  skipped: ProfileSkippedContent[];
  /** Warnings for bundles that placed nothing on a target (#778); also in `warnings`. */
  nothingPlaced: string[];
  warnings: string[];
}

/**
 * For a run that left a bundle at the same version: whether it wrote files
 * its entry does not list yet, as when a later `--skip-unsupported` run
 * writes an item the target now allows, and which listed files it left
 * unwritten. Only a run that adds files is recorded again, and the files it
 * left out stay recorded as they were, so the record deletes none of them.
 * @param record - The target's prepared install record.
 * @param bundleId - Bundle written.
 * @param version - Its version.
 * @param tool - The target's type.
 * @param written - Absolute paths the write wrote.
 */
async function addedRecordedFiles(
  record: PreparedRepositoryRecord,
  bundleId: string,
  version: string,
  tool: string,
  written: readonly string[]
): Promise<{ adds: boolean; keep: string[] }> {
  const identity = recordIdentityOf(bundleId, version);
  const entries = (await record.service.listToolEntries(record.locations)).filter((located) => located.tool === tool
    && (located.bundleId === bundleId || recordIdentityOf(located.bundleId, located.entry.version) === identity));
  if (entries.length === 0) {
    return { adds: false, keep: [] };
  }
  const recorded = new Set(entries.flatMap(({ location, entry }) =>
    entry.files.map((file) => path.resolve(location.root, ...file.path.split('/')))));
  const wrote = new Set(written.map((file) => path.resolve(file)));
  return {
    adds: [...wrote].some((file) => !recorded.has(file)),
    keep: [...recorded].filter((file) => !wrote.has(file))
  };
}

/**
 * Whether two lists hold the same paths, in any order.
 * @param left - Paths.
 * @param right - Paths.
 */
const sameItems = (left: readonly string[], right: readonly string[]): boolean =>
  new Set(left).size === new Set(right).size && right.every((item) => left.includes(item));

/** How a bundle's install changed a target: new to it, another version, or the same. */
type InstallStatus = 'new' | 'updated' | 'unchanged';

/**
 * Install `profile`'s bundles onto every target as ordinary installs,
 * through app's shared `batchInstallProfile`, without activating the
 * profile: no activation state is saved and active profiles stay active.
 *
 * Repository and user targets record the bundles in the install record,
 * prepared before anything is written; workspace targets keep the older
 * lockfile. What a target held before is read once, before anything is
 * written. Only bundles new to a target count as added: undoing the batch
 * removes the files this command wrote for them and, once those are gone,
 * their entries. Files that cannot be removed stay tracked and are reported.
 * @param ctx CLI context.
 * @param built HubManager + HTTP/token deps (from `buildHubMgr`).
 * @param hubId Hub the profile belongs to.
 * @param profile Profile whose bundles to install.
 * @param targets Targets to install onto.
 * @param options How to write each bundle.
 * @returns The batch outcome plus per-target failures and the record files written.
 * @throws {RegistryError} A `RECORD.*` error naming the file, or `USAGE.INVALID_FLAG` for two same-tool targets; nothing was written.
 */
async function runProfileInstall(
  ctx: Context,
  built: BuiltHubMgr,
  hubId: string,
  profile: HubProfile,
  targets: Target[],
  options: ProfileWriteOptions = {}
): Promise<ProfileInstallRunResult> {
  const effectiveTargets = targets.map((target) => resolveEffectiveTarget(ctx, target));
  const sources: Record<string, RegistrySource> = Object.fromEntries((await built.mgr.listSources(hubId)).map((s) => [s.id, s]));
  const failures: TargetProfileSyncReport['failures'] = [];
  const records: ProfileRecordFile[] = [];
  const migrations: MigrationReport[] = [];
  const warnings: string[] = [];
  const skipped: ProfileSkippedContent[] = [];
  const nothingPlaced: string[] = [];
  const sourceAwareDependencyCache = isGitHubAppAuthEnabled(ctx.env)
    ? createSourceAwareInstallDependencyCache(built.http, ctx)
    : undefined;

  // Record entries before this command, per record target.
  const prepared = new Map<string, PreparedRepositoryRecord>();
  const recordedBefore = new Map<string, { bundleId: string; version: string }[]>();
  try {
    for (const [name, record] of await prepareProfileRecords(ctx, effectiveTargets, 'profile install')) {
      prepared.set(name, record);
      if (record.migration !== undefined) {
        migrations.push(record.migration);
      }
    }
    for (const target of effectiveTargets.filter((candidate) => prepared.has(candidate.name))) {
      const uninstall = await prepareUninstallForTarget(ctx, target);
      if (uninstall !== undefined) {
        recordedBefore.set(target.name, (await uninstall.service.listEntries(uninstall.locations))
          .filter((row) => row.tool === uninstall.tool));
      }
    }
  } catch (error) {
    throw toProfileRecordError('profile install', error);
  }

  // Lockfiles of workspace targets as they were before this command, by path.
  const lockfilesBefore = new Map<string, Lockfile | null>();
  for (const target of effectiveTargets.filter((candidate) => !prepared.has(candidate.name))) {
    const lockPath = lockfilePathForTarget(ctx, target);
    if (!lockfilesBefore.has(lockPath)) {
      lockfilesBefore.set(lockPath, await readLockfile(lockPath, ctx.fs));
    }
  }
  const versionBefore = (target: Target, bundleId: string, version: string): { version: string; sourceId?: string } | undefined => {
    const rows = recordedBefore.get(target.name);
    if (rows === undefined) {
      return lockfilesBefore.get(lockfilePathForTarget(ctx, target))?.bundles[bundleId];
    }
    const identity = recordIdentityOf(bundleId, version);
    return rows.find((row) => row.bundleId === bundleId || recordIdentityOf(row.bundleId, row.version) === identity);
  };

  // What this command added: files written for bundles new to a target, per
  // target and bundle, and the entries it created, per target and bundle,
  // with the bundle's status there.
  const addedFiles = new Map<string, Map<string, string[]>>();
  const addedSnapshots = new Map<string, Map<string, TargetWriteSnapshot[]>>();
  // Targets can share a physical destination; later snapshots must not retain earlier batch writes.
  const originalSnapshots = new Map<string, TargetWriteSnapshot>();
  const retainedFiles = new Set<string>();
  const createdEntries = new Map<string, Map<string, InstallStatus>>();
  // Files a new bundle took from other bundles' record entries with --force, per target and bundle.
  const releasedFiles = new Map<string, Map<string, ReleasedRecordFile[]>>();
  const statusRank = { unchanged: 0, updated: 1, new: 2 } as const;
  // Each bundle's install outcome across targets (the strongest change wins).
  const installed = new Map<string, { version: string; status: InstallStatus }>();

  /**
   * Drop the entry this command created for a bundle on a target. Where the
   * bundle was new, it goes once its files there are gone (otherwise it stays,
   * so `uninstall` can still find them). Where it was installed before, its
   * files stay: a lockfile entry goes only when nothing changed; after an
   * update it stays, since it describes the files on disk. A record keeps one
   * entry per bundle and tool, so only a new bundle's entry is removed there.
   * @param target - effective target
   * @param bundleIds - bundles being removed
   * @param leftover - bundles whose files are still on this target
   */
  const dropCreatedEntries = async (target: Target, bundleIds: ReadonlySet<string>, leftover: ReadonlySet<string>): Promise<void> => {
    const created = createdEntries.get(target.name) ?? new Map<string, InstallStatus>();
    const record = prepared.get(target.name);
    if (record !== undefined) {
      const drop = [...created].filter(([bundleId, status]) => status === 'new' && bundleIds.has(bundleId) && !leftover.has(bundleId));
      if (drop.length === 0) {
        return;
      }
      const uninstall = await prepareUninstallForTarget(ctx, target);
      for (const [bundleId] of drop) {
        if (uninstall !== undefined) {
          const restored = (addedSnapshots.get(target.name)?.get(bundleId) ?? [])
            .filter((snapshot) => snapshot.bytes !== undefined && snapshot.bytes !== null)
            .map((snapshot) => path.relative(uninstall.location.root, snapshot.path).split(path.sep).join('/'))
            .filter((relative) => relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative));
          const keepPaths = new Map(uninstall.keepPaths);
          keepPaths.set(bundleId, new Set([...(keepPaths.get(bundleId) ?? []), ...restored]));
          await recordRepositoryUninstall({ ...uninstall, keepPaths }, bundleId);
          // A file taken from another bundle and restored to its earlier bytes is that bundle's again.
          await uninstall.service.restoreReleased(await restoredReleases(
            ctx, releasedFiles.get(target.name)?.get(bundleId) ?? [], addedSnapshots.get(target.name)?.get(bundleId) ?? [], retainedFiles
          ));
        }
      }
      return;
    }
    const lockPath = lockfilePathForTarget(ctx, target);
    let lock = await readLockfile(lockPath, ctx.fs);
    if (lock === null) {
      return;
    }
    for (const [bundleId, status] of created) {
      const entry = lock.bundles[bundleId];
      const drop = status === 'new' ? bundleIds.has(bundleId) && !leftover.has(bundleId) : status === 'unchanged';
      if (entry !== undefined && drop) {
        lock = cleanupOrphanedSource(removeBundleEntry(lock, bundleId), entry.sourceId);
      }
    }
    await writeLockfile(lockPath, lock, ctx.fs);
  };

  const removeAdded = async (bundleIds: string[]): Promise<void> => {
    const leftovers: string[] = [];
    const removing = new Set(bundleIds);
    for (const target of effectiveTargets) {
      const writer = createWriterFactory(ctx, {})(target);
      const leftover = new Set<string>();
      for (const bundleId of bundleIds) {
        const written = (addedFiles.get(target.name)?.get(bundleId) ?? [])
          .filter((file) => !retainedFiles.has(file));
        const snapshots = addedSnapshots.get(target.name)?.get(bundleId) ?? [];
        try {
          await (writer.rollback === undefined
            ? Promise.all(written.map((file) => ctx.fs.remove(file)))
            : writer.rollback(target, written, snapshots));
        } catch {
          // Checked file by file below.
        }
        for (const file of written) {
          if (await ctx.fs.exists(file)) {
            const snapshot = snapshots.find((item) => item.path === file);
            if (snapshot?.bytes !== undefined && snapshot.bytes !== null) {
              const current = await ctx.fs.readFileBytes(file);
              if (current.length === snapshot.bytes.length
                && current.every((byte, index) => byte === snapshot.bytes?.[index])) {
                continue;
              }
            }
            leftovers.push(file);
            leftover.add(bundleId);
          }
        }
      }
      await dropCreatedEntries(target, removing, leftover);
    }
    if (leftovers.length > 0) {
      throw new Error(`could not remove ${leftovers.join(', ')}`);
    }
  };

  /**
   * Record a new bundle's files and their pre-write state for batch rollback.
   * @param target - effective target
   * @param bundleId - bundle id
   * @param written - files written
   * @param rollbackSnapshots - previous state of files written
   */
  const noteAddedWrite = (
    target: Target,
    bundleId: string,
    written: string[],
    rollbackSnapshots: readonly TargetWriteSnapshot[]
  ): void => {
    const files = addedFiles.get(target.name) ?? new Map<string, string[]>();
    addedFiles.set(target.name, files.set(bundleId, written));
    const snapshots = addedSnapshots.get(target.name) ?? new Map<string, TargetWriteSnapshot[]>();
    for (const snapshot of mergeRollbackSnapshots([...originalSnapshots.values()], rollbackSnapshots)) {
      originalSnapshots.set(snapshot.path, snapshot);
    }
    const originalState = rollbackSnapshots.flatMap((snapshot) => {
      const original = originalSnapshots.get(snapshot.path);
      return original === undefined ? [] : [original];
    });
    addedSnapshots.set(target.name, snapshots.set(
      bundleId,
      mergeRollbackSnapshots(snapshots.get(bundleId) ?? [], originalState)
    ));
  };

  /**
   * Record a bundle's install outcome on a target.
   * @param target - effective target
   * @param bundleId - bundle id
   * @param version - installed version
   * @param status - how the install changed the target
   * @param written - files written
   * @param rollbackSnapshots - previous state of files written
   */
  const noteInstalled = (
    target: Target,
    bundleId: string,
    version: string,
    status: InstallStatus,
    written: string[],
    rollbackSnapshots: readonly TargetWriteSnapshot[]
  ): void => {
    if (status === 'new') {
      noteAddedWrite(target, bundleId, written, rollbackSnapshots);
    } else {
      for (const file of written) {
        retainedFiles.add(file);
      }
    }
    createdEntries.set(target.name, (createdEntries.get(target.name) ?? new Map<string, InstallStatus>()).set(bundleId, status));
    const previous = installed.get(bundleId);
    installed.set(bundleId, {
      version,
      status: previous !== undefined && statusRank[previous.status] > statusRank[status] ? previous.status : status
    });
  };

  /**
   * Install the bundles onto one target and record them.
   * @param target - effective target
   * @param bundleRefs - bundles to install
   */
  const installOnTarget = async (target: Target, bundleRefs: readonly HubProfileBundle[]): Promise<void> => {
    const writer = createWriterFactory(ctx, {})(target);
    const record = prepared.get(target.name);
    const lockPath = lockfilePathForTarget(ctx, target);
    let lock: Lockfile | undefined = record === undefined
      ? await readLockfile(lockPath, ctx.fs) ?? emptyLockfile('ai-primitives-hub-cli')
      : undefined;
    const superseded: { previous: LockfileBundleEntry['files']; next: LockfileBundleEntry['files'] }[] = [];
    for (const bundleRef of bundleRefs) {
      const outcome = await activateBundleForTarget(
        bundleRef, sources, target, writer, built.http, built.tokens, ctx, sourceAwareDependencyCache, record, options
      );
      if (!outcome.ok) {
        failures.push(failureOf(bundleRef.id, target.name, outcome));
        continue;
      }
      warnings.push(...declinedWarnings(outcome.declined));
      const bundleSkipped = profileSkipped(bundleRef.id, target.name, outcome.skipped);
      skipped.push(...bundleSkipped);
      warnings.push(...skippedWarnings(bundleSkipped));
      const bundleNothingPlaced = nothingPlacedWarning(
        { id: bundleRef.id, version: outcome.entry.version }, target.name, outcome, outcome.mcp.servers !== undefined
      );
      if (bundleNothingPlaced !== undefined) {
        nothingPlaced.push(bundleNothingPlaced);
        warnings.push(bundleNothingPlaced);
      }
      const before = versionBefore(target, bundleRef.id, outcome.entry.version);
      let status: InstallStatus = 'new';
      if (before !== undefined) {
        const sameSource = before.sourceId === undefined || before.sourceId === outcome.entry.sourceId;
        status = before.version === outcome.entry.version && sameSource ? 'unchanged' : 'updated';
      }
      // Files an unchanged bundle's entry lists that this run did not write; they stay recorded.
      let unchangedFiles: { adds: boolean; keep: string[] } | undefined;
      if (lock !== undefined) {
        // Like `install`, drop files a replaced version no longer ships.
        const previousFiles = lockfilesBefore.get(lockPath)?.bundles[bundleRef.id]?.files;
        if (previousFiles !== undefined) {
          superseded.push({ previous: previousFiles, next: outcome.entry.files });
        }
        lock = upsertSource(upsertBundleEntry(lock, bundleRef.id, outcome.entry), outcome.entry.sourceId, outcome.sourceEntry);
        warnings.push(...overwriteWarnings(outcome.overwritten));
      } else if (record !== undefined && (status !== 'unchanged' || (outcome.overwritten?.length ?? 0) > 0
        || (unchangedFiles = await addedRecordedFiles(record, bundleRef.id, outcome.entry.version, target.type, outcome.written)).adds
        // A run that skips other items than the entry lists saves the new list, so replay leaves out the same ones (#772).
        || !sameItems(await recordedSkips(record, bundleRef.id, outcome.entry.version, target.type), outcome.skipped.map((item) => item.path)))) {
        // An unchanged bundle keeps its entry, so a failed batch moves nothing between record files;
        // one that replaced files with --force is recorded, so those files are listed as its own.
        if (status === 'new') {
          // Noted before recording, so a failed record still undoes the files.
          noteAddedWrite(target, bundleRef.id, outcome.written, outcome.rollbackSnapshots);
        }
        const recorded = await recordRepositoryInstall(record, {
          bundleId: bundleRef.id,
          version: outcome.entry.version,
          tool: target.type,
          source: outcome.source,
          ...(outcome.hub === undefined ? {} : { hub: outcome.hub }),
          writtenPaths: outcome.written,
          bundle: outcome.bundle,
          mcp: outcome.mcp,
          overwritten: outcome.overwritten,
          skipped: recordedSkipsOf(outcome.skipped),
          ...(status === 'unchanged'
            ? { keepFiles: (unchangedFiles ?? await addedRecordedFiles(record, bundleRef.id, outcome.entry.version, target.type, outcome.written)).keep }
            : {})
        });
        if (!records.some((file) => file.target === target.name && file.path === recorded.lockfile)) {
          records.push({ target: target.name, level: record.location.level, path: recorded.lockfile });
        }
        warnings.push(...recorded.warnings);
        if (status === 'new' && recorded.released !== undefined) {
          releasedFiles.set(target.name, (releasedFiles.get(target.name) ?? new Map<string, ReleasedRecordFile[]>()).set(bundleRef.id, recorded.released));
        }
      }
      noteInstalled(target, bundleRef.id, outcome.entry.version, status, outcome.written, outcome.rollbackSnapshots);
    }
    if (lock !== undefined) {
      await writeLockfile(lockPath, lock, ctx.fs);
      for (const { previous, next } of superseded) {
        await removeSupersededFiles(writer, target, previous, next);
      }
    }
  };

  const result = await batchInstallProfile({
    installBundles: async (bundleRefs) => {
      try {
        for (const target of effectiveTargets) {
          await installOnTarget(target, bundleRefs);
        }
      } catch (err) {
        // e.g. record or lockfile I/O: undo what this command added, then
        // report the error, together with what could not be undone.
        const error = toProfileRecordError('profile install', err);
        if (isRecordError(error) && error.context?.payloadRollbackUnsafe === true) {
          throw error;
        }
        const newBundles = [...new Set([...addedFiles.values()].flatMap((files) => [...files.keys()]))];
        const undoError = await removeAdded(newBundles).then(() => undefined, (e: unknown) => e);
        if (undoError === undefined) {
          throw error;
        }
        throw new Error(`${errorMessage(error)}; undoing this install also failed: ${errorMessage(undoError)}`, { cause: error });
      }
      return {
        installed: [...installed].map(([bundleId, v]) => ({ bundleId, ...v })),
        failed: bundleRefs
          .filter((b) => !installed.has(b.id))
          .map((b) => ({
            bundleId: b.id,
            reason: failures.filter((f) => f.bundleId === b.id).map((f) => `${f.target}: ${f.reason}`).join('; ')
          }))
      };
    },
    removeBundles: removeAdded
  }, profile.bundles);
  return { result, failures, records, migrations, skipped, nothingPlaced, warnings };
}

/**
 * profile install - install a profile's bundles without activating it
 */
export class ProfileInstallCommand extends BaseProfileCommand {
  public static readonly paths = [['profile', 'install']];
  public static readonly usage = Command.Usage({
    description: 'Install a profile\'s bundles on configured targets without activating the profile.',
    category: 'Hub & Discovery',
    details: `
      Usage: ai-primitives-hub profile install <profile-id> [options]

      Installs every bundle of the profile as an ordinary install, recorded in
      the install record (workspace targets keep the older lockfile). The profile
      is not activated, active profiles stay active, and \`profile deactivate\`
      does not remove these bundles; use \`uninstall\` for that. When a required
      bundle cannot be installed, the bundles this command added are removed
      again and the command fails.

      Options:
        --hub <hub-id>           Hub ID containing the profile
        --target <name>          Comma-separated target names to limit the install
        --force                  Replace conflicting files, even ones another bundle owns
        --skip-unsupported       Install the items each target supports and list the rest instead of failing the bundle
        --dry-run                Preview changes without applying
        -o, --output <format>     Output format (text, json, yaml, ndjson)

      Examples:
        ai-primitives-hub profile install default
        ai-primitives-hub profile install default --target vscode
        ai-primitives-hub profile install default --dry-run
    `
  });

  public profileId = Option.String({ required: false });
  public targets = Option.String('--target');
  public force = Option.Boolean('--force', false);
  public skipUnsupported = Option.Boolean('--skip-unsupported', false);
  public dryRun = Option.Boolean('--dry-run', false);

  public async execute() {
    const { ctx, http, tokens } = this.commandContext;
    const fmt = (this.output ?? 'text') as OutputFormat;
    const built = buildHubMgr(ctx, http, tokens);

    const resolved = await resolveProfileAndTargets(ctx, fmt, built, 'install', this.profileId, this.hubId, this.targets);
    if (typeof resolved === 'number') {
      return resolved;
    }
    const { hubId, profile, targets } = resolved;

    if (this.dryRun) {
      formatOutput({
        ctx, command: 'profile.install', output: fmt, status: 'ok',
        data: {
          dryRun: true,
          hubId,
          profileId: profile.id,
          profileName: profile.name,
          bundles: profile.bundles.map((b) => b.id),
          targets: targets.map((t) => t.name)
        },
        textRenderer: (d) => `[dry-run] Would install the bundles of profile "${d.profileId}" from hub "${d.hubId}":\n`
          + `  Bundles: ${d.bundles.join(', ')}\n`
          + `  Targets: ${d.targets.join(', ')}\n`
          + 'Run without --dry-run to apply.\n'
      });
      return 0;
    }

    let run: ProfileInstallRunResult;
    try {
      run = await runProfileInstall(ctx, built, hubId, profile, targets, { force: this.force, skipUnsupported: this.skipUnsupported });
    } catch (err) {
      return failWith(ctx, fmt, 'profile', err instanceof RegistryError
        ? err
        : new RegistryError({
          code: 'FS.PROFILE_INSTALL_FAILED',
          message: `profile install: ${err instanceof Error ? err.message : String(err)}`,
          hint: 'Check that the targets and the install record are writable, remove any file named above, then re-run the command.',
          context: { hubId, profileId: profile.id }
        }));
    }
    const { result, failures, skipped, nothingPlaced, records, migrations } = run;
    if (!result.success) {
      return failWith(ctx, fmt, 'profile', requiredBundleMissingError(
        'install', hubId, profile.id, result.missingRequiredBundles ?? [], failures,
        result.removalError === undefined
          ? 'Bundles this command added were removed again'
          : `Removing the bundles this command added failed (${result.removalError}); remove those files manually`,
        { skipUnsupported: this.skipUnsupported }
      ));
    }

    const warnings = [...failures.map((f) => `${f.bundleId} (${f.target}): ${f.reason}`), ...run.warnings];
    const status = failures.length === 0 && skipped.length === 0 && nothingPlaced.length === 0 ? 'ok' : 'warning';
    formatOutput({
      ctx, command: 'profile.install', output: fmt, status,
      data: {
        hubId,
        profileId: profile.id,
        installed: result.installed,
        alreadyInstalled: result.alreadyInstalled,
        failures,
        ...(skipped.length > 0 ? { skipped } : {}),
        targets: targets.map((t) => t.name),
        records,
        ...(migrations.length > 0 ? { migrations } : {})
      },
      warnings: warnings.length > 0 ? warnings : undefined,
      textRenderer: (d) => `Installed the bundles of profile "${d.profileId}" from hub "${d.hubId}" (profile not activated):\n`
        + `  Installed: ${d.installed.map((b) => `${b.bundleId}@${b.version}`).join(', ') || 'none'}\n`
        + (d.alreadyInstalled.length > 0
          ? `  Already installed: ${d.alreadyInstalled.map((b) => `${b.bundleId}@${b.version}`).join(', ')}\n`
          : '')
        + `  Targets: ${d.targets.join(', ')}\n`
        + (d.failures.length > 0
          ? `  Failures:\n${d.failures.map((f) => `    - ${f.bundleId} (${f.target}): ${f.reason}\n`).join('')}`
          : '')
        + renderProfileSkipped(d.skipped)
        + (d.migrations ?? []).map((migration) => renderMigration(migration)).join('')
        + renderProfileRecordLines(d.records)
    });
    return failures.length === 0 ? 0 : 1;
  }
}

/**
 * profile deactivate - deactivate the active profile
 */
export class ProfileDeactivateCommand extends BaseProfileCommand {
  public static readonly paths = [['profile', 'deactivate']];
  public static readonly usage = Command.Usage({
    description: 'Deactivate the currently active profile.',
    category: 'Hub & Discovery',
    details: `
      Usage: ai-primitives-hub profile deactivate [options]

      Options:
        --dry-run                Preview changes without applying
        -o, --output <format>     Output format (text, json, yaml, ndjson)

      Examples:
        ai-primitives-hub profile deactivate
        ai-primitives-hub profile deactivate --dry-run
    `
  });

  public dryRun = Option.Boolean('--dry-run', false);

  public async execute() {
    const { ctx, http, tokens } = this.commandContext;
    const fmt = (this.output ?? 'text') as OutputFormat;
    const built = buildHubMgr(ctx, http, tokens);

    const allActive = await built.activations.listAll();
    const cur = allActive[0];
    if (!cur) {
      formatOutput({
        ctx, command: 'profile.deactivate', output: fmt, status: 'ok',
        data: { deactivated: null },
        textRenderer: () => 'No active profile.\n'
      });
      return 0;
    }

    if (this.dryRun) {
      formatOutput({
        ctx, command: 'profile.deactivate', output: fmt, status: 'ok',
        data: {
          dryRun: true,
          deactivated: { hubId: cur.hubId, profileId: cur.profileId },
          bundles: cur.syncedBundles
        },
        textRenderer: (d) => `[dry-run] Would deactivate profile "${d.deactivated?.profileId}" from hub "${d.deactivated?.hubId}":\n`
          + `  Bundles: ${d.bundles.join(', ')}\n`
          + 'Run without --dry-run to apply.\n'
      });
      return 0;
    }

    const targets = await loadTargets(ctx);
    const removed = await deactivateTrackedProfile(ctx, { store: built.hubs, activationStore: built.activations }, cur, targets);
    const warnings = [...removed.warnings, ...removed.unknown.map((kept) => unknownBundleWarning(kept))];

    formatOutput({
      ctx, command: 'profile.deactivate', output: fmt, status: warnings.length === 0 ? 'ok' : 'warning',
      data: {
        deactivated: { hubId: cur.hubId, profileId: cur.profileId },
        records: removed.records,
        unknown: removed.unknown,
        ...(removed.migrations.length > 0 ? { migrations: removed.migrations } : {})
      },
      warnings: warnings.length > 0 ? warnings : undefined,
      textRenderer: (d) => `Deactivated profile "${d.deactivated.profileId}".\n`
        + d.unknown.map((kept) => `  kept ${kept.bundleId} (${kept.target}): tool unknown, files kept\n`).join('')
        + (d.migrations ?? []).map((migration) => renderMigration(migration)).join('')
        + renderProfileRecordLines(d.records)
    });
    return 0;
  }
}

/**
 * profile create - create a new local profile
 */
export class ProfileCreateCommand extends BaseProfileCommand {
  public static readonly paths = [['profile', 'create']];

  public static readonly usage = Command.Usage({
    description: 'Create a new local profile in the default-local hub.',
    category: 'Hub & Discovery',
    details: `
      Usage: ai-primitives-hub profile create <profile-id> --name <name> [options]

      Examples:
        ai-primitives-hub profile create my-profile --name "My Profile" --description "A custom profile"
        ai-primitives-hub profile create dev-tools --name "Dev Tools" --bundles bundle1,bundle2

      Options:
        --name <name>           Profile display name (required)
        --description <text>   Profile description
        --bundles <list>        Comma-separated list of bundle IDs
        --hub <id>             Hub ID (defaults to default-local)
    `
  });

  public profileId = Option.String({ required: false });
  public name = Option.String('--name');
  public description = Option.String('--description');
  public bundles = Option.String('--bundles');

  public async execute() {
    const { ctx, http, tokens } = this.commandContext;
    const fmt = (this.output ?? 'text') as OutputFormat;
    const built = buildHubMgr(ctx, http, tokens);
    const mgr = built.mgr;

    if (!this.profileId) {
      return failWith(ctx, fmt, 'profile', new RegistryError({
        code: 'USAGE.MISSING_FLAG',
        message: 'profile create: <profile-id> is required'
      }));
    }

    if (!this.name) {
      return failWith(ctx, fmt, 'profile', new RegistryError({
        code: 'USAGE.MISSING_FLAG',
        message: 'profile create: --name is required'
      }));
    }

    const hubId = this.hubId ?? 'default-local';
    const bundleList = this.bundles ? this.bundles.split(',').map((b) => b.trim()) : [];

    const profileBundles: HubProfileBundle[] = bundleList.map((bundleId) => ({
      id: bundleId,
      version: 'latest',
      source: hubId,
      required: false
    }));

    const now = new Date().toISOString();
    const profile = await mgr.addProfile(hubId, {
      id: this.profileId,
      name: this.name,
      description: this.description ?? '',
      icon: '',
      active: false,
      createdAt: now,
      updatedAt: now,
      bundles: profileBundles
    });

    formatOutput({
      ctx, command: 'profile.create', output: fmt, status: 'ok',
      data: { hubId, profile: { id: profile.id, name: profile.name, bundles: profile.bundles.length } },
      textRenderer: (d) => `Created profile "${d.profile.id}" in hub "${d.hubId}" with ${String(d.profile.bundles)} bundle${d.profile.bundles === 1 ? '' : 's'}.\n`
    });
    return 0;
  }
}

const applyBundleRemovals = (bundles: HubProfileBundle[], spec: string): HubProfileBundle[] => {
  const result = [...bundles];
  for (const bundleId of spec.split(',').map((b) => b.trim())) {
    const idx = result.findIndex((b) => b.id === bundleId);
    if (idx !== -1) {
      result.splice(idx, 1);
    }
  }
  return result;
};

const applyBundleAdditions = (bundles: HubProfileBundle[], spec: string, hubId: string): HubProfileBundle[] => {
  const result = [...bundles];
  for (const bundleId of spec.split(',').map((b) => b.trim())) {
    if (!result.some((b) => b.id === bundleId)) {
      result.push({ id: bundleId, version: 'latest', source: hubId, required: false });
    }
  }
  return result;
};

/**
 * profile edit - edit an existing local profile
 */
export class ProfileEditCommand extends BaseProfileCommand {
  public static readonly paths = [['profile', 'edit']];

  public static readonly usage = Command.Usage({
    description: 'Edit an existing local profile (add/remove bundles, change description).',
    category: 'Hub & Discovery',
    details: `
      Usage: ai-primitives-hub profile edit <profile-id> [options]

      Examples:
        ai-primitives-hub profile edit my-profile --description "Updated description"
        ai-primitives-hub profile edit my-profile --add-bundles bundle1,bundle2
        ai-primitives-hub profile edit my-profile --remove-bundles bundle1,bundle2
        ai-primitives-hub profile edit my-profile --name "New Name"

      Options:
        --name <name>           New profile display name
        --description <text>   New profile description
        --add-bundles <list>    Comma-separated list of bundle IDs to add
        --remove-bundles <list> Comma-separated list of bundle IDs to remove
        --hub <id>             Hub ID (defaults to default-local)
    `
  });

  public profileId = Option.String({ required: false });
  public name = Option.String('--name');
  public description = Option.String('--description');
  public addBundles = Option.String('--add-bundles');
  public removeBundles = Option.String('--remove-bundles');

  public async execute() {
    const { ctx, http, tokens } = this.commandContext;
    const fmt = (this.output ?? 'text') as OutputFormat;
    const built = buildHubMgr(ctx, http, tokens);
    const mgr = built.mgr;

    if (!this.profileId) {
      return failWith(ctx, fmt, 'profile', new RegistryError({
        code: 'USAGE.MISSING_FLAG',
        message: 'profile edit: <profile-id> is required'
      }));
    }

    const hubId = this.hubId ?? 'default-local';

    const hubs = await mgr.listHubs();
    const hub = hubs.find((h) => h.id === hubId);
    if (!hub) {
      return failWith(ctx, fmt, 'profile', new RegistryError({
        code: 'USAGE.MISSING_FLAG',
        message: `profile edit: hub "${hubId}" not found`
      }));
    }

    const active = await mgr.getActiveHub();
    const profiles = active?.id === hubId ? active.config.profiles : [];
    const existingProfile = profiles.find((p) => p.id === this.profileId);

    if (!existingProfile) {
      return failWith(ctx, fmt, 'profile', new RegistryError({
        code: 'USAGE.MISSING_FLAG',
        message: `profile edit: profile "${this.profileId}" not found in hub "${hubId}"`
      }));
    }

    let updatedBundles = [...existingProfile.bundles];
    if (this.removeBundles) {
      updatedBundles = applyBundleRemovals(updatedBundles, this.removeBundles);
    }
    if (this.addBundles) {
      updatedBundles = applyBundleAdditions(updatedBundles, this.addBundles, hubId);
    }

    const updatedProfile = await mgr.addProfile(hubId, {
      ...existingProfile,
      name: this.name ?? existingProfile.name,
      description: this.description ?? existingProfile.description,
      bundles: updatedBundles,
      updatedAt: new Date().toISOString()
    });

    formatOutput({
      ctx, command: 'profile.edit', output: fmt, status: 'ok',
      data: { hubId, profile: { id: updatedProfile.id, name: updatedProfile.name, bundles: updatedProfile.bundles.length } },
      textRenderer: (d) => `Updated profile "${d.profile.id}" in hub "${d.hubId}" with ${String(d.profile.bundles)} bundle${d.profile.bundles === 1 ? '' : 's'}.\n`
    });
    return 0;
  }
}

/**
 * Shape accepted from a `<profile-id>.profile.yml` file — looser than
 * `HubProfile` since hand-authored YAML won't set bookkeeping fields.
 */
interface ProfileYamlFile {
  id?: string;
  name?: string;
  description?: string;
  icon?: string;
  bundles?: HubProfileBundle[];
}

/**
 * profile publish - inject a profile into a hub's config
 */
export class ProfilePublishCommand extends BaseProfileCommand {
  public static readonly paths = [['profile', 'publish']];

  public static readonly usage = Command.Usage({
    description: 'Publish a profile to a hub by injecting it into the hub\'s config.',
    category: 'Hub & Discovery',
    details: `
      Usage: ai-primitives-hub profile publish <profile-id> --hub <hub-id> [--file <path>]

      Examples:
        ai-primitives-hub profile publish my-profile --hub default-local
        ai-primitives-hub profile publish my-profile --hub default-local --file ./my-profile.yml

      Options:
        --hub <id>      Hub ID to publish to (required)
        --file <path>   Path to profile YAML file (defaults to <profile-id>.profile.yml)
    `
  });

  public profileId = Option.String({ required: false });
  public hubId = Option.String('--hub');
  public profileFile = Option.String('--file');

  public async execute() {
    const { ctx, http, tokens } = this.commandContext;
    const fmt = (this.output ?? 'text') as OutputFormat;
    const built = buildHubMgr(ctx, http, tokens);
    const mgr = built.mgr;

    if (!this.profileId) {
      return failWith(ctx, fmt, 'profile', new RegistryError({
        code: 'USAGE.MISSING_FLAG',
        message: 'profile publish: <profile-id> is required',
        hint: 'Run `ai-primitives-hub profile publish <id> --hub <hub-id>`'
      }));
    }

    if (!this.hubId) {
      return failWith(ctx, fmt, 'profile', new RegistryError({
        code: 'USAGE.MISSING_FLAG',
        message: 'profile publish: --hub <id> is required',
        hint: 'Run `ai-primitives-hub hub list` to see available hubs.'
      }));
    }

    const profilePath = this.profileFile ?? path.join(ctx.cwd(), `${this.profileId}.profile.yml`);
    if (!(await ctx.fs.exists(profilePath))) {
      return failWith(ctx, fmt, 'profile', new RegistryError({
        code: 'FS.NOT_FOUND',
        message: `Profile file not found: ${profilePath}`,
        hint: 'Export a profile first or provide --file <path>.'
      }));
    }

    const invalidProfile = (reason: string, cause?: Error): number => failWith(ctx, fmt, 'profile', new RegistryError({
      code: 'CONFIG.INVALID_PROFILE_YAML',
      message: `Profile file ${profilePath} ${reason}`,
      hint: 'Fix the YAML in the profile file, or export the profile again.',
      context: { file: profilePath },
      cause
    }));
    const profileYaml = await ctx.fs.readFile(profilePath);
    let parsed: ProfileYamlFile | undefined;
    try {
      parsed = yaml.load(profileYaml) as ProfileYamlFile | undefined;
    } catch (err) {
      return invalidProfile(`is not valid YAML: ${err instanceof Error ? err.message : String(err)}`, err instanceof Error ? err : undefined);
    }
    // Only a plain mapping is a profile: YAML can also yield lists and typed
    // values such as timestamps (a `Date`), which are objects too.
    const prototype: unknown = parsed !== null && typeof parsed === 'object' ? Object.getPrototypeOf(parsed) : undefined;
    if (!parsed || (prototype !== Object.prototype && prototype !== null)) {
      return invalidProfile('is empty or is not a YAML mapping');
    }

    const hubs = await mgr.listHubs();
    if (!hubs.some((h) => h.id === this.hubId)) {
      return failWith(ctx, fmt, 'profile', new RegistryError({
        code: 'HUB.NOT_FOUND',
        message: `Hub "${this.hubId}" not found`,
        hint: 'Run `ai-primitives-hub hub list` to see available hubs.'
      }));
    }

    const now = new Date().toISOString();
    await mgr.addProfile(this.hubId, {
      id: parsed.id ?? this.profileId,
      name: parsed.name ?? this.profileId,
      description: parsed.description ?? '',
      icon: parsed.icon ?? '',
      active: false,
      createdAt: now,
      updatedAt: now,
      bundles: parsed.bundles ?? []
    });

    formatOutput({
      ctx, command: 'profile.publish', output: fmt, status: 'ok',
      data: { profileId: this.profileId, hubId: this.hubId },
      textRenderer: (d) => `Published profile "${d.profileId}" to hub "${d.hubId}".\n`
    });
    return 0;
  }
}
