/**
 * Hub harvest pipeline — orchestrates the full
 * "fetch hub-config → walk sources → write index" workflow.
 *
 * Extracted from the legacy `lib/src/primitive-index/cli.ts` so the
 * framework command (`ai-primitives-hub index harvest`) and any other
 * caller can drive the same logic without re-implementing argv
 * plumbing.
 *
 * The function takes an `events` callback for observability — the
 * CLI command pipes those into stderr; tests can capture them.
 *
 * Ported from the reference branch's `infra/src/harvest/hub-harvester.ts`.
 * Adaptations (this is the one module in the harvest subsystem that
 * constructs a GitHub client rather than receiving one via DI, so it's
 * also the one place these differences surface):
 *   - `GitHubClient` (reference's standalone class, `{ tokens, env,
 *     fetch, ... }` options) -> `core`'s `GitHubApi` port almost
 *     everywhere, with the concrete `GitHubApiClient` (built on
 *     `NodeHttpClient`) kept only where `.lastRateLimit` telemetry is
 *     read (`BuildHarvestResultParams`/`HubHarvestPipelineResult`).
 *   - `staticTokenProvider` (reference's `github/token.ts` factory,
 *     `string | null`) -> `./auth`'s `StaticTokenProvider` class (`core`'s
 *     `TokenProvider` port, `string | undefined`).
 *   - Dropped the reference's `env` passthrough into the GitHub client
 *     constructor: there, it only ever fed `createProxyAwareFetch(env)`
 *     (HTTP_PROXY/HTTPS_PROXY support) when no explicit `fetch` was
 *     given. `NodeHttpClient` has no proxy-aware-fetch equivalent yet -
 *     a real feature gap, but one for `NodeHttpClient` to close, not
 *     this module to work around.
 * @module harvest/hub-harvester
 */
import {
  readFile,
} from 'node:fs/promises';
import * as path from 'node:path';
import type {
  BundleReleaseProvenance,
  GitHubApi,
  GitHubSourceAuthCategory,
  HttpClient,
  HubSourceSpec,
  PrimitiveIndexKey,
  PrimitiveIndexStore,
  ProcessExecutor,
} from '@ai-primitives-hub/core';
import {
  StaticTokenProvider,
} from '../auth';
import {
  GitHubApiClient,
  NodeHttpClient,
  parseGitHubRepositoryTarget,
} from '../http';
import {
  PrimitiveIndex,
} from '../search/primitive-index';
import type {
  BundleProvider,
  EmbeddingProvider,
  IndexStats,
  Primitive,
} from '../search/types';
import type {
  VectorEncoding,
} from '../search/vector-codec';
import {
  loadIndex,
  saveIndex,
  tryLoadIndex,
} from '../stores/json-index-store';
import {
  BlobCache,
} from './blob-cache';
import {
  AwesomeCopilotBundleProvider,
} from './bundle-providers/awesome-copilot-bundle-provider';
import {
  GitHubSingleBundleProvider,
} from './bundle-providers/github-bundle-provider';
import {
  GitHubReleaseBundleProvider,
} from './bundle-providers/github-release-bundle-provider';
import {
  AwesomeCopilotPluginBundleProvider,
} from './bundle-providers/plugin-bundle-provider';
import {
  defaultHubCacheDir,
  defaultIndexFile,
} from './default-paths';
import {
  EtagStore,
} from './etag-store';
import {
  parseExtraSource,
} from './extra-source';
import {
  createGitHubSourceAuthRuntime,
  createGitHubSourceAuthSession,
  GITHUB_APP_AUTH_KEY_FILE,
  GITHUB_APP_CLIENT_ID,
  GITHUB_APP_ID,
  GITHUB_APP_INSTALLATION_ID,
  type GitHubSourceAuthRuntime,
  type GitHubSourceAuthSession,
  isGitHubAppAuthEnabled,
} from './github-source-auth-runtime';
import {
  GitHubSourcePreflightError,
} from './github-source-preflight';
import type {
  GitHubSourcePreflightReport,
} from './github-source-preflight';
import {
  harvestBundle,
} from './harvester';
import {
  parseHubConfig,
} from './hub-config-parser';
import {
  saveIndexWithIntegrity,
} from './integrity';
import {
  HarvestProgressLog,
  type ProgressSummary,
} from './progress-log';
import {
  createSourceRevision,
  type SourceRevisionEntry,
} from './source-revision';
import {
  defaultResolver,
  redactToken,
  resolveGithubToken,
  type TokenResolver,
} from './token-provider';
import {
  resolveCommitSha,
} from './tree-enumerator';

export type HubHarvestEvent =
  | { kind: 'source-start'; sourceId: string }
  | { kind: 'source-skip'; sourceId: string; commitSha: string; reason: string }
  | { kind: 'source-done'; sourceId: string; commitSha: string; primitives: number; ms: number }
  | { kind: 'source-error'; sourceId: string; error: string };

/**
 * Parameters for resolving hub sources.
 */
interface ResolveHubSourcesParams {
  noHubConfig: boolean;
  hubConfigFile: string | undefined;
  hubRepo: string;
  hubBranch: string;
  client: GitHubApi | undefined;
  extraSources: string[] | undefined;
  onLog: ((msg: string) => void) | undefined;
  sourcesInclude: string[] | undefined;
  sourcesExclude: string[] | undefined;
  strictSourceParsing: boolean;
}

/**
 * Parameters for building harvest result.
 */
interface BuildHarvestResultParams {
  outFile: string;
  progressFile: string;
  cacheDir: string;
  stats: IndexStats;
  result: HubHarvestResult;
  hubRepo: string;
  hubBranch: string;
  sourcesCount: number;
  tokenSource: string;
  client: GitHubApi;
  sourceRevision: string;
  hubId: string;
  sourcePreflight?: GitHubSourcePreflightReport;
}

/** Reported when the transport carries no rate-limit telemetry (e.g. a fake). */
const NO_RATE_LIMIT_TELEMETRY: GitHubApiClient['lastRateLimit'] = {
  limit: undefined,
  remaining: undefined,
  used: undefined,
  resetAt: undefined
};

/**
 * Read rate-limit telemetry, which only the real client tracks.
 * @param client - The transport actually used for the harvest.
 * @returns Telemetry, or all-undefined for a transport that has none.
 */
function readRateLimit(client: GitHubApi): GitHubApiClient['lastRateLimit'] {
  return client instanceof GitHubApiClient ? client.lastRateLimit : NO_RATE_LIMIT_TELEMETRY;
}

