/**
 * Main Registry Manager
 * Orchestrates all registry operations including sources, bundles, profiles, and installations
 */

import {
  createHash,
} from 'node:crypto';
import * as path from 'node:path';
import {
  activateRegistryProfile,
  remapBundleSource as appRemapBundleSource,
  canonicalizeIndexHubId,
  createLocalProfile,
  deactivateRegistryProfile,
  deleteLocalProfile,
  detectBundleUpdates,
  exportLocalProfile,
  exportRegistrySettings,
  hydrateSourceReadmes,
  importLocalProfile,
  importRegistrySettings,
  installRegistryBundle,
  isHubProfile as isAppHubProfile,
  listAllProfiles,
  listInstalledBundles as listInstalledBundlesCore,
  listLocalProfiles as listLocalProfilesCore,
  recordIdentityOf,
  reuseCachedSourceReadmes,
  searchRegistryBundles,
  uninstallInstalledBundle,
  updateLocalProfile,
  updateRegistryBundle,
} from '@ai-primitives-hub/app';
import type {
  LogEvent,
} from '@ai-primitives-hub/app';
import type {
  BundleProvider,
  PrimitiveIndexKey,
  ProfileBundleSyncResult,
  RegistryError,
} from '@ai-primitives-hub/core';
import {
  isRecordError,
} from '@ai-primitives-hub/core';
import {
  BlobCache,
  CompositeBundleProvider,
  CompositeTokenProvider,
  createRegistrySourceBundleProvider,
  createSourceRevision,
  GhCliTokenProvider,
  GitHubApiClient,
  GitHubAdapter as InfraGitHubAdapter,
  NodeHttpClient,
  SourceAdapterBundleProvider,
  StaticTokenProvider,
  XdgAppStorage,
} from '@ai-primitives-hub/infra';
import * as vscode from 'vscode';
import {
  createCoreRegistryAdapter,
  createRegistryAdapter,
} from '../adapters/infra-adapter-factory';
import {
  IRepositoryAdapter,
} from '../adapters/repository-adapter';
import {
  VsCodeSessionTokenProvider,
} from '../adapters/vscode-session-token-provider';
import {
  RegistryStorage,
} from '../storage/registry-storage';
import {
  AutoUpdatePreferenceChangedEvent,
  Bundle,
  BundleUpdate,
  InstallationScope,
  InstalledBundle,
  InstallOptions,
  Profile,
  RegistrySource,
  RepositoryCommitMode,
  SearchQuery,
  SourceSyncedEvent,
  SourceType,
  ValidationResult,
} from '../types/registry';
import {
  ExportFormat,
  ImportStrategy,
} from '../types/settings';
import {
  BundleIdentityMatcher,
} from '../utils/bundle-identity-matcher';
import {
  findUserRecordBundle,
  isInUserRecord,
  listUserRecordBundles,
  type UserRecordReader,
} from '../utils/bundle-scope-utils';
import {
  type CliManagedAction,
  isCliManagedError,
  showCliManagedBatchWarning,
} from '../utils/cli-managed';
import {
  CONCURRENCY_CONSTANTS,
  WARNING_RESULTS,
} from '../utils/constants';
import {
  UpdateCancelledError,
} from '../utils/error-handler';
import {
  Logger,
} from '../utils/logger';
import {
  getWorkspaceRoot,
} from '../utils/scope-selection-ui';
import {
  generateLegacyHubSourceId,
} from '../utils/source-id-utils';
import {
  VersionManager,
} from '../utils/version-manager';
import {
  AutoUpdateService,
} from './auto-update-service';
import {
  BundleInstaller,
} from './bundle-installer';
import {
  ExtensionRecordAdapter,
} from './extension-record-adapter';
import {
  HubManager,
} from './hub-manager';
import {
  InstallRecordListing,
  type UserRecordItems,
} from './install-record-listing';
import {
  LocalModificationWarningService,
} from './local-modification-warning-service';
import {
  SourceTokenVault,
} from './source-token-vault';
import {
  UserScopeService,
} from './user-scope-service';
import {
  VersionConsolidator,
} from './version-consolidator';

/** A bundle a profile names, with its version when known. */
interface ProfileBundleRef {
  id: string;
  version?: string;
}

/**
 * Results from auto-update operations
 */
interface UpdateResults {
  succeeded: string[];
  failed: { bundleId: string; error: string }[];
  skipped: string[];
}

/**
 * Wrap a native tree-based `BundleProvider` with a release/adapter-based
 * fallback (`SourceAdapterBundleProvider`). When a GitHub source has no default
 * branch commit (`422` on `/commits/main`) or only publishes release archives,
 * the fallback provider enumerates and extracts its release bundles so the
 * source is still indexed and persisted in `sourceRevisions`.
 * @param primary
 * @param fallbackFactory
 */
function createFallbackBundleProvider(
  primary: BundleProvider,
  fallbackFactory: () => BundleProvider
): BundleProvider {
  let fallbackInstance: BundleProvider | undefined;
  const getFallback = (): BundleProvider => {
    fallbackInstance ??= fallbackFactory();
    return fallbackInstance;
  };
  const fallbackRefs = new Set<string>();
  const refIdentity = (ref: { sourceId: string; bundleId: string; bundleVersion: string }): string =>
    `${ref.sourceId}\u0000${ref.bundleId}\u0000${ref.bundleVersion}`;
  return {
    async* listBundles() {
      let yieldedFromPrimary = false;
      try {
        for await (const ref of primary.listBundles()) {
          yieldedFromPrimary = true;
          yield ref;
        }
      } catch (error) {
        if (yieldedFromPrimary) {
          throw error;
        }
        Logger.getInstance().debug(
          `Native primitive provider failed before yielding bundles; falling back to release adapter: ${error instanceof Error ? error.message : String(error)}`
        );
        const fallback = getFallback();
        let yieldedFromFallback = false;
        for await (const ref of fallback.listBundles()) {
          yieldedFromFallback = true;
          fallbackRefs.add(refIdentity(ref));
          yield ref;
        }
        if (!yieldedFromFallback) {
          throw error;
        }
      }
    },
    readManifest: (ref) => fallbackRefs.has(refIdentity(ref))
      ? getFallback().readManifest(ref)
      : primary.readManifest(ref),
    readFile: (ref, relPath) => fallbackRefs.has(refIdentity(ref))
      ? getFallback().readFile(ref, relPath)
      : primary.readFile(ref, relPath)
  };
}

/**
 * The one warning of a batch uninstall stopped by a `RECORD.*` error.
 * @param failure - The item whose error stopped the batch.
 * @param failure.id - Its bundle id.
 * @param failure.error - The error.
 * @param done - Ids uninstalled before the stop.
 * @param skipped - Ids another tool's entry holds.
 * @param notAttempted - Ids never started.
 */
const batchUninstallStoppedMessage = (
  failure: { id: string; error: RegistryError },
  done: readonly string[],
  skipped: readonly string[],
  notAttempted: readonly string[]
): string => {
  const file = typeof failure.error.context?.file === 'string' ? ` in ${failure.error.context.file}` : '';
  const list = (ids: readonly string[]): string => (ids.length === 0 ? 'none' : ids.join(', '));
  return `Uninstall stopped at ${failure.id}: ${failure.error.code}${file}. Uninstalled: ${list(done)}. `
    + `Skipped (installed for another tool): ${list(skipped)}. Not attempted: ${list(notAttempted)}.`;
};

/**
 * Registry Manager
 * Main entry point for all registry operations
 */
export class RegistryManager {
  private static instance: RegistryManager;

  /**
   * Reset the singleton instance.
   * Intended for test isolation.
   */
  public static resetInstance(): void {
    RegistryManager.instance = undefined as any;
  }

  /**
   * Get singleton instance
   * @param context
   */
  public static getInstance(context?: vscode.ExtensionContext): RegistryManager {
    if (!RegistryManager.instance && context) {
      RegistryManager.instance = new RegistryManager(context);
    }
    if (!RegistryManager.instance) {
      throw new Error('RegistryManager not initialized. Provide context on first call.');
    }
    return RegistryManager.instance;
  }

  private readonly storage: RegistryStorage;
  private readonly tokenVault: SourceTokenVault;
  private hubManager?: HubManager;
  private _autoUpdateService?: AutoUpdateService;
  private readonly installer: BundleInstaller;
  private readonly recordAdapter: ExtensionRecordAdapter;
  private readonly logger: Logger;
  private readonly adapters = new Map<string, IRepositoryAdapter>();
  private readonly versionConsolidator: VersionConsolidator;
  /** Reads the repository install records for the listing; created on first use. */
  private installRecordListing: InstallRecordListing | undefined;
  private sourcesCache: RegistrySource[] = [];
  private readonly primitiveIndexKeyCache = new Map<string, {
    key: PrimitiveIndexKey;
    sourceRevisions: Readonly<Record<string, string>>;
    expiresAt: number;
  }>();

  private readonly primitiveIndexKeyRequests = new Map<string, Promise<{
    key: PrimitiveIndexKey;
    sourceRevisions: Readonly<Record<string, string>>;
  }>>();

  // Event emitters
  private readonly _onBundleInstalled = new vscode.EventEmitter<InstalledBundle>();
  private readonly _onBundleUninstalled = new vscode.EventEmitter<string>();
  private readonly _onBundleUpdated = new vscode.EventEmitter<InstalledBundle>();
  private readonly _onBundlesInstalled = new vscode.EventEmitter<InstalledBundle[]>();
  private readonly _onBundlesUninstalled = new vscode.EventEmitter<string[]>();
  private readonly _onProfileActivated = new vscode.EventEmitter<Profile>();
  private readonly _onProfileDeactivated = new vscode.EventEmitter<string>();
  private readonly _onProfileCreated = new vscode.EventEmitter<Profile>();
  private readonly _onProfileUpdated = new vscode.EventEmitter<Profile>();
  private readonly _onProfileDeleted = new vscode.EventEmitter<string>();
  private readonly _onSourceAdded = new vscode.EventEmitter<RegistrySource>();
  private readonly _onSourceRemoved = new vscode.EventEmitter<string>();
  private readonly _onSourceUpdated = new vscode.EventEmitter<string>();
  private readonly _onSourceSynced = new vscode.EventEmitter<SourceSyncedEvent>();
  private readonly _onAutoUpdatePreferenceChanged = new vscode.EventEmitter<AutoUpdatePreferenceChangedEvent>();
  private readonly _onRepositoryBundlesChanged = new vscode.EventEmitter<void>();
  private readonly _onReadmeDownloaded = new vscode.EventEmitter<{ sourceId: string; bundleIds: string[] }>();
  private readonly _onReadmeDownloadComplete = new vscode.EventEmitter<{ sourceId: string; succeeded: string[]; failed: string[] }>();

