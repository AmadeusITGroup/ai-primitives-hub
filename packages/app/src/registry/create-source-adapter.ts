/**
 * Maps a `RegistrySource` to its concrete `infra` `SourceAdapter`,
 * building whatever adapter-specific dependencies (a `GitHubApi` for the
 * four GitHub-hosted source types, nothing extra for the four fs-only
 * ones) each constructor needs.
 *
 * This is the "wire it up" half of the migration plan's
 * adapter-unification cutover (§7.5 Phase 4 item 3, decision #10): the
 * eight `infra` adapters already exist and are field-identical to the
 * extension's own `src/adapters/*` (see `core`'s `domain/bundle/types.ts`
 * module doc), but nothing had ever constructed one outside of `infra`'s
 * own tests. Delivery-context-specific pieces - which `TokenProvider`s to
 * fall back to (a VS Code auth session bridge for the extension, none for
 * the CLI today), and the four Node port implementations - are supplied
 * by the caller via `SourceAdapterFactoryDeps`, not hardcoded here, so
 * this stays usable from both `apps/vscode-extension` and `packages/cli`.
 *
 * A source's own explicit `source.token` (if set) always wins over the
 * caller-supplied fallback chain, mirroring every one of the extension's
 * four hand-rolled auth chains today (explicit token checked first).
 * @module registry/create-source-adapter
 */
import {
  type AzureDevOpsApi,
  type Clock,
  type FileSystem,
  type GitHubApi,
  type GitHubRepositoryTarget,
  type GitHubSourceAuthCategory,
  type HttpClient,
  type HttpCredentialProvider,
  parseGitHubOwnerRepo,
  type ProcessRunner,
  type RegistrySource,
  type ReleaseAssetCache,
  type SourceAdapter,
  type TokenProvider,
} from '@ai-primitives-hub/core';
import {
  AnonymousCredentialProvider,
  ApmAdapter,
  ArtifactoryHttpClient,
  ArtifactorySourceAdapter,
  AwesomeCopilotAdapter,
  AzureDevOpsAdapter,
  AzureDevOpsApiClient,
  CompositeTokenProvider,
  GitHubAdapter,
  GitHubApiClient,
  type GitHubClientEvent,
  LocalAdapter,
  LocalApmAdapter,
  LocalAwesomeCopilotAdapter,
  LocalSkillsAdapter,
  parseGitHubRepositoryTarget,
  SkillsAdapter,
  StaticTokenProvider,
} from '@ai-primitives-hub/infra';

export interface SourceAdapterFactoryDeps {
  fs: FileSystem;
  clock: Clock;
  httpClient: HttpClient;
  processRunner: ProcessRunner;
  /**
   * Tried, in order, for any GitHub-hosted source that doesn't have its
   * own explicit `source.token` - e.g. a VS Code auth session bridge
   * followed by the `gh` CLI for the extension, or just the `gh` CLI for
   * the CLI itself.
   */
  fallbackTokenProviders: readonly TokenProvider[];
  /** Builds a source-scoped Artifactory credential provider; GitHub providers are never used for Artifactory. */
  artifactoryCredentialFactory?: (source: RegistrySource) => HttpCredentialProvider;
  /** Optional preflight authentication decisions, keyed by source id. */
  sourceAuthentication?: ReadonlyMap<string, SourceAuthenticationContext>;
  /** Optional request/retry diagnostics; callers must redact raw event URLs. */
  onGitHubEvent?: (sourceId: string, event: GitHubClientEvent) => void;
  /**
   * Optional cache of the manifests GitHub sources read from release assets,
   * shared by every adapter built with these deps, so a new adapter (a new
   * session) does not request them from the API again.
   */
  releaseAssetCache?: ReleaseAssetCache;
}

export interface SourceAuthenticationContext {
  category: GitHubSourceAuthCategory;
  target: GitHubRepositoryTarget;
  /** Exactly one provider for `public-generic` or `app-authenticated`. */
  tokenProvider?: TokenProvider;
}

/**
 * Resolve source-aware authentication before falling back to the delivery token chain.
 * @param source
 * @param deps
 */
export function buildSourceTokenProvider(source: RegistrySource, deps: SourceAdapterFactoryDeps): TokenProvider {
  const authentication = deps.sourceAuthentication?.get(source.id);
  if (authentication !== undefined) {
    if (authentication.category === 'unresolved') {
      throw new Error(`Source ${source.id} has unresolved GitHub authentication.`);
    }
    if (authentication.category === 'public-anonymous') {
      return new StaticTokenProvider('');
    }
    if (authentication.tokenProvider === undefined) {
      throw new Error(`Source ${source.id} has no provider for ${authentication.category} authentication.`);
    }
    return authentication.tokenProvider;
  }
  const providers: TokenProvider[] = [];
  if (source.token) {
    providers.push(new StaticTokenProvider(source.token));
  }
  providers.push(...deps.fallbackTokenProviders);
  return new CompositeTokenProvider(providers);
}

