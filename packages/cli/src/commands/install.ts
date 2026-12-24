/**
 * `install` — install a bundle into a configured target.
 *
 * Final shape:
 *   ai-primitives-hub install <bundle>            (imperative)
 *   ai-primitives-hub install --lockfile <path>   (declarative from a lockfile)
 *
 * Lockfile integration uses `app`'s dict-based `Lockfile` (extension-compatible
 * schema, `bundles: Record<bundleId, LockfileBundleEntry>`) rather than the
 * reference branch's array-of-entries schema. There is no per-entry `target`
 * field — repository scope writes under the target's own layout base directory
 * (e.g. `.github/` for VS Code, `.kiro/` for Kiro; see `default-layouts.json`),
 * and user-scope installs get their own lockfile file
 * (`resolveUserConfigPaths(env).userLockfile`) rather than the project-root one.
 * `SourceDispatcher`/`GitHubBundleResolver` take a shared `GitHubApi` client
 * (built from `http`+`tokens` via `GitHubApiClient`) instead of separate
 * `http`/`tokens` fields.
 */
import {
  createHash,
} from 'node:crypto';
import * as path from 'node:path';
import {
  checksumFiles,
  emptyLockfile,
  FileTreeTargetWriter,
  githubRepoSlugForSource,
  type Lockfile,
  type LockfileBundleEntry,
  type LockfileSourceEntry,
  type MigrationReport,
  nothingPlacedWarning,
  planBundleWrite,
  planRecordEntries,
  readLockfile,
  type RecordInstallResult,
  removeSupersededFiles,
  resolveInstallSource,
  resolveUserConfigPaths,
  type SkippedBundleContent,
  TargetWriteCollisionError,
  TargetWriteConflictError,
  type TargetWriter,
  TargetWriteRejectedError,
  toLockfileBundleEntry,
  toLockfileSourceEntry,
  toRecordSource,
  TransformerRegistry,
  unsupportedContent,
  upsertBundleEntry,
  upsertSource,
  writeBundleForInstall,
  writeBundleSafely,
  writeLockfile,
} from '@ai-primitives-hub/app';
import type {
  BundleResolver,
  ExtractedFiles,
  GitHubApi,
  GitHubRepositoryTarget,
  GitHubSourceAuthCategory,
  HttpClient,
  HubSourceSpec,
  InstallDestinationConflict,
  RecordLevel,
  RegistrySource,
  RepositoryExclusion,
  Target,
  TokenProvider,
  ValidatedManifest,
} from '@ai-primitives-hub/core';
import {
  isRecordError,
  parseBundleSpec,
  validateManifest,
} from '@ai-primitives-hub/core';
import {
  ActiveHubStore,
  AnonymousCredentialProvider,
  ArtifactoryBundleDownloader,
  ArtifactoryEnvCredentialProvider,
  ArtifactoryHttpClient,
  AwesomeCopilotBundleResolver,
  createGitHubSourceAuthRuntime,
  defaultTokenProvider,
  GitHubApiClient,
  GitHubBundleResolver,
  type GitHubSourceAuthRuntime,
  HttpsBundleDownloader,
  HubStore,
  isGitHubAppAuthEnabled,
  NodeHttpClient,
  parseGitHubRepositoryTarget,
  readLocalBundle,
  type RepositoryCommitMode,
  RepositoryScopeWriter,
  RepositoryScopeWriterAdapter,
  SkillsBundleResolver,
  SourceDispatcher,
  StaticTokenProvider,
  ZipBundleExtractor,
} from '@ai-primitives-hub/infra';
import {
  bundleMcpOf,
  checkPlannedInstallMcp,
  checkRecordSourceHub,
  checkRepositoryInstallMcp,
  Command,
  configuredRecordSources,
  conflictingFilesContext,
  type Context,
  createHubManager,
  createLayoutLoader,
  declinedDestinations,
  declinedWarnings,
  DESTINATION_CONFLICT_HINT,
  destinationConflictHint,
  failWith,
  findProjectLockfile,
  finishRecordRun,
  formatOutput,
  inferTargetName,
  installDestinationWritePolicy,
  loadInquirer,
  loadTargets,
  lockfilePathForTarget,
  Option,
  type OutputFormat,
  overwriteWarnings,
  overwrittenOutput,
  overwrittenOutputWarnings,
  type PreparedRecordSelection,
  type PreparedRepositoryRecord,
  prepareOldFileOnly,
  prepareRecordForTarget,
  prepareRecordSelection,
  prepareUninstallForTarget,
  readTargetsSafely,
  recordedSkips,
  recordedSkipsOf,
  recordHubOf,
  recordOutputFields,
  recordPlannedInstall,
  recordRepositoryInstall,
  RegistryError,
  renderMigration,
  renderRecordLine,
  type RepositoryInstallToRecord,
  requireActiveHubOrFail,
  resolveCommandTarget,
  resolveEffectiveTarget,
  takingOverOwnedFiles,
  toCommandRecordError,
  tokensForRecordSource,
  unrecordedDestinationWritePolicy,
  validateInputs,
  writerEnv,
} from '../framework';

/**
 * Extract repo slug from a GitHub URL.
 * @param url GitHub URL (e.g., "https://github.com/owner/repo" or "owner/repo").
 * @returns Repo slug (e.g., "owner/repo").
 */
function extractRepoSlug(url: string): string {
  if (url.startsWith('https://github.com/')) {
    return url.replace('https://github.com/', '');
  }
  return url;
}

export interface SourceAwareInstallDependencies {
  githubApi: GitHubApi;
  downloadTokens: TokenProvider;
  repositoryTarget: GitHubRepositoryTarget;
  authenticationCategory: Exclude<GitHubSourceAuthCategory, 'unresolved'>;
}

export interface SourceAwareInstallDependencyCache {
  get(repoSlug: string, sourceConfig?: RegistrySource): Promise<SourceAwareInstallDependencies>;
}

function sourceSpecForInstall(
  repoSlug: string,
  sourceConfig: RegistrySource | undefined,
  target: GitHubRepositoryTarget
): HubSourceSpec {
  const sourceType = sourceConfig?.type === 'awesome-copilot' ? 'awesome-copilot' : 'github';
  const config = sourceConfig?.config ?? {};
  return {
    id: sourceConfig?.id ?? repoSlug,
    name: sourceConfig?.name ?? repoSlug,
    type: sourceType,
    url: sourceConfig?.url ?? `https://${target.host}/${target.owner}/${target.repository}`,
    owner: target.owner,
    repo: target.repository,
    branch: typeof config.branch === 'string' ? config.branch : 'main',
    ...(sourceType === 'awesome-copilot'
      ? { collectionsPath: typeof config.collectionsPath === 'string' ? config.collectionsPath : 'collections' }
      : {}),
    rawConfig: config
  };
}

async function sourceAwareInstallDependencies(
  repoSlug: string,
  sourceConfig: RegistrySource | undefined,
  http: HttpClient,
  ctx: Context,
  runtime: GitHubSourceAuthRuntime = createGitHubSourceAuthRuntime({ env: ctx.env, http })
): Promise<SourceAwareInstallDependencies> {
  const sourceUrl = sourceConfig?.url ?? `https://github.com/${repoSlug}`;
  const repositoryTarget = parseGitHubRepositoryTarget(sourceUrl);
  const sourceSpec = sourceSpecForInstall(repoSlug, sourceConfig, repositoryTarget);
  const report = await runtime.preflight([sourceSpec], {
    includeReleases: sourceConfig === undefined || sourceConfig.type === 'github',
    onLog: (message) => ctx.stderr.write(`[github preflight] ${message}\n`)
  });
  const decision = report.results[0];
  if (!report.valid || decision === undefined || decision.category === 'unresolved' || decision.target === undefined) {
    const code = decision?.errorCode ?? 'GH_SOURCE_PREFLIGHT_UNRESOLVED';
    throw new Error(`GitHub source preflight failed for ${sourceSpec.id}: ${code}`);
  }
  const downloadTokens = runtime.tokenProviderFor(decision.category) ?? new StaticTokenProvider('');
  return {
    githubApi: runtime.clientFor(decision.target, decision.category),
    downloadTokens,
    repositoryTarget: decision.target,
    authenticationCategory: decision.category
  };
}

function sourceAwareInstallDependencyKey(
  repoSlug: string,
  sourceConfig: RegistrySource | undefined
): string {
  const sourceUrl = sourceConfig?.url ?? `https://github.com/${repoSlug}`;
  const target = parseGitHubRepositoryTarget(sourceUrl);
  const config = sourceConfig?.config ?? {};
  return [
    target.host.toLowerCase(),
    target.owner.toLowerCase(),
    target.repository.toLowerCase(),
    sourceConfig?.type ?? 'github',
    typeof config.branch === 'string' ? config.branch : 'main',
    typeof config.collectionsPath === 'string' ? config.collectionsPath : 'collections'
  ].join('\u0000');
}

/**
 * Create a command-scoped cache for source-aware install dependencies.
 *
 * The App token cache is owned by the runtime's shared provider. Keeping the
 * runtime and preflight promises at command scope prevents every bundle in a
 * lockfile from repeating the same repository checks and minting a fresh
 * token for an already-seen source.
 * @param http HTTP client used by source preflight and resolvers.
 * @param ctx CLI context.
 * @param runtime Optional runtime seam for tests or advanced callers.
 */
export function createSourceAwareInstallDependencyCache(
  http: HttpClient,
  ctx: Context,
  runtime?: GitHubSourceAuthRuntime
): SourceAwareInstallDependencyCache {
  const sharedRuntime = runtime ?? createGitHubSourceAuthRuntime({ env: ctx.env, http });
  const entries = new Map<string, Promise<SourceAwareInstallDependencies>>();
  return {
    get: (repoSlug, sourceConfig) => {
      const key = sourceAwareInstallDependencyKey(repoSlug, sourceConfig);
      const existing = entries.get(key);
      if (existing !== undefined) {
        return existing;
      }
      const dependency = sourceAwareInstallDependencies(
        repoSlug,
        sourceConfig,
        http,
        ctx,
        sharedRuntime
      );
      entries.set(key, dependency);
      return dependency;
    }
  };
}

/**
 * Build a `GitHubApi` client shared by every GitHub-backed resolver in
 * a single command invocation.
 * @param http HTTP client.
 * @param tokens Token provider.
 * @param repositoryTarget
 * @param authenticationCategory
 * @returns GitHubApiClient instance.
 */
export function githubApiFor(
  http: HttpClient,
  tokens: TokenProvider,
  repositoryTarget?: GitHubRepositoryTarget,
  authenticationCategory?: GitHubSourceAuthCategory
): GitHubApiClient {
  return new GitHubApiClient(http, {
    tokenProvider: tokens,
    repositoryTarget,
    authenticationCategory
  });
}

/**
 * Install command options.
 */
