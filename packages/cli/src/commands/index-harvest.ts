/**
 * `index harvest` — fetch hub-config + walk every source + write a
 * primitive index.
 *
 * Heavy lifting lives in `harvestHub` (`@ai-primitives-hub/infra`'s
 * `harvest/hub-harvester.ts`); this command only adapts options + emits
 * the canonical envelope.
 * @module commands/index-harvest
 */
import * as path from 'node:path';
import {
  canonicalizeIndexHubId,
  createEmbeddingProvider,
  getSearchProfile,
  indexSourceIds,
  resolveUserConfigPaths,
} from '@ai-primitives-hub/app';
import {
  ActiveHubStore,
  AppStoragePrimitiveIndexStore,
  harvestHub as defaultHarvestHub,
  GitHubSourcePreflightError,
  type HubHarvestPipelineOptions,
  type HubHarvestPipelineResult,
  HubStore,
  isVectorEncoding,
  openSearchIndex,
  VECTOR_ENCODINGS,
  XdgAppStorage,
} from '@ai-primitives-hub/infra';
import {
  Command,
  type Context,
  failWith,
  formatOutput,
  Option,
  type OutputFormat,
  RegistryError,
} from '../framework';

/**
 * Populate hub source fields on `cmd` from the currently active hub
 * when the user hasn't provided them explicitly.
 *
 * Falls back to the legacy `prompt-registry` config directory so the
 * `ai-primitives-hub` CLI can reuse an active hub configured by the
 * `gh prompt-registry` extension.
 * @param cmd Command instance (mutated).
 * @param cmd.hubRepo
 * @param cmd.hubId
 * @param cmd.hubBranch
 * @param cmd.hubConfigFile
 * @param ctx CLI context.
 */
async function autoDetectHubFromActive(
  cmd: { hubRepo?: string; hubBranch?: string; hubConfigFile?: string; hubId?: string },
  ctx: Context
): Promise<void> {
  try {
    const userPaths = resolveUserConfigPaths(ctx.env);

    // Legacy fallback: `gh prompt-registry` stores active hubs under
    // `~/.config/prompt-registry`; reuse them when the new CLI has no active hub.
    const legacyRoot = path.join(path.dirname(userPaths.root), 'prompt-registry');
    const candidates = [
      { activeHub: userPaths.activeHub, hubs: userPaths.hubs },
      { activeHub: path.join(legacyRoot, 'active-hub.json'), hubs: path.join(legacyRoot, 'hubs') }
    ];

    for (const candidate of candidates) {
      const activeId = await new ActiveHubStore(candidate.activeHub, ctx.fs).get();
      if (activeId === null) {
        continue;
      }
      const saved = await new HubStore(candidate.hubs, ctx.fs).load(activeId);
      const hubConfigFile = path.join(candidate.hubs, `${activeId}.yml`);
      cmd.hubId = cmd.hubId ?? activeId;
      applyHubRef(cmd, saved.reference, hubConfigFile);
      return;
    }
  } catch {
    // If detection fails for any reason, fall through to the explicit error below.
  }
}

/**
 * Apply a loaded hub reference to the command's hub source fields.
 * @param cmd Command instance (mutated).
 * @param cmd.hubRepo
 * @param cmd.hubBranch
 * @param cmd.hubConfigFile
 * @param hubRef Loaded hub reference.
 * @param hubRef.type
 * @param hubRef.location
 * @param hubRef.ref
 * @param hubRef.configFile
 * @param hubConfigFile Absolute path to the locally cached hub config YAML.
 */
function applyHubRef(
  cmd: { hubRepo?: string; hubBranch?: string; hubConfigFile?: string },
  hubRef: { type: 'github' | 'local' | 'url' | 'artifactory'; location: string; ref?: string; configFile?: string },
  hubConfigFile: string
): void {
  if (hubRef.type === 'github') {
    cmd.hubRepo = hubRef.location;
    if (hubRef.ref) {
      cmd.hubBranch = hubRef.ref;
    }
  }
  cmd.hubConfigFile = hubConfigFile;
}

/**
 * When the hub has a pinned publication and the user did not scope the harvest,
 * harvest only the sources the publication lacks, into its local overlay.
 * @param cmd Harvest options.
 * @param cmd.hubId
 * @param cmd.outFile
 * @param cmd.sourcesInclude
 * @param cmd.sourcesExclude
 * @param cmd.allVersions
 * @param store Index store holding the publication state.
 * @param searchProfileId Search profile of the harvest.
 * @returns The overlay output file and the published sources to skip, if any.
 */