export interface HubHarvestPipelineOptions {
  /** "owner/repo" — required unless `noHubConfig` or `hubConfigFile`. */
  hubRepo?: string;
  /** Branch / tag / commit. Defaults to `main`. */
  hubBranch?: string;
  /**
   * Read sources from a local YAML file instead of fetching
   * `hub-config.yml` from the hub repo. Useful for tests / dev.
   */
  hubConfigFile?: string;
  /**
   * Skip fetching the hub-config entirely; sources come from
   * `extraSources` only.
   */
  noHubConfig?: boolean;
  /** Override cache root. Defaults to `defaultHubCacheDir(hubRepo)`. */
  cacheDir?: string;
  /** Override progress-file path. Defaults to `<cacheDir>/progress.jsonl`. */
  progressFile?: string;
  /** Override output index file. Defaults to `defaultIndexFile()`. */
  outFile?: string;
  /** Concurrency. Default 4 (measured 5.3× speedup vs serial). */
  concurrency?: number;
  /** Optional token. Otherwise resolved via `resolveGithubToken`. */
  explicitToken?: string;
  /** Optional GitHub transport. Defaults to `GitHubApiClient`. */
  githubApi?: GitHubApi;
  /** Optional token resolver. Defaults to explicit token, environment, then `gh`. */
  tokenResolver?: TokenResolver;
  /** Filter sources to this set of ids (after extra-source injection). */
  sourcesInclude?: string[];
  /** Filter out these source ids. */
  sourcesExclude?: string[];
  /** Inject synthetic sources via the `parseExtraSource` mini-DSL. */
  extraSources?: string[];
  /** Skip cache and re-fetch every blob. */
  force?: boolean;
  /** Walk sources but don't write the index. */
  dryRun?: boolean;
  /** Which content state to index. Default `branch`. See {@link HarvestContentState}. */
  contentState?: HarvestContentState;
  /** In `released` mode, consider prereleases when selecting versions. */
  includePrereleases?: boolean;
  /** In `released` mode, include all eligible versions instead of just the latest. */
  allVersions?: boolean;
  /**
   * Source-aware mode only: what to do with sources the GitHub source
   * preflight cannot resolve (for example, private repositories the App cannot
   * read). `record` (default) records them as failed sources and harvests the
   * rest; `fail` stops the whole harvest. A generic rate limit always stops it.
   * Falls back to `AI_PRIMITIVES_HUB_UNRESOLVED_SOURCES`.
   */
  unresolvedSources?: UnresolvedSourcePolicy;
  /** Observer for harvester progress events. */
  onEvent?: (ev: HubHarvestEvent) => void;
  /** Observer for diagnostic messages (one per source-config decision). */
  onLog?: (msg: string) => void;
  /**
   * Optional embedding provider. When supplied, the harvested primitives are
   * embedded into the index so that `ranking: 'hybrid'` searches work locally.
   */
  embeddings?: EmbeddingProvider;
  /** Embedding strategy when `embeddings` is supplied. Default: `single`. */
  embeddingStrategy?: 'single' | 'dual';
  /** Persisted vector encoding of the written index. Default: `json`. */
  vectorEncoding?: VectorEncoding;
  /**
   * Index file whose embeddings are reused for unchanged primitives (for
   * example a Hub-published index), instead of the previous local index.
   */
  reuseEmbeddingsFrom?: string;
  /** Stable app-level search profile that produced the persisted index. */
  searchProfileId?: string;
  /** Stable hub identity used by the shared namespaced index store. */
  hubId?: string;
  /** Optional shared namespaced index location resolver. */
  indexStore?: PrimitiveIndexStore;
  /** Optional HTTP boundary for tests and advanced embedding callers. */
  httpClient?: HttpClient;
  /** Optional argv-safe process boundary for source-aware App auth. */
  processExecutor?: ProcessExecutor;
  /** App ID used to provision an ephemeral source-aware auth session. */
  githubAppId?: string;
  /** Alternative App Client ID used to provision an ephemeral auth session. */
  githubAppClientId?: string;
  /** Private-key PEM path used only by the explicit setup bootstrap. */
  githubAppKeyFile?: string;
  /** Optional installation ID for setup and repository-scoped token minting. */
  githubAppInstallationId?: string;
  /** Timeout for the explicit App setup process. */
  githubAppSetupTimeoutMs?: number;
}

export interface HubHarvestPipelineResult {
  outFile: string;
  progressFile: string;
  cacheDir: string;
  stats: IndexStats;
  totals: {
    totalMs: number;
    done: number;
    error: number;
    skip: number;
    primitives: number;
    wallMs: number;
  };
  hub: {
    repo: string;
    branch: string;
    sources: number;
  };
  rateLimit: GitHubApiClient['lastRateLimit'];
  tokenSource: string;
  sourceRevision: string;
  hubId: string;
  /** Detailed source-aware classification and operation evidence, when enabled. */
  sourcePreflight?: GitHubSourcePreflightReport;
  /** Per-source outcomes used by lifecycle adapters to expose index coverage. */
  sourceCoverage: HarvestSourceCoverage[];
  contentState: HarvestContentState;
}

function resolveHubRepo(
  noHubConfig: boolean,
  hubConfigFile: string | undefined,
  hubRepo: string | undefined
): { hubRepo: string; hubId: string } {
  const resolvedHubRepo = !noHubConfig && hubConfigFile === undefined
    ? hubRepo as string
    : (hubRepo ?? 'local/local');
  const hubId = hubRepo ?? 'local';
  return { hubRepo: resolvedHubRepo, hubId };
}

async function resolveHubSources(params: ResolveHubSourcesParams): Promise<HubSourceSpec[]> {
  let sources = await loadBaseSources(
    params.noHubConfig,
    params.hubConfigFile,
    params.hubRepo,
    params.hubBranch,
    params.client,
    params.strictSourceParsing
  );
  sources = injectExtraSources(sources, params.extraSources, params.onLog);
  sources = filterSources(sources, params.sourcesInclude, params.sourcesExclude);
  return sources;
}

async function loadBaseSources(
  noHubConfig: boolean,
  hubConfigFile: string | undefined,
  hubRepo: string,
  hubBranch: string,
  client: GitHubApi | undefined,
  strictSourceParsing: boolean
): Promise<HubSourceSpec[]> {
  if (hubConfigFile !== undefined) {
    return parseHubConfig(await readFile(hubConfigFile, 'utf8'), { strict: strictSourceParsing });
  }
  if (noHubConfig) {
    return [];
  }
  if (client === undefined) {
    throw new Error('GitHub client is required to load hub sources');
  }
  const [owner, repo] = hubRepo.split('/');
  const yamlText = await client.getText(
    `https://raw.githubusercontent.com/${owner}/${repo}/${hubBranch}/hub-config.yml`
  );
  return parseHubConfig(yamlText, { strict: strictSourceParsing });
}

function injectExtraSources(
  sources: HubSourceSpec[],
  extraSources: string[] | undefined,
  onLog: ((msg: string) => void) | undefined
): HubSourceSpec[] {
  for (const raw of extraSources ?? []) {
    const injected = parseExtraSource(raw);
    sources = sources.filter((s) => s.id !== injected.id);
    sources.push(injected);
    onLog?.(
      `injected extra-source id=${injected.id} type=${injected.type} `
      + `url=${injected.url}@${injected.branch}`
      + (injected.pluginsPath === undefined ? '' : ` pluginsPath=${injected.pluginsPath}`)
    );
  }
  return sources;
}