export interface InstallOptions {
  output?: OutputFormat;
  /** Bundle id to install (imperative mode). */
  bundle?: string;
  /** Lockfile path (declarative mode). */
  lockfile?: string;
  /** Target name (resolved against `targets[]` in config). */
  target?: string;
  /**
   * Path to an already-built bundle directory. When set, the install
   * command bypasses resolve/download/extract and reads files from
   * the directory directly. Useful for dev workflows where the
   * user just ran `ai-primitives-hub bundle build`.
   */
  from?: string;
  /** Dry-run: validate + plan the install but write nothing. */
  dryRun?: boolean;
  /**
   * Comma-separated allowlist of target names this run is permitted
   * to write to. Defense-in-depth for CI; refuses any --target outside
   * the set even if the target is configured.
   */
  allowTarget?: string;
  /**
   * Optional source slug for the remote install path. When `<bundle>` is given without
   * `--from`, this resolves the bundle via `GitHubBundleResolver`.
   * Format: `owner/repo`. If omitted, the bundleSpec must carry
   * a sourceId of the same form (e.g. `install owner/repo:foo`).
   */
  source?: string;
  /**
   * Interactive mode: prompts user to select bundles from a list.
   */
  interactive?: boolean;
  /**
   * Dependency-injection seam for tests. Production callers leave this
   * undefined; the install command then constructs a `NodeHttpClient`. Tests pass a
   * recording HTTP client to avoid real sockets.
   */
  http?: HttpClient;
  /**
   * Dependency-injection seam for tests. Production callers leave this
   * undefined; the install command then constructs `defaultTokenProvider(ctx.env)`.
   */
  tokens?: TokenProvider;
  /**
   * Installation scope (user or repository).
   * Overrides target's scope if specified.
   */
  scope?: 'user' | 'repository';
  /**
   * Commit mode for repository scope.
   * Only applies when scope=repository.
   */
  commitMode?: RepositoryCommitMode;
  /**
   * Source configuration for resolver selection.
   * If provided, SourceDispatcher will select the appropriate resolver.
   */
  sourceConfig?: RegistrySource;
  /**
   * `owner/repo` of a GitHub source resolved from `--source`. When set,
   * the remote install checks the bundle id against the manifest with the
   * source-aware rule (accepting `{owner}-{repo}-{manifestId}` ids).
   */
  sourceRepoSlug?: string;
  /** Reuse source-aware preflight and token providers across bundle requests. */
  sourceAwareDependencyCache?: SourceAwareInstallDependencyCache;
  /**
   * Called with the installed version instead of printing the install's
   * own result, when one command installs several bundles and prints a
   * single summary (the interactive hub install).
   */
  onInstalled?: (installed: { version: string; warnings: string[]; overwritten?: InstallDestinationConflict[] }) => void;
  /**
   * Verbose mode: show detailed progress and error messages.
   */
  verbose?: boolean;
  /**
   * Install the items the target supports and list the rest instead of
   * failing. Off by default: an install is all-or-nothing.
   */
  skipUnsupported?: boolean;
  /** Allow replacement of existing files not currently owned by an install record. */
  force?: boolean;
}

/**
 * Text listing the content a partial install skipped, appended to the
 * install summary. Empty when nothing was skipped.
 * @param skipped Skipped content.
 * @returns The `Skipped:` block, or an empty string.
 */
const renderSkipped = (skipped: readonly SkippedBundleContent[]): string =>
  skipped.length === 0
    ? ''
    : 'Skipped:\n' + skipped.map((s) => `  - ${s.path}: ${s.reason}\n`).join('');

/**
 * Text listing the existing files a dry run with `--force` would replace.
 * @param overwritten From `overwrittenOutput`.
 * @returns The `Would replace:` block, or an empty string.
 */
const renderWouldReplace = (overwritten: ReturnType<typeof overwrittenOutput> | undefined): string =>
  overwritten === undefined || overwritten.length === 0
    ? ''
    : 'Would replace:\n' + overwritten.map((file) => {
      const why = file.reason === 'owned-by-another-bundle'
        ? `owned by ${file.previousOwner ?? 'another bundle'}`
        : (file.reason === 'modified-managed-file'
          ? `modified after ${file.previousOwner ?? 'the bundle'} installed it`
          : 'not in the install record');
      return `  - ${file.path} (${why})\n`;
    }).join('');

/**
 * Plan an install without writing, for `--dry-run`: the record and lockfile
 * are only read, never migrated. Fails as the install would, on files in
 * the way or on content the target cannot hold.
 * @param ctx CLI context.
 * @param opts Install options; `force` and `skipUnsupported` apply.
 * @param target Effective target.
 * @param files Extracted bundle files.
 * @param manifest Validated manifest.
 * @param bundleId Id the install would record.
 * @returns The files the install would write, the content it would skip, and the files `--force` would replace.
 * @throws {TargetWriteCollisionError} Two items would be one file and `--skip-unsupported` is not set.
 * @throws {TargetWriteConflictError} A file is in the way and `--force` is not set.
 * @throws {TargetWriteRejectedError} The target cannot hold some content and `--skip-unsupported` is not set, or none of it.
 */
async function planDryRunInstall(
  ctx: Context,
  opts: InstallOptions,
  target: Target,
  files: ExtractedFiles,
  manifest: ValidatedManifest,
  bundleId: string
): Promise<{ files: string[]; skipped: SkippedBundleContent[]; overwritten: ReturnType<typeof overwrittenOutput> }> {
  const force = opts.force === true;
  const recorded = await prepareUninstallForTarget(ctx, target, { dryRun: true });
  const conflictPolicy = recorded === undefined
    ? unrecordedDestinationWritePolicy(bundleId, manifest.version, force)
    : takingOverOwnedFiles(await installDestinationWritePolicy(recorded.service, recorded.locations, bundleId, manifest.version, force));
  const writer = createWriterFactory(ctx, opts)(target);
  const skipUnsupported = opts.skipUnsupported === true;
  const plan = await planBundleWrite(writer, target, files, manifest, { skipUnsupported, conflictPolicy });
  // The choices the install applies: files the user kept in place (unless --force), and items skipped before.
  const declined = new Set((force ? [] : await declinedDestinations(recorded, bundleId, manifest.version, target.type))
    .map((file) => path.resolve(file.path)));
  const skippedBefore = new Set(await recordedSkips(recorded, bundleId, manifest.version, target.type));
  // In the order the install checks them: two items on one file, then, stage by stage, files in the way and content the target cannot hold.
  if (!skipUnsupported && plan.collisions.length > 0) {
    throw new TargetWriteCollisionError(plan.collisions);
  }
  if (!skipUnsupported && declined.size === 0 && skippedBefore.size === 0 && plan.firstStop === 'unsupported') {
    throw new TargetWriteRejectedError(plan.skipped);
  }
  const conflicts = plan.conflicts.filter((conflict) => !declined.has(path.resolve(conflict.path)));
  if (conflicts.length > 0) {
    throw new TargetWriteConflictError(conflicts);
  }
  const planned = (plan.destinations ?? []).filter((destination) => !declined.has(path.resolve(destination)));
  if (!skipUnsupported) {
    const unexpected = plan.skipped.filter((bundlePath) => !skippedBefore.has(bundlePath));
    if (unexpected.length > 0) {
      throw new TargetWriteRejectedError(unexpected);
    }
  }
  // Nothing the target can hold is refused; files that are all declined are not.
  if (plan.skipped.length > 0 && (plan.destinations ?? []).length === 0) {
    throw new TargetWriteRejectedError(plan.skipped);
  }
  return { files: planned, skipped: unsupportedContent(target, plan.skipped), overwritten: overwrittenOutput(plan.overwritten) };
}

/**
 * Output warnings for the content a partial install skipped.
 * @param skipped Skipped content.
 * @returns One warning per skipped item, or `undefined` when none.
 */
const skippedWarnings = (skipped: readonly SkippedBundleContent[]): string[] | undefined =>
  skipped.length === 0 ? undefined : skipped.map((s) => `skipped ${s.path}: ${s.reason}`);

/**
 * Skipped-content warnings, then install-record warnings; `undefined` when there are none.
 * @param skipped Skipped content.
 * @param recordWarnings Warnings from the install record.
 */
/**
 * Hint for a failed install: how to get past a destination conflict, otherwise the given hint.
 * @param code - The error code.
 * @param otherwise - Hint for any other failure.
 * @param cause
 */
const installFailureHint = (code: string, otherwise: string, cause?: unknown): string => {
  if (cause instanceof TargetWriteCollisionError) {
    return cause.hint;
  }
  return code === 'BUNDLE.DESTINATION_CONFLICT' ? DESTINATION_CONFLICT_HINT : otherwise;
};

/** A bundle a lockfile replay did not install, why, and what to do. */
interface LockfileReplayFailure {
  bundleId: string;
  reason: string;
  hint?: string;
}

const installWarnings = (
  skipped: readonly SkippedBundleContent[],
  recordWarnings: readonly string[]
): string[] | undefined => {
  const all = [...(skippedWarnings(skipped) ?? []), ...recordWarnings];
  return all.length === 0 ? undefined : all;
};

/**
 * Command context for install/uninstall commands.
 */
interface CommandContext {
  ctx: Context;
  http?: HttpClient;
  tokens?: TokenProvider;
}

/**
 * Base class for install/uninstall commands.
 */
abstract class BaseInstallCommand extends Command {
  public commandContext: CommandContext = { ctx: null as unknown as Context };
  public output?: OutputFormat;
}

/**
 * Native clipanion class command for install.
 */
export class InstallCommand extends BaseInstallCommand {
  public static readonly paths = [['install']];

  public static readonly usage = Command.Usage({
    description: 'Install bundles to a configured target.',
    category: 'Install & Manage',
    details: `
      Usage: ai-primitives-hub install [options]

      Options:
        --from <path>           Path to an already-built bundle directory
        --lockfile <path>       Path to a lockfile for declarative installation
        --target <name>         Target name to install to
        --source <hub-id>       Hub ID to list bundles from (use with --interactive for selection)
        --interactive           Interactive mode: select bundles from a list
        --dry-run               Validate and plan without writing
        --scope <scope>         Installation scope (user or repository)
        --commit-mode <mode>    Commit mode for repository scope
        --skip-unsupported      Install the supported items and list the rest instead of failing
        --force                 Replace conflicting files, even ones another bundle owns
        --verbose               Show detailed progress and error messages
        -o, --output <format>  Output format (text, json, yaml, ndjson)

      Examples:
        ai-primitives-hub install --from <path> --target my-vscode
        ai-primitives-hub install --lockfile ai-primitives-hub.lock.json --target my-vscode
        ai-primitives-hub install --source amadeus-hub --interactive --target my-vscode
    `
  });

  public output = Option.String('-o', '--output') as OutputFormat | undefined;
  public from = Option.String('--from');
  public lockfile = Option.String('--lockfile');
  public target = Option.String('--target');
  public source = Option.String('--source');
  public interactive = Option.Boolean('--interactive', false);
  public dryRun = Option.Boolean('--dry-run');
  public scope = Option.String('--scope');
  public commitMode = Option.String('--commit-mode');
  public verbose = Option.Boolean('--verbose', false);
  public skipUnsupported = Option.Boolean('--skip-unsupported', false);
  public force = Option.Boolean('--force', false);
  public allowTarget = Option.String('--allow-target');
  public bundle = Option.String({ required: false }); // Optional positional argument

  public async execute(): Promise<number> {
    const { ctx } = this.commandContext;
    const http = this.commandContext.http ?? new NodeHttpClient();
    const tokens = this.commandContext.tokens ?? defaultTokenProvider(ctx.env);
    const fmt = (this.output ?? 'text');

    const opts: InstallOptions = {
      output: fmt,
      bundle: this.bundle,
      lockfile: this.lockfile,
      target: this.target,
      from: this.from,
      dryRun: this.dryRun,
      source: this.source,
      interactive: this.interactive,
      allowTarget: this.allowTarget,
      http,
      tokens,
      scope: this.scope as 'user' | 'repository' | undefined,
      commitMode: this.commitMode as RepositoryCommitMode | undefined,
      verbose: this.verbose,
      skipUnsupported: this.skipUnsupported,
      force: this.force
    };

    const typedTarget = opts.target !== undefined && opts.target.length > 0;
    let recordReplay: PreparedRecordSelection | undefined;
    try {
      recordReplay = await detectInstallContext(opts, ctx);
      if (recordReplay !== undefined) {
        // Each recorded tool maps to its own target; only a typed --target narrows the replay.
        let explicit: Target | undefined;
        if (typedTarget) {
          checkAllowTarget(opts.target as string, opts);
          explicit = await resolveCommandTarget(ctx, 'install', opts.target, opts);
        }
        return await performRecordReplay({ ctx, fmt, opts, prepared: recordReplay, explicit });
      }
    } catch (err) {
      if (err instanceof RegistryError) {
        return failWith(ctx, fmt, 'install', err);
      }
      throw err;
    }

    const { bundle: noBundle, lockfile: noLockfile } = validateInputs(opts, { flags: ['bundle', 'lockfile'] });
    if (noBundle && noLockfile && !opts.from && !opts.source) {
      return failWith(ctx, fmt, 'install', new RegistryError({
        code: 'USAGE.MISSING_FLAG',
        message: 'install: provide either <bundle-id> (imperative), --lockfile <path> (declarative), --from <path> (local directory), or --source <hub-id> (list bundles)',
        hint: 'Examples:\n'
          + '  ai-primitives-hub install --from <path> --target my-vscode\n'
          + '  ai-primitives-hub install --lockfile ai-primitives-hub.lock.json\n'
          + '  ai-primitives-hub install --source amadeus-hub --target my-vscode'
      }));
    }

    try {
      const targetName = await inferTargetName(ctx, opts.target);
      if (targetName !== undefined) {
        checkAllowTarget(targetName, opts);
      }
      const target = await resolveCommandTarget(ctx, 'install', targetName, opts);
      // The modes report the target they ran with, typed or inferred.
      const runOpts: InstallOptions = { ...opts, target: targetName };

      const mode = determineInstallMode(runOpts);
      if (mode === undefined) {
        return await performRemoteInstall(runOpts, target, ctx, fmt);
      }

      return await executeInstallMode(mode, runOpts, target, ctx, fmt);
    } catch (err) {
      if (err instanceof RegistryError) {
        return failWith(ctx, fmt, 'install', err);
      }
      throw err;
    }
  }
}