async function resolveOverlayHarvest(
  cmd: { hubId?: string; outFile?: string; sourcesInclude?: string[]; sourcesExclude?: string[]; allVersions?: boolean },
  store: AppStoragePrimitiveIndexStore,
  searchProfileId: string
): Promise<{ outFile: string; sourcesExclude: string[] } | undefined> {
  if (cmd.hubId === undefined || cmd.outFile !== undefined || cmd.sourcesInclude !== undefined
    || cmd.sourcesExclude !== undefined || cmd.allVersions === true) {
    return undefined;
  }
  const hubId = canonicalizeIndexHubId(cmd.hubId);
  const pinned = await store.findPinnedIndexPath(hubId, searchProfileId);
  return pinned === undefined
    ? undefined
    : { outFile: store.getOverlayIndexPath(hubId, searchProfileId), sourcesExclude: indexSourceIds(openSearchIndex(pinned)) };
}

const buildHarvestError = (cause: unknown): RegistryError => {
  const message = cause instanceof Error ? cause.message : String(cause);
  const stableCode = typeof (cause as { code?: unknown } | undefined)?.code === 'string'
    ? (cause as { code: string }).code
    : undefined;
  return new RegistryError({
    code: 'INDEX.HARVEST_FAILED',
    message: `index harvest failed: ${stableCode === undefined ? '' : `${stableCode}: `}${message}`,
    cause: cause instanceof Error ? cause : undefined,
    context: cause instanceof GitHubSourcePreflightError
      ? { sourcePreflight: cause.report }
      : undefined
  });
};

const isHubRefMissing = (noHubConfig: boolean, hubConfigFile: string | undefined, hubRepo: string | undefined): boolean =>
  !noHubConfig && !hubConfigFile && (!hubRepo || hubRepo.length === 0);

/**
 * Index harvest command class.
 * Fetches hub-config, walks every source, and writes a primitive index.
 */
export class IndexHarvestCommand extends Command {
  public static readonly paths = [['index', 'harvest']];

  public static readonly usage = Command.Usage({
    description: 'Fetch hub-config, walk every source, and write a primitive index.',
    category: 'Index & Search',
    details: `
      Usage: ai-primitives-hub index harvest [options]

      When the active hub has a pinned index (see \`index pull\`) and no
      --out-file or --sources-* option is given, only the sources the pinned
      index lacks are harvested, into a local overlay searched alongside it.

      Options:
        --content-state      Content to index: branch (default, tip of each source
                             branch) or released (latest published release archive
                             of every collection; github sources only)
        --include-prereleases
                             With --content-state released, also consider prereleases
        --all-versions       With --content-state released, retain every eligible
                             version rather than only the latest per collection
        --unresolved-sources With GitHub App source-aware auth: record (default)
                             records sources the preflight cannot resolve as
                             failed and harvests the rest; fail stops the
                             harvest. Env: AI_PRIMITIVES_HUB_UNRESOLVED_SOURCES
        --embed              Embed primitive text using the local ternlight model
        --embed-strategy     Embedding strategy: single (default) or dual
        --vector-encoding    How embeddings are written: json (default, number
                             arrays), f32 (lossless base64) or i8 (int8
                             quantized, about 4x smaller than f32)
        --reuse-embeddings-from
                             Earlier index file whose embeddings are reused for
                             unchanged primitives (same model and encoding rules)
        --github-app-id      GitHub App ID for automatic source-aware setup
        --github-app-key-file
                             PEM path for automatic source-aware setup

      Examples:
        ai-primitives-hub index harvest --hub-repo OWNER/REPO
        ai-primitives-hub index harvest --hub-repo OWNER/REPO --embed
        ai-primitives-hub index harvest --hub-repo OWNER/REPO --embed --embed-strategy dual
        ai-primitives-hub index harvest --hub-config-file hub-config.yml
        ai-primitives-hub index harvest --hub-config-file hub-config.yml --content-state released
        ai-primitives-hub index harvest --no-hub-config --extra-source 'local:/path/to/bundles'
    `
  });