function filterSources(
  sources: HubSourceSpec[],
  sourcesInclude: string[] | undefined,
  sourcesExclude: string[] | undefined
): HubSourceSpec[] {
  if (sourcesInclude !== undefined && sourcesInclude.length > 0) {
    const set = new Set(sourcesInclude);
    sources = sources.filter((s) => set.has(s.id));
  }
  if (sourcesExclude !== undefined && sourcesExclude.length > 0) {
    const set = new Set(sourcesExclude);
    sources = sources.filter((s) => !set.has(s.id));
  }
  return sources;
}

/**
 * Harvest primitives from a GitHub hub (collections, plugins, or both).
 * Returns a summary with primitive counts and (if `dryRun=true`) a preview.
 * (consumed by the CLI command's JSON envelope).
 * @param opts Pipeline options (see {@link HubHarvestPipelineOptions}).
 * @param env Process env to read from. Defaults to `process.env`.
 * @returns Summary suitable for surfacing as JSON.
 */
export const harvestHub = async (
  opts: HubHarvestPipelineOptions,
  env: NodeJS.ProcessEnv = process.env
): Promise<HubHarvestPipelineResult> => {
  validateHarvestOptions(opts);
  const unresolvedSources = resolveUnresolvedSourcePolicy(opts, env);
  const appBootstrapRequested = opts.githubAppId !== undefined
    || opts.githubAppClientId !== undefined
    || opts.githubAppKeyFile !== undefined
    || env[GITHUB_APP_AUTH_KEY_FILE] !== undefined;
  const appSession = appBootstrapRequested
    ? await createGitHubSourceAuthSession({
      env,
      http: opts.httpClient ?? new NodeHttpClient(),
      processExecutor: opts.processExecutor,
      appId: opts.githubAppId ?? env[GITHUB_APP_ID],
      clientId: opts.githubAppClientId ?? env[GITHUB_APP_CLIENT_ID],
      keyFile: opts.githubAppKeyFile ?? env[GITHUB_APP_AUTH_KEY_FILE] ?? '',
      installationId: opts.githubAppInstallationId ?? env[GITHUB_APP_INSTALLATION_ID],
      setupTimeoutMs: opts.githubAppSetupTimeoutMs,
      allowPartialAppSetup: unresolvedSources === 'record'
    })
    : undefined;
  try {
    return await harvestHubWithAuth({ ...opts, unresolvedSources }, env, appSession);
  } finally {
    await appSession?.cleanup();
  }
};