  // Public event accessors
  public readonly onBundleInstalled = this._onBundleInstalled.event;
  public readonly onBundleUninstalled = this._onBundleUninstalled.event;
  public readonly onBundleUpdated = this._onBundleUpdated.event;
  public readonly onBundlesInstalled = this._onBundlesInstalled.event;
  public readonly onBundlesUninstalled = this._onBundlesUninstalled.event;
  public readonly onProfileActivated = this._onProfileActivated.event;
  public readonly onProfileDeactivated = this._onProfileDeactivated.event;
  public readonly onProfileCreated = this._onProfileCreated.event;
  public readonly onProfileUpdated = this._onProfileUpdated.event;
  public readonly onProfileDeleted = this._onProfileDeleted.event;
  public readonly onSourceAdded = this._onSourceAdded.event;
  public readonly onSourceRemoved = this._onSourceRemoved.event;
  public readonly onSourceUpdated = this._onSourceUpdated.event;
  public readonly onSourceSynced = this._onSourceSynced.event;
  public readonly onAutoUpdatePreferenceChanged = this._onAutoUpdatePreferenceChanged.event;
  public readonly onRepositoryBundlesChanged = this._onRepositoryBundlesChanged.event;
  public readonly onReadmeDownloaded = this._onReadmeDownloaded.event;
  public readonly onReadmeDownloadComplete = this._onReadmeDownloadComplete.event; // Useful for debugging and testing to know when all downloads are finished

  private constructor(private readonly context: vscode.ExtensionContext) {
    this.storage = new RegistryStorage(context);
    this.tokenVault = new SourceTokenVault(context.secrets ?? {
      get: async () => undefined,
      store: async () => undefined,
      delete: async () => undefined
    });
    // User-level migration reads this profile's RegistryStorage user installs.
    this.recordAdapter = new ExtensionRecordAdapter({
      sources: {
        listSources: () => this.storage.getSources(),
        getActiveHubId: async () => (await this.hubManager?.getActiveHubId()) ?? null,
        getHub: async (hubId) => {
          const hub = await this.hubManager?.getHub(hubId);
          return hub ? { name: hub.config.metadata.name, reference: hub.reference } : null;
        }
      },
      userRecordPath: this.storage.getPaths().userRecord,
      profileStore: {
        getInstalledBundles: () => this.storage.getInstalledBundles('user'),
        syncedTargetPaths: (bundleId) => new UserScopeService(this.context).syncedTargetPaths(bundleId),
        removeInstallation: (bundleId) => this.storage.removeInstallation(bundleId, 'user')
      },
      memento: context.globalState
    });
    this.installer = new BundleInstaller(context, this.recordAdapter.hostTool, this.recordAdapter);
    this.logger = Logger.getInstance();
    if (this.recordAdapter.usesSharedUserRecord()) {
      this.logger.info(`User installs are recorded in the shared user record: ${this.storage.getPaths().userRecord}`);
    }

    // Initialize version consolidator with source type resolver
    this.versionConsolidator = new VersionConsolidator();
    this.versionConsolidator.setSourceTypeResolver((sourceId: string) => this.getSourceType(sourceId));
  }

  // None in WSL or when the record cannot be read.
  private listUserRecordBundles(): Promise<UserRecordItems> {
    return listUserRecordBundles(this.userRecordReader());
  }

  // At user scope this adds the user record's bundles, except in WSL; the record wins over a stored item of any version.
  private async listStoredBundles(scope?: InstallationScope): Promise<InstalledBundle[]> {
    const stored = await this.storage.getInstalledBundles(scope);
    if (scope !== undefined && scope !== 'user') {
      return stored;
    }
    const listed = await this.listUserRecordBundles();
    return [...stored.filter((bundle) => bundle.scope !== 'user' || !isInUserRecord(listed, bundle)), ...listed.items];
  }

  // Falls back to the user record's host-tool item at user scope, or a lone `unknown` one when asked.
  private async getStoredOrUserBundle(bundleId: string, scope: InstallationScope, withLoneUnknown = false): Promise<InstalledBundle | undefined> {
    const stored = await this.storage.getInstalledBundle(bundleId, scope);
    return stored !== undefined || scope !== 'user' ? stored : findUserRecordBundle(this.userRecordReader(), bundleId, { withLoneUnknown });
  }

  // A user install already in the shared user record is not stored again.
  private async recordStoredInstallation(installation: InstalledBundle): Promise<void> {
    if (installation.scope === 'user' && installation.recordOrigin === 'install-record') {
      return;
    }
    await this.storage.recordInstallation(installation);
  }

  // `undefined` when the profile is not a hub profile.
  private async getHubProfileBundles(profileId: string): Promise<ProfileBundleRef[] | undefined> {
    if (!this.hubManager) {
      return undefined;
    }
    const hubProfile = (await this.hubManager.listActiveHubProfiles()).find((candidate) => candidate.id === profileId);
    if (!hubProfile) {
      return undefined;
    }
    const state = await this.hubManager.getActiveProfile(hubProfile.hubId);
    return state?.profileId === profileId
      ? state.syncedBundles.map((id) => ({ id, version: state.syncedBundleVersions?.[id] }))
      : (hubProfile.bundles ?? []).map((bundle) => ({ id: bundle.id, version: bundle.version }));
  }

  // Adds the host tool's user record items of the profile's bundles, any version: the record has no profile key.
  private async listProfileInstalls(profileId: string, hubBundles?: ProfileBundleRef[]): Promise<InstalledBundle[]> {
    const stored = await this.storage.getInstalledBundles();
    const bundles: ProfileBundleRef[] = hubBundles
      ?? (await this.storage.getProfiles()).find((candidate) => candidate.id === profileId)?.bundles?.map((bundle) => ({ id: bundle.id, version: bundle.version }))
      ?? [];
    if (bundles.length === 0 || !this.recordAdapter.usesSharedUserRecord()) {
      return stored;
    }
    // A profile names a bundle by id, or by a versioned id at its version.
    const profileIds = new Set(bundles.flatMap(({ id, version }) => version === undefined ? [id] : [id, recordIdentityOf(id, version)]));
    const attributed = new Set(stored.filter((bundle) => bundle.profileId === profileId).map((bundle) => bundle.bundleId));
    const { items, hostBundleIds, hostKeys } = await this.listUserRecordBundles();
    const owned = items.filter((item) => hostBundleIds.has(item.bundleId) && !attributed.has(item.bundleId)
      && (profileIds.has(item.bundleId) || profileIds.has(hostKeys.get(item.bundleId) ?? item.bundleId)));
    return [...stored, ...owned.map((item) => ({ ...item, profileId }))];
  }

  private invalidatePrimitiveIndexKeyCache(): void {
    this.primitiveIndexKeyCache.clear();
  }

  private async buildPrimitiveIndexSnapshot(
    searchProfileId: string,
    resolveRemoteRevision = true
  ): Promise<{ key: PrimitiveIndexKey; sourceRevisions: Readonly<Record<string, string>> }> {
    const sources = (await this.storage.getSources()).filter((source) => source.enabled);
    const blobCache = new BlobCache(path.join(new XdgAppStorage().getPaths().cache, 'primitive-index-blobs'));
    const snapshot = await Promise.all(sources.map(async (source) => {
      const bundles = await this.storage.getCachedSourceBundles(source.id);
      const catalogRevision = createHash('sha256').update(JSON.stringify(bundles
        .map((bundle) => ({
          id: bundle.id,
          version: bundle.version,
          lastUpdated: bundle.lastUpdated,
          readmeRevision: bundle.readmeRevision,
          checksum: bundle.checksum
        }))
        .toSorted((a, b) => `${a.id}@${a.version}`.localeCompare(`${b.id}@${b.version}`)))).digest('hex');
      let fallbackRevision = catalogRevision;

      if (resolveRemoteRevision) {
        // Native GitHub harvesters use the repository head commit as the source
        // revision. Resolve the same revision here so CLI and VS Code converge
        // on one namespaced index instead of creating client-specific copies.
        try {
          const enrichedSource = await this.enrichSourceWithVaultToken(source);
          const tokenProviders = [
            ...(enrichedSource.token ? [new StaticTokenProvider(enrichedSource.token)] : []),
            new VsCodeSessionTokenProvider(true),
            new GhCliTokenProvider()
          ];
          const nativeProvider = createRegistrySourceBundleProvider({
            source: enrichedSource,
            client: new GitHubApiClient(new NodeHttpClient(), {
              tokenProvider: new CompositeTokenProvider(tokenProviders)
            }),
            cache: blobCache
          });
          if (nativeProvider && 'getCommitSha' in nativeProvider
            && typeof (nativeProvider as { getCommitSha?: unknown }).getCommitSha === 'function') {
            fallbackRevision = await (nativeProvider as { getCommitSha: () => Promise<string> }).getCommitSha();
          }
        } catch (error) {
          this.logger.debug(`Could not resolve primitive revision for source '${source.id}'; using cached catalog revision`, error);
        }
      }
      return {
        id: source.id,
        type: source.type,
        url: source.url,
        hubId: source.hubId,
        config: source.config,
        revision: fallbackRevision
      };
    }));
    const hubId = this.hubManager ? await this.hubManager.getActiveHubId() : null;
    const sourceRevision = createSourceRevision(snapshot.map((source) => ({
      sourceId: source.id,
      url: source.url,
      branch: typeof source.config?.branch === 'string' ? source.config.branch : 'main',
      revision: source.revision
    })));
    const sourceRevisions = Object.fromEntries(snapshot.map((source) => [source.id, source.revision]));
    return {
      key: {
        hubId: canonicalizeIndexHubId(hubId ?? 'registry'),
        sourceRevision,
        searchProfileId
      },
      sourceRevisions
    };
  }

  private async resolvePrimitiveIndexSnapshot(
    searchProfileId: string,
    resolveRemoteRevision = true
  ): Promise<{ key: PrimitiveIndexKey; sourceRevisions: Readonly<Record<string, string>> }> {
    const cacheKey = resolveRemoteRevision ? searchProfileId : `${searchProfileId}:cached`;
    const cached = this.primitiveIndexKeyCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return { key: cached.key, sourceRevisions: cached.sourceRevisions };
    }

    const pending = this.primitiveIndexKeyRequests.get(cacheKey);
    if (pending) {
      return pending;
    }