  public hubRepo = Option.String('--hub-repo');
  public hubId = Option.String('--hub-id');
  public hubBranch = Option.String('--hub-branch');
  public hubConfigFile = Option.String('--hub-config-file');
  public noHubConfig = Option.Boolean('--no-hub-config');
  public cacheDir = Option.String('--cache-dir');
  public progressFile = Option.String('--progress-file');
  public outFile = Option.String('--out-file');
  public concurrency = Option.String('--concurrency');
  public tokenEnv = Option.String('--token-env');
  public sourcesInclude = Option.Array('--sources-include');
  public sourcesExclude = Option.Array('--sources-exclude');
  public extraSources = Option.Array('--extra-source');
  public force = Option.Boolean('--force');
  public dryRun = Option.Boolean('--dry-run');
  public contentState = Option.String('--content-state');
  public includePrereleases = Option.Boolean('--include-prereleases');
  public allVersions = Option.Boolean('--all-versions');
  public unresolvedSources = Option.String('--unresolved-sources');
  public embed = Option.Boolean('--embed', false);
  public embedStrategy = Option.String('--embed-strategy');
  public vectorEncoding = Option.String('--vector-encoding');
  public reuseEmbeddingsFrom = Option.String('--reuse-embeddings-from');
  public githubAppId = Option.String('--github-app-id');
  public githubAppClientId = Option.String('--github-app-client-id');
  public githubAppKeyFile = Option.String('--github-app-key-file');
  public githubAppInstallationId = Option.String('--github-app-installation-id');
  public githubAppSetupTimeoutMs = Option.String('--github-app-setup-timeout-ms');
  public verbose = Option.Boolean('--verbose');
  public output = Option.String('-o,--output');
  public commandContext!: { ctx: Context };