/**
 * Determine the installation mode based on options.
 * @param opts Install options.
 * @returns Installation mode.
 */
function determineInstallMode(opts: InstallOptions): 'local' | 'lockfile' | 'remote' | 'interactive' | 'list' | undefined {
  const { bundle: noBundle } = validateInputs(opts, { flags: ['bundle', 'lockfile'] });

  if (opts.source !== undefined && opts.source.length > 0 && noBundle) {
    return opts.interactive ? 'interactive' : 'list';
  }
  if (opts.from !== undefined && opts.from.length > 0) {
    return 'local';
  }
  if (opts.lockfile !== undefined && opts.lockfile.length > 0) {
    return 'lockfile';
  }
  return 'remote';
}

async function autoDetectHubSource(opts: InstallOptions, ctx: Context, userPaths: ReturnType<typeof resolveUserConfigPaths>): Promise<void> {
  if (!(await ctx.fs.exists(userPaths.root))) {
    return;
  }
  const activeStore = new ActiveHubStore(userPaths.activeHub, ctx.fs);
  const hubId = await activeStore.get();
  if (hubId === null) {
    return;
  }
  const store = new HubStore(userPaths.hubs, ctx.fs);
  if (await store.has(hubId)) {
    opts.source = hubId;
    opts.interactive = true;
  }
}

/**
 * Refuse `--dry-run` for a record replay, which migrates and writes.
 * @param opts Install options.
 * @throws {RegistryError} `USAGE.INVALID_FLAG` when `--dry-run` is set.
 */
function refuseDryRunReplay(opts: InstallOptions): void {
  if (opts.dryRun === true) {
    throw new RegistryError({
      code: 'USAGE.INVALID_FLAG',
      message: 'install: --dry-run cannot be used to replay an install record; a replay migrates older records and writes every recorded bundle',
      hint: 'Run `status` to see what is recorded, or install one bundle with install <bundle-id> --dry-run.'
    });
  }
}

/**
 * Detect install context from the project environment.
 * Fills in `opts.lockfile`, `opts.source` and `opts.interactive` when they can
 * be inferred without user input; the target is inferred later. A bare `install`
 * that finds a record or an old `prompt-registry` file at the git root replays it,
 * migrating the old file first.
 * @param opts Install options (mutated in-place).
 * @param ctx CLI context.
 * @returns The selected record to replay, or `undefined` for the other modes.
 * @throws {RegistryError} A `RECORD.*` error naming the file; nothing was written.
 */
async function detectInstallContext(opts: InstallOptions, ctx: Context): Promise<PreparedRecordSelection | undefined> {
  const { bundle: noBundle, lockfile: noLockfile } = validateInputs(opts, { flags: ['bundle', 'lockfile'] });
  const noExplicitSource = !opts.source || opts.source.length === 0;
  const noMode = noBundle && noLockfile && !opts.from && noExplicitSource;

  const userPaths = resolveUserConfigPaths(ctx.env);

  if (!noLockfile && noBundle && !opts.from) {
    const prepared = await prepareRecordSelection(ctx, { command: 'install', lockfile: opts.lockfile });
    if (prepared.selection.locations.length > 0) {
      // The replay changes the record: migrate its level first.
      refuseDryRunReplay(opts);
      return prepareRecordSelection(ctx, { command: 'install', lockfile: opts.lockfile, write: true });
    }
  }

  if (noMode && !opts.interactive) {
    const prepared = await prepareRecordSelection(ctx, { command: 'install', scope: opts.scope });
    const { selection } = prepared;
    // An old file at the git root is migrated first, then the record is replayed.
    const migratesOldFile = selection.level === 'repository' && selection.oldLockfile !== undefined;
    if (migratesOldFile || (await prepared.service.listEntries(selection.locations)).length > 0) {
      refuseDryRunReplay(opts);
      return prepareRecordSelection(ctx, { command: 'install', scope: opts.scope, write: true });
    }
    const found = await findProjectLockfile(ctx);
    if (found !== null) {
      opts.lockfile = found;
    }
  }

  if (noMode && (!opts.lockfile || opts.lockfile.length === 0)) {
    try {
      await autoDetectHubSource(opts, ctx, userPaths);
    } catch {
      // Ignore errors; proceed without auto-detected hub
    }
  }
  return undefined;
}

/**
 * Execute installation based on determined mode.
 * @param mode Installation mode.
 * @param opts Install options.
 * @param target Target configuration.
 * @param ctx CLI context.
 * @param fmt Output format.
 * @returns Exit code.
 */
async function executeInstallMode(
  mode: string,
  opts: InstallOptions,
  target: Target,
  ctx: Context,
  fmt: OutputFormat
): Promise<number> {
  switch (mode) {
    case 'interactive': {
      return await interactiveBundleSelection(opts, target, ctx, fmt);
    }
    case 'list': {
      return await listSourceBundles(opts, ctx, fmt);
    }
    case 'local': {
      return await performLocalInstall(opts, target, ctx, fmt);
    }
    case 'lockfile': {
      return await performLockfileInstall(opts, target, ctx, fmt);
    }
    default: {
      return await performRemoteInstall(await resolveRemoteSourceOption(opts, ctx), target, ctx, fmt);
    }
  }
}

/**
 * Resolve `install <bundle-id> --source <value>` for a remote install:
 * `<value>` is tried as a source id in the active hub, then as a hub id
 * (see `resolveInstallSource` in `app`), and only then as a GitHub
 * `owner/repo` slug.
 * @param opts Install options.
 * @param ctx CLI context.
 * @returns Options carrying the resolved source, or `opts` unchanged.
 * @throws {RegistryError} `BUNDLE.NOT_FOUND` when `<value>` matches nothing.
 */
async function resolveRemoteSourceOption(opts: InstallOptions, ctx: Context): Promise<InstallOptions> {
  const value = opts.source;
  if (opts.sourceConfig !== undefined || value === undefined || value.length === 0 || opts.bundle === undefined) {
    return opts;
  }
  let bundleId: string;
  try {
    bundleId = parseBundleSpec(opts.bundle).bundleId;
  } catch {
    return opts; // performRemoteInstall reports the invalid spec.
  }
  const source = await lookupHubSource(opts, ctx, value, bundleId);
  if (source !== null) {
    return {
      ...opts,
      source: extractRepoSlug(source.url),
      sourceConfig: source,
      sourceRepoSlug: githubRepoSlugForSource(source)
    };
  }
  if (value.includes('/')) {
    // `owner/repo` (or a URL): keep the historical GitHub-slug behavior.
    return opts;
  }
  throw new RegistryError({
    code: 'BUNDLE.NOT_FOUND',
    message: `install: --source "${value}" matched no source id in the active hub, no hub id, and is not a GitHub owner/repo`,
    hint: 'Run `ai-primitives-hub source list` or `ai-primitives-hub hub list` to see valid ids, or pass --source <owner/repo>.',
    context: { bundle: opts.bundle, source: value, tried: ['source id', 'hub id', 'GitHub owner/repo'] }
  });
}

/**
 * Hub lookup for {@link resolveRemoteSourceOption}. A hub configuration
 * that cannot be loaded is reported (`HUB.LOAD_FAILED`), except for an
 * `owner/repo` value, which never needs the hub.
 * @param opts Install options (HTTP/token seams).
 * @param ctx CLI context.
 * @param value `--source` value.
 * @param bundleId Bundle id being installed.
 * @returns Resolved source, or null.
 */
async function lookupHubSource(
  opts: InstallOptions,
  ctx: Context,
  value: string,
  bundleId: string
): Promise<RegistrySource | null> {
  try {
    return await resolveInstallSource(createHubManager({ ctx, http: opts.http, tokens: opts.tokens }), value, bundleId);
  } catch (err) {
    if (value.includes('/')) {
      return null; // `owner/repo`: fall back to the GitHub slug.
    }
    throw err;
  }
}

/**
 * Persist an install in the repository install record when one was prepared, otherwise in the old lockfile.
 * @param prepared The prepared record, or `undefined` for the old lockfile.
 * @param record What the install record gets.
 * @param legacy Writes the old lockfile entry and returns its path.
 * @param rollback
 */
const persistInstall = async (
  prepared: PreparedRepositoryRecord | undefined,
  record: RepositoryInstallToRecord,
  legacy: () => Promise<string>,
  rollback?: () => Promise<void>
): Promise<{ lockPath: string; warnings: string[] }> => {
  if (prepared === undefined) {
    return { lockPath: await legacy(), warnings: overwriteWarnings(record.overwritten) };
  }
  const recorded = await recordRepositoryInstall(prepared, record, rollback);
  return { lockPath: recorded.lockfile, warnings: recorded.warnings };
};

/**
 * Create a writer factory that routes to the appropriate
 * writer based on target scope.
 * - user scope → FileTreeTargetWriter
 * - repository scope → RepositoryScopeWriter
 * @param ctx CLI context.
 * @param opts Install options.
 * @param exclusion Where a `local-only` repository install lists its files; defaults to `<workspace>/.git/info/exclude`.
 * @returns Writer factory function.
 */
export const createWriterFactory = (
  ctx: Context,
  opts: InstallOptions,
  exclusion?: RepositoryExclusion
): (target: Target) => TargetWriter => {
  // Create transformer registry and hierarchical layout loader once per command.
  const transformerRegistry = TransformerRegistry.withBuiltIns();
  const layoutLoader = createLayoutLoader(ctx);

  return (target: Target): TargetWriter => {
    const effectiveTarget = resolveEffectiveTarget(ctx, target, opts);
    const scope = effectiveTarget.scope;
    const commitMode = effectiveTarget.commitMode ?? 'commit';
    const workspaceRoot = effectiveTarget.rootPath ?? ctx.cwd();

    // Copilot / VS Code repository scope still writes the .github tree and
    // supports commitMode / .git/info/exclude. Every other target uses the
    // data-driven FileTreeTargetWriter with its repository scope layout.
    const copilotLikeTargets = new Set<string>(['vscode', 'vscode-insiders', 'copilot-cli']);
    if (scope === 'repository' && copilotLikeTargets.has(effectiveTarget.type)) {
      const writer = new RepositoryScopeWriter({
        fs: ctx.fs,
        workspaceRoot,
        commitMode,
        exclusion
      });
      return new RepositoryScopeWriterAdapter(writer);
    }
    const transformer = transformerRegistry.getTransformer(effectiveTarget.type);
    return new FileTreeTargetWriter({
      fs: ctx.fs,
      env: writerEnv(ctx.env, scope),
      cwd: ctx.cwd(),
      transformer,
      layoutLoader
    });
  };
};

/**
 * List bundles from a hub source.
 * @param opts Install options.
 * @param ctx CLI context.
 * @param fmt Output format.
 * @returns Exit code.
 */
async function listSourceBundles(
  opts: InstallOptions,
  ctx: Context,
  fmt: OutputFormat
): Promise<number> {
  const hubId = opts.source as string;

  try {
    const mgr = createHubManager({ ctx });

    await mgr.syncHub(hubId);
    const active = await requireActiveHubOrFail(mgr, hubId, 'install', ctx, fmt);
    if (typeof active === 'number') {
      return active;
    }

    const bundles = active.config.profiles.flatMap((p: { bundles: { id: string; version: string; source: string }[] }) => p.bundles);
    formatOutput({
      ctx,
      command: 'install',
      output: fmt,
      status: 'ok',
      data: {
        hubId,
        bundles: bundles.map((b: { id: string; version: string; source: string }) => ({ id: b.id, version: b.version, source: b.source }))
      },
      textRenderer: (d) => `Available bundles in hub "${d.hubId}":\n`
        + d.bundles.map((b: { id: string; version: string; source: string }) => `  ${b.id}@${b.version} (source: ${b.source})`).join('\n')
        + '\n\nInstall with: ai-primitives-hub install <bundle-id> --source <hub-id> --target <target>\n'
    });
    return 0;
  } catch (err) {
    if (err instanceof RegistryError) {
      return failWith(ctx, fmt, 'install', err);
    }
    return failWith(ctx, fmt, 'install', new RegistryError({
      code: 'HUB.LOAD_FAILED',
      message: `Failed to load hub "${hubId}": ${err instanceof Error ? err.message : String(err)}`,
      cause: err instanceof Error ? err : undefined
    }));
  }
}