function resolveSourceRepositoryTarget(source: RegistrySource): GitHubRepositoryTarget {
  try {
    return parseGitHubRepositoryTarget(source.url);
  } catch (error) {
    if (source.type === 'skills' || source.type === 'apm') {
      let url: URL | undefined;
      try {
        url = new URL(source.url);
      } catch {
        url = undefined;
      }
      const safeUrl = url !== undefined
        && url.protocol === 'https:'
        && url.port === ''
        && url.username === ''
        && url.password === ''
        && url.search === ''
        && url.hash === ''
        && !source.url.includes('?')
        && !source.url.includes('#');
      const parsed = safeUrl ? parseGitHubOwnerRepo(source.url) : null;
      if (parsed) {
        return {
          host: parsed.host,
          owner: parsed.owner,
          repository: parsed.repo
        };
      }
    }
    throw error;
  }
}

/**
 * Share source-aware API and token routing with governance release verification.
 * @param source
 * @param deps
 */
export function createSourceGitHubApi(source: RegistrySource, deps: SourceAdapterFactoryDeps): GitHubApi {
  return buildGitHubApi(source, buildSourceTokenProvider(source, deps), deps, deps.sourceAuthentication?.get(source.id));
}

function buildGitHubApi(
  source: RegistrySource,
  tokenProvider: TokenProvider,
  deps: SourceAdapterFactoryDeps,
  authentication?: SourceAuthenticationContext
): GitHubApi {
  const repositoryTarget = authentication?.target ?? resolveSourceRepositoryTarget(source);
  if (authentication !== undefined) {
    const configuredTarget = resolveSourceRepositoryTarget(source);
    if (configuredTarget.host !== repositoryTarget.host
      || configuredTarget.owner !== repositoryTarget.owner
      || configuredTarget.repository !== repositoryTarget.repository) {
      throw new Error(`Source ${source.id} authentication target does not match the configured source.`);
    }
  }
  return new GitHubApiClient(deps.httpClient, {
    tokenProvider,
    repositoryTarget,
    authenticationCategory: authentication?.category,
    onEvent: deps.onGitHubEvent === undefined ? undefined : (event) => deps.onGitHubEvent?.(source.id, event)
  });
}

function buildAzureDevOpsApi(tokenProvider: TokenProvider, deps: SourceAdapterFactoryDeps): AzureDevOpsApi {
  return new AzureDevOpsApiClient(deps.httpClient, { tokenProvider });
}

/**
 * Build the `infra` `SourceAdapter` for a `RegistrySource`.
 * @param source - The source to build an adapter for.
 * @param deps - Shared, delivery-context-specific dependencies (Node port implementations + auth fallback chain).
 */
export function createSourceAdapter(source: RegistrySource, deps: SourceAdapterFactoryDeps): SourceAdapter {
  const authentication = deps.sourceAuthentication?.get(source.id);
  switch (source.type) {
    case 'local': {
      return new LocalAdapter(source, deps.fs);
    }
    case 'local-apm': {
      return new LocalApmAdapter(source, deps.fs, deps.clock);
    }
    case 'local-awesome-copilot': {
      return new LocalAwesomeCopilotAdapter(source, deps.fs);
    }
    case 'local-skills': {
      return new LocalSkillsAdapter(source, deps.fs, deps.clock);
    }
    case 'github': {
      return new GitHubAdapter(source, buildGitHubApi(source, buildSourceTokenProvider(source, deps), deps, authentication), {
        releaseAssetCache: deps.releaseAssetCache
      });
    }
    case 'skills': {
      return new SkillsAdapter(source, buildGitHubApi(source, buildSourceTokenProvider(source, deps), deps, authentication), deps.clock);
    }
    case 'awesome-copilot': {
      return new AwesomeCopilotAdapter(source, buildGitHubApi(source, buildSourceTokenProvider(source, deps), deps, authentication), deps.clock);
    }
    case 'apm': {
      const tokenProvider = buildSourceTokenProvider(source, deps);
      return new ApmAdapter(source, buildGitHubApi(source, tokenProvider, deps, authentication), deps.processRunner, deps.fs, deps.clock, tokenProvider);
    }
    case 'azure-devops': {
      return new AzureDevOpsAdapter(
        source,
        buildAzureDevOpsApi(buildSourceTokenProvider(source, deps), deps),
        deps.clock
      );
    }
    case 'artifactory': {
      const credentials = deps.artifactoryCredentialFactory?.(source) ?? new AnonymousCredentialProvider();
      return new ArtifactorySourceAdapter(source, new ArtifactoryHttpClient(deps.httpClient, credentials, source.url));
    }
    default: {
      throw new Error(`No adapter for source type: ${String(source.type)}`);
    }
  }
}