  public async execute(): Promise<number> {
    const { ctx } = this.commandContext;

    const fmt = (this.output ?? 'text') as OutputFormat;
    const noHubConfig = this.noHubConfig === true;

    if (isHubRefMissing(noHubConfig, this.hubConfigFile, this.hubRepo)) {
      await autoDetectHubFromActive(this, ctx);
    }

    const hubConfigFile = this.hubConfigFile;

    if (isHubRefMissing(noHubConfig, hubConfigFile, this.hubRepo)) {
      return failWith(ctx, fmt, 'index.harvest', new RegistryError({
        code: 'USAGE.MISSING_FLAG',
        message: 'index harvest: --hub-repo <OWNER/REPO> is required (or use --no-hub-config / --hub-config-file)',
        hint: 'Run `ai-primitives-hub hub add <ref>` and `hub use <id>` to configure an active hub, or pass --hub-repo directly.'
      }));
    }

    if (this.contentState !== undefined && this.contentState !== 'branch' && this.contentState !== 'released') {
      return failWith(ctx, fmt, 'index.harvest', new RegistryError({
        code: 'USAGE.INVALID_FLAG',
        message: `index harvest: --content-state must be "branch" or "released" (got "${this.contentState}")`
      }));
    }
    if (this.includePrereleases === true && this.contentState !== 'released') {
      return failWith(ctx, fmt, 'index.harvest', new RegistryError({
        code: 'USAGE.INVALID_FLAG',
        message: 'index harvest: --include-prereleases requires --content-state released'
      }));
    }
    if (this.allVersions === true && this.contentState !== 'released') {
      return failWith(ctx, fmt, 'index.harvest', new RegistryError({
        code: 'USAGE.INVALID_FLAG',
        message: 'index harvest: --all-versions requires --content-state released'
      }));
    }

    if (this.unresolvedSources !== undefined && this.unresolvedSources !== 'record' && this.unresolvedSources !== 'fail') {
      return failWith(ctx, fmt, 'index.harvest', new RegistryError({
        code: 'USAGE.INVALID_FLAG',
        message: `index harvest: --unresolved-sources must be "record" or "fail" (got "${this.unresolvedSources}")`
      }));
    }

    if (this.vectorEncoding !== undefined && !isVectorEncoding(this.vectorEncoding)) {
      return failWith(ctx, fmt, 'index.harvest', new RegistryError({
        code: 'USAGE.INVALID_FLAG',
        message: `index harvest: --vector-encoding must be one of ${VECTOR_ENCODINGS.join(', ')} (got "${this.vectorEncoding}")`
      }));
    }
    if ((this.vectorEncoding !== undefined || this.reuseEmbeddingsFrom !== undefined) && !this.embed) {
      return failWith(ctx, fmt, 'index.harvest', new RegistryError({
        code: 'USAGE.INVALID_FLAG',
        message: 'index harvest: --vector-encoding and --reuse-embeddings-from require --embed'
      }));
    }

    const explicitToken = this.tokenEnv === undefined
      ? undefined
      : ctx.env[this.tokenEnv];

    const indexStore = new AppStoragePrimitiveIndexStore(new XdgAppStorage(ctx.env));
    const searchProfileId = this.embed
      ? (this.embedStrategy === 'dual' ? 'ternlight-dual-v1' : 'ternlight-single-v1')
      : 'bm25-v1';
    const overlay = await resolveOverlayHarvest(this, indexStore, searchProfileId);

    const pipelineOpts: HubHarvestPipelineOptions = {
      hubRepo: this.hubRepo,
      hubBranch: this.hubBranch,
      hubConfigFile: this.hubConfigFile,
      noHubConfig: this.noHubConfig,
      cacheDir: this.cacheDir,
      progressFile: this.progressFile,
      outFile: overlay?.outFile ?? this.outFile,
      indexStore,
      hubId: this.hubId === undefined ? undefined : canonicalizeIndexHubId(this.hubId),
      concurrency: this.concurrency ? Number.parseInt(this.concurrency, 10) : undefined,
      explicitToken,
      sourcesInclude: this.sourcesInclude,
      sourcesExclude: overlay?.sourcesExclude ?? this.sourcesExclude,
      extraSources: this.extraSources,
      force: this.force,
      dryRun: this.dryRun,
      contentState: this.contentState,
      includePrereleases: this.includePrereleases,
      allVersions: this.allVersions,
      unresolvedSources: this.unresolvedSources,
      vectorEncoding: this.vectorEncoding,
      reuseEmbeddingsFrom: this.reuseEmbeddingsFrom === undefined ? undefined : path.resolve(this.reuseEmbeddingsFrom),
      onEvent: this.verbose === true
        ? (ev): void => {
          ctx.stderr.write(`[${ev.kind}] ${JSON.stringify(ev)}\n`);
        }
        : undefined,
      onLog: (msg): void => {
        ctx.stderr.write(`[index harvest] ${msg}\n`);
      },
      embeddings: this.embed
        ? createEmbeddingProvider(getSearchProfile(this.embedStrategy === 'dual' ? 'ternlight-dual-v1' : 'ternlight-single-v1'))
        : undefined,
      embeddingStrategy: this.embedStrategy as 'single' | 'dual' | undefined,
      searchProfileId,
      githubAppId: this.githubAppId,
      githubAppClientId: this.githubAppClientId,
      githubAppKeyFile: this.githubAppKeyFile,
      githubAppInstallationId: this.githubAppInstallationId,
      githubAppSetupTimeoutMs: this.githubAppSetupTimeoutMs === undefined
        ? undefined
        : Number.parseInt(this.githubAppSetupTimeoutMs, 10)
    };

    const runner = defaultHarvestHub;
    let result: HubHarvestPipelineResult;

    try {
      result = await runner(pipelineOpts, ctx.env);
    } catch (cause) {
      return failWith(ctx, fmt, 'index.harvest', buildHarvestError(cause));
    }

    const failed = result.totals.error > 0;
    const incompleteRelease = failed && pipelineOpts.contentState === 'released';
    formatOutput({
      ctx, command: 'index.harvest', output: fmt, status: failed ? 'error' : 'ok',
      data: result,
      errors: failed
        ? [{
          code: 'INDEX.HARVEST_INCOMPLETE',
          message: incompleteRelease
            ? 'The released harvest is incomplete; the index was not written. See source coverage for details.'
            : 'One or more sources failed to harvest. See source coverage for details.'
        }]
        : undefined,
      textRenderer: (r) =>
        `done=${String(r.totals.done)} `
        + `error=${String(r.totals.error)} `
        + `skip=${String(r.totals.skip)} `
        + `primitives=${String(r.totals.primitives)} `
        + `wallMs=${String(r.totals.wallMs)} `
        + `totalMs=${String(r.totals.totalMs)}\n`
    });

    return failed ? 1 : 0;
  }
}