/**
 * The error an interactive install from a hub reports: a `RegistryError`
 * as thrown, anything else wrapped with the hub it was installing from.
 * @param hubId Hub the bundles were being selected from.
 * @param err What the interactive install threw.
 * @returns The error to report.
 */
function buildInstallError(hubId: string, err: unknown): RegistryError {
  if (err instanceof RegistryError) {
    return err;
  }
  return new RegistryError({
    code: 'HUB.INSTALL_FAILED',
    message: `install: interactive install from hub "${hubId}" failed: ${err instanceof Error ? err.message : String(err)}`,
    hint: 'Check the hub id (`ai-primitives-hub hub list`) and the hub configuration, then try again.',
    context: { hubId },
    cause: err instanceof Error ? err : undefined
  });
}

/**
 * Interactive bundle selection and installation.
 * @param opts Install options.
 * @param target Target configuration.
 * @param ctx CLI context.
 * @param fmt Output format.
 * @returns Exit code.
 */
async function interactiveBundleSelection(
  opts: InstallOptions,
  target: Target,
  ctx: Context,
  fmt: OutputFormat
): Promise<number> {
  const hubId = opts.source as string;

  try {
    const mgr = createHubManager({ ctx });
    await mgr.syncHub(hubId);
    const active = await requireActiveHubOrFail(mgr, hubId, 'install', ctx, fmt);
    if (typeof active === 'number') {
      return active;
    }

    // The active hub owns these sources.
    const sourceMap = buildSourceMap(active.config.sources.map((source) => ({ ...source, hubId: active.id })));
    const bundles = deduplicateBundles(active.config.profiles);
    const bundleChoices = buildBundleChoices(bundles);
    const selectedBundles = await promptBundleSelection(bundleChoices, bundles);

    if (selectedBundles.length === 0) {
      return 0;
    }

    previewInstallation(selectedBundles, target.name, ctx, fmt);
    const confirmed = await confirmInstallation(ctx);
    if (!confirmed) {
      return 0;
    }

    const { installed, failures, warnings, overwritten } = await installSelectedBundles(selectedBundles, sourceMap, opts, target, ctx, fmt);
    const failureLines = failures.map((f) => `${f.bundleId}: ${f.reason}`);
    if (installed.length === 0 && failures.length > 0) {
      return failWith(ctx, fmt, 'install', new RegistryError({
        code: 'HUB.INSTALL_FAILED',
        message: `install: none of the selected bundles from hub "${hubId}" could be installed: ${failureLines.join('; ')}`,
        hint: 'Check that each bundle\'s source is configured, reachable, and authenticated, then try again.',
        context: { hubId, failures }
      }));
    }

    formatOutput({
      ctx,
      command: 'install',
      output: fmt,
      status: failures.length === 0 && overwritten.length === 0 ? 'ok' : 'warning',
      data: {
        installed: installed.length,
        total: selectedBundles.length,
        bundles: installed,
        failures,
        ...(overwritten.length === 0 ? {} : { overwritten: overwrittenOutput(overwritten) })
      },
      warnings: failureLines.length + warnings.length > 0 ? [...warnings, ...failureLines] : undefined,
      textRenderer: (d) => `Installed ${d.installed}/${d.total} bundles\n`
        + (d.failures.length > 0
          ? `Failures:\n${d.failures.map((f) => `  - ${f.bundleId}: ${f.reason}\n`).join('')}`
          : '')
    });
    return failures.length === 0 ? 0 : 1;
  } catch (err) {
    return failWith(ctx, fmt, 'install', buildInstallError(hubId, err));
  }
}

function buildSourceMap(sources: RegistrySource[]): Map<string, RegistrySource> {
  const sourceMap = new Map<string, RegistrySource>();
  for (const source of sources) {
    sourceMap.set(source.id, source);
    sourceMap.set(source.name, source);
  }
  return sourceMap;
}

function deduplicateBundles(profiles: { bundles: { id: string; version: string; source: string }[] }[]): { id: string; version: string; source: string }[] {
  const allBundles = profiles.flatMap((p) => p.bundles);
  const seenBundleKeys = new Set<string>();
  return allBundles.filter((b) => {
    const key = `${b.id}::${b.source}`;
    if (seenBundleKeys.has(key)) {
      return false;
    }
    seenBundleKeys.add(key);
    return true;
  });
}

function buildBundleChoices(bundles: { id: string; version: string; source: string }[]): { name: string; value: string; short: string }[] {
  return bundles.map((b) => ({
    name: `${b.id}@${b.version} (source: ${b.source})`,
    value: b.id,
    short: b.id
  }));
}

async function promptBundleSelection(
  bundleChoices: { name: string; value: string; short: string }[],
  bundles: { id: string }[]
): Promise<{ id: string; version: string; source: string }[]> {
  const inquirer = await loadInquirer();
  const answers = await inquirer.prompt<{ selectedBundles: string[] }>([
    {
      type: 'checkbox',
      name: 'selectedBundles',
      message: 'Select bundles to install:',
      choices: bundleChoices,
      validate: (input: string[]) => input.length > 0 || 'Please select at least one bundle'
    }
  ]);

  const selectedBundleIds = answers.selectedBundles;
  return bundles.filter((b) => selectedBundleIds.includes(b.id)) as { id: string; version: string; source: string }[];
}

function previewInstallation(
  bundles: { id: string; version: string; source: string }[],
  targetName: string,
  ctx: Context,
  fmt: OutputFormat
): void {
  // Keep stdout a single document for structured output; the preview still shows on stderr.
  const out = fmt === 'text' ? ctx.stdout : ctx.stderr;
  out.write(`\nPreview: Installing ${bundles.length} bundle${bundles.length === 1 ? '' : 's'} to target "${targetName}"\n`);
  for (const b of bundles) {
    out.write(`  - ${b.id}@${b.version} (source: ${b.source})\n`);
  }
}

async function confirmInstallation(ctx: Context): Promise<boolean> {
  const inquirer = await loadInquirer();
  const confirm = await inquirer.prompt<{ proceed: boolean }>([
    {
      type: 'confirm',
      name: 'proceed',
      message: 'Proceed with installation?',
      default: true
    }
  ]);

  if (!confirm.proceed) {
    ctx.stdout.write('Installation cancelled.\n');
    return false;
  }
  return true;
}

/**
 * Install the bundles picked in the interactive hub install, one by one.
 * A failed bundle is recorded and the rest are still installed; nothing is
 * printed per bundle, so the caller reports one summary.
 * @param bundles Selected bundles.
 * @param sourceMap Hub sources by id and name.
 * @param opts Install options.
 * @param target Target to install onto.
 * @param ctx CLI context.
 * @param fmt Output format.
 * @returns The installed bundles with their version, and the failures with their reason.
 */
