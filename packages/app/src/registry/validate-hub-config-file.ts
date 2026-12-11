/**
 * Validate a hub-config YAML file from a repository working tree.
 *
 * The app layer coordinates file access and the infra boundary validator;
 * parsing and policy logic remain below the delivery layer so the CLI and
 * future authoring integrations use the same behavior.
 * @module registry/validate-hub-config-file
 */
import type {
  Bundle,
  FileSystem,
  HubProfileBundle,
  RegistrySource,
  SourceType,
  ValidationResult,
} from '@ai-primitives-hub/core';
import {
  compareVersions,
  extractBundleIdentity,
  validateManifest,
} from '@ai-primitives-hub/core';
import {
  parseHubConfigYaml,
  validateHubConfigDocument,
  ZipBundleExtractor,
} from '@ai-primitives-hub/infra';
import {
  createSourceAdapter,
  type SourceAdapterFactoryDeps,
} from './create-source-adapter';
import {
  findProfileSharedDestinations,
  type PlannedProfileBundle,
  type ProfileSharedDestination,
  sharedDestinationFindings,
} from './profile-shared-destinations';

export interface HubConfigFileValidationResult extends ValidationResult {
  file: string;
}

export interface HubCatalogBundle {
  id: string;
  version: string;
}

export interface HubSourceDeepValidationResult extends ValidationResult {
  sourceId: string;
  sourceType: string;
  enabled: boolean;
  bundles: HubCatalogBundle[];
  skipped?: boolean;
}

export interface HubProfileBundleDeepValidationResult {
  sourceId: string;
  bundleId: string;
  requestedVersion: string;
  required: boolean;
  valid: boolean;
  resolvedBundle?: HubCatalogBundle;
  errors: string[];
  warnings: string[];
}

export interface HubProfileDeepValidationResult {
  profileId: string;
  valid: boolean;
  bundles: HubProfileBundleDeepValidationResult[];
  /** Files more than one of the profile's bundles install (#760); each is also a warning. */
  sharedDestinations: ProfileSharedDestination[];
  errors: string[];
  warnings: string[];
}

export interface DeepHubConfigValidationResult extends HubConfigFileValidationResult {
  deep: true;
  sources: HubSourceDeepValidationResult[];
  profiles: HubProfileDeepValidationResult[];
  bundlesFound: number;
}

export type HubValidationProgress =
  | {
    phase: 'started';
    sourcesTotal: number;
    profilesTotal: number;
  }
  | {
    phase: 'source';
    status: 'started' | 'completed';
    current: number;
    total: number;
    sourceId: string;
    sourceType: string;
    enabled: boolean;
    valid?: boolean;
    bundlesFound?: number;
    skipped?: boolean;
  }
  | {
    phase: 'catalog';
    status: 'started' | 'completed';
    current: number;
    total: number;
    sourceId: string;
    sourceType: string;
    bundlesFound?: number;
  }
  | {
    phase: 'profile';
    status: 'started' | 'completed';
    current: number;
    total: number;
    profileId: string;
    bundlesTotal: number;
    valid?: boolean;
    errors?: number;
    warnings?: number;
  }
  | {
    phase: 'completed';
    sourcesTotal: number;
    profilesTotal: number;
    bundlesFound: number;
    valid: boolean;
  };

export interface HubConfigFileValidationOptions {
  /** Perform source accessibility, catalog discovery, and profile resolution checks. */
  deep?: boolean;
  /** Dependencies used to construct the configured source adapters. */
  sourceAdapterDeps?: SourceAdapterFactoryDeps;
  /** Receive deterministic progress events during deep validation. */
  onProgress?: (event: HubValidationProgress) => void;
}

const failure = (file: string, message: string): HubConfigFileValidationResult => ({
  file,
  valid: false,
  errors: [message],
  warnings: []
});

/**
 * Read and validate one hub configuration file.
 * @param fs Filesystem port used to read the repository file.
 * @param filePath Absolute or repository-relative file path.
 * @param options
 * @returns File path and combined validation result.
 */