async function harvestHubWithAuth(
  opts: HubHarvestPipelineOptions,
  env: NodeJS.ProcessEnv,
  appSession: GitHubSourceAuthSession | undefined
): Promise<HubHarvestPipelineResult> {
  const { hubRepo, hubBranch, cacheDir, progressFile, outFile, concurrency } = resolveHarvestPaths(opts, env);
  const hubId = opts.hubId ?? (opts.noHubConfig === true || opts.hubConfigFile !== undefined ? 'local' : hubRepo);

  const requiresHubConfig = opts.noHubConfig !== true && opts.hubConfigFile === undefined;
  const sourceAwareAuthentication = appSession !== undefined || isGitHubAppAuthEnabled(env);
  let client: GitHubApi | undefined;
  let resolvedToken: string | undefined;
  let tokenSource = 'none';
  let sourcePreflight: GitHubSourcePreflightReport | undefined;
  let sourcePreflightRevisions: ReadonlyMap<string, string> | undefined;
  let sourceAuthenticationCategories: ReadonlyMap<string, GitHubSourceAuthCategory> | undefined;
  const sourceAuth: GitHubSourceAuthRuntime | undefined = appSession ?? (sourceAwareAuthentication
    ? createGitHubSourceAuthRuntime({
      env,
      http: opts.httpClient ?? new NodeHttpClient(),
      processExecutor: opts.processExecutor
    })
    : undefined);

  if (requiresHubConfig) {
    if (sourceAwareAuthentication) {
      const hubTarget = parseGitHubRepositoryTarget(`https://github.com/${hubRepo}`);
      client = sourceAuth!.clientFor(hubTarget, 'public-generic');
    } else {
      ({ resolvedToken, client, tokenSource } = await createGitHubClient(hubRepo, opts, env, undefined, opts.httpClient));
    }
  } else {
    client = opts.githubApi ?? createUnauthenticatedClient(opts.httpClient);
  }

  let sources: HubSourceSpec[];
  try {
    sources = await resolveHubSources({
      noHubConfig: opts.noHubConfig === true,
      hubConfigFile: opts.hubConfigFile,
      hubRepo,
      hubBranch,
      client,
      extraSources: opts.extraSources,
      onLog: opts.onLog,
      sourcesInclude: opts.sourcesInclude,
      sourcesExclude: opts.sourcesExclude,
      strictSourceParsing: sourceAwareAuthentication
    });
  } catch (error) {
    if (!sourceAwareAuthentication || !requiresHubConfig || sourceAuth?.appTokenProvider === undefined || !isAuthenticationFailure(error)) {
      throw error;
    }
    // The hub configuration itself is a runtime input. Retry it with the
    // repository-scoped App only when authenticated generic loading indicates
    // that this hub requires authentication; public hubs never receive App
    // credentials.
    const hubTarget = parseGitHubRepositoryTarget(`https://github.com/${hubRepo}`);
    client = sourceAuth.clientFor(hubTarget, 'app-authenticated');
    sources = await resolveHubSources({
      noHubConfig: opts.noHubConfig === true,
      hubConfigFile: opts.hubConfigFile,
      hubRepo,
      hubBranch,
      client,
      extraSources: opts.extraSources,
      onLog: opts.onLog,
      sourcesInclude: opts.sourcesInclude,
      sourcesExclude: opts.sourcesExclude,
      strictSourceParsing: sourceAwareAuthentication
    });
  }
  let sourceClientFactory: ((source: HubSourceSpec) => GitHubApi) | undefined;
  if (sourceAwareAuthentication) {
    const preflight = await sourceAuth!.preflight(sources, {
      contentState: opts.contentState ?? 'branch',
      onLog: (message) => opts.onLog?.(`[github preflight] ${message}`)
    });
    sourcePreflight = preflight;
    const rateLimited = preflight.results.some((sourceResult) => sourceResult.errorCode === 'GH_PUBLIC_GENERIC_RATE_LIMIT_UNSAFE');
    if (!preflight.valid && (opts.unresolvedSources === 'fail' || rateLimited)) {
      throw new GitHubSourcePreflightError(preflight);
    }
    const decisions = new Map(preflight.results.map((sourceResult) => [sourceResult.sourceId, sourceResult]));
    sourceClientFactory = (source) => {
      const decision = decisions.get(source.id);
      if (decision?.category === 'unresolved') {
        // Recorded as a failed source by the harvester (`unresolvedSources: record`).
        throw new Error(`GitHub source preflight could not resolve this source (${decision.errorCode ?? 'unknown'}).`);
      }
      if (decision === undefined || decision.target === undefined) {
        throw new Error(`GitHub source ${source.id} has no usable preflight decision.`);
      }
      return sourceAuth!.clientFor(decision.target, decision.category);
    };
    resolvedToken = undefined;
    tokenSource = 'source-aware';
    sourceAuthenticationCategories = new Map(
      preflight.results
        .filter((sourceResult) => sourceResult.category !== 'unresolved')
        .map((sourceResult) => [sourceResult.sourceId, sourceResult.category])
    );
    sourcePreflightRevisions = new Map(
      preflight.results
        .filter((sourceResult): sourceResult is typeof sourceResult & { revision: string } => sourceResult.revision !== undefined)
        .map((sourceResult) => [sourceResult.sourceId, sourceResult.revision])
    );
  }

  // A local hub-config still needs a credentialed client for its GitHub
  // sources. The empty client above is only sufficient to read the local
  // config itself; leaving it in place bypasses env/gh token resolution.
  if (!sourceAwareAuthentication && !requiresHubConfig && sources.length > 0) {
    // Preserve the normal developer token chain when App mode is disabled.
    // Source-aware mode has already failed closed before reaching this path.
    ({ resolvedToken, client, tokenSource } = await createGitHubClient(hubRepo, opts, env, client, opts.httpClient));
  }

  // An empty offline harvest must succeed without GitHub credentials.
  // HubHarvester never calls the client when there are no sources.
  const harvestClient = client ?? opts.githubApi ?? new GitHubApiClient(
    opts.httpClient ?? new NodeHttpClient(),
    { tokenProvider: new StaticTokenProvider('') }
  );

  logHarvestStart(opts, hubRepo, hubBranch, resolvedToken, tokenSource, sources.length, concurrency);
  const searchProfileId = opts.searchProfileId ?? 'bm25-v1';
  let previousIndex: PrimitiveIndex | undefined;
  if (opts.reuseEmbeddingsFrom !== undefined) {
    try {
      previousIndex = loadIndex(opts.reuseEmbeddingsFrom);
    } catch (cause) {
      opts.onLog?.(`cannot reuse embeddings from ${opts.reuseEmbeddingsFrom}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  } else if (opts.force !== true) {
    const existingCandidate = opts.outFile
      ?? (opts.indexStore?.findLatestIndexPath
        ? await opts.indexStore.findLatestIndexPath(hubId, searchProfileId, sources.map((s) => s.id))
        : undefined)
      ?? outFile;
    if (existingCandidate) {
      previousIndex = tryLoadIndex(existingCandidate) ?? undefined;
    }
  }
  const result = await runHarvester(
    sources,
    harvestClient,
    cacheDir,
    progressFile,
    concurrency,
    opts,
    hubId,
    sourceClientFactory,
    sourceAuthenticationCategories,
    sourcePreflightRevisions,
    previousIndex
  );
  const indexKey: PrimitiveIndexKey = {
    hubId,
    sourceRevision: result.sourceRevision,
    searchProfileId
  };
  const resolvedOutFile = opts.outFile ?? opts.indexStore?.getIndexPath(indexKey) ?? outFile;
  if (opts.dryRun !== true && !(opts.contentState === 'released' && result.error > 0)) {
    await writeIndexWithIntegrity(result.index, resolvedOutFile, env);
  } else if (opts.dryRun !== true) {
    opts.onLog?.(`not writing ${resolvedOutFile}: the released harvest is incomplete`);
  }

  const stats = result.index.stats();

  return buildHarvestResult({
    outFile: resolvedOutFile,
    progressFile,
    cacheDir,
    stats,
    result,
    hubRepo,
    hubBranch,
    sourcesCount: sources.length,
    tokenSource,
    client: harvestClient,
    sourceRevision: result.sourceRevision,
    hubId,
    sourcePreflight
  });
}

function isAuthenticationFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return /\b401\b|\b403\b|\b404\b|authentication failed|access forbidden|not accessible/u.test(message);
}

function validateHarvestOptions(opts: HubHarvestPipelineOptions): void {
  if (opts.allVersions && opts.contentState !== 'released') {
    throw new Error('allVersions requires contentState "released"');
  }
  const noHubConfig = opts.noHubConfig === true;
  const hubConfigFile = opts.hubConfigFile;
  if (!noHubConfig && hubConfigFile === undefined && (opts.hubRepo === undefined || opts.hubRepo.length === 0)) {
    throw new Error('hubRepo is required (or set noHubConfig=true / hubConfigFile)');
  }
}

function resolveHarvestPaths(opts: HubHarvestPipelineOptions, env: NodeJS.ProcessEnv): {
  hubRepo: string;
  hubBranch: string;
  cacheDir: string;
  progressFile: string;
  outFile: string;
  concurrency: number;
} {
  const { hubRepo } = resolveHubRepo(opts.noHubConfig === true, opts.hubConfigFile, opts.hubRepo);
  const hubBranch = opts.hubBranch ?? 'main';
  const hubId = opts.noHubConfig === true || opts.hubConfigFile !== undefined ? 'local' : hubRepo;
  const cacheDir = opts.cacheDir
    ?? defaultHubCacheDir(hubId, env);
  const progressFile = opts.progressFile ?? path.join(cacheDir, 'progress.jsonl');
  const outFile = opts.outFile
    ?? defaultIndexFile(env);
  const concurrency = opts.concurrency ?? 4;
  return { hubRepo, hubBranch, cacheDir, progressFile, outFile, concurrency };
}

async function createGitHubClient(
  hubRepo: string,
  opts: HubHarvestPipelineOptions,
  env: NodeJS.ProcessEnv,
  fallbackClient?: GitHubApi,
  httpClient?: HttpClient
): Promise<{
  resolvedToken: string | undefined;
  client: GitHubApi;
  tokenSource: string;
}> {
  const resolver: TokenResolver = opts.tokenResolver ?? {
    readEnv: (name: string): string | undefined => {
      const value = env[name];
      return value && value.length > 0 ? value : undefined;
    },
    readGhCli: (): Promise<string | undefined> => env.AI_PRIMITIVES_HUB_DISABLE_GH_CLI === '1'
      ? Promise.resolve(undefined)
      : defaultResolver.readGhCli()
  };
  const token = await resolveGithubToken({ explicit: opts.explicitToken }, resolver);
  if (token.token === undefined || token.token.length === 0) {
    if (fallbackClient) {
      return { resolvedToken: undefined, client: fallbackClient, tokenSource: 'none' };
    }
    throw new Error('No GitHub token available (tried explicit, env, gh CLI).');
  }
  const resolvedToken: string = token.token;
  // An injected transport wins over building a real one, so a caller that
  // supplied a fake never reaches the network even once a token resolves.
  const client = opts.githubApi
    ?? new GitHubApiClient(httpClient ?? new NodeHttpClient(), { tokenProvider: new StaticTokenProvider(resolvedToken) });
  const [owner, repo] = hubRepo.split('/');
  if (owner === undefined || repo === undefined || owner.length === 0 || repo.length === 0) {
    throw new Error(`Invalid hubRepo: ${hubRepo} (expected "owner/repo").`);
  }
  return { resolvedToken, client, tokenSource: token.source };
}

function createUnauthenticatedClient(httpClient?: HttpClient): GitHubApiClient {
  return new GitHubApiClient(httpClient ?? new NodeHttpClient(), { tokenProvider: new StaticTokenProvider('') });
}

function logHarvestStart(
  opts: HubHarvestPipelineOptions,
  hubRepo: string,
  hubBranch: string,
  resolvedToken: string | undefined,
  tokenSource: string,
  sourcesCount: number,
  concurrency: number
): void {
  opts.onLog?.(
    `hub=${hubRepo}@${hubBranch} `
    + `token=${tokenSource}:${redactToken(resolvedToken)} `
    + `sources=${String(sourcesCount)} concurrency=${String(concurrency)}`
  );
}

async function runHarvester(
  sources: HubSourceSpec[],
  client: GitHubApi,
  cacheDir: string,
  progressFile: string,
  concurrency: number,
  opts: HubHarvestPipelineOptions,
  hubId: string,
  clientFactory?: (source: HubSourceSpec) => GitHubApi,
  sourceAuthenticationCategories?: ReadonlyMap<string, GitHubSourceAuthCategory>,
  sourcePreflightRevisions?: ReadonlyMap<string, string>,
  previousIndex?: PrimitiveIndex
): Promise<HubHarvestResult> {
  const cache = new BlobCache(path.join(cacheDir, 'blobs'));
  const etagStore = await EtagStore.open(path.join(cacheDir, 'etags.json'));
  const harvester = new HubHarvester({
    sources, client, cache, etagStore,
    clientFactory,
    sourceAuthenticationCategories,
    progressFile, concurrency,
    force: opts.force ?? false,
    dryRun: opts.dryRun ?? false,
    onEvent: opts.onEvent,
    onLog: opts.onLog,
    embeddings: opts.embeddings,
    embeddingStrategy: opts.embeddingStrategy,
    vectorEncoding: opts.vectorEncoding,
    searchProfileId: opts.searchProfileId,
    hubId,
    sourcePreflightRevisions,
    previousIndex,
    contentState: opts.contentState,
    includePrereleases: opts.includePrereleases,
    allVersions: opts.allVersions
  });
  const result = await harvester.run();
  await etagStore.save();
  return result;
}

// eslint-disable-next-line @typescript-eslint/require-await -- Intentionally async for interface compatibility
async function writeIndexWithIntegrity(index: PrimitiveIndex, outFile: string, env: NodeJS.ProcessEnv): Promise<void> {
  saveIndex(index, outFile);
  const signKey = env.PRIMITIVE_INDEX_SIGN_KEY;
  const signKeyId = env.PRIMITIVE_INDEX_SIGN_KEY_ID ?? 'default';
  if (signKey !== undefined && signKey.length > 0) {
    const sigFile = outFile.replace(/\.(json|sqlite)$/u, '.sig.json');
    saveIndexWithIntegrity(index.toJSON(), sigFile, { keyId: signKeyId, key: signKey });
  }
}

function buildHarvestResult(params: BuildHarvestResultParams): HubHarvestPipelineResult {
  return {
    outFile: params.outFile,
    progressFile: params.progressFile,
    cacheDir: params.cacheDir,
    stats: params.stats,
    totals: {
      totalMs: params.result.totalMs,
      done: params.result.done,
      error: params.result.error,
      skip: params.result.skip,
      // The progress log is append-only and its primitive total spans prior
      // runs. Report the count in the index written by this invocation.
      primitives: params.stats.primitives,
      wallMs: params.result.wallMs
    },
    hub: { repo: params.hubRepo, branch: params.hubBranch, sources: params.sourcesCount },
    rateLimit: readRateLimit(params.client),
    tokenSource: params.tokenSource,
    sourceRevision: params.sourceRevision,
    hubId: params.hubId,
    ...(params.sourcePreflight === undefined ? {} : { sourcePreflight: params.sourcePreflight }),
    sourceCoverage: params.result.sourceCoverage,
    contentState: params.result.contentState
  };
}

export interface HubHarvesterOptions {
  sources: HubSourceSpec[];
  client: GitHubApi;
  /** Optional immutable per-source client factory for repository-aware auth. */
  clientFactory?: (source: HubSourceSpec) => GitHubApi;
  /** Optional preflight categories for safe source-level coverage reporting. */
  sourceAuthenticationCategories?: ReadonlyMap<string, GitHubSourceAuthCategory>;
  /** Commit revisions already verified by source-aware preflight. */
  sourcePreflightRevisions?: ReadonlyMap<string, string>;
  cache: BlobCache;
  progressFile: string;
  /** Max number of bundles harvested in parallel. Default 1 (serial). */
  concurrency?: number;
  /** Observer hook for CLI logging, tests, etc. */
  onEvent?: (ev: HubHarvestEvent) => void;
  /** Optional diagnostic/progress log sink. */
  onLog?: (msg: string) => void;
  /**
   * Optional ETag store; enables conditional /commits/:ref lookups so
   * warm runs can answer "did anything change?" with a 304 replay.
   */
  etagStore?: EtagStore;
  /**
   * When true, ignores the progress log's shouldResume() and re-harvests
   * every source. Use to refresh the snapshot after content changes that
   * don't move the commit sha (rare — mainly for forced reindex).
   */
  force?: boolean;
  /**
   * When true, the harvester resolves commit shas and logs what it would
   * do, but never calls into harvestBundle or writes the snapshot. Useful
   * for "how much does this hub cost to ingest" estimates.
   */
  dryRun?: boolean;
  /**
   * Optional embedding provider. When supplied, the harvested primitives are
   * embedded into the index so that `ranking: 'hybrid'` searches work locally.
   */
  embeddings?: EmbeddingProvider;
  /** Embedding strategy when `embeddings` is supplied. Default: `single`. */
  embeddingStrategy?: 'single' | 'dual';
  /** Persisted vector encoding of the built index. */
  vectorEncoding?: VectorEncoding;
  /** Stable app-level search profile that produced the persisted index. */
  searchProfileId?: string;
  /** Stable hub identity stored in index metadata. */
  hubId?: string;
  /** Optional prior index instance used to reuse embeddings on warm runs. */
  previousIndex?: PrimitiveIndex;
  /** Which content state to index. Default `branch`. */
  contentState?: HarvestContentState;
  /** In `released` mode, consider prereleases when selecting versions. */
  includePrereleases?: boolean;
  /** In `released` mode, include all eligible versions instead of just the latest. */
  allVersions?: boolean;
}

/**
 * Content state a harvest indexes:
 *   - `branch`: the tip of each source's branch (development state);
 *   - `released`: the latest published release archive of every collection
 *     of `github` sources. Sources without a released state are reported
 *     `unsupported` and contribute no primitives.
 */
export type HarvestContentState = 'branch' | 'released';

/** Handling of sources the source-aware preflight cannot resolve. */
export type UnresolvedSourcePolicy = 'record' | 'fail';

/** Environment fallback for {@link HubHarvestPipelineOptions.unresolvedSources}. */
export const UNRESOLVED_SOURCES_ENV = 'AI_PRIMITIVES_HUB_UNRESOLVED_SOURCES';

function resolveUnresolvedSourcePolicy(opts: HubHarvestPipelineOptions, env: NodeJS.ProcessEnv): UnresolvedSourcePolicy {
  const value = opts.unresolvedSources ?? env[UNRESOLVED_SOURCES_ENV]?.trim().toLowerCase() ?? 'record';
  if (value !== 'record' && value !== 'fail') {
    throw new Error(`Invalid ${UNRESOLVED_SOURCES_ENV}: expected "record" or "fail".`);
  }
  return value;
}

/** Outcome of one configured source in a harvest lifecycle operation. */
export interface HarvestSourceCoverage {
  sourceId: string;
  state: 'indexed' | 'skipped' | 'unsupported' | 'failed';
  primitives?: number;
  revision?: string;
  message?: string;
  authenticationCategory?: GitHubSourceAuthCategory;
  /**
   * Released mode only: every bundle resolved for the source, including
   * bundles that contribute no primitives (the index cannot show those).
   */
  bundles?: HarvestedBundle[];
}

/** One bundle resolved by a released-state harvest. */
export interface HarvestedBundle {
  bundleId: string;
  bundleVersion: string;
  primitives: number;
  provenance?: BundleReleaseProvenance;
}

export interface HubHarvestResult extends ProgressSummary {
  /** Wall-clock total in ms. */
  totalMs: number;
  /**
   * Final index assembled from every successful harvest in this run *and*
   * previously completed bundles carried via cache. For now
   * this holds only the primitives newly collected in this run.
   */
  index: PrimitiveIndex;
  sourceRevision: string;
  /** One deterministic record for every configured source. */
  sourceCoverage: HarvestSourceCoverage[];
  contentState: HarvestContentState;
}

/* eslint-disable @typescript-eslint/member-ordering -- public API kept at top. */
export class HubHarvester {
  private releasedBundles = new Map<string, HarvestedBundle[]>();

  public constructor(private readonly opts: HubHarvesterOptions) {}

  private clientFor(source: HubSourceSpec): GitHubApi {
    return this.opts.clientFactory?.(source) ?? this.opts.client;
  }

  public async run(): Promise<HubHarvestResult> {
    const startedAt = Date.now();
    const log = await HarvestProgressLog.open(this.opts.progressFile);
    const snapshot = await loadSnapshot(this.snapshotFile());
    this.releasedBundles = this.contentState() === 'released'
      ? await loadReleasedBundles(this.releasedBundlesFile())
      : new Map<string, HarvestedBundle[]>();
    const primitives: Primitive[] = [];
    const sourceRevisions = new Map<string, SourceRevisionEntry>();
    const sourceCoverage = new Map<string, HarvestSourceCoverage>();
    const concurrency = Math.max(1, this.opts.concurrency ?? 1);

    const queue = [...this.opts.sources];
    const workers: Promise<void>[] = [];

    const worker = async (): Promise<void> => {
      while (queue.length > 0) {
        const spec = queue.shift();
        if (!spec) {
          return;
        }
        await this.processSource(spec, log, primitives, snapshot, sourceRevisions, sourceCoverage);
      }
    };
    for (let i = 0; i < concurrency; i += 1) {
      workers.push(worker());
    }
    await Promise.all(workers);

    await log.close();

    // Reconstruct the index from the complete active source set. A source can
    // be skipped (and restored from the snapshot) or fail transiently after a
    // previous successful run. The old implementation only saved primitives
    // produced by this invocation, which turned an otherwise recoverable warm
    // run into a one-source/empty index when GitHub returned 403/404 errors.
    const currentBySource = new Map<string, Primitive[]>();
    for (const p of primitives) {
      const list = currentBySource.get(p.bundle.sourceId) ?? [];
      list.push(p);
      currentBySource.set(p.bundle.sourceId, list);
    }
    const activeSourceIds = new Set(this.opts.sources.map((source) => source.id));
    const fresh = new Map<string, Primitive[]>();
    for (const sourceId of activeSourceIds) {
      // Released indexes only hold content verified in this run or skipped
      // at an identical release revision; never resurrect a failed or
      // unsupported source from an earlier run.
      const carryOver = this.contentState() === 'released' && sourceCoverage.get(sourceId)?.state !== 'skipped'
        ? undefined
        : snapshot.get(sourceId);
      fresh.set(sourceId, currentBySource.get(sourceId) ?? carryOver ?? []);
    }
    await saveSnapshot(this.snapshotFile(), fresh);
    if (this.contentState() === 'released') {
      const kept = new Map<string, HarvestedBundle[]>();
      for (const coverage of sourceCoverage.values()) {
        if (coverage.bundles !== undefined) {
          kept.set(coverage.sourceId, coverage.bundles);
        }
      }
      await saveReleasedBundles(this.releasedBundlesFile(), kept);
    }

    const indexPrimitives = [...fresh.values()].flat();
    const sourceRevision = createSourceRevision([...sourceRevisions.values()]);
    const sourceRevisionsMap = Object.fromEntries(
      [...sourceRevisions.values()]
        .filter((entry) => sourceCoverage.get(entry.sourceId)?.state !== 'failed')
        .map((entry) => [entry.sourceId, entry.revision])
    );
    const index = await PrimitiveIndex.buildFromPrimitives(indexPrimitives, {
      hubId: this.opts.hubId,
      sourceRevision,
      sourceRevisions: sourceRevisionsMap,
      previousIndex: this.opts.force ? undefined : this.opts.previousIndex,
      embeddings: this.opts.embeddings,
      embeddingStrategy: this.opts.embeddingStrategy,
      vectorEncoding: this.opts.vectorEncoding,
      searchProfileId: this.opts.searchProfileId,
      onLog: this.opts.onLog
    });
    const summary = log.summary();
    return {
      ...summary,
      totalMs: Date.now() - startedAt,
      index,
      sourceRevision,
      sourceCoverage: this.opts.sources.map((source) => sourceCoverage.get(source.id) ?? {
        sourceId: source.id,
        state: 'failed',
        message: 'Source did not produce a harvest outcome.'
      }),
      contentState: this.contentState()
    };
  }

  private contentState(): HarvestContentState {
    return this.opts.contentState ?? 'branch';
  }

  private releasedBundlesFile(): string {
    return path.join(path.dirname(this.opts.progressFile), this.opts.allVersions ? 'released-bundles.all.json' : 'released-bundles.json');
  }

  private snapshotFile(): string {
    const name = this.contentState() === 'released'
      ? (this.opts.allVersions ? 'primitives-snapshot.released-all.json' : 'primitives-snapshot.released.json')
      : 'primitives-snapshot.json';
    return path.join(path.dirname(this.opts.progressFile), name);
  }

  private async processSource(
    spec: HubSourceSpec,
    log: HarvestProgressLog,
    out: Primitive[],
    snapshot: Map<string, Primitive[]>,
    sourceRevisions: Map<string, SourceRevisionEntry>,
    sourceCoverage: Map<string, HarvestSourceCoverage>
  ): Promise<void> {
    const bundleId = spec.id;
    this.opts.onLog?.(`processing source ${spec.id}...`);
    this.opts.onEvent?.({ kind: 'source-start', sourceId: spec.id });
    let commitSha: string | undefined;
    if (this.contentState() === 'released' && spec.type !== 'github') {
      sourceCoverage.set(spec.id, {
        sourceId: spec.id,
        state: 'unsupported',
        primitives: 0,
        message: `${spec.type} sources have no released state to index`,
        ...this.authenticationCoverage(spec.id)
      });
      this.opts.onLog?.(`source ${spec.id} unsupported in released mode`);
      return;
    }
    try {
      const client = this.clientFor(spec);
      const releaseProvider = this.contentState() === 'released'
        ? new GitHubReleaseBundleProvider({
          spec, client, includePrereleases: this.opts.includePrereleases, allVersions: this.opts.allVersions
        })
        : undefined;
      commitSha = releaseProvider === undefined
        ? await this.resolveCommitShaForSource(spec, client)
        : `${await releaseProvider.getRevision()}:complete-v1`;
      sourceRevisions.set(spec.id, {
        sourceId: spec.id,
        url: spec.url,
        branch: spec.branch,
        revision: commitSha
      });
      // Released source metadata and primitives must both survive to allow a skip.
      const forceSource = releaseProvider !== undefined
        && (!this.releasedBundles.has(spec.id) || !snapshot.has(spec.id));
      const skipReason = await this.checkSkipConditions(spec, bundleId, commitSha, log, snapshot, out, forceSource, releaseProvider !== undefined);
      if (skipReason !== undefined) {
        sourceCoverage.set(spec.id, {
          sourceId: spec.id,
          state: 'skipped',
          revision: commitSha,
          message: skipReason,
          ...(releaseProvider === undefined ? {} : { bundles: this.releasedBundles.get(spec.id) }),
          ...this.authenticationCoverage(spec.id)
        });
        this.opts.onLog?.(`source ${spec.id} skipped`);
        return;
      }
      const released = releaseProvider === undefined
        ? undefined
        : await this.harvestReleasedSource(releaseProvider, spec, bundleId, commitSha, log, out);
      const primsTotal = released === undefined
        ? await this.harvestSource(spec, bundleId, commitSha, log, out, client)
        : released.reduce((n, b) => n + b.primitives, 0);
      sourceCoverage.set(spec.id, {
        sourceId: spec.id,
        state: 'indexed',
        primitives: primsTotal,
        revision: commitSha,
        ...(released?.length === 0 ? { message: 'no published release with one deployment manifest and one ZIP asset' } : {}),
        ...(released === undefined ? {} : { bundles: released }),
        ...this.authenticationCoverage(spec.id)
      });
      this.opts.onLog?.(`source ${spec.id} done: ${String(primsTotal)} primitive${primsTotal === 1 ? '' : 's'}`);
      this.opts.onEvent?.({
        kind: 'source-done', sourceId: spec.id, commitSha,
        primitives: primsTotal, ms: Date.now()
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!sourceRevisions.has(spec.id)) {
        sourceRevisions.set(spec.id, {
          sourceId: spec.id,
          url: spec.url,
          branch: spec.branch,
          revision: commitSha ?? 'unknown'
        });
      }
      await log.recordError({
        sourceId: spec.id, bundleId,
        commitSha: commitSha ?? 'unknown', error: msg
      });
      sourceCoverage.set(spec.id, {
        sourceId: spec.id,
        state: 'failed',
        revision: commitSha,
        message: msg,
        ...this.authenticationCoverage(spec.id)
      });
      this.opts.onEvent?.({ kind: 'source-error', sourceId: spec.id, error: msg });
    }
  }

  private authenticationCoverage(sourceId: string): { authenticationCategory?: GitHubSourceAuthCategory } {
    const category = this.opts.sourceAuthenticationCategories?.get(sourceId);
    return category === undefined ? {} : { authenticationCategory: category };
  }

  private async resolveCommitShaForSource(spec: HubSourceSpec, client: GitHubApi): Promise<string> {
    const preflightRevision = this.opts.sourcePreflightRevisions?.get(spec.id);
    if (preflightRevision !== undefined) {
      return preflightRevision;
    }
    return resolveCommitSha(client, {
      owner: spec.owner,
      repo: spec.repo,
      ref: spec.branch,
      etagStore: this.opts.etagStore
    });
  }

  private async checkSkipConditions(
    spec: HubSourceSpec,
    bundleId: string,
    commitSha: string,
    log: HarvestProgressLog,
    snapshot: Map<string, Primitive[]>,
    out: Primitive[],
    forceSource = false,
    acceptCompletedSkip = false
  ): Promise<string | undefined> {
    if (!this.opts.force && !forceSource && !log.shouldResume(spec.id, bundleId, commitSha, acceptCompletedSkip)) {
      await log.recordSkip({
        sourceId: spec.id, bundleId, commitSha,
        reason: 'already-harvested'
      });
      const cached = snapshot.get(spec.id) ?? [];
      out.push(...cached);
      this.opts.onEvent?.({
        kind: 'source-skip', sourceId: spec.id, commitSha, reason: 'already-harvested'
      });
      return 'already-harvested';
    }
    if (this.opts.dryRun) {
      await log.recordSkip({
        sourceId: spec.id, bundleId, commitSha,
        reason: 'dry-run'
      });
      this.opts.onEvent?.({
        kind: 'source-skip', sourceId: spec.id, commitSha, reason: 'dry-run'
      });
      return 'dry-run';
    }
    return undefined;
  }

  private async harvestSource(
    spec: HubSourceSpec,
    bundleId: string,
    commitSha: string,
    log: HarvestProgressLog,
    out: Primitive[],
    client: GitHubApi
  ): Promise<number> {
    const startedRepo = Date.now();
    if (spec.type === 'awesome-copilot-plugin') {
      return this.harvestPluginSource(spec, bundleId, commitSha, log, out, startedRepo, client);
    }
    if (spec.type === 'awesome-copilot') {
      return this.harvestAwesomeCopilotSource(spec, bundleId, commitSha, log, out, startedRepo, client);
    }
    return this.harvestGitHubSource(spec, bundleId, commitSha, log, out, startedRepo, client);
  }

  private async harvestReleasedSource(
    provider: GitHubReleaseBundleProvider,
    spec: HubSourceSpec,
    bundleId: string,
    revision: string,
    log: HarvestProgressLog,
    out: Primitive[]
  ): Promise<HarvestedBundle[]> {
    const startedRepo = Date.now();
    const { ignored } = await provider.getSelection();
    for (const entry of ignored.filter((e) => e.reason !== 'superseded')) {
      this.opts.onLog?.(`source ${spec.id}: ignoring release ${entry.tag}: ${entry.reason}`);
    }
    const produced: Primitive[] = [];
    const bundles: HarvestedBundle[] = [];
    for await (const ref of provider.listBundles()) {
      const start = produced.length;
      const count = await this.harvestBatches(provider, [ref], spec.id, revision, log, produced, 1, true);
      if (this.opts.allVersions) {
        for (let i = start; i < produced.length; i += 1) {
          produced[i].id = `${produced[i].id}@${encodeURIComponent(ref.bundleVersion)}`;
        }
      }
      bundles.push({ bundleId: ref.bundleId, bundleVersion: ref.bundleVersion, primitives: count, provenance: ref.provenance });
    }
    out.push(...produced);
    await log.recordDone({
      sourceId: spec.id, bundleId, commitSha: revision,
      primitives: 0, ms: Date.now() - startedRepo
    });
    return bundles;
  }

  private async harvestPluginSource(
    spec: HubSourceSpec,
    bundleId: string,
    commitSha: string,
    log: HarvestProgressLog,
    out: Primitive[],
    startedRepo: number,
    client: GitHubApi
  ): Promise<number> {
    const provider = new AwesomeCopilotPluginBundleProvider({
      spec, client, cache: this.opts.cache,
      etagStore: this.opts.etagStore
    });
    const refs = await this.collectRefs(provider);
    const pluginConcurrency = Math.max(1, this.opts.concurrency ?? 4);
    const primsTotal = await this.harvestBatches(provider, refs, spec.id, commitSha, log, out, pluginConcurrency);
    await log.recordDone({
      sourceId: spec.id, bundleId, commitSha,
      primitives: 0, ms: Date.now() - startedRepo
    });
    return primsTotal;
  }

  private async harvestAwesomeCopilotSource(
    spec: HubSourceSpec,
    bundleId: string,
    commitSha: string,
    log: HarvestProgressLog,
    out: Primitive[],
    startedRepo: number,
    client: GitHubApi
  ): Promise<number> {
    const provider = new AwesomeCopilotBundleProvider({
      spec, client, cache: this.opts.cache
    });
    const refs = await this.collectRefs(provider);
    const collectionConcurrency = Math.max(1, this.opts.concurrency ?? 4);
    const primsTotal = await this.harvestBatches(provider, refs, spec.id, commitSha, log, out, collectionConcurrency);
    await log.recordDone({
      sourceId: spec.id, bundleId, commitSha,
      primitives: 0, ms: Date.now() - startedRepo
    });
    return primsTotal;
  }

  private async harvestGitHubSource(
    spec: HubSourceSpec,
    bundleId: string,
    commitSha: string,
    log: HarvestProgressLog,
    out: Primitive[],
    startedRepo: number,
    client: GitHubApi
  ): Promise<number> {
    await log.recordStart({ sourceId: spec.id, bundleId, commitSha });
    const provider = new GitHubSingleBundleProvider({
      spec, client, cache: this.opts.cache
    });
    const refs = await this.collectRefs(provider);
    const ref = refs[0];
    const prims = await harvestBundle(provider, ref);
    out.push(...prims);
    await log.recordDone({
      sourceId: spec.id, bundleId, commitSha,
      primitives: prims.length, ms: Date.now() - startedRepo
    });
    return prims.length;
  }

  private async collectRefs(provider: BundleProvider): Promise<Parameters<typeof harvestBundle>[1][]> {
    const refs: Parameters<typeof harvestBundle>[1][] = [];
    for await (const ref of provider.listBundles()) {
      refs.push(ref);
    }
    return refs;
  }

  private async harvestBatches(
    provider: BundleProvider,
    refs: Parameters<typeof harvestBundle>[1][],
    sourceId: string,
    commitSha: string,
    log: HarvestProgressLog,
    out: Primitive[],
    concurrency: number,
    requireComplete = false
  ): Promise<number> {
    let primsTotal = 0;
    const harvestOne = async (ref: Parameters<typeof harvestBundle>[1]): Promise<number> => {
      const perStart = Date.now();
      await log.recordStart({
        sourceId, bundleId: ref.bundleId, commitSha
      });
      const prims = await harvestBundle(provider, ref, { requireComplete });
      const ms = Date.now() - perStart;
      out.push(...prims);
      await log.recordDone({
        sourceId, bundleId: ref.bundleId, commitSha,
        primitives: prims.length, ms
      });
      return prims.length;
    };
    for (let i = 0; i < refs.length; i += concurrency) {
      const batch = refs.slice(i, i + concurrency);
      const counts = await Promise.all(batch.map((r) => harvestOne(r)));
      primsTotal += counts.reduce((a, b) => a + b, 0);
    }
    return primsTotal;
  }
}

/**
 * Snapshot of the latest Primitive[] per sourceId. Persisted next to the
 * progress log so warm runs can serve an up-to-date index even when every
 * source is skipped. Written atomically via tmp + rename.
 * @param file - Absolute path of the snapshot JSON file.
 */
async function loadSnapshot(file: string): Promise<Map<string, Primitive[]>> {
  try {
    const raw = await (await import('node:fs/promises')).readFile(file, 'utf8');
    const obj = JSON.parse(raw) as { primitivesBySource: Record<string, Primitive[]> };
    return new Map(Object.entries(obj.primitivesBySource ?? {}));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return new Map();
    }
    // Corrupt snapshot is not fatal; the worst case is an empty warm-run
    // index on one run, which the next run will repopulate.
    return new Map();
  }
}

async function loadReleasedBundles(file: string): Promise<Map<string, HarvestedBundle[]>> {
  try {
    const raw = await (await import('node:fs/promises')).readFile(file, 'utf8');
    const obj = JSON.parse(raw) as { bundlesBySource?: Record<string, HarvestedBundle[]> };
    return new Map(Object.entries(obj.bundlesBySource ?? {}));
  } catch {
    // Missing or corrupt: skipped sources then report no bundle list until re-harvested.
    return new Map();
  }
}

async function saveReleasedBundles(file: string, bundles: Map<string, HarvestedBundle[]>): Promise<void> {
  const fsPromises = await import('node:fs/promises');
  await fsPromises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsPromises.writeFile(tmp, JSON.stringify({ bundlesBySource: Object.fromEntries(bundles) }), 'utf8');
  await fsPromises.rename(tmp, file);
}

async function saveSnapshot(file: string, snapshot: Map<string, Primitive[]>): Promise<void> {
  const fsPromises = await import('node:fs/promises');
  await fsPromises.mkdir(path.dirname(file), { recursive: true });
  const obj = { primitivesBySource: Object.fromEntries(snapshot) };
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsPromises.writeFile(tmp, JSON.stringify(obj), 'utf8');
  await fsPromises.rename(tmp, file);
}