async function installSelectedBundles(
  bundles: { id: string; version: string; source: string }[],
  sourceMap: Map<string, RegistrySource>,
  opts: InstallOptions,
  target: Target,
  ctx: Context,
  fmt: OutputFormat
): Promise<{
  installed: { bundleId: string; version: string }[];
  failures: { bundleId: string; reason: string }[];
  warnings: string[];
  overwritten: InstallDestinationConflict[];
}> {
  const installed: { bundleId: string; version: string }[] = [];
  const failures: { bundleId: string; reason: string }[] = [];
  const warnings: string[] = [];
  const overwritten: InstallDestinationConflict[] = [];
  const sourceAwareDependencyCache = isGitHubAppAuthEnabled(ctx.env)
    ? createSourceAwareInstallDependencyCache(opts.http ?? new NodeHttpClient(), ctx)
    : undefined;
  for (const bundle of bundles) {
    const source = sourceMap.get(bundle.source);
    if (!source) {
      failures.push({ bundleId: bundle.id, reason: `source "${bundle.source}" not found in hub` });
      continue;
    }
    let version: string | undefined;
    const bundleOpts: InstallOptions = {
      ...opts,
      bundle: bundle.id,
      source: source.url,
      sourceConfig: source,
      sourceAwareDependencyCache,
      onInstalled: (result) => {
        version = result.version;
        warnings.push(...result.warnings);
        overwritten.push(...(result.overwritten ?? []));
      }
    };
    try {
      await performRemoteInstall(bundleOpts, target, ctx, fmt);
      installed.push({ bundleId: bundle.id, version: version ?? bundle.version });
    } catch (err) {
      failures.push({ bundleId: bundle.id, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return { installed, failures, warnings, overwritten };
}

/**
 * Check if target is in allowlist.
 * @param targetName Target name.
 * @param opts Install options.
 */
function checkAllowTarget(targetName: string, opts: InstallOptions): void {
  if (opts.allowTarget === undefined || opts.allowTarget.length === 0) {
    return;
  }
  const allowSet = new Set(
    opts.allowTarget.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
  );
  if (!allowSet.has(targetName)) {
    throw new RegistryError({
      code: 'USAGE.MISSING_FLAG',
      message: `install: target "${targetName}" is not in --allow-target=${opts.allowTarget}`,
      hint: 'Add it to --allow-target or unset the flag to allow any configured target.',
      context: { target: targetName, allowTarget: opts.allowTarget }
    });
  }
}

/**
 * Perform local install from directory.
 * @param opts Install options.
 * @param target Target configuration.
 * @param ctx CLI context.
 * @param fmt Output format.
 * @returns Exit code.
 */
async function performLocalInstall(
  opts: InstallOptions,
  target: Target,
  ctx: Context,
  fmt: OutputFormat
): Promise<number> {
  try {
    const effectiveTarget = resolveEffectiveTarget(ctx, target, opts);
    const files = await readLocalBundle(opts.from as string, ctx.fs);
    // No bundle id on the command line: accept the manifest id as-is.
    const manifest = validateManifest(files, {
      expectedId: opts.bundle !== undefined && opts.bundle.length > 0 ? opts.bundle : undefined,
      expectedVersion: undefined
    });
    if (opts.dryRun === true) {
      const planned = await planDryRunInstall(ctx, opts, effectiveTarget, files, manifest, manifest.id);
      formatOutput({
        ctx,
        command: 'install',
        output: fmt,
        status: planned.skipped.length === 0 && planned.overwritten.length === 0 ? 'ok' : 'warning',
        data: {
          dryRun: true,
          target: effectiveTarget.name,
          bundle: { id: manifest.id, version: manifest.version },
          files: planned.files,
          skipped: planned.skipped,
          ...(planned.overwritten.length === 0 ? {} : { overwritten: planned.overwritten })
        },
        textRenderer: (d) => `Dry run: would install ${d.bundle.id}@${d.bundle.version} `
          + `(${d.files.length} file${d.files.length === 1 ? '' : 's'}) into target "${d.target}".\n`
          + renderWouldReplace(d.overwritten)
          + renderSkipped(d.skipped)
      });
      return 0;
    }
    // Check the record files before the writer runs, so a RECORD.* error writes nothing.
    const prepared = await prepareRecordForTarget(ctx, effectiveTarget);
    const conflictPolicy = prepared === undefined
      ? unrecordedDestinationWritePolicy(manifest.id, manifest.version, opts.force === true)
      : takingOverOwnedFiles(await installDestinationWritePolicy(
        prepared.service, prepared.locations, manifest.id, manifest.version, opts.force === true
      ));
    // Files the user kept in place are left alone, unless --force replaces them.
    const declinedFiles = opts.force === true ? [] : await declinedDestinations(prepared, manifest.id, manifest.version, effectiveTarget.type);
    // Items the user skipped before are left out again, without the flag (#772).
    const skippedBefore = await recordedSkips(prepared, manifest.id, manifest.version, effectiveTarget.type);
    const mcp = bundleMcpOf(manifest, ctx.env);
    await checkRepositoryInstallMcp(prepared, { bundleId: manifest.id, version: manifest.version, tool: effectiveTarget.type, mcp });
    const writerFactory = createWriterFactory(ctx, opts, prepared?.exclusion);
    const writer = writerFactory(effectiveTarget);
    const { installableFiles: targetFiles, result, skipped, declined } = await writeBundleForInstall(
      writer,
      effectiveTarget,
      files,
      manifest,
      {
        skipUnsupported: opts.skipUnsupported === true, conflictPolicy, declinedPaths: declinedFiles.map((file) => file.path), recordedSkips: skippedBefore
      }
    );

    const localSourceId = `local-${path.basename(opts.from as string)}`;
    const localSourceUrl = path.resolve(ctx.cwd(), opts.from as string);
    const rollbackWritten = async (): Promise<void> => {
      await writer.rollback?.(effectiveTarget, result.written, result.rollbackSnapshots);
    };
    const { lockPath, warnings } = await persistInstall(prepared, {
      bundleId: manifest.id,
      version: manifest.version,
      tool: effectiveTarget.type,
      source: { sourceId: localSourceId, type: 'local', url: localSourceUrl },
      writtenPaths: result.written,
      bundle: { name: manifest.id, files },
      mcp,
      overwritten: result.overwritten,
      declined: declinedFiles.filter((file) => declined.includes(file.path)),
      skipped: recordedSkipsOf(skipped)
    }, async () => {
      const legacyLockPath = lockfilePathForTarget(ctx, effectiveTarget);
      const existing = await readLockfile(legacyLockPath, ctx.fs) ?? emptyLockfile('ai-primitives-hub-cli');
      const entry: LockfileBundleEntry = {
        version: manifest.version,
        sourceId: localSourceId,
        sourceType: 'local',
        installedAt: new Date().toISOString(),
        files: checksumFiles(targetFiles, result.writtenBundlePaths ?? targetFiles.keys(), result.installedPaths)
      };
      const previousFiles = existing.bundles[manifest.id]?.files;
      let nextLock = upsertBundleEntry(existing, manifest.id, entry);
      nextLock = upsertSource(nextLock, localSourceId, {
        type: 'local',
        url: localSourceUrl
      });
      try {
        await writeLockfile(legacyLockPath, nextLock, ctx.fs);
      } catch (cause) {
        await rollbackWritten();
        throw cause;
      }
      await removeSupersededFiles(writer, effectiveTarget, previousFiles, entry.files);
      return legacyLockPath;
    }, rollbackWritten);
    const nothingPlaced = nothingPlacedWarning(manifest, effectiveTarget.name, { written: result.written, skipped, declined }, mcp.servers !== undefined);
    if (nothingPlaced !== undefined) {
      warnings.push(nothingPlaced);
    }

    formatOutput({
      ctx,
      command: 'install',
      output: fmt,
      status: skipped.length === 0 && result.overwritten === undefined && nothingPlaced === undefined ? 'ok' : 'warning',
      data: {
        target: effectiveTarget.name,
        bundle: { id: manifest.id, version: manifest.version },
        written: result.written,
        skipped,
        ...(result.overwritten === undefined ? {} : { overwritten: overwrittenOutput(result.overwritten) }),
        ...(declined.length === 0 ? {} : { declined }),
        lockfile: lockPath,
        ...(prepared?.migration === undefined ? {} : { migration: prepared.migration })
      },
      warnings: installWarnings(skipped, [...warnings, ...declinedWarnings(declined)]),
      textRenderer: (d) => `Installed ${d.bundle.id}@${d.bundle.version} into target "${d.target}" `
        + `(${d.written.length} written, ${d.skipped.length} skipped). `
        + `Updated ${d.lockfile}.\n`
        + renderSkipped(d.skipped)
        + renderMigration(d.migration)
    });
    return 0;
  } catch (cause) {
    if (isRecordError(cause)) {
      throw cause;
    }
    const raw = (cause as { code?: string }).code;
    const code = raw !== undefined && /^(BUNDLE|FS|NETWORK|USAGE|CONFIG)\.[A-Z0-9_]+$/.test(raw)
      ? raw
      : 'INTERNAL.UNEXPECTED';
    throw new RegistryError({
      code,
      message: `install: ${(cause as Error).message}`,
      hint: installFailureHint(code, 'Run `ai-primitives-hub doctor` for environment diagnostics.', cause),
      context: { from: opts.from, ...conflictingFilesContext(cause) },
      cause: cause instanceof Error ? cause : undefined
    });
  }
}

/**
 * Perform lockfile-based install.
 * @param opts Install options.
 * @param target Target configuration.
 * @param ctx CLI context.
 * @param fmt Output format.
 * @returns Exit code.
 */
async function performLockfileInstall(
  opts: InstallOptions,
  target: Target,
  ctx: Context,
  fmt: OutputFormat
): Promise<number> {
  if (opts.skipUnsupported === true) {
    // Replay never rewrites lockfile entries, so a partial replay would
    // leave skipped files recorded as installed.
    throw new RegistryError({
      code: 'USAGE.INVALID_FLAG',
      message: 'install: --skip-unsupported cannot be used with --lockfile; lockfile replay installs every recorded bundle in full',
      hint: 'Install the bundle on its own: install <bundle-id> --skip-unsupported (or --from <dir>).'
    });
  }
  const effectiveTarget = resolveEffectiveTarget(ctx, target, opts);
  const lockfile = opts.lockfile as string;
  const lockPath = path.isAbsolute(lockfile)
    ? lockfile
    : path.join(ctx.cwd(), lockfile);
  const lock = await readLockfile(lockPath, ctx.fs) ?? emptyLockfile('ai-primitives-hub-cli');
  const prepared = await prepareRecordForTarget(ctx, effectiveTarget);
  const bundleIds = Object.keys(lock.bundles);
  const http = opts.http ?? new NodeHttpClient();
  const tokens = opts.tokens ?? defaultTokenProvider(ctx.env);
  const writerFactory = createWriterFactory(ctx, opts);
  const writer = writerFactory(effectiveTarget);
  const sourceAwareDependencyCache = isGitHubAppAuthEnabled(ctx.env)
    ? createSourceAwareInstallDependencyCache(http, ctx)
    : undefined;

  const { replayed, failures, overwritten } = await replayLockfileEntries({
    bundleIds,
    lock,
    http,
    tokens,
    writer,
    target: effectiveTarget,
    ctx,
    verbose: opts.verbose ?? false,
    force: opts.force === true,
    prepared,
    sourceAwareDependencyCache
  });
  // A repository's older lockfile moves into the install record before the replay; running the
  // command again then replays nothing, so a failed bundle has to be installed again instead.
  if (bundleIds.length > 0 && !(await ctx.fs.exists(lockPath))) {
    for (const failure of failures) {
      if (failure.hint !== undefined) {
        failure.hint = `${path.basename(lockPath)} was moved into the install record, so running this command again replays nothing. `
          + `Install ${failure.bundleId} again with \`install ${failure.bundleId} --force\` and its \`--source\` or \`--from\`; `
          + 'save any local edits first.';
      }
    }
  }

  const warnings = [...overwriteWarnings(overwritten), ...failures.map((f) => `${f.bundleId}: ${f.reason}`)];
  formatOutput({
    ctx,
    command: 'install',
    output: fmt,
    status: warnings.length === 0 ? 'ok' : 'warning',
    data: {
      lockfile: lockPath,
      target: effectiveTarget.name,
      replayPlanned: bundleIds.length,
      replayed,
      failures,
      ...(overwritten.length === 0 ? {} : { overwritten: overwrittenOutput(overwritten) })
    },
    warnings: warnings.length > 0 ? warnings : undefined,
    textRenderer: (d) => {
      let suffix: string;
      if (d.failures.length === 0) {
        suffix = '.\n';
      } else {
        const plural = d.failures.length === 1 ? '' : 's';
        suffix = `; ${d.failures.length} failure${plural}:\n`
          + d.failures.map((f) => `  - ${f.bundleId}: ${f.reason}\n${f.hint === undefined ? '' : `    hint: ${f.hint}\n`}`).join('');
      }
      return `Replay: ${d.replayed.length}/${d.replayPlanned} bundles installed `
        + `into target "${d.target}"` + suffix;
    }
  });
  return failures.length === 0 ? 0 : 1;
}

/** Inputs of {@link performRecordReplay}. */
interface RecordReplayRun {
  ctx: Context;
  fmt: OutputFormat;
  opts: InstallOptions;
  prepared: PreparedRecordSelection;
  /** The target named by `--target`; only it narrows the replay to one tool. */
  explicit?: Target;
}

/** A (bundle, tool) entry the replay did not restore, and why. */
interface ReplaySkip {
  bundleId: string;
  tool: string;
  reason: string;
  /** What to do, for a failure on the entry's destinations. */
  hint?: string;
}

/** What {@link performRecordReplay} reports. */
interface RecordReplayData {
  level: RecordLevel;
  records: string[];
  replayPlanned: number;
  replayed: { bundleId: string; tool: string; version: string; target: string }[];
  skipped: ReplaySkip[];
  needsReinstall: { bundleId: string; version: string }[];
  failures: ReplaySkip[];
  /** Files the replay replaced with `--force`. */
  overwritten?: ReturnType<typeof overwrittenOutput>;
  /** Bundles only in the old `prompt-registry.*` file, replayed with the old code. */
  oldFile?: OldFileReplay;
  /** What the migration run before the replay did. */
  migration?: MigrationReport;
}

/** What {@link replayOldFileOnly} reports for the old `prompt-registry.*` file. */
interface OldFileReplay {
  lockfile: string;
  /** Target the old-file bundles were replayed into; absent when none could be resolved. */
  target?: string;
  replayPlanned: number;
  replayed: string[];
  failures: LockfileReplayFailure[];
  /** Files the replay replaced with `--force`. */
  overwritten?: ReturnType<typeof overwrittenOutput>;
}

function renderRecordReplay(d: RecordReplayData): string {
  const lines = [
    `Replay: ${d.replayed.length}/${d.replayPlanned} entr${d.replayPlanned === 1 ? 'y' : 'ies'} installed.`,
    ...d.replayed.map((r) => `  ${r.bundleId}@${r.version} (${r.tool}) into target "${r.target}"`),
    ...d.needsReinstall.map((n) => `Needs reinstall: ${n.bundleId}@${n.version} (tool unknown)`),
    ...d.skipped.map((s) => `Skipped ${s.bundleId} (${s.tool}): ${s.reason}`),
    ...d.failures.flatMap((f) => [`Failed ${f.bundleId} (${f.tool}): ${f.reason}`, ...(f.hint === undefined ? [] : [`  hint: ${f.hint}`])])
  ];
  if (d.oldFile !== undefined) {
    const old = d.oldFile;
    lines.push(`Old file ${old.lockfile}: ${String(old.replayed.length)}/${String(old.replayPlanned)} bundle${old.replayPlanned === 1 ? '' : 's'} installed`
      + (old.target === undefined ? '.' : ` into target "${old.target}".`),
    ...old.failures.flatMap((f) => [`Failed ${f.bundleId}: ${f.reason}`, ...(f.hint === undefined ? [] : [`  hint: ${f.hint}`])]));
  }
  return lines.join('\n') + '\n' + renderMigration(d.migration) + renderRecordLine({ level: d.level, records: d.records });
}

/**
 * Reinstall every recorded entry at its recorded version with its mapped target, and record it again.
 * @param run Replay inputs.
 * @returns Exit code.
 * @throws {RegistryError} A `RECORD.*` error naming the file.
 */
async function performRecordReplay(run: RecordReplayRun): Promise<number> {
  const { ctx, fmt, opts, prepared, explicit } = run;
  if (opts.skipUnsupported === true) {
    throw new RegistryError({
      code: 'USAGE.INVALID_FLAG',
      message: 'install: --skip-unsupported cannot be used with a record replay; the replay installs every recorded entry in full',
      hint: 'Install the bundle on its own: install <bundle-id> --skip-unsupported (or --from <dir>).'
    });
  }
  const { selection, store, service, fs } = prepared;
  const http = opts.http ?? new NodeHttpClient();
  const tokens = opts.tokens ?? defaultTokenProvider(ctx.env);
  const cache = isGitHubAppAuthEnabled(ctx.env) ? createSourceAwareInstallDependencyCache(http, ctx) : undefined;
  // Local-only files go to the record's info/exclude, also in a git worktree.
  const writerFactory = createWriterFactory(ctx, opts, prepared.exclusion);
  // Every entry is mapped and its source gated before any fetch.
  const plan = await planRecordEntries({
    service,
    store,
    fs,
    selection,
    targets: await readTargetsSafely(loadTargets(ctx)),
    ...await configuredRecordSources(ctx),
    explicit,
    cwd: ctx.cwd(),
    holdingFile: 'first-holding'
  });
  const keptDeclined: string[] = [];
  const data: RecordReplayData = {
    ...await recordOutputFields(selection, fs),
    replayPlanned: plan.considered,
    replayed: [],
    skipped: plan.skipped,
    needsReinstall: plan.needsReinstall.map((row) => ({ bundleId: row.bundleId, version: row.version })),
    failures: [],
    ...(prepared.migration === undefined ? {} : { migration: prepared.migration })
  };
  // Every mapped target is checked against --allow-target before anything is fetched or written.
  for (const item of plan.items) {
    checkAllowTarget(resolveEffectiveTarget(ctx, item.target).name, opts);
  }
  const changes: RecordInstallResult[] = [];

  for (const item of plan.items) {
    const { bundleId, tool, entry } = item;
    const source = toLockfileSourceEntry(item.source);
    const target = resolveEffectiveTarget(ctx, item.target);
    let written: string[] = [];
    let rollbackCompleted = false;
    try {
      // No archive checksum in a record entry; recordInstall re-checksums the written files.
      const files = await fetchFilesForSource(
        source, bundleId, toLockfileBundleEntry(entry), http,
        tokensForRecordSource(tokens, item.fromRecordOnly), ctx, opts.verbose ?? false, item.fromRecordOnly ? undefined : cache
      );
      if (files === null) {
        data.failures.push({ bundleId, tool, reason: `failed to fetch files from ${source.type} source` });
        continue;
      }
      const manifest = validateManifest(files, {
        expectedId: source.type === 'artifactory' ? undefined : bundleId,
        expectedVersion: entry.version,
        sourceRepoSlug: githubRepoSlugForSource(source)
      });
      const mcp = bundleMcpOf(manifest, ctx.env, source.type === 'github' ? source.url : undefined);
      await checkPlannedInstallMcp(service, item, target, ctx, manifest.version, mcp);
      const conflictPolicy = takingOverOwnedFiles(await installDestinationWritePolicy(
        service,
        selection.locations,
        bundleId,
        manifest.version,
        opts.force === true
      ));
      const writer = writerFactory(target);
      // Files the user kept in place are left alone, unless --force replaces them.
      const declinedFiles = opts.force === true
        ? []
        : await declinedDestinations({ service, locations: selection.locations }, bundleId, manifest.version, item.tool);
      const { result, declined, skipped } = await writeBundleForInstall(writer, target, files, manifest, {
        conflictPolicy,
        declinedPaths: declinedFiles.map((file) => file.path),
        // Items the user skipped at install are left out again (#772).
        recordedSkips: await recordedSkips({ service, locations: selection.locations }, bundleId, manifest.version, item.tool)
      });
      keptDeclined.push(...declined);
      written = [...result.written];
      changes.push(await recordPlannedInstall(
        service, { ...item, sourceId: entry.sourceId, source, sourceType: source.type, hubId: item.source.hubId }, target, ctx, manifest.version, written, false,
        { name: manifest.id, files }, mcp, async () => {
          if (writer.rollback === undefined) {
            throw new Error('target writer does not support rollback after record persistence fails');
          }
          await writer.rollback(target, result.written, result.rollbackSnapshots);
          rollbackCompleted = true;
        }, result.overwritten, recordedSkipsOf(skipped)
      ));
      data.replayed.push({ bundleId, tool, version: manifest.version, target: target.name });
      if (result.overwritten !== undefined) {
        data.overwritten = [...(data.overwritten ?? []), ...overwrittenOutput(result.overwritten)];
      }
    } catch (cause) {
      if (isRecordError(cause)) {
        throw toCommandRecordError('install', cause, rollbackCompleted ? undefined : written);
      }
      const hint = destinationConflictHint(cause, true, 'a replay of this lockfile');
      data.failures.push({
        bundleId,
        tool,
        reason: cause instanceof Error ? cause.message : String(cause),
        ...(hint === undefined ? {} : { hint })
      });
    }
  }

  const warnings = [...plan.notes, ...await finishRecordRun(service, changes), ...declinedWarnings(keptDeclined)];

  // Bundles only in the old file replay with the old code; the record wins for the others.
  data.oldFile = await replayOldFileOnly(run, { http, tokens, cache });
  warnings.push(
    ...data.skipped.map((s) => `${s.bundleId} (${s.tool}): ${s.reason}`),
    ...data.needsReinstall.map((n) => `${n.bundleId}: needs reinstall`),
    ...data.failures.map((f) => `${f.bundleId} (${f.tool}): ${f.reason}`),
    ...overwrittenOutputWarnings(data.oldFile?.overwritten),
    ...(data.oldFile?.failures ?? []).map((f) => `${f.bundleId}: ${f.reason}`)
  );

  formatOutput({
    ctx,
    command: 'install',
    output: fmt,
    status: warnings.length === 0 ? 'ok' : 'warning',
    data,
    warnings: warnings.length === 0 ? undefined : warnings,
    textRenderer: renderRecordReplay
  });
  // Exit 1 when every planned entry was skipped.
  const nothingProcessed = data.replayPlanned > 0 && data.replayed.length === 0 && data.failures.length === 0
    && (data.oldFile === undefined || data.oldFile.replayed.length === 0);
  const failed = data.failures.length > 0 || (data.oldFile?.failures.length ?? 0) > 0;
  return failed || nothingProcessed ? 1 : 0;
}

/**
 * Replay the bundles only the old `prompt-registry.*` file has, with the old code and on that file.
 * They go to the `--target` or only configured target, else fail with the missing-target message.
 * @param run Replay inputs.
 * @param fetch HTTP client, token provider and source-aware dependency cache.
 * @param fetch.http HTTP client.
 * @param fetch.tokens Token provider.
 * @param fetch.cache Source-aware dependency cache, when GitHub App auth is on.
 * @returns What was replayed, or `undefined` when there is no old-file-only bundle.
 */
async function replayOldFileOnly(
  run: RecordReplayRun,
  fetch: { http: HttpClient; tokens: TokenProvider; cache?: SourceAwareInstallDependencyCache }
): Promise<OldFileReplay | undefined> {
  const { ctx, opts, prepared, explicit } = run;
  const old = await prepareOldFileOnly(ctx, prepared, { command: 'install', target: explicit, overrides: opts });
  if (old === undefined) {
    return undefined;
  }
  const { lockPath, lock, bundleIds } = old;
  if ('reason' in old) {
    return { lockfile: lockPath, replayPlanned: bundleIds.length, replayed: [], failures: bundleIds.map((bundleId) => ({ bundleId, reason: old.reason })) };
  }
  const { target } = old;
  const targetRecord = await prepareRecordForTarget(ctx, target);
  const { replayed, failures, overwritten } = await replayLockfileEntries({
    bundleIds,
    lock,
    http: fetch.http,
    tokens: fetch.tokens,
    writer: createWriterFactory(ctx, opts)(target),
    target,
    ctx,
    verbose: opts.verbose ?? false,
    force: opts.force === true,
    prepared: targetRecord,
    sourceAwareDependencyCache: fetch.cache
  });
  return {
    lockfile: lockPath,
    target: target.name,
    replayPlanned: bundleIds.length,
    replayed,
    failures,
    ...(overwritten.length === 0 ? {} : { overwritten: overwrittenOutput(overwritten) })
  };
}

/**
 * Perform remote install from GitHub.
 * @param opts Install options.
 * @param target Target configuration.
 * @param ctx CLI context.
 * @param fmt Output format.
 * @returns Exit code.
 */
async function performRemoteInstall(
  opts: InstallOptions,
  target: Target,
  ctx: Context,
  fmt: OutputFormat
): Promise<number> {
  try {
    const effectiveTarget = resolveEffectiveTarget(ctx, target, opts);
    const spec = parseBundleSpec(opts.bundle as string);
    const repoSlug = opts.source ?? spec.sourceId;
    if (repoSlug === undefined || repoSlug.length === 0) {
      throw new RegistryError({
        code: 'USAGE.MISSING_FLAG',
        message: 'install: a remote install needs --source <owner/repo> (or `install owner/repo:<bundleId>`).',
        hint: 'Examples:\n'
          + '  ai-primitives-hub install foo --source owner/repo --target my-vscode\n'
          + '  ai-primitives-hub install owner/repo:foo --target my-vscode\n'
          + '  ai-primitives-hub install foo --from <localDir> --target my-vscode'
      });
    }
    const http = opts.http ?? new NodeHttpClient();
    const tokens = opts.tokens ?? defaultTokenProvider(ctx.env);
    const isArtifactory = opts.sourceConfig?.type === 'artifactory';
    let githubApi: GitHubApi;
    let downloadTokens: TokenProvider;
    let repositoryTarget: GitHubRepositoryTarget | undefined;
    let authenticationCategory: Exclude<GitHubSourceAuthCategory, 'unresolved'> | undefined;
    if (isArtifactory) {
      githubApi = githubApiFor(http, tokens);
      downloadTokens = tokens;
    } else if (isGitHubAppAuthEnabled(ctx.env)) {
      const dependencies = opts.sourceAwareDependencyCache === undefined
        ? await sourceAwareInstallDependencies(repoSlug, opts.sourceConfig, http, ctx)
        : await opts.sourceAwareDependencyCache.get(repoSlug, opts.sourceConfig);
      githubApi = dependencies.githubApi;
      downloadTokens = dependencies.downloadTokens;
      repositoryTarget = dependencies.repositoryTarget;
      authenticationCategory = dependencies.authenticationCategory;
    } else {
      githubApi = githubApiFor(http, tokens);
      downloadTokens = tokens;
    }

    // Use SourceDispatcher to select the appropriate resolver based on source config.
    let resolver: BundleResolver;
    let downloader: HttpsBundleDownloader | ArtifactoryBundleDownloader;
    if (isArtifactory && opts.sourceConfig !== undefined) {
      const config = opts.sourceConfig.config ?? {};
      const credentialRef = typeof config.credentialRef === 'string' ? config.credentialRef : undefined;
      const credentials = config.authMode === 'bearer' && credentialRef !== undefined
        ? new ArtifactoryEnvCredentialProvider(ctx.env, credentialRef, opts.sourceConfig.url)
        : new AnonymousCredentialProvider();
      const artifactoryHttp = new ArtifactoryHttpClient(http, credentials, opts.sourceConfig.url);
      const dispatcher = new SourceDispatcher({
        githubApi, fs: ctx.fs, http,
        artifactoryCredentialProvider: () => credentials
      });
      resolver = dispatcher.resolverFor(opts.sourceConfig) as BundleResolver;
      downloader = new ArtifactoryBundleDownloader(artifactoryHttp);
    } else if (opts.sourceConfig) {
      const dispatcher = new SourceDispatcher({ githubApi, fs: ctx.fs });
      const selectedResolver = dispatcher.resolverFor(opts.sourceConfig);
      resolver = selectedResolver ?? new GitHubBundleResolver({ repoSlug, githubApi });
      downloader = new HttpsBundleDownloader(http, downloadTokens, repositoryTarget, authenticationCategory);
    } else {
      resolver = new GitHubBundleResolver({ repoSlug, githubApi });
      downloader = new HttpsBundleDownloader(http, downloadTokens, repositoryTarget, authenticationCategory);
    }
    const extractor = new ZipBundleExtractor();

    const installable = await resolver.resolve(spec);
    if (installable === null) {
      throw new RegistryError({
        code: 'BUNDLE.NOT_FOUND',
        message: `install: ${spec.bundleId} not found at ${repoSlug}`,
        hint: 'Check the source slug and that a release with the requested version + asset (bundle.zip) exists.',
        context: { spec, repoSlug }
      });
    }
    const dl = await downloader.download(installable);
    const files = await extractor.extract(dl.bytes);
    // A plain `owner/repo` source and a GitHub source resolved from
    // `--source` check the id source-aware. Artifactory uses the resolved
    // index entry and its published repository namespace.
    const sourceRepoSlug = installable.sourceRepoSlug ?? (opts.sourceConfig === undefined ? repoSlug : opts.sourceRepoSlug);
    const manifest = validateManifest(files, {
      expectedId: isArtifactory
        ? installable.ref.bundleId
        : (opts.sourceConfig === undefined || opts.sourceRepoSlug !== undefined ? spec.bundleId : undefined),
      sourceRepoSlug,
      expectedVersion: isArtifactory ? installable.ref.bundleVersion : (spec.bundleVersion === 'latest' ? undefined : spec.bundleVersion)
    });
    const lockKey = isArtifactory ? installable.ref.bundleId : manifest.id;
    if (opts.dryRun === true) {
      const planned = await planDryRunInstall(ctx, opts, effectiveTarget, files, manifest, lockKey);
      formatOutput({
        ctx,
        command: 'install',
        output: fmt,
        status: planned.skipped.length === 0 && planned.overwritten.length === 0 ? 'ok' : 'warning',
        data: {
          dryRun: true,
          target: effectiveTarget.name,
          bundle: { id: lockKey, version: manifest.version },
          source: { type: opts.sourceConfig?.type ?? 'github', repo: repoSlug, downloadUrl: installable.downloadUrl },
          sha256: dl.sha256,
          files: planned.files,
          skipped: planned.skipped,
          ...(planned.overwritten.length === 0 ? {} : { overwritten: planned.overwritten })
        },
        textRenderer: (d) => `Dry run: would install ${d.bundle.id}@${d.bundle.version} `
          + `from ${d.source.repo} (${d.files.length} file${d.files.length === 1 ? '' : 's'}) `
          + `into target "${d.target}".\n`
          + renderWouldReplace(d.overwritten)
          + renderSkipped(d.skipped)
      });
      return 0;
    }
    // Check the record files before the writer runs, so a RECORD.* error writes nothing.
    const prepared = await prepareRecordForTarget(ctx, effectiveTarget);
    // Optional hub metadata, looked up before any file is written; a failed lookup records no hub.
    const hub = prepared === undefined ? undefined : await recordHubOf(ctx, opts.sourceConfig).catch(() => undefined);
    // No configured source: the GitHub repository the bundle was resolved from.
    const recordSource = opts.sourceConfig === undefined
      ? { type: 'github', url: `https://github.com/${repoSlug}` }
      : toRecordSource(opts.sourceConfig, installable.ref.sourceId, hub);
    // A source recorded from another hub is refused before any file is written.
    await checkRecordSourceHub(prepared, { ...recordSource, sourceId: installable.ref.sourceId }, hub);
    const mcp = bundleMcpOf(manifest, ctx.env, `https://github.com/${repoSlug}`);
    await checkRepositoryInstallMcp(prepared, { bundleId: lockKey, version: manifest.version, tool: effectiveTarget.type, mcp });
    const conflictPolicy = prepared === undefined
      ? unrecordedDestinationWritePolicy(lockKey, manifest.version, opts.force === true)
      : takingOverOwnedFiles(await installDestinationWritePolicy(
        prepared.service,
        prepared.locations,
        lockKey,
        manifest.version,
        opts.force === true
      ));
    // Files the user kept in place are left alone, unless --force replaces them.
    const declinedFiles = opts.force === true ? [] : await declinedDestinations(prepared, lockKey, manifest.version, effectiveTarget.type);
    // Items the user skipped before are left out again, without the flag (#772).
    const skippedBefore = await recordedSkips(prepared, lockKey, manifest.version, effectiveTarget.type);
    const writerFactory = createWriterFactory(ctx, opts, prepared?.exclusion);
    const writer = writerFactory(effectiveTarget);
    const { installableFiles: targetFiles, result, skipped, declined } = await writeBundleForInstall(
      writer,
      effectiveTarget,
      files,
      manifest,
      {
        skipUnsupported: opts.skipUnsupported === true, conflictPolicy, declinedPaths: declinedFiles.map((file) => file.path), recordedSkips: skippedBefore
      }
    );
    // The old lockfile never kept a branch.
    const { branch: _branch, ...sourceDetails } = toLockfileSourceEntry(recordSource);
    const rollbackWritten = async (): Promise<void> => {
      await writer.rollback?.(effectiveTarget, result.written, result.rollbackSnapshots);
    };
    const { lockPath, warnings } = await persistInstall(prepared, {
      bundleId: lockKey,
      version: manifest.version,
      tool: effectiveTarget.type,
      source: { ...recordSource, sourceId: installable.ref.sourceId },
      ...(hub === undefined ? {} : { hub }),
      writtenPaths: result.written,
      bundle: { name: manifest.id, files },
      mcp,
      overwritten: result.overwritten,
      declined: declinedFiles.filter((file) => declined.includes(file.path)),
      skipped: recordedSkipsOf(skipped)
    }, async () => {
      const legacyLockPath = lockfilePathForTarget(ctx, effectiveTarget);
      const existing = await readLockfile(legacyLockPath, ctx.fs) ?? emptyLockfile('ai-primitives-hub-cli');
      const entry: LockfileBundleEntry = {
        version: manifest.version,
        sourceId: installable.ref.sourceId,
        sourceType: installable.ref.sourceType,
        checksum: dl.sha256,
        installedAt: new Date().toISOString(),
        files: checksumFiles(targetFiles, result.writtenBundlePaths ?? targetFiles.keys(), result.installedPaths)
      };
      const previousFiles = existing.bundles[lockKey]?.files;
      let nextLock = upsertBundleEntry(existing, lockKey, entry);
      nextLock = upsertSource(nextLock, installable.ref.sourceId, sourceDetails);
      try {
        await writeLockfile(legacyLockPath, nextLock, ctx.fs);
      } catch (cause) {
        await rollbackWritten();
        throw cause;
      }
      await removeSupersededFiles(writer, effectiveTarget, previousFiles, entry.files);
      return legacyLockPath;
    }, rollbackWritten);
    const nothingPlaced = nothingPlacedWarning(
      { id: lockKey, version: manifest.version }, effectiveTarget.name, { written: result.written, skipped, declined }, mcp.servers !== undefined
    );
    if (nothingPlaced !== undefined) {
      warnings.push(nothingPlaced);
    }

    if (opts.onInstalled !== undefined) {
      opts.onInstalled({ version: manifest.version, warnings, ...(result.overwritten === undefined ? {} : { overwritten: result.overwritten }) });
      return 0;
    }
    formatOutput({
      ctx,
      command: 'install',
      output: fmt,
      status: skipped.length === 0 && result.overwritten === undefined && nothingPlaced === undefined ? 'ok' : 'warning',
      data: {
        target: effectiveTarget.name,
        bundle: { id: lockKey, version: manifest.version },
        source: { type: opts.sourceConfig?.type ?? 'github', repo: repoSlug, sourceId: installable.ref.sourceId },
        sha256: dl.sha256,
        written: result.written,
        skipped,
        ...(result.overwritten === undefined ? {} : { overwritten: overwrittenOutput(result.overwritten) }),
        ...(declined.length === 0 ? {} : { declined }),
        lockfile: lockPath,
        ...(prepared?.migration === undefined ? {} : { migration: prepared.migration })
      },
      warnings: installWarnings(skipped, [...warnings, ...declinedWarnings(declined)]),
      textRenderer: (d) => `Installed ${d.bundle.id}@${d.bundle.version} from ${d.source.repo} `
        + `into target "${d.target}" (${d.written.length} written, ${d.skipped.length} skipped). `
        + `Updated ${d.lockfile}.\n`
        + renderSkipped(d.skipped)
        + renderMigration(d.migration)
    });
    return 0;
  } catch (cause) {
    if (cause instanceof RegistryError) {
      throw cause;
    }
    const raw = (cause as { code?: string }).code;
    const code = raw !== undefined && /^(BUNDLE|FS|NETWORK|USAGE|CONFIG)\.[A-Z0-9_]+$/.test(raw)
      ? raw
      : 'NETWORK.DOWNLOAD_FAILED';
    throw new RegistryError({
      code,
      message: `install: ${(cause as Error).message}`,
      hint: installFailureHint(code, 'Run `ai-primitives-hub doctor` for environment diagnostics, or use `--from <localDir>` to install a pre-built bundle.', cause),
      context: {
        mode: 'imperative-remote',
        bundle: opts.bundle,
        source: opts.source,
        target: opts.target,
        ...conflictingFilesContext(cause)
      },
      cause: cause instanceof Error ? cause : undefined
    });
  }
}

/**
 * Install a single bundle given an explicit source configuration.
 * Shared by `install --interactive` and `index search --install`.
 * @param bundleId Bundle ID to install.
 * @param sourceConfig Source configuration (hub source).
 * @param target Target to write into.
 * @param ctx CLI context.
 * @param http HTTP client.
 * @param tokens Token provider.
 * @param fmt Output format.
 * @returns Exit code.
 */
export async function installBundleWithSource(
  bundleId: string,
  sourceConfig: RegistrySource,
  target: Target,
  ctx: Context,
  http: HttpClient,
  tokens: TokenProvider,
  fmt: OutputFormat = 'text'
): Promise<number> {
  const opts: InstallOptions = {
    bundle: bundleId,
    source: extractRepoSlug(sourceConfig.url),
    sourceConfig,
    http,
    tokens
  };
  return performRemoteInstall(opts, target, ctx, fmt);
}

/**
 * Replay lockfile entries for installation.
 */
interface ReplayLockfileEntriesOptions {
  bundleIds: string[];
  lock: Lockfile;
  http: HttpClient;
  tokens: TokenProvider;
  writer: TargetWriter;
  target: Target;
  ctx: Context;
  verbose: boolean;
  force: boolean;
  prepared?: PreparedRepositoryRecord;
  sourceAwareDependencyCache?: SourceAwareInstallDependencyCache;
}

async function replayLockfileEntries(
  opts: ReplayLockfileEntriesOptions
): Promise<{ replayed: string[]; failures: LockfileReplayFailure[]; overwritten: InstallDestinationConflict[] }> {
  const {
    bundleIds,
    lock,
    http,
    tokens,
    writer,
    target,
    ctx,
    verbose,
    force,
    prepared,
    sourceAwareDependencyCache
  } = opts;
  const replayed: string[] = [];
  const failures: LockfileReplayFailure[] = [];
  const overwritten: InstallDestinationConflict[] = [];

  if (verbose) {
    ctx.stdout.write(`[verbose] Planning to replay ${bundleIds.length} bundles\n`);
  }

  for (const bundleId of bundleIds) {
    const entry = lock.bundles[bundleId];
    const result = await replaySingleEntry({
      bundleId,
      entry,
      sources: lock.sources,
      http,
      tokens,
      writer,
      target,
      ctx,
      verbose,
      force,
      prepared,
      sourceAwareDependencyCache
    });
    if (result.success) {
      replayed.push(bundleId);
      overwritten.push(...(result.overwritten ?? []));
    } else {
      failures.push({ bundleId, reason: result.reason, ...(result.hint === undefined ? {} : { hint: result.hint }) });
    }
  }

  return { replayed, failures, overwritten };
}

interface ReplaySingleEntryOptions {
  bundleId: string;
  entry: LockfileBundleEntry;
  sources: Record<string, LockfileSourceEntry>;
  http: HttpClient;
  tokens: TokenProvider;
  writer: TargetWriter;
  target: Target;
  ctx: Context;
  verbose: boolean;
  force: boolean;
  prepared?: PreparedRepositoryRecord;
  sourceAwareDependencyCache?: SourceAwareInstallDependencyCache;
}

async function replaySingleEntry(
  opts: ReplaySingleEntryOptions
): Promise<{ success: boolean; reason: string; hint?: string; overwritten?: InstallDestinationConflict[] }> {
  const {
    bundleId,
    entry,
    sources,
    http,
    tokens,
    writer,
    target,
    ctx,
    verbose,
    force,
    prepared,
    sourceAwareDependencyCache
  } = opts;
  const src = sources[entry.sourceId];
  if (src === undefined) {
    return handleMissingSource(bundleId, entry, verbose, ctx);
  }

  try {
    const files = await fetchFilesForSource(
      src,
      bundleId,
      entry,
      http,
      tokens,
      ctx,
      verbose,
      sourceAwareDependencyCache
    );
    if (files === null) {
      return handleFetchFailure(bundleId, src, verbose, ctx);
    }
    const overwritten = await validateAndWrite(files, bundleId, entry, writer, target, ctx, verbose, src, force, prepared);
    return { success: true, reason: '', ...(overwritten === undefined ? {} : { overwritten }) };
  } catch (cause) {
    return handleInstallError(bundleId, cause, verbose, ctx);
  }
}

async function validateAndWrite(
  files: Map<string, Uint8Array>,
  bundleId: string,
  entry: LockfileBundleEntry,
  writer: TargetWriter,
  target: Target,
  ctx: Context,
  verbose: boolean,
  src: LockfileSourceEntry,
  force: boolean,
  prepared?: PreparedRepositoryRecord
): Promise<InstallDestinationConflict[] | undefined> {
  const manifest = validateManifest(files, {
    expectedId: src.type === 'artifactory' ? undefined : bundleId,
    expectedVersion: entry.version,
    // Lockfile keys written by `profile activate` keep the hub's
    // `{owner}-{repo}-{manifestId}` id; match it against the source repo.
    sourceRepoSlug: githubRepoSlugForSource(src)
  });
  const conflictPolicy = prepared === undefined
    ? unrecordedDestinationWritePolicy(bundleId, manifest.version, force)
    : await installDestinationWritePolicy(prepared.service, prepared.locations, bundleId, manifest.version, force);
  const { result } = await writeBundleSafely(
    writer,
    target,
    files,
    manifest,
    conflictPolicy
  );
  if (verbose) {
    ctx.stdout.write(`[verbose] Successfully installed ${bundleId}\n`);
  }
  return result.overwritten;
}

function handleMissingSource(
  bundleId: string,
  entry: LockfileBundleEntry,
  verbose: boolean,
  ctx: Context
): { success: boolean; reason: string } {
  const reason = `source ${entry.sourceId} missing from lockfile.sources`;
  if (verbose) {
    ctx.stdout.write(`[verbose] Skipping ${bundleId}: ${reason}\n`);
  }
  return { success: false, reason };
}

function handleFetchFailure(
  bundleId: string,
  src: LockfileSourceEntry,
  verbose: boolean,
  ctx: Context
): { success: boolean; reason: string } {
  const reason = `failed to fetch files from ${src.type} source`;
  if (verbose) {
    ctx.stdout.write(`[verbose] Skipping ${bundleId}: ${reason}\n`);
  }
  return { success: false, reason };
}

function handleInstallError(
  bundleId: string,
  cause: unknown,
  verbose: boolean,
  ctx: Context
): { success: boolean; reason: string; hint?: string } {
  const reason = (cause as Error).message;
  if (verbose) {
    ctx.stdout.write(`[verbose] Failed to install ${bundleId}: ${reason}\n`);
  }
  const hint = destinationConflictHint(cause, false, 'a replay of this lockfile');
  return { success: false, reason, ...(hint === undefined ? {} : { hint }) };
}

/**
 * Fetch a bundle's extracted files from a lockfile source entry —
 * dispatches on `src.type` (`local`, or `github`/AwesomeCopilot via
 * `entry.sourceId`'s prefix) and resolves/downloads/extracts
 * accordingly. Shared by lockfile replay (`replaySingleEntry`) and
 * `profile.ts`'s bundle activation loop.
 * @param src Lockfile source entry describing where to fetch from.
 * @param bundleId Bundle id to fetch.
 * @param entry Lockfile bundle entry — only `.version`/`.sourceId` are read.
 * @param http HTTP client.
 * @param tokens Token provider.
 * @param ctx CLI context.
 * @param verbose Whether to write `[verbose]` progress lines to stdout.
 * @param sourceAwareDependencyCache Optional command-scoped source-aware cache.
 * @returns The extracted files, or `null` if the bundle couldn't be resolved/fetched.
 * @throws {RegistryError} `CONFIG.UNSUPPORTED_SOURCE_TYPE` for a source type it cannot install from.
 */
export async function fetchFilesForSource(
  src: LockfileSourceEntry,
  bundleId: string,
  entry: LockfileBundleEntry,
  http: HttpClient,
  tokens: TokenProvider,
  ctx: Context,
  verbose: boolean,
  sourceAwareDependencyCache?: SourceAwareInstallDependencyCache
): Promise<Map<string, Uint8Array> | null> {
  if (src.type === 'local') {
    if (verbose) {
      ctx.stdout.write(`[verbose] Reading local bundle from ${src.url}\n`);
    }
    const files = await readLocalBundle(src.url, ctx.fs);
    return new Map(files);
  }
  if (src.type === 'local-awesome-copilot' || src.type === 'local-skills') {
    const resolver = new SourceDispatcher({ fs: ctx.fs }).resolverFor({
      id: entry.sourceId, name: entry.sourceId, type: src.type, url: src.url,
      enabled: true, priority: 0,
      config: { collectionsPath: src.collectionsPath }
    });
    const installable = await resolver?.resolve({ bundleId, bundleVersion: entry.version });
    if (installable?.inlineBytes === undefined) {
      if (verbose) {
        ctx.stdout.write(`[verbose] No ${src.type === 'local-skills' ? 'skill' : 'collection'} ${bundleId} in ${src.url}\n`);
      }
      return null;
    }
    return new Map(await new ZipBundleExtractor().extract(installable.inlineBytes));
  }
  if (src.type === 'artifactory') {
    const sourceConfig: RegistrySource = {
      id: entry.sourceId, name: entry.sourceId, type: 'artifactory', url: src.url,
      enabled: true, priority: 0,
      config: {
        ...(src.indexFile ? { indexFile: src.indexFile } : {}),
        ...(src.authMode ? { authMode: src.authMode } : {}),
        ...(src.credentialRef ? { credentialRef: src.credentialRef } : {})
      }
    };
    const credentialRef = src.credentialRef;
    const credentials = src.authMode === 'bearer' && credentialRef !== undefined
      ? new ArtifactoryEnvCredentialProvider(ctx.env, credentialRef, src.url)
      : new AnonymousCredentialProvider();
    const artifactoryHttp = new ArtifactoryHttpClient(http, credentials, src.url);
    const dispatcher = new SourceDispatcher({ githubApi: githubApiFor(http, tokens), fs: ctx.fs, http, artifactoryCredentialProvider: () => credentials });
    const resolver = dispatcher.resolverFor(sourceConfig);
    if (resolver === null) {
      return null;
    }
    const installable = await resolver.resolve({ bundleId, bundleVersion: entry.version });
    if (installable === null) {
      return null;
    }
    const dl = await new ArtifactoryBundleDownloader(artifactoryHttp).download(installable);
    if (entry.checksum !== undefined && dl.sha256 !== entry.checksum) {
      return null;
    }
    const files = new Map(await new ZipBundleExtractor().extract(dl.bytes));
    validateManifest(files, {
      expectedId: installable.ref.bundleId,
      expectedVersion: installable.ref.bundleVersion,
      sourceRepoSlug: installable.sourceRepoSlug
    });
    return files;
  }
  if (src.type === 'github' || src.type === 'skills' || src.type === 'awesome-copilot') {
    // Check if this is an awesome-copilot source (detected by sourceId prefix)
    const isAwesomeCopilot = src.type === 'awesome-copilot'
      || bundleId.startsWith('awesome-copilot-')
      || entry.sourceId.startsWith('awesome-copilot-');
    const sourceConfig: RegistrySource = {
      id: entry.sourceId,
      name: entry.sourceId,
      type: isAwesomeCopilot ? 'awesome-copilot' : (src.type === 'skills' ? 'skills' : 'github'),
      url: src.url,
      enabled: true,
      priority: 0,
      config: {
        branch: src.branch,
        collectionsPath: src.collectionsPath
      }
    };
    const repoSlug = extractRepoSlug(src.url);
    let githubApi: GitHubApi;
    let downloadTokens = tokens;
    let repositoryTarget: GitHubRepositoryTarget | undefined;
    let authenticationCategory: Exclude<GitHubSourceAuthCategory, 'unresolved'> | undefined;
    if (isGitHubAppAuthEnabled(ctx.env)) {
      const dependencies = sourceAwareDependencyCache === undefined
        ? await sourceAwareInstallDependencies(repoSlug, sourceConfig, http, ctx)
        : await sourceAwareDependencyCache.get(repoSlug, sourceConfig);
      githubApi = dependencies.githubApi;
      downloadTokens = dependencies.downloadTokens;
      repositoryTarget = dependencies.repositoryTarget;
      authenticationCategory = dependencies.authenticationCategory;
    } else {
      githubApi = githubApiFor(http, tokens);
    }
    if (verbose) {
      ctx.stdout.write(`[verbose] Resolving ${bundleId}@${entry.version} from ${repoSlug} (${sourceConfig.type})\n`);
    }

    if (isAwesomeCopilot) {
      const acResolver = new AwesomeCopilotBundleResolver({
        repoSlug,
        githubApi,
        branch: src.branch,
        collectionsPath: src.collectionsPath
      });
      const acInstallable = await acResolver.resolve({ bundleId, bundleVersion: entry.version });
      if (acInstallable?.inlineBytes === undefined) {
        if (verbose) {
          ctx.stdout.write(`[verbose] AwesomeCopilot resolver returned null or no inline bytes for ${bundleId}@${entry.version}\n`);
        }
        return null;
      }
      if (verbose) {
        ctx.stdout.write(`[verbose] Using inline bundle from AwesomeCopilot resolver\n`);
      }
      const acFiles = await new ZipBundleExtractor().extract(acInstallable.inlineBytes);
      return new Map(acFiles);
    }

    if (src.type === 'skills') {
      const skill = await new SkillsBundleResolver({ repoSlug, ref: src.branch, githubApi })
        .resolve({ bundleId, bundleVersion: entry.version });
      if (skill?.inlineBytes === undefined) {
        if (verbose) {
          ctx.stdout.write(`[verbose] No skill ${bundleId} in ${repoSlug}\n`);
        }
        return null;
      }
      // A lockfile entry locks the skill's packed bytes, as for a release archive.
      const sha256 = createHash('sha256').update(skill.inlineBytes).digest('hex');
      if (entry.checksum !== undefined && sha256 !== entry.checksum) {
        if (verbose) {
          ctx.stdout.write(`[verbose] SHA256 mismatch: expected ${entry.checksum}, got ${sha256}\n`);
        }
        return null;
      }
      return new Map(await new ZipBundleExtractor().extract(skill.inlineBytes));
    }

    // Use GitHub resolver for regular github sources
    const resolver = new GitHubBundleResolver({ repoSlug, githubApi });
    const downloader = new HttpsBundleDownloader(http, downloadTokens, repositoryTarget, authenticationCategory);
    const installable = await resolver.resolve({ bundleId, bundleVersion: entry.version });
    if (installable === null) {
      if (verbose) {
        ctx.stdout.write(`[verbose] Resolver returned null for ${bundleId}@${entry.version}\n`);
      }
      return null;
    }
    if (verbose) {
      ctx.stdout.write(`[verbose] Downloading from ${installable.downloadUrl}\n`);
    }
    const dl = await downloader.download(installable);
    if (entry.checksum !== undefined && dl.sha256 !== entry.checksum) {
      if (verbose) {
        ctx.stdout.write(`[verbose] SHA256 mismatch: expected ${entry.checksum}, got ${dl.sha256}\n`);
      }
      return null;
    }
    if (verbose) {
      ctx.stdout.write(`[verbose] Extracting bundle\n`);
    }
    const files = await new ZipBundleExtractor().extract(dl.bytes);
    return new Map(files);
  }
  throw new RegistryError({
    code: 'CONFIG.UNSUPPORTED_SOURCE_TYPE',
    message: `bundles from "${src.type}" sources cannot be installed by profile install, profile activate or record replay`,
    hint: 'Supported source types: local, local-awesome-copilot, local-skills, github, awesome-copilot, skills, artifactory.',
    context: { sourceType: src.type, sourceUrl: src.url, bundleId }
  });
}