    const request = this.buildPrimitiveIndexSnapshot(searchProfileId, resolveRemoteRevision);
    this.primitiveIndexKeyRequests.set(cacheKey, request);
    try {
      const snapshot = await request;
      this.primitiveIndexKeyCache.set(cacheKey, {
        ...snapshot,
        // Coalesce repeated search/rebuild calls without allowing a source
        // change to remain visible after the explicit invalidations above.
        expiresAt: Date.now() + 30_000
      });
      return snapshot;
    } finally {
      if (this.primitiveIndexKeyRequests.get(cacheKey) === request) {
        this.primitiveIndexKeyRequests.delete(cacheKey);
      }
    }
  }

  /**
   * Enrich source with global token if applicable
   * Applies global GitHub token to GitHub sources that don't have their own token
   * @param source
   */
  private enrichSourceWithGlobalToken(source: RegistrySource): RegistrySource {
    // The deprecated setting is a GitHub-only compatibility fallback.
    if (!new Set(['github', 'awesome-copilot', 'skills', 'apm']).has(source.type)) {
      return source;
    }
    // If source already has a token, don't override it
    if (source.token && source.token.trim().length > 0) {
      return source;
    }

    // Get global token from VS Code configuration
    const config = vscode.workspace.getConfiguration('promptregistry');
    const globalToken = config.get<string>('githubToken', '');

    if (globalToken && globalToken.trim().length > 0) {
      this.logger.debug(`[RegistryManager] Applying global GitHub token to source '${source.id}'`);
      return {
        ...source,
        token: globalToken.trim()
      };
    }

    return source;
  }

  private async enrichSourceWithVaultToken(source: RegistrySource): Promise<RegistrySource> {
    if (source.type === 'local' || source.type.startsWith('local-')) {
      return source;
    }
    return this.enrichSourceWithGlobalToken({ ...source, token: await this.tokenVault.get(source.id) });
  }

  /**
   * Load adapters for all sources
   */
  private async loadAdapters(): Promise<void> {
    const sources = await this.storage.getSources();
    this.sourcesCache = sources; // Cache for synchronous access

    for (const source of sources) {
      if (source.enabled) {
        try {
          const enrichedSource = await this.enrichSourceWithVaultToken(source);
          const adapter = createRegistryAdapter(enrichedSource, this.tokenVault);
          this.adapters.set(source.id, adapter);
        } catch (error) {
          this.logger.error(`Failed to create adapter for source '${source.id}'`, error as Error);
        }
      }
    }
  }

  /**
   * Local skills installations are symlinked directly to the source directory, so updating files
   * in the source immediately updates the installed content. After syncing the source, refresh the
   * recorded installation metadata so the UI reflects the latest hash/version without requiring an
   * explicit update action.
   * @param sourceId
   * @param latestBundles
   */
  private async refreshLocalSkillInstallations(sourceId: string, latestBundles: Bundle[]): Promise<void> {
    const installedBundles = await this.storage.getInstalledBundles();
    const installsForSource = installedBundles.filter((bundle) => bundle.sourceId === sourceId && bundle.scope !== 'repository');

    if (installsForSource.length === 0) {
      return;
    }

    const updated: InstalledBundle[] = [];

    for (const installed of installsForSource) {
      const latest = latestBundles.find((bundle) => bundle.id === installed.bundleId);
      if (!latest || latest.version === installed.version) {
        continue;
      }

      const updatedInstallation: InstalledBundle = {
        ...installed,
        version: latest.version,
        installedAt: new Date().toISOString()
      };

      await this.storage.recordInstallation(updatedInstallation);
      updated.push(updatedInstallation);
    }

    if (updated.length > 0) {
      for (const install of updated) {
        this._onBundleUpdated.fire(install);
      }
      this.logger.info(`[local-skills] Refreshed ${updated.length} installed skill(s) to latest hash`);
    }
  }

  /**
   * Get or create adapter for a source
   * @param source
   */
  private getAdapter(source: RegistrySource): IRepositoryAdapter {
    let adapter = this.adapters.get(source.id);

    if (!adapter) {
      const enrichedSource = this.enrichSourceWithGlobalToken(source);
      adapter = createRegistryAdapter(enrichedSource, this.tokenVault);
      this.adapters.set(source.id, adapter);
    }

    return adapter;
  }

  /**
   * Auto-update installed bundles from a source
   * Used for Awesome Copilot sources that should auto-update
   * @param sourceId
   * @param latestBundles
   */
  private async autoUpdateInstalledBundles(sourceId: string, latestBundles: Bundle[]): Promise<void> {
    const bundlesToUpdate = await this.identifyBundlesForUpdate(sourceId, latestBundles);
    const results = await this.performBundleUpdates(bundlesToUpdate, latestBundles);

    // Report results summary
    if (results.failed.length > 0) {
      this.logger.warn(
        `Auto-update completed: ${results.succeeded.length} succeeded, `
        + `${results.failed.length} failed, ${results.skipped.length} skipped`
      );
    } else if (results.succeeded.length > 0) {
      this.logger.info(`Auto-update completed successfully: ${results.succeeded.length} bundles updated`);
    }
  }

  /**
   * Identify bundles that need to be updated from a source
   * @param sourceId
   * @param latestBundles
   */
  private async identifyBundlesForUpdate(
    sourceId: string,
    latestBundles: Bundle[]
  ): Promise<InstalledBundle[]> {
    const installed = await this.listStoredBundles();
    const bundlesFromSource = this.filterBundlesBySource(installed, sourceId, latestBundles);

    this.logger.info(`Found ${bundlesFromSource.length} installed bundles from source '${sourceId}'`);
    return bundlesFromSource;
  }

  /**
   * Perform updates for a list of bundles
   *
   * Iterates through bundles, checks for updates, and tracks results.
   * Continues processing even if individual updates fail.
   * @param bundlesToUpdate
   * @param latestBundles
   */
  private async performBundleUpdates(
    bundlesToUpdate: InstalledBundle[],
    latestBundles: Bundle[]
  ): Promise<UpdateResults> {
    const results: UpdateResults = {
      succeeded: [],
      failed: [],
      skipped: []
    };

    for (const installedBundle of bundlesToUpdate) {
      try {
        const latestBundle = this.findMatchingLatestBundle(installedBundle, latestBundles);

        if (!latestBundle) {
          this.logger.warn(`Bundle '${installedBundle.bundleId}' no longer available`);
          results.skipped.push(installedBundle.bundleId);
          continue;
        }

        // Check if update is needed (version comparison)
        if (latestBundle.version === installedBundle.version) {
          this.logger.debug(`Bundle '${installedBundle.bundleId}' is already at latest version ${latestBundle.version}`);
        } else {
          this.logger.info(`Auto-updating bundle '${installedBundle.bundleId}' from v${installedBundle.version} to v${latestBundle.version}`);
          await this.updateBundle(installedBundle.bundleId, latestBundle.version, installedBundle.scope);
          results.succeeded.push(installedBundle.bundleId);
          this.logger.info(`Successfully auto-updated bundle '${installedBundle.bundleId}'`);
        }
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        results.failed.push({ bundleId: installedBundle.bundleId, error: errorMsg });
        this.logger.error(`Failed to auto-update bundle '${installedBundle.bundleId}'`, error as Error);
      }
    }

    return results;
  }

  /**
   * Filter installed bundles by source ID
   * @param installed
   * @param sourceId
   * @param latestBundles
   */
  private filterBundlesBySource(
    installed: InstalledBundle[],
    sourceId: string,
    latestBundles: Bundle[]
  ): InstalledBundle[] {
    return installed.filter((b) => this.belongsToSource(b, sourceId, latestBundles));
  }

  /**
   * Check if an installed bundle belongs to a specific source
   * @param bundle
   * @param sourceId
   * @param latestBundles
   */
  private belongsToSource(
    bundle: InstalledBundle,
    sourceId: string,
    latestBundles: Bundle[]
  ): boolean {
    // Direct source ID match
    if (bundle.sourceId === sourceId) {
      return true;
    }

    // @migration-cleanup(sourceId-normalization-v2): Remove legacy ID check once all lockfiles are migrated
    // Legacy source ID match: bundle may have been installed with old-format ID.
    // Compute the legacy ID for this source and check against the bundle's sourceId.
    if (bundle.sourceId) {
      const source = this.getSourceById(sourceId);
      if (source) {
        const legacyId = generateLegacyHubSourceId(source.type, source.url, {
          branch: source.config?.branch,
          collectionsPath: source.config?.collectionsPath
        });
        if (legacyId && bundle.sourceId === legacyId) {
          return true;
        }
      }
    }

    // Manifest URL match
    if (bundle.manifest?.metadata?.repository?.url?.includes(sourceId)) {
      return true;
    }

    // Identity-based match
    return latestBundles.some((lb) => this.bundlesMatch(bundle, lb, sourceId));
  }

  /**
   * Check if installed bundle matches a latest bundle from a source
   * @param installed
   * @param latest
   * @param sourceId
   */
  private bundlesMatch(installed: InstalledBundle, latest: Bundle, sourceId: string): boolean {
    if (latest.sourceId !== sourceId) {
      return false;
    }

    const sourceType: SourceType = (installed.sourceType as SourceType) ?? 'local';
    return BundleIdentityMatcher.matches(
      installed.bundleId,
      latest.id,
      sourceType
    );
  }

  /**
   * Find matching latest bundle for an installed bundle
   * @param installedBundle
   * @param latestBundles
   */
  private findMatchingLatestBundle(installedBundle: InstalledBundle, latestBundles: Bundle[]): Bundle | undefined {
    return latestBundles.find((lb) => {
      if (installedBundle.sourceType === 'github') {
        return BundleIdentityMatcher.matches(
          installedBundle.bundleId,
          lb.id,
          'github'
        );
      } else {
        // For non-GitHub bundles, match by base ID (without version)
        const installedBaseId = BundleIdentityMatcher.extractBaseId(installedBundle.bundleId);
        const latestBaseId = BundleIdentityMatcher.extractBaseId(lb.id);
        return installedBaseId === latestBaseId;
      }
    });
  }

  /**
   * Check for local modifications and handle user response before updating
   *
   * For repository-scoped bundles, this method:
   * 1. Detects if any bundle files have been modified locally
   * 2. Shows a warning dialog if modifications are found
   * 3. Handles user response (contribute, override, or cancel)
   * @param bundleId - The bundle ID being updated
   * @param current - The current installed bundle
   * @throws {UpdateCancelledError} if user chooses to contribute or cancel
   *
   * Requirements: 14.1-14.10
   */
  private async checkLocalModificationsBeforeUpdate(
    bundleId: string,
    current: InstalledBundle
  ): Promise<void> {
    // Only check for repository-scoped bundles
    if (current.scope !== 'repository') {
      return;
    }

    const workspaceRoot = getWorkspaceRoot();
    if (!workspaceRoot) {
      return;
    }

    const warningService = new LocalModificationWarningService(this.recordAdapter, workspaceRoot);

    // Get bundle repository URL for "Contribute Changes" action
    const bundleRepoUrl = current.manifest?.metadata?.repository?.url
      || current.manifest?.metadata?.homepage;

    const warningResult = await warningService.checkAndWarn(bundleId, bundleRepoUrl);

    if (warningResult === null) {
      // No modifications detected, proceed with update
      return;
    }

    // Handle user response
    switch (warningResult) {
      case WARNING_RESULTS.CONTRIBUTE: {
        this.logger.info(`Update aborted for '${bundleId}': user chose to contribute changes`);
        throw new UpdateCancelledError(bundleId, 'contribute');
      }

      case WARNING_RESULTS.CANCEL: {
        this.logger.info(`Update cancelled for '${bundleId}': user cancelled`);
        throw new UpdateCancelledError(bundleId, 'cancel');
      }

      case WARNING_RESULTS.OVERRIDE: {
        this.logger.info(`User chose to override local modifications for '${bundleId}'`);
        return;
      }

      default: {
        // Unknown result, proceed with update
        return;
      }
    }
  }

  // ===== Helper Methods =====

  /**
   * Get source type for a source ID
   * Used by version consolidator for identity matching
   * @param sourceId
   */
  private getSourceType(sourceId: string): SourceType {
    const source = this.sourcesCache.find((s) => s.id === sourceId);
    return source?.type ?? 'local';
  }

  /**
   * Get a source by its ID from the cache
   * @param sourceId
   */
  private getSourceById(sourceId: string): RegistrySource | undefined {
    return this.sourcesCache.find((s) => s.id === sourceId);
  }

  /**
   * Forward a generic `@ai-primitives-hub/app` log event to this
   * extension's `Logger`. Shared by thin delegators to `app`'s registry
   * orchestration functions (e.g. `checkUpdates`).
   * @param event
   */
  private forwardLogEvent(event: LogEvent): void {
    switch (event.level) {
      case 'debug': {
        this.logger.debug(event.message, event.error);
        break;
      }
      case 'info': {
        this.logger.info(event.message);
        break;
      }
      case 'warn': {
        this.logger.warn(event.message, event.error);
        break;
      }
      case 'error': {
        this.logger.error(event.message, event.error);
        break;
      }
    }
  }

  /**
   * Read/write access to local profile storage, shared by every thin
   * profile-CRUD delegator in the "Profile Management" section below.
   */
  private profileStorePorts() {
    return {
      getProfiles: () => this.storage.getProfiles(),
      addProfile: (profile: Profile) => this.storage.addProfile(profile),
      updateProfile: (profileId: string, updates: Partial<Profile>) => this.storage.updateProfile(profileId, updates),
      removeProfile: (profileId: string) => this.storage.removeProfile(profileId)
    };
  }

  /**
   * Read/write access needed by `exportSettings`/`importSettings`.
   */
  private settingsPorts() {
    return {
      ...this.profileStorePorts(),
      listSources: () => this.listSources(),
      addSource: (source: RegistrySource) => this.addSource(source),
      clearAll: () => this.storage.clearAll(),
      getConfiguration: (): { autoCheckUpdates?: boolean; installationScope?: string; enableLogging?: boolean } => {
        const config = vscode.workspace.getConfiguration('promptregistry');
        return {
          autoCheckUpdates: config.get<boolean>('autoCheckUpdates'),
          installationScope: config.get<string>('installationScope'),
          enableLogging: config.get<boolean>('enableLogging')
        };
      },
      updateConfiguration: async (updates: { autoCheckUpdates?: boolean; installationScope?: string; enableLogging?: boolean }) => {
        const config = vscode.workspace.getConfiguration('promptregistry');
        if (updates.autoCheckUpdates !== undefined) {
          await config.update('autoCheckUpdates', updates.autoCheckUpdates, true);
        }
        if (updates.installationScope !== undefined) {
          await config.update('installationScope', updates.installationScope, true);
        }
        if (updates.enableLogging !== undefined) {
          await config.update('enableLogging', updates.enableLogging, true);
        }
      }
    };
  }

  private isSourceUpdateNoOp(existing: RegistrySource, updates: Partial<RegistrySource>): boolean {
    if (updates.token !== undefined) {
      return false;
    }
    for (const [key, value] of Object.entries(updates)) {
      if (key === 'token') {
        continue;
      }
      const currentValue = (existing as unknown as Record<string, unknown>)[key];
      if (key === 'metadata' || key === 'config') {
        if (JSON.stringify(currentValue ?? {}) !== JSON.stringify(value ?? {})) {
          return false;
        }
      } else if (key === 'private') {
        if (Boolean(currentValue) !== Boolean(value)) {
          return false;
        }
      } else if (currentValue !== value) {
        return false;
      }
    }
    return true;
  }

  /**
   * Set HubManager instance for hub integration
   * @param hubManager
   */
  public setHubManager(hubManager: HubManager): void {
    this.hubManager = hubManager;
    hubManager.onActiveHubChanged(() => this.invalidatePrimitiveIndexKeyCache());
  }

  /**
   * Set AutoUpdateService instance for auto-update functionality
   * @param autoUpdateService
   */
  public setAutoUpdateService(autoUpdateService: AutoUpdateService): void {
    this._autoUpdateService = autoUpdateService;
  }

  /**
   * Get AutoUpdateService instance
   */
  public get autoUpdateService(): AutoUpdateService | undefined {
    return this._autoUpdateService;
  }

  /**
   * Enable auto-update for a bundle (facade method)
   * @param bundleId
   */
  public async enableAutoUpdate(bundleId: string): Promise<void> {
    if (!this._autoUpdateService) {
      throw new Error('Auto-update service is not available. Please restart VS Code.');
    }
    await this._autoUpdateService.setAutoUpdate(bundleId, true);
    this._onAutoUpdatePreferenceChanged.fire({ bundleId, enabled: true });
  }

  /**
   * Disable auto-update for a bundle (facade method)
   * @param bundleId
   */
  public async disableAutoUpdate(bundleId: string): Promise<void> {
    if (!this._autoUpdateService) {
      throw new Error('Auto-update service is not available. Please restart VS Code.');
    }
    await this._autoUpdateService.setAutoUpdate(bundleId, false);
    this._onAutoUpdatePreferenceChanged.fire({ bundleId, enabled: false });
  }

  /**
   * Check if auto-update is enabled for a bundle (facade method)
   * @param bundleId
   */
  public async isAutoUpdateEnabled(bundleId: string): Promise<boolean> {
    if (!this._autoUpdateService) {
      return false;
    }
    return await this._autoUpdateService.isAutoUpdateEnabled(bundleId);
  }

  /**
   * Initialize the registry
   */
  public async initialize(): Promise<void> {
    this.logger.info('Initializing AI Primitives Hub...');
    await this.storage.initialize();
    const config = await this.storage.loadConfig();
    const sanitizedSources = await this.tokenVault.migrateLegacyTokens(config.sources);
    if (sanitizedSources.some((source, index) => source.token !== config.sources[index]?.token)) {
      await this.storage.saveConfig({ ...config, sources: sanitizedSources });
    }
    await this.loadAdapters();
    this.logger.info('AI Primitives Hub initialized successfully');
  }

  /**
   * Get the storage instance
   * Used by commands to access storage functionality like update preferences
   */
  public getStorage(): RegistryStorage {
    return this.storage;
  }

  /**
   * Get the bundle installer instance
   * Used by extension.ts to access scope services for BundleScopeCommands
   */
  public getBundleInstaller(): BundleInstaller {
    return this.installer;
  }

  /**
   * Clear adapter cache for a source.
   * Should be called on manual user-initiated syncs to ensure fresh data.
   * Not called during automatic background syncs to preserve cache benefits.
   * @param sourceId
   */
  public clearAdapterCache(sourceId: string): void {
    const adapter = this.adapters.get(sourceId);
    if (adapter && adapter instanceof InfraGitHubAdapter) {
      adapter.clearManifestCache();
      this.logger.debug(`Cleared manifest cache for source: ${sourceId}`);
    }
  }

  // ===== Source Management =====

  /**
   * Add a new registry source
   * @param source
   */
  public async addSource(source: RegistrySource): Promise<void> {
    this.logger.info(`Adding source: ${source.name}`);

    const token = source.token?.trim();
    const validationVault = token ? this.tokenVault.withToken(source.id, token) : this.tokenVault;
    const sourceWithoutToken = { ...source, token: undefined };
    // Validate source (with global GitHub token compatibility only)
    const enrichedSource = this.enrichSourceWithGlobalToken({ ...sourceWithoutToken, token });
    const adapter = createRegistryAdapter(enrichedSource, validationVault);
    const validation = await adapter.validate();

    if (!validation.valid) {
      throw new Error(`Source validation failed: ${validation.errors.join(', ')}`);
    }

    const previousToken = token ? await this.tokenVault.get(source.id) : undefined;
    await this.storage.addSource(sourceWithoutToken);
    try {
      if (token) {
        await this.tokenVault.set(source.id, token);
      }
    } catch (error) {
      const rollback = await Promise.allSettled([
        this.storage.removeSource(source.id),
        previousToken === undefined ? this.tokenVault.delete(source.id) : this.tokenVault.set(source.id, previousToken)
      ]);
      if (rollback.some((result) => result.status === 'rejected')) {
        this.logger.error(`Could not fully roll back source '${source.id}'. Check registry and SecretStorage before retrying.`);
      }
      throw error;
    }
    this.adapters.set(source.id, createRegistryAdapter(enrichedSource, this.tokenVault));

    // Update cache
    this.sourcesCache = await this.storage.getSources();
    this.invalidatePrimitiveIndexKeyCache();

    this._onSourceAdded.fire(sourceWithoutToken);
    this.logger.info(`Source '${source.name}' added successfully`);
  }

  /**
   * Remove a source
   * @param sourceId
   */
  public async removeSource(sourceId: string): Promise<void> {
    this.logger.info(`Removing source: ${sourceId}`);

    await this.storage.removeSource(sourceId);
    await this.tokenVault.delete(sourceId);
    this.adapters.delete(sourceId);

    // Update cache
    this.sourcesCache = await this.storage.getSources();
    this.invalidatePrimitiveIndexKeyCache();

    this._onSourceRemoved.fire(sourceId);
    this.logger.info(`Source '${sourceId}' removed successfully`);
  }

  /**
   * Remap installed bundles from an old source to a new one.
   *
   * Thin delegator to `@ai-primitives-hub/app`'s `remapBundleSource`, which
   * owns the ordering that matters: it resolves the replacement source's
   * descriptor and rejects before writing anything when that source is
   * absent, so a failed remap never half-migrates and then lets the caller
   * delete the orphan.
   * @param oldSourceId - Source id being retired.
   * @param newSourceId - Replacement source id.
   */
  public async remapBundleSource(oldSourceId: string, newSourceId: string): Promise<void> {
    // No workspace means no repository in scope, hence no repository-scope
    // bundles to migrate: the lockfile port is left unwired, which the use
    // case treats as a valid skip rather than a failure.
    const workspaceRoot = getWorkspaceRoot();

    await appRemapBundleSource(
      oldSourceId,
      newSourceId,
      {
        listSources: () => this.storage.getSources(),
        // Older files are migrated first, so the remap changes only the 3.0.0 records.
        remapLockfileSourceId: workspaceRoot
          ? async (oldId, newId, descriptor) => {
            await this.recordAdapter.migrateBeforeWrite('repository', workspaceRoot);
            await this.recordAdapter.remapSource(workspaceRoot, oldId, newId, descriptor);
          }
          : undefined,
        getInstalledBundles: (scope) => this.storage.getInstalledBundles(scope),
        // `core`'s `DeploymentManifest.mcpServers` is intentionally looser
        // (`Record<string, unknown>`) than this extension's
        // `McpServersManifest` (see `installBundle`'s identical, documented
        // cast) — the data itself is always this extension's own shape here,
        // since it only ever flows back out of `RegistryStorage` above.
        recordInstallation: (bundle) => this.storage.recordInstallation(bundle as InstalledBundle)
      },
      (event) => this.forwardLogEvent(event)
    );
  }

  /**
   * Update a source
   *
   * The token is kept in SecretStorage, never in the registry configuration.
   * A missing or `undefined` token leaves the stored credential untouched, so
   * callers that merely carry an absent token (e.g. a hub sync of a source the
   * hub declares no credential for) cannot wipe it; an empty or blank string
   * removes it, and any other value replaces it.
   * @param sourceId
   * @param updates
   */
  public async updateSource(sourceId: string, updates: Partial<RegistrySource>): Promise<void> {
    const existingSources = await this.storage.getSources();
    const existingSource = existingSources.find((s) => s.id === sourceId);
    if (existingSource && this.isSourceUpdateNoOp(existingSource, updates)) {
      return;
    }

    this.logger.info(`Updating source: ${sourceId}`);

    if (updates.token !== undefined) {
      const token = updates.token.trim();
      await (token ? this.tokenVault.set(sourceId, token) : this.tokenVault.delete(sourceId));
    }
    const { token: _token, ...persistedUpdates } = updates;
    await this.storage.updateSource(sourceId, persistedUpdates);

    // Reload adapter if source was updated
    this.adapters.delete(sourceId);
    const sources = await this.storage.getSources();
    this.sourcesCache = sources; // Update cache
    this.invalidatePrimitiveIndexKeyCache();

    const updatedSource = sources.find((s) => s.id === sourceId);

    if (updatedSource && updatedSource.enabled) {
      const enrichedSource = this.enrichSourceWithGlobalToken(updatedSource);
      const adapter = createRegistryAdapter(enrichedSource, this.tokenVault);
      this.adapters.set(sourceId, adapter);
    }

    this._onSourceUpdated.fire(sourceId);
    this.logger.info(`Source '${sourceId}' updated successfully`);
  }

  /**
   * List all sources
   */
  public async listSources(): Promise<RegistrySource[]> {
    return await this.storage.getSources();
  }

  /**
   * Return the identity of the currently searchable source snapshot.
   * Cached bundle coordinates and source revisions make this change when a
   * source sync changes the catalog, while the active hub keeps separate hub
   * caches from being reused accidentally.
   * @param searchProfileId
   */
  public async getPrimitiveIndexKey(searchProfileId: string): Promise<PrimitiveIndexKey> {
    return (await this.resolvePrimitiveIndexSnapshot(searchProfileId, true)).key;
  }

  /**
   * Return the per-source revision hashes for the currently searchable source
   * snapshot, enabling source-level incremental index builds.
   * @param searchProfileId
   */
  public async getPrimitiveIndexSourceRevisions(searchProfileId: string): Promise<Readonly<Record<string, string>>> {
    return (await this.resolvePrimitiveIndexSnapshot(searchProfileId, true)).sourceRevisions;
  }

  /**
   * Return an index key from locally cached source metadata only.
   *
   * Search uses this variant so resolving the physical persisted-index path
   * never performs a GitHub/API revision lookup. Rebuilds continue to use
   * `getPrimitiveIndexKey`, which resolves remote revisions for CLI/extension
   * namespace convergence.
   * @param searchProfileId
   */
  public async getCachedPrimitiveIndexKey(searchProfileId: string): Promise<PrimitiveIndexKey> {
    return (await this.resolvePrimitiveIndexSnapshot(searchProfileId, false)).key;
  }

  /**
   * Create a shared primitive-harvest provider over all enabled sources.
   * Source catalog metadata and archive extraction are translated by infra;
   * the index/search strategy remains in the shared app packages.
   */
  public async createPrimitiveBundleProvider(): Promise<BundleProvider> {
    const sources = await this.storage.getSources();
    const blobCache = new BlobCache(path.join(new XdgAppStorage().getPaths().cache, 'primitive-index-blobs'));
    const entries = (await Promise.all(sources
      .filter((source) => source.enabled)
      .map(async (source) => {
        // Plugin sources are not part of the extension registry source union
        // yet; do not route them through the catalog adapter as a semantic
        // primitive provider until their native plugin tree is implemented.
        if ((source.type as string) === 'awesome-copilot-plugin') {
          return [];
        }
        try {
          const enrichedSource = await this.enrichSourceWithVaultToken(source);
          const tokenProviders = [
            ...(enrichedSource.token ? [new StaticTokenProvider(enrichedSource.token)] : []),
            new VsCodeSessionTokenProvider(true),
            new GhCliTokenProvider()
          ];
          const nativeProvider = createRegistrySourceBundleProvider({
            source: enrichedSource,
            client: new GitHubApiClient(new NodeHttpClient(), {
              tokenProvider: new CompositeTokenProvider(tokenProviders)
            }),
            cache: blobCache
          });
          const createAdapterProvider = (): BundleProvider => new SourceAdapterBundleProvider({
            adapter: createCoreRegistryAdapter(enrichedSource, this.tokenVault),
            // Installation state is deliberately applied at query time so the
            // persisted semantic index remains reusable after install changes.
            isInstalled: () => false
          });
          if (nativeProvider) {
            return [{
              sourceId: source.id,
              provider: createFallbackBundleProvider(nativeProvider, createAdapterProvider)
            }];
          }
          return [{
            sourceId: source.id,
            provider: createAdapterProvider()
          }];
        } catch (error) {
          this.logger.warn(
            `Skipping source '${source.id}' from primitive index: ${error instanceof Error ? error.message : String(error)}`
          );
          return [];
        }
      }))).flat();
    return new CompositeBundleProvider(entries, {
      onSourceError: (sourceId, error) => {
        this.logger.warn(
          `Skipping source '${sourceId}' during primitive indexing: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    });
  }

  /**
   * Sync a source (refresh bundle list)
   * Behavior varies by source type:
   * - GitHub: Update cache only, no auto-installation
   * - Awesome Copilot: Update cache and auto-update installed bundles
   * - Others: Default to cache-only behavior
   * @param sourceId
   */
  public async syncSource(sourceId: string): Promise<void> {
    this.logger.info(`Syncing source: ${sourceId}`);

    const sources = await this.storage.getSources();
    const source = sources.find((s) => s.id === sourceId);

    if (!source) {
      throw new Error(`Source '${sourceId}' not found`);
    }

    const adapter = this.getAdapter(source);

    // Snapshot the cache before fetchBundles starts overwriting it with partial results,
    // so readme reuse can compare against the last fully-synced state.
    const preSyncCache = await this.storage.getCachedSourceBundles(sourceId);

    const bundles = await adapter.fetchBundles(async (partial) => {
      // Progressive update: cache what we have so far and notify the UI.
      await this.storage.cacheSourceBundles(sourceId, partial);
      this._onSourceSynced.fire({ sourceId, bundleCount: partial.length });
    });

    // Reuse still-valid cached readmes so we only re-download when the source revision changed.
    reuseCachedSourceReadmes(bundles, preSyncCache);

    // Cache bundles
    await this.storage.cacheSourceBundles(sourceId, bundles);
    this.invalidatePrimitiveIndexKeyCache();

    this.logger.info(`Source '${sourceId}' synced. Found ${bundles.length} bundles.`);

    // Apply source-type-specific sync behavior
    switch (source.type) {
      case 'awesome-copilot':
      case 'local-awesome-copilot': {
        // Awesome Copilot sources: Auto-update installed bundles
        this.logger.info(`[${source.type}] Auto-updating installed bundles from source '${sourceId}'`);
        await this.autoUpdateInstalledBundles(sourceId, bundles);

        break;
      }
      case 'local-skills': {
        this.logger.info(`[local-skills] Refreshing installed skill metadata for source '${sourceId}'`);
        await this.refreshLocalSkillInstallations(sourceId, bundles);

        break;
      }
      case 'github': {
        // GitHub sources: Cache-only, no auto-installation
        this.logger.info(`[github] Cache updated for source '${sourceId}'. No auto-installation performed.`);

        break;
      }
      default: {
        // Other sources: Default to cache-only behavior
        this.logger.info(`[${source.type}] Cache updated for source '${sourceId}'. Using cache-only behavior.`);
      }
    }

    // Fire source synced event
    this._onSourceSynced.fire({ sourceId, bundleCount: bundles.length });

    // Download the readme files in concurrent, non blocking way
    hydrateSourceReadmes(sourceId, bundles, adapter, {
      cacheSourceBundles: (id, cachedBundles) => this.storage.cacheSourceBundles(id, cachedBundles),
      onReadmesDownloaded: (event) => this._onReadmeDownloaded.fire(event),
      onReadmesComplete: (event) => this._onReadmeDownloadComplete.fire(event)
    }).catch((err) => {
      this.logger.error(`Failed to download readmes for source '${sourceId}'`, err as Error);
    });
  }

  /**
   * Validate a source
   * @param source
   */
  public async validateSource(source: RegistrySource): Promise<ValidationResult> {
    const token = source.token?.trim();
    const validationVault = token ? this.tokenVault.withToken(source.id, token) : this.tokenVault;
    const sourceWithoutToken = { ...source, token: undefined };
    const enrichedSource = this.enrichSourceWithGlobalToken({ ...sourceWithoutToken, token });
    const adapter = createRegistryAdapter(enrichedSource, validationVault);
    const validation = await adapter.validate();
    return { ...validation, warnings: validation.warnings ?? [] };
  }

  /**
   * Force authentication for all sources
   */
  public async forceAuthentication(): Promise<void> {
    this.logger.info('Forcing authentication for all adapters...');
    const promises: Promise<void>[] = [];

    for (const [sourceId, adapter] of this.adapters.entries()) {
      if (adapter.forceAuthentication) {
        promises.push(
          adapter.forceAuthentication().catch((err) => {
            this.logger.error(`Failed to force auth for source ${sourceId}`, err as Error);
          })
        );
      }
    }

    await Promise.all(promises);
    this.logger.info('Authentication refresh completed');
  }

  // ===== Bundle Management =====

  /**
   * Search for bundles across all enabled sources
   *
   * Thin delegator to `@ai-primitives-hub/app`'s `searchRegistryBundles`
   * — this function has no reference-branch counterpart (see its own module header), so it was
   * designed from scratch here following this migration's established
   * `registry/*` port-orchestration pattern, porting this method's
   * (plus the now-removed private `sortBundles` helper's) exact prior
   * behavior.
   * @param query - Search query options
   * @param query.sourceId - Optional source ID to limit search to a specific source
   * @param query.cacheOnly - If true, only return cached bundles without fetching from network.
   *                         Useful for fast initial UI loads where network fetches happen separately via syncSource.
   * @returns Promise resolving to array of matching bundles
   */
  public async searchBundles(query: SearchQuery): Promise<Bundle[]> {
    // Unlike installBundle/updateBundle, no `as X` cast is needed here:
    // core's Bundle has no loose nested fields (cf. InstalledBundle's
    // mcpServers) — it's structurally identical to this extension's own
    // Bundle type outright.
    return searchRegistryBundles(
      query,
      {
        listSources: () => this.storage.getSources(),
        getCachedSourceBundles: (sourceId) => this.storage.getCachedSourceBundles(sourceId),
        cacheSourceBundles: (sourceId, bundles) => this.storage.cacheSourceBundles(sourceId, bundles),
        getAdapter: (source) => this.getAdapter(source),
        consolidateBundles: (bundles) => this.versionConsolidator.consolidateBundles(bundles)
      },
      (event) => this.forwardLogEvent(event)
    );
  }

  /**
   * Get bundle details
   * @param bundleId
   */
  public async getBundleDetails(bundleId: string): Promise<Bundle> {
    // Try cache first
    const cached = await this.storage.getCachedBundleMetadata(bundleId);

    if (cached) {
      return cached;
    }

    // Search all sources (cache only to avoid blocking)
    const bundles = await this.searchBundles({ cacheOnly: true });

    // Try exact match first
    let bundle = bundles.find((b) => b.id === bundleId);

    // If not found, try identity matching for GitHub bundles
    if (!bundle) {
      const sources = await this.storage.getSources();

      // Check if bundleId has version suffix (versioned ID case)
      const hasVersionSuffix = bundleId.match(/-v?\d+\.\d+\.\d+(-[\w.]+)?$/);

      bundle = hasVersionSuffix
        ? bundles.find((b) => {
          const source = sources.find((s) => s.id === b.sourceId);
          if (source?.type === 'github') {
            const bundleIdentity = VersionManager.extractBundleIdentity(bundleId, 'github');
            const sourceIdentity = VersionManager.extractBundleIdentity(b.id, 'github');
            return bundleIdentity === sourceIdentity;
          }
          return false;
        })
        : bundles.find((b) => {
          const source = sources.find((s) => s.id === b.sourceId);
          if (source?.type === 'github') {
            const identity = VersionManager.extractBundleIdentity(b.id, 'github');
            return identity === bundleId;
          }
          return false;
        });
    }

    if (!bundle) {
      throw new Error(`Bundle '${bundleId}' not found`);
    }

    return bundle;
  }

  /**
   * Install a bundle
   * @param bundleId
   * @param options
   * @param silent
   */
  public async installBundle(bundleId: string, options: InstallOptions, silent = false): Promise<InstalledBundle> {
    await this.migrateBeforeWrite(options.scope);
    // See uninstallBundle's identical, documented `as InstalledBundle` cast:
    // core's DeploymentManifest.mcpServers is intentionally looser than this
    // extension's McpServersManifest; the data itself is always this
    // extension's own shape here too, since it only ever flows from
    // RegistryStorage/BundleInstaller below.
    const installation = await installRegistryBundle(
      bundleId,
      options,
      {
        getBundleDetails: (id) => this.getBundleDetails(id),
        listSources: () => this.storage.getSources(),
        getCachedSourceBundles: (sourceId) => this.storage.getCachedSourceBundles(sourceId),
        getBundleVersion: (identity, version) => this.versionConsolidator.getBundleVersion(identity, version),
        getInstalledBundle: (id, scope) => this.getStoredOrUserBundle(id, scope),
        getAdapter: (source) => this.getAdapter(source),
        installFromBuffer: (bundle, buffer, installOptions, sourceType) =>
          this.installer.installFromBuffer(bundle, buffer, installOptions, sourceType),
        installLocalSkillAsSymlink: (bundle, skillName, sourcePath, installOptions) =>
          this.installer.installLocalSkillAsSymlink(bundle, skillName, sourcePath, installOptions),
        recordInstallation: (installedBundle) => this.recordStoredInstallation(installedBundle as InstalledBundle),
        getInstalledBundles: (scope) => this.storage.getInstalledBundles(scope),
        removeInstallation: (id, scope) => this.storage.removeInstallation(id, scope)
      },
      (event) => this.forwardLogEvent(event)
    ) as InstalledBundle;

    if (!silent) {
      this._onBundleInstalled.fire(installation);
    }

    return installation;
  }

  /**
   * Install multiple bundles in parallel. A failed install is logged and
   * does not stop the batch.
   * @param bundles
   * @returns The bundles installed afterwards, by requested id, with their
   * version: newly installed ones, plus ones whose install failed but that
   * are already installed in the requested scope (e.g. same version present).
   */
  public async installBundles(bundles: { bundleId: string; options: InstallOptions }[]): Promise<ProfileBundleSyncResult> {
    const installed: InstalledBundle[] = [];
    const synced: ProfileBundleSyncResult['synced'] = [];
    const CONCURRENCY_LIMIT = CONCURRENCY_CONSTANTS.REGISTRY_BATCH_LIMIT;

    this.logger.info(`Batch installing ${bundles.length} bundles...`);

    for (let i = 0; i < bundles.length; i += CONCURRENCY_LIMIT) {
      const chunk = bundles.slice(i, i + CONCURRENCY_LIMIT);

      const results = await Promise.all(chunk.map(async (b) => {
        try {
          return await this.installBundle(b.bundleId, b.options, true);
        } catch (error) {
          this.logger.error(`Failed to install bundle ${b.bundleId}`, error as Error);
          const existing = await this.storage.getInstalledBundle(b.bundleId, b.options.scope).catch(() => undefined);
          if (existing) {
            synced.push({ bundleId: b.bundleId, version: existing.version });
          }
          return null;
        }
      }));

      results.forEach((result, index) => {
        if (result) {
          installed.push(result);
          // Report the requested id: the installed record may carry the
          // resolved (e.g. versioned) id instead of the one the caller asked for.
          synced.push({ bundleId: chunk[index].bundleId, version: result.version });
        }
      });
    }

    if (installed.length > 0) {
      this._onBundlesInstalled.fire(installed);
      this.logger.info(`Batch installation complete: ${installed.length}/${bundles.length} bundles installed`);
    }
    return { synced };
  }

  /**
   * Uninstall a bundle
   *
   * Thin delegator to `@ai-primitives-hub/app`'s `uninstallInstalledBundle`
   * @param bundleId
   * @param scope
   * @param silent
   */
  public async uninstallBundle(bundleId: string, scope?: InstallationScope, silent = false): Promise<void> {
    let targetScope: InstallationScope = scope ?? 'user';
    if (!scope) {
      const matches = (await this.listInstalledBundles()).filter((bundle) => bundle.bundleId === bundleId);
      const scopes = [...new Set(matches.map((bundle) => bundle.scope))];
      if (scopes.length > 1) {
        throw new Error(`Multiple installations found for bundle '${bundleId}' in scopes: ${scopes.join(', ')}; specify a scope to uninstall it`);
      }
      targetScope = scopes[0] ?? targetScope;
    }

    // Migrate first, then refuse entries only another tool holds, before anything touches disk.
    await this.prepareWrite(bundleId, targetScope, 'uninstall');
    const installed = await uninstallInstalledBundle(
      bundleId,
      targetScope,
      {
        getInstalledBundle: (id, s) => this.getStoredOrUserBundle(id, s, true),
        getRepositoryInstalledBundles: async () => {
          const workspaceRoot = getWorkspaceRoot();
          if (!workspaceRoot) {
            throw new Error('Cannot uninstall repository-scoped bundle: no workspace is open');
          }
          // Install records merged with the old lockfiles, the record winning
          return this.listRepositoryBundles(workspaceRoot);
        },
        listSources: () => this.storage.getSources(),
        // `core`'s `DeploymentManifest.mcpServers` is intentionally looser
        // (`Record<string, unknown>`) than this extension's `McpServersManifest`
        // (see `listInstalledBundles`'s identical, already-documented cast above) —
        // the data itself is always this extension's own shape here too, since it
        // only ever flows from `RegistryStorage` and the install record above.
        uninstall: (installedBundle) => this.installer.uninstall(installedBundle as InstalledBundle),
        uninstallSkillSymlink: (installedBundle) => this.installer.uninstallSkillSymlink(installedBundle as InstalledBundle),
        removeInstallation: (id, s) => this.storage.removeInstallation(id, s)
      },
      (event) => this.forwardLogEvent(event)
    );

    if (!silent) {
      this._onBundleUninstalled.fire(installed.bundleId);
    }
  }

  /**
   * Uninstall multiple bundles in parallel. Repository bundles share the record
   * files, so they go one at a time and the batch stops at the first `RECORD.*` error.
   * @param bundleIds
   * @param scope
   */
  public async uninstallBundles(bundleIds: string[], scope: InstallationScope = 'user'): Promise<void> {
    const uninstalled: string[] = [];
    const refused: string[] = [];
    let recordFailure: { id: string; error: RegistryError } | undefined;
    const CONCURRENCY_LIMIT = scope === 'repository' ? 1 : CONCURRENCY_CONSTANTS.REGISTRY_BATCH_LIMIT;

    this.logger.info(`Batch uninstalling ${bundleIds.length} bundles...`);

    const uninstallOne = async (id: string): Promise<{ id: string; error?: unknown }> => {
      try {
        await this.uninstallBundle(id, scope, true);
        return { id };
      } catch (error) {
        return { id, error };
      }
    };

    let next = 0;
    while (next < bundleIds.length && recordFailure === undefined) {
      const chunk = bundleIds.slice(next, next + CONCURRENCY_LIMIT);
      next += chunk.length;

      for (const { id, error } of await Promise.all(chunk.map((bundleId) => uninstallOne(bundleId)))) {
        if (error === undefined) {
          uninstalled.push(id);
        } else if (isCliManagedError(error)) {
          this.logger.warn(`Skipped uninstalling bundle ${id}: ${error.message}`);
          refused.push(id);
        } else {
          this.logger.error(`Failed to uninstall bundle ${id}`, error as Error);
          if (isRecordError(error)) {
            recordFailure ??= { id, error };
          }
        }
      }
    }

    if (recordFailure === undefined) {
      showCliManagedBatchWarning(refused, 'uninstall');
    } else {
      this.recordAdapter.showRecordError(recordFailure.error);
      void vscode.window.showWarningMessage(batchUninstallStoppedMessage(recordFailure, uninstalled, refused, bundleIds.slice(next)));
    }

    if (uninstalled.length > 0) {
      this._onBundlesUninstalled.fire(uninstalled);
      this.logger.info(`Batch uninstallation complete: ${uninstalled.length}/${bundleIds.length} bundles uninstalled`);
    }
  }

  /**
   * Update a bundle
   * @param bundleId
   * @param version
   * @param scope
   */
  public async updateBundle(bundleId: string, version?: string, scope?: InstallationScope): Promise<void> {
    // Guard the item updateRegistryBundle picks (storage first), so a user-scope install with the same id is never refused.
    const matches = (await this.listInstalledBundles()).filter((bundle) =>
      bundle.bundleId === bundleId && (!scope || bundle.scope === scope)
    );
    if (!scope && matches.length > 1) {
      const scopes = [...new Set(matches.map((bundle) => bundle.scope))].join(', ');
      throw new Error(`Multiple installations found for bundle '${bundleId}' in scopes: ${scopes}; specify a scope to update it`);
    }
    const target = matches.length === 1 ? matches[0] : undefined;
    if (target) {
      await this.prepareWrite(bundleId, target.scope, 'update');
    }
    // A repository entry updates from the source an install would record.
    const listSources = target?.scope === 'repository'
      ? () => this.recordAdapter.configuredSources()
      : () => this.storage.getSources();
    // See installBundle's identical, documented `as InstalledBundle` cast:
    // core's DeploymentManifest.mcpServers is intentionally looser than this
    // extension's McpServersManifest; the data itself is always this
    // extension's own shape here too, since it only ever flows from
    // RegistryStorage/BundleInstaller below.
    const updated = await updateRegistryBundle(
      bundleId,
      version,
      {
        listInstalledBundles: () => this.listInstalledBundles(),
        checkLocalModifications: (id, current) => this.checkLocalModificationsBeforeUpdate(id, current as InstalledBundle),
        getBundleDetails: (id) => this.getBundleDetails(id),
        listSources,
        getAdapter: (source) => this.getAdapter(source),
        updateInstalledBundle: (current, bundle, buffer, sourceType) =>
          this.installer.update(current as InstalledBundle, bundle, buffer, sourceType),
        recordInstallation: (installation) => this.recordStoredInstallation(installation as InstalledBundle),
        removeInstallation: (id, installationScope) => this.storage.removeInstallation(id, installationScope)
      },
      (event) => this.forwardLogEvent(event),
      scope
    ) as InstalledBundle;

    this._onBundleUpdated.fire(updated);
  }

  /**
   * List installed bundles
   *
   * Thin delegator to `@ai-primitives-hub/app`'s `listInstalledBundles`
   * — queries the appropriate source based on scope:
   * - 'repository': Query the install records and the old lockfiles (install record wins)
   * - 'user': Query the shared user record and RegistryStorage
   * - 'workspace': Query RegistryStorage only
   * - undefined (no scope): Combine results from both sources
   *
   * Requirements covered:
   * - 1.1: Repository scope queries lockfile
   * - 1.2: Combined scope queries both sources
   * @param scope
   */
  public async listInstalledBundles(scope?: InstallationScope): Promise<InstalledBundle[]> {
    const bundles = await listInstalledBundlesCore(scope, {
      getInstalledBundles: (s) => this.listStoredBundles(s),
      getRepositoryInstalledBundles: async () => {
        const workspaceRoot = getWorkspaceRoot();
        if (!workspaceRoot) {
          return [];
        }
        // The install record wins over the old lockfile for the same id.
        try {
          return await this.listRepositoryBundles(workspaceRoot);
        } catch (error) {
          this.logger.warn('Failed to query repository bundles:', error instanceof Error ? error : undefined);
          return [];
        }
      }
    });
    // `core`'s `DeploymentManifest.mcpServers` is intentionally looser
    // (`Record<string, unknown>`) than this extension's `McpServersManifest`
    // pending a dedicated `domain/mcp` module (see that field's JSDoc in
    // `packages/core/src/domain/collection/types.ts`) — the data itself is
    // always this extension's own shape, since it only ever flows through
    // `RegistryStorage` and the install record above and back out.
    return bundles as InstalledBundle[];
  }

  /** Shared reader of the repository install records; keeps problems shown once across refreshes. */
  public getInstallRecordListing(): InstallRecordListing {
    this.installRecordListing ??= new InstallRecordListing({
      fs: this.recordAdapter.fs,
      store: this.recordAdapter.store,
      hostTool: this.recordAdapter.hostTool,
      configuredSourceIdOf: (recordedId, recordedHubId) => this.recordAdapter.configuredSourceIdOf(recordedId, recordedHubId)
    });
    return this.installRecordListing;
  }

  /** The extension's composition of the shared install record. */
  public getRecordAdapter(): ExtensionRecordAdapter {
    return this.recordAdapter;
  }

  /** This manager's adapter, storage and listing, for reading the shared user record. */
  public userRecordReader(): UserRecordReader {
    return { adapter: this.recordAdapter, storage: this.storage, listing: this.getInstallRecordListing() };
  }

  /**
   * Repository bundles of a workspace folder, the install record winning over the old lockfile.
   * @param workspaceRoot - Workspace folder.
   */
  public listRepositoryBundles(workspaceRoot: string): Promise<InstalledBundle[]> {
    return this.getInstallRecordListing().listRepositoryBundles(
      workspaceRoot,
      () => this.recordAdapter.listOldBundles(workspaceRoot)
    );
  }

  /**
   * Commit mode of the host tool's own repository entry of a bundle, which the merged listing may not show.
   * @param bundleId - Bundle id.
   * @returns `undefined` without a workspace or a host entry.
   * @throws {RegistryError} Any `RECORD.*` error from loading.
   */
  public async getHostCommitMode(bundleId: string): Promise<RepositoryCommitMode | undefined> {
    const workspaceRoot = getWorkspaceRoot();
    if (!workspaceRoot) {
      return undefined;
    }
    const located = await this.recordAdapter.findHostEntry(workspaceRoot, bundleId);
    return located === undefined ? undefined : (located.location.commitMode ?? 'commit');
  }

  /**
   * Version of the host tool's own repository entry of a bundle, which the merged listing may not show.
   * @param bundleId - Bundle id.
   * @returns `undefined` without a workspace or a host entry.
   * @throws {RegistryError} Any `RECORD.*` error from loading.
   */
  public async getHostVersion(bundleId: string): Promise<string | undefined> {
    const workspaceRoot = getWorkspaceRoot();
    if (!workspaceRoot) {
      return undefined;
    }
    return (await this.recordAdapter.findHostEntry(workspaceRoot, bundleId))?.entry.version;
  }

  /**
   * Migrate the older records of the level a write on `scope` changes, before
   * its first record change. Workspace scope never migrates.
   * @param scope - Scope of the action.
   * @throws {RegistryError} Any `RECORD.*` error from the migration, after it was shown once.
   */
  public async migrateBeforeWrite(scope: InstallationScope): Promise<void> {
    if (scope === 'user') {
      await this.recordAdapter.migrateBeforeWrite('user', this.recordAdapter.home);
      return;
    }
    const workspaceRoot = scope === 'repository' ? getWorkspaceRoot() : undefined;
    if (workspaceRoot) {
      await this.recordAdapter.migrateBeforeWrite('repository', workspaceRoot);
    }
  }

  /**
   * Start a write action on one bundle item: migrate its level, then refuse it
   * when another tool owns the bundle.
   * @param bundleId - Bundle the action targets.
   * @param scope - Scope of the item.
   * @param action - The action, for the message.
   * @throws {RegistryError} A `RECORD.*` error, or `RECORD.CLI_MANAGED` for a refused action.
   */
  public async prepareWrite(bundleId: string, scope: InstallationScope, action: CliManagedAction): Promise<void> {
    await this.migrateBeforeWrite(scope);
    await this.assertHostTool(bundleId, scope, action);
  }

  /**
   * Refuse an action on a repository bundle, or a user bundle on the shared user
   * record, whose record entries all belong to another tool; workspace items are
   * never refused. A lone `unknown` entry allows update and uninstall only.
   * @param bundleId - Bundle the action targets.
   * @param scope - Scope of the exact item the action works on.
   * @param action - The action, for the message.
   * @throws {RegistryError} `RECORD.CLI_MANAGED` naming the entry's tool; any `RECORD.*` error from loading.
   */
  public async assertHostTool(bundleId: string, scope: InstallationScope, action: CliManagedAction): Promise<void> {
    if (scope === 'user') {
      // This profile's own install is not refused.
      if (this.recordAdapter.usesSharedUserRecord() && (await this.storage.getInstalledBundle(bundleId, 'user')) === undefined) {
        await this.recordAdapter.assertUserHostTool(bundleId, action);
      }
      return;
    }
    if (scope !== 'repository') {
      return;
    }
    const workspaceRoot = getWorkspaceRoot();
    if (!workspaceRoot) {
      return;
    }
    await this.recordAdapter.assertHostTool(bundleId, action, workspaceRoot);
  }

  /**
   * Check for bundle updates
   *
   * Thin delegator to `@ai-primitives-hub/app`'s `detectBundleUpdates`
   */
  public async checkUpdates(): Promise<BundleUpdate[]> {
    return detectBundleUpdates(
      {
        getInstalledBundles: (scope) => this.listStoredBundles(scope),
        getBundleDetails: (bundleId) => this.getBundleDetails(bundleId),
        listSources: () => this.storage.getSources(),
        getInstalledBundle: (bundleId, scope) => this.getStoredOrUserBundle(bundleId, scope)
      },
      (event) => this.forwardLogEvent(event)
    );
  }

  /**
   * Get all available versions for a bundle
   *
   * Queries the version consolidator to retrieve all versions for a given bundle.
   * Falls back to returning only the current version if consolidator is unavailable.
   * @param bundleId - The bundle ID to get versions for
   * @returns Array of version strings in descending order (latest first)
   * @example
   * ```typescript
   * const versions = await registryManager.getAvailableVersions('owner-repo-v2.0.0');
   * // Returns: ['2.0.0', '1.5.0', '1.0.0']
   * ```
   */
  public async getAvailableVersions(bundleId: string): Promise<string[]> {
    try {
      // Get bundle to determine source type
      const bundle = await this.getBundleDetails(bundleId);
      const sources = await this.storage.getSources();
      const source = sources.find((s) => s.id === bundle.sourceId);
      const sourceType = source?.type ?? 'local';

      // Extract identity for version lookup
      const identity = VersionManager.extractBundleIdentity(bundleId, sourceType);

      // Get all versions from consolidator
      const bundleVersions = this.versionConsolidator.getAllVersions(identity);

      if (bundleVersions.length === 0) {
        // If no versions in cache, return current version
        return [bundle.version];
      }

      // Extract version strings (already sorted by consolidator)
      return bundleVersions.map((v) => v.version);
    } catch (error) {
      this.logger.error('Failed to get available versions', error as Error);
      // Fallback: try to get bundle and return its version
      try {
        const bundle = await this.getBundleDetails(bundleId);
        return [bundle.version];
      } catch {
        return [];
      }
    }
  }

  // ===== Profile Management =====

  /**
   * Create a profile
   *
   * Thin delegator to `@ai-primitives-hub/app`'s `createLocalProfile`
   * @param profile
   */
  public async createProfile(profile: Omit<Profile, 'createdAt' | 'updatedAt'>): Promise<Profile> {
    const fullProfile = await createLocalProfile(this.profileStorePorts(), profile);

    this._onProfileCreated.fire(fullProfile);

    return fullProfile;
  }

  /**
   * Update a profile
   *
   * Thin delegator to `@ai-primitives-hub/app`'s `updateLocalProfile`.
   * @param profileId
   * @param updates
   */
  public async updateProfile(profileId: string, updates: Partial<Profile>): Promise<void> {
    const updatedProfile = await updateLocalProfile(this.profileStorePorts(), profileId, updates);

    if (updatedProfile) {
      this._onProfileUpdated.fire(updatedProfile);
    }
  }

  /**
   * Check if a profile is from the active hub (and thus read-only)
   *
   * Thin delegator to `@ai-primitives-hub/app`'s `isHubProfile`.
   * @param profileId
   */
  public async isHubProfile(profileId: string): Promise<boolean> {
    return await isAppHubProfile(this.hubManager, profileId);
  }

  /**
   * Delete a profile
   *
   * Thin delegator to `@ai-primitives-hub/app`'s `deleteLocalProfile`.
   * @param profileId
   */
  public async deleteProfile(profileId: string): Promise<void> {
    await deleteLocalProfile(this.profileStorePorts(), profileId);
    this._onProfileDeleted.fire(profileId);
  }

  /**
   * List only local profiles (from storage, excludes hub profiles)
   *
   * Thin delegator to `@ai-primitives-hub/app`'s `listLocalProfiles`.
   */
  public async listLocalProfiles(): Promise<Profile[]> {
    return await listLocalProfilesCore(this.profileStorePorts());
  }

  /**
   * List all profiles (both hub profiles and local profiles)
   *
   * Thin delegator to `@ai-primitives-hub/app`'s `listAllProfiles`.
   */
  public async listProfiles(): Promise<Profile[]> {
    return await listAllProfiles(
      this.profileStorePorts(),
      this.hubManager,
      (event) => this.forwardLogEvent(event)
    );
  }

  /**
   * Activate a profile
   *
   * Thin delegator to `@ai-primitives-hub/app`'s `activateRegistryProfile`
   * The original's `vscode.window.withProgress` wrapper and `progress.report` calls
   * stay here (presentation-only VS Code glue) — `onLog` forwards
   * `'info'`-level events to the progress notification in addition to
   * the `Logger`, matching the original checkpoint messages.
   * The user level is migrated once here, before the parallel installs start.
   * @param profileId
   * @throws {RegistryError} Any `RECORD.*` error from the migration, after it was shown once.
   */
  public async activateProfile(profileId: string): Promise<void> {
    return await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: 'Activating Profile',
      cancellable: false
    }, async (progress) => {
      progress.report({ message: 'Preparing...' });
      await this.migrateBeforeWrite('user');

      const result = await activateRegistryProfile(
        {
          getProfiles: () => this.storage.getProfiles(),
          updateProfile: (id, updates) => this.storage.updateProfile(id, updates),
          getSources: () => this.storage.getSources(),
          getInstalledBundles: () => this.storage.getInstalledBundles(),
          searchBundles: (query) => this.searchBundles(query),
          getAdapter: (source) => this.getAdapter(source),
          installFromBuffer: (bundle, buffer, options, sourceType) =>
            this.installer.installFromBuffer(bundle, buffer, options, sourceType),
          recordInstallation: (installation) => this.recordStoredInstallation(installation as InstalledBundle),
          deactivateOther: (id) => this.deactivateProfile(id),
          hub: this.hubManager && {
            listActiveHubProfiles: () => this.hubManager!.listActiveHubProfiles(),
            listAllActiveProfiles: () => this.hubManager!.listAllActiveProfiles(),
            activateProfile: (hubId, id, options) => this.hubManager!.activateProfile(hubId, id, options),
            deactivateProfile: (hubId, id) => this.hubManager!.deactivateProfile(hubId, id)
          }
        },
        profileId,
        (event) => {
          this.forwardLogEvent(event);
          if (event.level === 'info') {
            progress.report({ message: event.message });
          }
        }
      );

      if (result.hubActivation) {
        this._onProfileActivated.fire({ ...result.hubActivation.hubProfile, active: true });
        return;
      }

      if (result.localActivation) {
        this._onProfileActivated.fire(result.localActivation.profile);
        this._onProfileActivated.fire(result.localActivation.profile);

        if (result.localActivation.installedBundles.length > 0) {
          this._onBundlesInstalled.fire(result.localActivation.installedBundles as InstalledBundle[]);
        }
      }
    });
  }

  /**
   * Deactivate a profile and uninstall its bundles
   *
   * Thin delegator to `@ai-primitives-hub/app`'s
   * `deactivateRegistryProfile`.
   * @param profileId
   */
  public async deactivateProfile(profileId: string): Promise<void> {
    // The hub deactivation below deletes the activation state before the installs are listed.
    const hubBundles = await this.getHubProfileBundles(profileId);
    await deactivateRegistryProfile(
      {
        getProfiles: () => this.storage.getProfiles(),
        updateProfile: (id, updates) => this.storage.updateProfile(id, updates),
        getInstalledBundles: () => this.listProfileInstalls(profileId, hubBundles),
        uninstallBundles: (bundleIds) => this.uninstallBundles(bundleIds),
        hub: this.hubManager && {
          listActiveHubProfiles: () => this.hubManager!.listActiveHubProfiles(),
          listAllActiveProfiles: () => this.hubManager!.listAllActiveProfiles(),
          activateProfile: (hubId, id, options) => this.hubManager!.activateProfile(hubId, id, options),
          deactivateProfile: (hubId, id) => this.hubManager!.deactivateProfile(hubId, id)
        }
      },
      profileId,
      (event) => this.forwardLogEvent(event)
    );

    this._onProfileDeactivated.fire(profileId);
  }

  /**
   * Export a profile
   *
   * Thin delegator to `@ai-primitives-hub/app`'s `exportLocalProfile`.
   * @param profileId
   */
  public async exportProfile(profileId: string): Promise<string> {
    return await exportLocalProfile(this.profileStorePorts(), profileId);
  }

  /**
   * Import a profile
   *
   * Thin delegator to `@ai-primitives-hub/app`'s `importLocalProfile`.
   * @param profileData
   */
  public async importProfile(profileData: string): Promise<Profile> {
    return await importLocalProfile(this.profileStorePorts(), profileData);
  }

  /**
   * Export complete registry settings (sources + profiles + configuration)
   *
   * Thin delegator to `@ai-primitives-hub/app`'s
   * `exportRegistrySettings`.
   * @param format
   */
  public async exportSettings(format: ExportFormat = 'json'): Promise<string> {
    return await exportRegistrySettings(this.settingsPorts(), format);
  }

  /**
   * Import registry settings (sources + profiles + configuration)
   *
   * Thin delegator to `@ai-primitives-hub/app`'s
   * `importRegistrySettings`.
   * @param data
   * @param format
   * @param strategy
   */
  public async importSettings(
    data: string,
    format: ExportFormat = 'json',
    strategy: ImportStrategy = 'merge'
  ): Promise<void> {
    await importRegistrySettings(this.settingsPorts(), data, format, strategy, (event) => this.forwardLogEvent(event));
  }

  /**
   * Get bundle name by ID
   * Looks up the bundle name from installed bundles or bundle metadata
   * @param bundleId
   */
  public async getBundleName(bundleId: string): Promise<string> {
    try {
      // First try to get from installed bundles (user scope)
      let installed = await this.storage.getInstalledBundle(bundleId, 'user');

      // If not in user scope, try workspace scope
      installed ??= await this.storage.getInstalledBundle(bundleId, 'workspace');

      // If found in installed bundles, get name from metadata or manifest description
      if (installed?.manifest?.metadata?.description) {
        // Try to extract a clean name from the description or use bundleId
        // For now, we'll try to get it from bundle details
        const { name } = await this.getBundleDetails(bundleId) || {};
        return name || bundleId;
      }

      // Try to get from bundle details
      const bundle = await this.getBundleDetails(bundleId);
      return bundle?.name || bundleId;
    } catch (error) {
      this.logger.debug(`Could not resolve bundle name for '${bundleId}': ${error}`);
      return bundleId;
    }
  }

  /**
   * Handle workspace folder changes
   *
   * Called when workspace folders are added, removed, or changed.
   * Fires the repositoryBundlesChanged event to trigger UI refresh.
   *
   * Requirements covered:
   * - 4.3: Workspace change triggers refresh
   */
  public handleWorkspaceFoldersChanged(): void {
    this.logger.info('Workspace folders changed, refreshing repository bundles');
    this._onRepositoryBundlesChanged.fire();
  }

  /**
   * Dispose resources
   */
  public dispose(): void {
    this._onBundleInstalled.dispose();
    this._onBundleUninstalled.dispose();
    this._onBundleUpdated.dispose();
    this._onBundlesInstalled.dispose();
    this._onBundlesUninstalled.dispose();
    this._onProfileActivated.dispose();
    this._onProfileCreated.dispose();
    this._onProfileUpdated.dispose();
    this._onProfileDeleted.dispose();
    this._onSourceAdded.dispose();
    this._onSourceRemoved.dispose();
    this._onSourceUpdated.dispose();
    this._onSourceSynced.dispose();
    this._onAutoUpdatePreferenceChanged.dispose();
    this._onRepositoryBundlesChanged.dispose();
    this._onReadmeDownloaded.dispose();
    this._onReadmeDownloadComplete.dispose();
  }
}