export async function validateHubConfigFile(
  fs: FileSystem,
  filePath: string,
  options: HubConfigFileValidationOptions = {}
): Promise<HubConfigFileValidationResult | DeepHubConfigValidationResult> {
  let content: string;
  try {
    content = await fs.readFile(filePath);
  } catch (error) {
    return failure(
      filePath,
      `Unable to read hub configuration '${filePath}': ${error instanceof Error ? error.message : String(error)}`
    );
  }

  return validateHubConfigContent(content, filePath, options);
}

/**
 * Validate an in-memory `hub-config.yml` string (used by editor buffers and
 * `validateHubConfigFile`).
 * @param content Raw YAML content.
 * @param filePath Logical file path for reporting.
 * @param options Validation options.
 */
export async function validateHubConfigContent(
  content: string,
  filePath: string,
  options: HubConfigFileValidationOptions = {}
): Promise<HubConfigFileValidationResult | DeepHubConfigValidationResult> {
  let config: unknown;
  try {
    config = parseHubConfigYaml(content);
  } catch (error) {
    return failure(
      filePath,
      `YAML parse error in '${filePath}': ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const staticResult: HubConfigFileValidationResult = {
    file: filePath,
    ...validateHubConfigDocument(config)
  };

  if (!options.deep) {
    return staticResult;
  }

  if (!options.sourceAdapterDeps) {
    return {
      ...staticResult,
      deep: true,
      sources: [],
      profiles: [],
      bundlesFound: 0,
      valid: false,
      errors: [...staticResult.errors, 'Deep validation requires source adapter dependencies.']
    };
  }

  if (!staticResult.valid) {
    return {
      ...staticResult,
      deep: true,
      sources: [],
      profiles: [],
      bundlesFound: 0
    };
  }

  return validateHubConfigDeep(config, filePath, options.sourceAdapterDeps, options.onProgress);
}

interface SourceCatalog {
  source: RegistrySource;
  result: HubSourceDeepValidationResult;
  bundles: HubCatalogBundle[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const asString = (value: unknown, fallback: string): string => (
  typeof value === 'string' ? value : fallback
);

const sourceTypeFrom = (value: unknown): SourceType | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }
  return value as SourceType;
};

/**
 * Normalize a validated Hub source into the shared registry adapter input.
 * @param value
 */
export function toRegistrySource(value: Record<string, unknown>): RegistrySource | undefined {
  const id = typeof value.id === 'string' ? value.id : undefined;
  const type = sourceTypeFrom(value.type);
  const url = typeof value.url === 'string'
    ? value.url
    : (typeof value.repository === 'string'
      ? `https://github.com/${value.repository}`
      : undefined);

  if (!id || !type || !url) {
    return undefined;
  }

  const config = isRecord(value.config) ? value.config : undefined;
  const topLevelBranch = typeof value.branch === 'string' ? value.branch : undefined;
  const normalizedConfig = topLevelBranch === undefined || config?.branch !== undefined
    ? config
    : { ...config, branch: topLevelBranch };

  return {
    id,
    name: asString(value.name, id),
    type,
    url,
    enabled: value.enabled === true,
    priority: typeof value.priority === 'number' ? value.priority : 0,
    private: value.private === true,
    token: typeof value.token === 'string' ? value.token : undefined,
    metadata: isRecord(value.metadata) ? value.metadata : undefined,
    config: normalizedConfig
  };
}

function bundleMatchesReference(bundle: HubCatalogBundle, reference: HubProfileBundle, sourceType: SourceType): boolean {
  if (bundle.id === reference.id) {
    return true;
  }
  if (sourceType !== 'github') {
    return false;
  }

  return extractBundleIdentity(bundle.id, sourceType).toLowerCase()
    === extractBundleIdentity(reference.id, sourceType).toLowerCase();
}

function compareCatalogVersions(left: HubCatalogBundle, right: HubCatalogBundle): number {
  try {
    const versionOrder = compareVersions(right.version, left.version);
    if (versionOrder !== 0) {
      return versionOrder;
    }
  } catch {
    const versionOrder = right.version.localeCompare(left.version);
    if (versionOrder !== 0) {
      return versionOrder;
    }
  }
  return left.id.localeCompare(right.id);
}

function sortBundles(bundles: HubCatalogBundle[]): HubCatalogBundle[] {
  return bundles.toSorted((left, right) => {
    const idOrder = left.id.localeCompare(right.id);
    if (idOrder !== 0) {
      return idOrder;
    }
    return compareCatalogVersions(
      { id: left.id, version: left.version },
      { id: right.id, version: right.version }
    );
  });
}

function selectLatestBundle(bundles: HubCatalogBundle[]): HubCatalogBundle | undefined {
  return bundles
    .toSorted((left, right) => compareCatalogVersions(
      { id: left.id, version: left.version },
      { id: right.id, version: right.version }
    ))[0];
}

function availableVersions(bundles: HubCatalogBundle[]): string {
  return [...new Set(bundles.map((bundle) => bundle.version))]
    .toSorted((left, right) => {
      try {
        return compareVersions(left, right);
      } catch {
        return left.localeCompare(right);
      }
    })
    .join(', ');
}

async function validateSource(
  source: RegistrySource,
  deps: SourceAdapterFactoryDeps,
  onProgress: ((event: HubValidationProgress) => void) | undefined,
  current: number,
  total: number
): Promise<SourceCatalog> {
  onProgress?.({
    phase: 'source',
    status: 'started',
    current,
    total,
    sourceId: source.id,
    sourceType: source.type,
    enabled: source.enabled
  });

  if (!source.enabled) {
    onProgress?.({
      phase: 'source',
      status: 'completed',
      current,
      total,
      sourceId: source.id,
      sourceType: source.type,
      enabled: false,
      valid: true,
      bundlesFound: 0,
      skipped: true
    });
    return {
      source,
      bundles: [],
      result: {
        sourceId: source.id,
        sourceType: source.type,
        enabled: false,
        valid: true,
        errors: [],
        warnings: ['Source is disabled; accessibility and catalog checks were skipped.'],
        bundles: [],
        bundlesFound: 0,
        skipped: true
      }
    };
  }

  let adapter;
  try {
    adapter = createSourceAdapter(source, deps);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    onProgress?.({
      phase: 'source',
      status: 'completed',
      current,
      total,
      sourceId: source.id,
      sourceType: source.type,
      enabled: true,
      valid: false,
      bundlesFound: 0
    });
    return {
      source,
      bundles: [],
      result: {
        sourceId: source.id,
        sourceType: source.type,
        enabled: true,
        valid: false,
        errors: [`Failed to create source adapter: ${message}`],
        warnings: [],
        bundles: [],
        bundlesFound: 0
      }
    };
  }

  let validation: ValidationResult;
  try {
    validation = await adapter.validate();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    validation = {
      valid: false,
      errors: [`Source validation failed: ${message}`],
      warnings: []
    };
  }

  if (!validation.valid) {
    onProgress?.({
      phase: 'source',
      status: 'completed',
      current,
      total,
      sourceId: source.id,
      sourceType: source.type,
      enabled: true,
      valid: false,
      bundlesFound: 0
    });
    return {
      source,
      bundles: [],
      result: {
        sourceId: source.id,
        sourceType: source.type,
        enabled: true,
        valid: false,
        errors: validation.errors,
        warnings: validation.warnings ?? [],
        bundles: [],
        bundlesFound: 0
      }
    };
  }

  onProgress?.({
    phase: 'catalog',
    status: 'started',
    current,
    total,
    sourceId: source.id,
    sourceType: source.type
  });

  let bundles: HubCatalogBundle[];
  try {
    const discovered = adapter.fetchCatalog
      ? await adapter.fetchCatalog()
      : (await adapter.fetchBundles()).map(({ id, version }) => ({ id, version }));
    bundles = sortBundles(discovered);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    onProgress?.({
      phase: 'catalog',
      status: 'completed',
      current,
      total,
      sourceId: source.id,
      sourceType: source.type,
      bundlesFound: 0
    });
    onProgress?.({
      phase: 'source',
      status: 'completed',
      current,
      total,
      sourceId: source.id,
      sourceType: source.type,
      enabled: true,
      valid: false,
      bundlesFound: 0
    });
    return {
      source,
      bundles: [],
      result: {
        sourceId: source.id,
        sourceType: source.type,
        enabled: true,
        valid: false,
        errors: [`Failed to discover bundles: ${message}`],
        warnings: validation.warnings ?? [],
        bundles: [],
        bundlesFound: 0
      }
    };
  }

  const catalog = bundles.map(({ id, version }) => ({ id, version }));
  onProgress?.({
    phase: 'catalog',
    status: 'completed',
    current,
    total,
    sourceId: source.id,
    sourceType: source.type,
    bundlesFound: bundles.length
  });
  onProgress?.({
    phase: 'source',
    status: 'completed',
    current,
    total,
    sourceId: source.id,
    sourceType: source.type,
    enabled: true,
    valid: true,
    bundlesFound: bundles.length
  });
  return {
    source,
    bundles,
    result: {
      sourceId: source.id,
      sourceType: source.type,
      enabled: true,
      valid: true,
      errors: [],
      warnings: validation.warnings ?? [],
      bundles: catalog,
      bundlesFound: bundles.length
    }
  };
}

function resolveProfileBundle(
  profileId: string,
  reference: HubProfileBundle,
  catalog: SourceCatalog | undefined
): HubProfileBundleDeepValidationResult {
  const base = {
    sourceId: reference.source,
    bundleId: reference.id,
    requestedVersion: reference.version,
    required: reference.required
  };

  const diagnostic = (message: string): HubProfileBundleDeepValidationResult => ({
    ...base,
    valid: !reference.required,
    errors: reference.required ? [message] : [],
    warnings: reference.required ? [] : [message]
  });

  if (!catalog) {
    return diagnostic(`Profile '${profileId}' references unknown source '${reference.source}'.`);
  }
  if (!catalog.source.enabled) {
    return diagnostic(`Profile '${profileId}' references disabled source '${reference.source}'.`);
  }
  if (!catalog.result.valid) {
    return diagnostic(`Profile '${profileId}' cannot resolve bundle '${reference.id}' because source '${reference.source}' failed validation.`);
  }

  const candidates = catalog.bundles.filter((bundle) => bundleMatchesReference(bundle, reference, catalog.source.type));
  if (candidates.length === 0) {
    return diagnostic(
      `Profile '${profileId}' references bundle '${reference.id}' from source '${reference.source}', `
      + 'but no matching bundle was discovered.'
    );
  }

  if (reference.version === 'latest') {
    const latest = selectLatestBundle(candidates);
    if (!latest) {
      return diagnostic(`Profile '${profileId}' references bundle '${reference.id}' from source '${reference.source}', but no matching bundle was discovered.`);
    }
    return {
      ...base,
      valid: true,
      resolvedBundle: { id: latest.id, version: latest.version },
      errors: [],
      warnings: []
    };
  }

  const exactVersion = candidates.find((bundle) => bundle.version === reference.version);
  if (!exactVersion) {
    return diagnostic(
      `Profile '${profileId}' requires bundle '${reference.id}' at version '${reference.version}' `
      + `from source '${reference.source}', but available versions are: ${availableVersions(candidates)}.`
    );
  }

  return {
    ...base,
    valid: true,
    resolvedBundle: { id: exactVersion.id, version: exactVersion.version },
    errors: [],
    warnings: []
  };
}

async function validateHubConfigDeep(
  config: unknown,
  filePath: string,
  deps: SourceAdapterFactoryDeps,
  onProgress: ((event: HubValidationProgress) => void) | undefined
): Promise<DeepHubConfigValidationResult> {
  const root = config as Record<string, unknown>;
  const sourceValues = Array.isArray(root.sources) ? root.sources.filter((value) => isRecord(value)) : [];
  const sourceEntries = sourceValues
    .map((value, index) => ({ value, index, id: asString(value.id, `#${index + 1}`) }))
    .toSorted((left, right) => left.id.localeCompare(right.id));
  const profileValues = Array.isArray(root.profiles) ? root.profiles.filter((value) => isRecord(value)) : [];
  const profileEntries = profileValues
    .map((value, index) => ({ value, index, id: asString(value.id, `#${index + 1}`) }))
    .toSorted((left, right) => left.id.localeCompare(right.id));
  const catalogs = new Map<string, SourceCatalog>();

  onProgress?.({
    phase: 'started',
    sourcesTotal: sourceEntries.length,
    profilesTotal: profileEntries.length
  });

  const SOURCE_VALIDATION_CONCURRENCY = 5;
  for (let batchStart = 0; batchStart < sourceEntries.length; batchStart += SOURCE_VALIDATION_CONCURRENCY) {
    const batchEntries = sourceEntries.slice(batchStart, batchStart + SOURCE_VALIDATION_CONCURRENCY);
    const sourceValidationTasks = batchEntries.map(async (entry, batchIndex) => {
      const sourceIndex = batchStart + batchIndex;
      const bufferedEvents: HubValidationProgress[] = [];
      const bufferProgress = (ev: HubValidationProgress): void => {
        bufferedEvents.push(ev);
      };

      const source = toRegistrySource(entry.value);
      if (!source) {
        const sourceType = asString(entry.value.type, 'unknown');
        bufferProgress({
          phase: 'source',
          status: 'started',
          current: sourceIndex + 1,
          total: sourceEntries.length,
          sourceId: entry.id,
          sourceType,
          enabled: entry.value.enabled === true
        });
        const invalidCatalog: SourceCatalog = {
          source: {
            id: entry.id,
            name: entry.id,
            type: sourceType as SourceType,
            url: '',
            enabled: entry.value.enabled === true,
            priority: typeof entry.value.priority === 'number' ? entry.value.priority : 0
          },
          bundles: [],
          result: {
            sourceId: entry.id,
            sourceType,
            enabled: entry.value.enabled === true,
            valid: false,
            errors: [`Source '${entry.id}' must define a supported type and URL for deep validation.`],
            warnings: [],
            bundles: [],
            bundlesFound: 0
          }
        };
        bufferProgress({
          phase: 'source',
          status: 'completed',
          current: sourceIndex + 1,
          total: sourceEntries.length,
          sourceId: entry.id,
          sourceType,
          enabled: entry.value.enabled === true,
          valid: false,
          bundlesFound: 0
        });
        return { id: entry.id, catalog: invalidCatalog, events: bufferedEvents };
      }

      const catalog = await validateSource(
        source,
        deps,
        bufferProgress,
        sourceIndex + 1,
        sourceEntries.length
      );
      return { id: entry.id, catalog, events: bufferedEvents };
    });

    for (const task of sourceValidationTasks) {
      const { id, catalog, events } = await task;
      catalogs.set(id, catalog);
      for (const ev of events) {
        onProgress?.(ev);
      }
    }
  }

  const sourceResults = sourceEntries.map((entry) => catalogs.get(entry.id)!.result);

  const profileResults = profileEntries.map((entry, profileIndex) => {
    const rawBundles = Array.isArray(entry.value.bundles)
      ? entry.value.bundles.filter((value) => isRecord(value))
      : [];
    const references = rawBundles
      .map((value) => ({
        id: asString(value.id, ''),
        version: asString(value.version, ''),
        source: asString(value.source, ''),
        required: value.required === true
      }))
      .toSorted((left, right) => {
        const sourceOrder = left.source.localeCompare(right.source);
        if (sourceOrder !== 0) {
          return sourceOrder;
        }
        const idOrder = left.id.localeCompare(right.id);
        if (idOrder !== 0) {
          return idOrder;
        }
        return left.version.localeCompare(right.version);
      }) as HubProfileBundle[];
    onProgress?.({
      phase: 'profile',
      status: 'started',
      current: profileIndex + 1,
      total: profileEntries.length,
      profileId: entry.id,
      bundlesTotal: references.length
    });
    const bundleResults = references.map((reference) => resolveProfileBundle(entry.id, reference, catalogs.get(reference.source)));
    const profileResult: HubProfileDeepValidationResult = {
      profileId: entry.id,
      valid: bundleResults.every((bundle) => bundle.valid),
      bundles: bundleResults,
      sharedDestinations: [],
      errors: bundleResults.flatMap((bundle) => bundle.errors),
      warnings: bundleResults.flatMap((bundle) => bundle.warnings)
    };
    onProgress?.({
      phase: 'profile',
      status: 'completed',
      current: profileIndex + 1,
      total: profileEntries.length,
      profileId: entry.id,
      bundlesTotal: references.length,
      valid: profileResult.valid,
      errors: profileResult.errors.length,
      warnings: profileResult.warnings.length
    });
    return profileResult;
  });
  await checkSharedDestinations(profileResults, catalogs, deps);

  const sourceErrors = sourceResults.flatMap((source) => source.errors);
  const profileErrors = profileResults.flatMap((profile) => profile.errors);
  const warnings = [
    ...sourceResults.flatMap((source) => source.warnings ?? []),
    ...profileResults.flatMap((profile) => profile.warnings)
  ];
  const bundlesFound = sourceResults.reduce(
    (total, source) => total + (source.bundlesFound ?? 0),
    0
  );
  const valid = sourceErrors.length === 0 && profileErrors.length === 0;

  onProgress?.({
    phase: 'completed',
    sourcesTotal: sourceEntries.length,
    profilesTotal: profileEntries.length,
    bundlesFound,
    valid
  });

  return {
    file: filePath,
    deep: true,
    valid,
    errors: [...sourceErrors, ...profileErrors],
    warnings,
    sources: sourceResults,
    profiles: profileResults,
    bundlesFound
  };
}

/**
 * Report, as warnings, the files more than one bundle of a profile installs
 * (#760). Each resolved bundle is fetched once through its source adapter;
 * a bundle that cannot be read gets one warning and is left out.
 * @param profiles - Profile results, changed in place.
 * @param catalogs - Source catalogs by source id.
 * @param deps - Source adapter dependencies.
 */
async function checkSharedDestinations(
  profiles: readonly HubProfileDeepValidationResult[],
  catalogs: ReadonlyMap<string, SourceCatalog>,
  deps: SourceAdapterFactoryDeps
): Promise<void> {
  const listed = new Map<string, Promise<Bundle[]>>();
  const read = new Map<string, Promise<PlannedProfileBundle>>();
  const readBundle = (catalog: SourceCatalog, resolved: HubCatalogBundle): Promise<PlannedProfileBundle> => {
    const key = `${catalog.source.id}\u0000${resolved.id}\u0000${resolved.version}`;
    let pending = read.get(key);
    if (pending === undefined) {
      pending = (async () => {
        const adapter = createSourceAdapter(catalog.source, deps);
        let bundles = listed.get(catalog.source.id);
        if (bundles === undefined) {
          bundles = adapter.fetchBundles();
          listed.set(catalog.source.id, bundles);
        }
        const all = await bundles;
        const bundle = all.find((candidate) => candidate.id === resolved.id && candidate.version === resolved.version)
          ?? all.find((candidate) => candidate.id === resolved.id);
        if (bundle === undefined) {
          throw new Error('the source no longer lists it');
        }
        const files = await new ZipBundleExtractor().extract(await adapter.downloadBundle(bundle));
        return { bundleId: resolved.id, files, manifest: validateManifest(files, {}) };
      })();
      read.set(key, pending);
    }
    return pending;
  };

  for (const profile of profiles) {
    const resolved = profile.bundles.filter((bundle) => bundle.resolvedBundle !== undefined);
    if (resolved.length < 2) {
      continue;
    }
    const planned: PlannedProfileBundle[] = [];
    for (const bundle of resolved) {
      const catalog = catalogs.get(bundle.sourceId);
      if (catalog === undefined || bundle.resolvedBundle === undefined) {
        continue;
      }
      try {
        planned.push(await readBundle(catalog, bundle.resolvedBundle));
      } catch (error) {
        profile.warnings.push(`Profile '${profile.profileId}': could not check which files bundle '${bundle.bundleId}' installs: `
          + `${error instanceof Error ? error.message : String(error)}`);
      }
    }
    profile.sharedDestinations = await findProfileSharedDestinations(planned, deps.fs);
    profile.warnings.push(...sharedDestinationFindings(profile.profileId, profile.sharedDestinations).map((finding) => finding.message));
  }
}
