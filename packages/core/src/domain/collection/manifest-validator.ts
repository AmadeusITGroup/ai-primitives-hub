/**
 * Manifest validator.
 *
 * Reads `deployment-manifest.yml` from the extracted file map and
 * validates the same invariants `BundleInstaller.validateBundle()`
 * checks in the VS Code extension:
 *
 *   - manifest exists at the bundle root
 *   - has `id`, `version`, `name`
 *   - `id` matches the expected bundle id (exact or suffix-tolerant,
 *     see {@link isManifestIdMatch})
 *   - `version` matches `bundleSpec.bundleVersion` (unless 'latest')
 *
 * Returns the parsed manifest on success; throws classed Errors on
 * failure (the install command wraps them at the caller boundary).
 * @module domain/collection/manifest-validator
 */
import {
  createHash,
} from 'node:crypto';
import {
  load as parseYaml,
} from 'js-yaml';
import type {
  ExtractedFiles,
} from '../../ports/bundle-extractor';
import {
  isManifestIdMatch,
  isSourceAwareManifestIdMatch,
} from '../bundle/id';
import {
  validateEvalSummary,
} from '../evals/validate-eval-summary';
import {
  categoryOf,
} from '../install/category';
import {
  isPrimitiveKind,
  normalizePrimitiveKind,
} from '../primitive/types';
import {
  RegistryError,
} from '../registry-error';
import {
  RELEASE_DEPLOYMENT_MANIFEST_FORMAT_VERSION,
  type ReleaseDeploymentManifest,
  type ReleaseManifestFile,
  type ReleaseManifestFileRole,
} from './types';

export const MANIFEST_FILENAME = 'deployment-manifest.yml';
export const APM_MANIFEST_FILENAME = 'apm.yml';

/**
 * Options for manifest validation.
 */
export interface ManifestValidationOptions {
  /**
   * Expected bundle id from the BundleSpec. Optional: when omitted,
   * the manifest's id is accepted as-is (e.g. `install --from <dir>`
   * without a bundle id). When set, it must identify the manifest:
   * see {@link isManifestIdMatch}, or {@link isSourceAwareManifestIdMatch}
   * when {@link ManifestValidationOptions.sourceRepoSlug} is also set.
   */
  expectedId?: string;
  /**
   * Repository slug (`owner/repo`) of the source the bundle comes from.
   * When set, `expectedId` may also use the `{owner}-{repo}-{manifestId}`
   * form (with or without a version), as hub profiles do. When unset,
   * the id check is unchanged.
   */
  sourceRepoSlug?: string;
  /** Expected version (skipped when 'latest' or undefined). */
  expectedVersion?: string;
}

/**
 * Legacy manifest with the minimum required runtime identity fields.
 */
export interface LegacyValidatedManifest {
  id: string;
  version: string;
  name: string;
  /** Open-ended remainder. */
  [key: string]: unknown;
}

/**
 * Parsed manifest accepted by the runtime.
 *
 * Releases that declare `formatVersion: 1` are validated against the
 * self-contained archive contract. Manifests without a format version retain
 * legacy compatibility validation so already-published bundles remain
 * installable until their publishers migrate.
 */
export type ValidatedManifest = LegacyValidatedManifest | ReleaseDeploymentManifest;

/**
 * Error thrown when manifest validation fails.
 */
export class ManifestValidationError extends Error {
  /**
   * Create a ManifestValidationError.
   * @param message Error message.
   * @param code Error code for programmatic handling.
   */
  public constructor(message: string, public readonly code: string) {
    super(message);
    this.name = 'ManifestValidationError';
  }
}

/**
 * Read + validate the deployment manifest in `files`.
 * @param files - ExtractedFiles map.
 * @param opts - Expected id / version.
 * @returns Parsed + validated manifest.
 * @throws {ManifestValidationError} On any failure.
 */
export const validateManifest = (
  files: ExtractedFiles,
  opts: ManifestValidationOptions
): ValidatedManifest => {
  const bytes = files.get(MANIFEST_FILENAME);
  if (bytes === undefined) {
    throw new ManifestValidationError(
      `bundle is missing ${MANIFEST_FILENAME} at root`,
      'BUNDLE.MANIFEST_MISSING'
    );
  }
  const text = new TextDecoder().decode(bytes);
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (err) {
    throw new ManifestValidationError(
      `${MANIFEST_FILENAME} is not valid YAML: ${(err as Error).message}`,
      'BUNDLE.MANIFEST_INVALID'
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ManifestValidationError(
      `${MANIFEST_FILENAME} must be a YAML mapping`,
      'BUNDLE.MANIFEST_INVALID'
    );
  }
  const m = parsed as Record<string, unknown>;
  for (const k of ['id', 'version', 'name'] as const) {
    if (typeof m[k] !== 'string' || (m[k]).length === 0) {
      throw new ManifestValidationError(
        `${MANIFEST_FILENAME} missing or empty "${k}" field`,
        'BUNDLE.MANIFEST_INVALID'
      );
    }
  }
  if (m.evals !== undefined) {
    try {
      validateEvalSummary(m.evals);
    } catch (error) {
      if (!(error instanceof RegistryError)) {
        throw error;
      }
      delete m.evals;
    }
  }
  const id = m.id as string;
  const version = m.version as string;
  if (opts.expectedId !== undefined && !isExpectedIdMatch(id, version, opts.expectedId, opts.sourceRepoSlug)) {
    throw new ManifestValidationError(
      `manifest id "${id}" does not match expected "${opts.expectedId}"`,
      'BUNDLE.ID_MISMATCH'
    );
  }
  if (opts.expectedVersion !== undefined
    && opts.expectedVersion !== 'latest'
    && version !== opts.expectedVersion) {
    throw new ManifestValidationError(
      `manifest version "${version}" does not match expected "${opts.expectedVersion}"`,
      'BUNDLE.VERSION_MISMATCH'
    );
  }
  validateCompanionApmManifest(files, id, version);
  if (files.has(APM_MANIFEST_FILENAME) && Array.isArray(m.prompts)
    && m.prompts.some((item: unknown) => isRecord(item) && item.file === APM_MANIFEST_FILENAME)) {
    throw invalidManifest(`${APM_MANIFEST_FILENAME} is package metadata and cannot be an installable primitive`);
  }
  if (m.formatVersion === undefined) {
    return m as LegacyValidatedManifest;
  }
  if (m.formatVersion !== RELEASE_DEPLOYMENT_MANIFEST_FORMAT_VERSION) {
    throw invalidManifest(
      `${MANIFEST_FILENAME} has unsupported formatVersion ${describeFormatVersion(m.formatVersion)}`
    );
  }

  validateReleaseManifest(m, files);
  return m as unknown as ReleaseDeploymentManifest;
};

/**
 * Apply the source-aware id rule when the source repo is known, the
 * legacy rule otherwise.
 * @param manifestId - Manifest `id`.
 * @param manifestVersion - Manifest `version`.
 * @param expectedId - Expected bundle id.
 * @param sourceRepoSlug - Source repository slug, when known.
 * @returns Whether the manifest matches the expected id.
 */
const isExpectedIdMatch = (
  manifestId: string,
  manifestVersion: string,
  expectedId: string,
  sourceRepoSlug: string | undefined
): boolean => (sourceRepoSlug === undefined
  ? isManifestIdMatch(manifestId, manifestVersion, expectedId)
  : isSourceAwareManifestIdMatch(manifestId, manifestVersion, expectedId, sourceRepoSlug));

/**
 * Determine whether a validated manifest opted into the self-contained
 * release contract.
 * @param manifest - Parsed and validated deployment manifest.
 * @returns True only for a governed release manifest.
 */
export const isReleaseDeploymentManifest = (
  manifest: ValidatedManifest
): manifest is ReleaseDeploymentManifest =>
  manifest.formatVersion === RELEASE_DEPLOYMENT_MANIFEST_FORMAT_VERSION;

/**
 * Return the files that may be supplied to a target writer.
 *
 * A governed archive carries its provenance, license, documentation and
 * inventory inside the ZIP, but those files are evidence rather than target
 * content. The root deployment manifest remains available because
 * manifest-driven repository writers need it to determine primitive routing.
 * Legacy manifests retain their content except for the root APM companion,
 * which is package metadata rather than an installable primitive.
 * @param files - Full extracted archive contents.
 * @param manifest - Previously validated manifest.
 * @returns A deterministic map containing target-installable files.
 */
export const getInstallableBundleFiles = (
  files: ExtractedFiles,
  manifest: ValidatedManifest
): ExtractedFiles => {
  const governed = isReleaseDeploymentManifest(manifest);
  const allowedPaths = governed
    ? new Set<string>([
      MANIFEST_FILENAME,
      ...manifest.files
        .filter((file) => file.role === 'installable')
        .map((file) => file.path)
    ])
    : undefined;
  const candidates = new Map([...files].filter(([filePath]) =>
    filePath !== APM_MANIFEST_FILENAME && (allowedPaths === undefined || allowedPaths.has(filePath))));
  const declaredPaths = new Set<string>();
  const declaredDirectories = new Set<string>();
  const itemLists: unknown[] = governed
    ? [manifest.items]
    : [manifest.prompts, manifest.agents, manifest.instructions, manifest.skills, manifest.hooks, manifest.plugins];
  for (const list of itemLists) {
    if (!Array.isArray(list)) {
      continue;
    }
    for (const item of list as unknown[]) {
      if (!isRecord(item)) {
        continue;
      }
      const filePath = item.path ?? item.file;
      if (typeof filePath !== 'string') {
        continue;
      }
      declaredPaths.add(filePath);
      const kind = normalizePrimitiveKind(item.kind ?? item.type);
      const directoryEnd = filePath.lastIndexOf('/') + 1;
      if (kind !== null && categoryOf(kind) === 'directory' && directoryEnd > 0) {
        declaredDirectories.add(filePath.slice(0, directoryEnd));
      }
    }
  }
  const selected = (filePath: string): boolean => declaredPaths.has(filePath)
    || [...declaredDirectories].some((directory) => filePath.startsWith(directory));
  const duplicate = (filePath: string): boolean => {
    if (filePath === MANIFEST_FILENAME) {
      return false;
    }
    if (filePath.startsWith('.apm/')) {
      const relative = filePath.slice('.apm/'.length);
      return (candidates.has(relative) || candidates.has(`.github/${relative}`)) && !selected(filePath);
    }
    const mirrorPath = `.apm/${filePath.replace(/^\.github\//, '')}`;
    return candidates.has(mirrorPath) && selected(mirrorPath) && !selected(filePath);
  };
  const installableFiles = new Map([...candidates].filter(([filePath]) => !duplicate(filePath)));
  return !governed && installableFiles.size === files.size ? files : installableFiles;
};

const RELEASE_FILE_ROLES: ReadonlySet<ReleaseManifestFileRole> = new Set([
  'installable',
  'metadata',
  'ignored'
]);

const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/;

const validateCompanionApmManifest = (files: ExtractedFiles, id: string, version: string): void => {
  const content = files.get(APM_MANIFEST_FILENAME);
  if (content === undefined) {
    return;
  }
  let manifest: unknown;
  try {
    manifest = parseYaml(new TextDecoder().decode(content));
  } catch (error) {
    throw new ManifestValidationError(
      `${APM_MANIFEST_FILENAME} is not valid YAML: ${error instanceof Error ? error.message : String(error)}`,
      'BUNDLE.MANIFEST_INVALID'
    );
  }
  if (!isRecord(manifest) || manifest.name !== id || manifest.version !== version) {
    throw new ManifestValidationError(
      `${APM_MANIFEST_FILENAME} must declare name "${id}" and version "${version}"`,
      'BUNDLE.MANIFEST_INVALID'
    );
  }
  const includes = manifest.includes;
  if (includes === undefined || includes === null || includes === 'auto') {
    return;
  }
  if (!Array.isArray(includes) || !includes.every((path: unknown): path is string => typeof path === 'string')) {
    throw new ManifestValidationError(
      `${APM_MANIFEST_FILENAME} includes must be "auto" or a list of strings when present`,
      'BUNDLE.MANIFEST_INVALID'
    );
  }
  for (const [index, selection] of includes.entries()) {
    const field = `${APM_MANIFEST_FILENAME} includes[${index}]`;
    const relative = selection.replaceAll('\\', '/');
    if (relative.startsWith('/') || /^[a-z]:\//i.test(relative)) {
      throw invalidManifest(`${field} must be a bundle-relative path`);
    }
    const selectedPath = relative.split('/').filter((part) => part !== '' && part !== '.').join('/');
    if (selectedPath !== '') {
      readCanonicalBundlePath(selectedPath, field);
    }
    const directoryPrefix = selectedPath === '' ? '' : `${selectedPath}/`;
    if (!files.has(selectedPath) && ![...files.keys()].some((filePath) => filePath.startsWith(directoryPrefix))) {
      throw invalidManifest(`${field} references missing archive file or directory "${selection}"`);
    }
  }
};

/**
 * Apply semantic rules that JSON Schema alone cannot express: full archive
 * coverage, exact byte sizes and digests, canonical paths, and relationships
 * between primitive/provenance declarations and the file inventory.
 * @param manifest - Parsed YAML mapping with `formatVersion: 1`.
 * @param files - Full extracted archive contents.
 * @throws {ManifestValidationError} When the governed archive is incomplete or inconsistent.
 */
const validateReleaseManifest = (
  manifest: Record<string, unknown>,
  files: ExtractedFiles
): void => {
  const inventory = validateFileInventory(manifest.files, files);
  if (files.has(APM_MANIFEST_FILENAME)) {
    assertMetadataInventoryPath(APM_MANIFEST_FILENAME, APM_MANIFEST_FILENAME, inventory);
  }
  validateReleaseItems(manifest.items, inventory);
  validateLegacyProjection(manifest.prompts, inventory);
  validateReleaseProvenance(manifest.provenance, inventory);
  validateDeclaredMetadataPath(manifest.readme, 'readme', inventory);
};

/**
 * Validate full archive inventory, including hashes calculated from the exact
 * extracted bytes. The deployment manifest itself is intentionally excluded:
 * storing its own hash in the document would create a circular value.
 * @param value
 * @param files
 */
const validateFileInventory = (
  value: unknown,
  files: ExtractedFiles
): ReadonlyMap<string, ReleaseManifestFile> => {
  if (!Array.isArray(value)) {
    throw invalidManifest('governed release manifest requires a "files" array');
  }

  const inventory = new Map<string, ReleaseManifestFile>();
  for (const [index, rawRecord] of value.entries()) {
    const prefix = `files[${index}]`;
    if (!isRecord(rawRecord)) {
      throw invalidManifest(`${prefix} must be an object`);
    }
    const filePath = readCanonicalBundlePath(rawRecord.path, `${prefix}.path`);
    if (filePath === MANIFEST_FILENAME) {
      throw invalidManifest(`${prefix}.path must not list ${MANIFEST_FILENAME}`);
    }
    if (inventory.has(filePath)) {
      throw invalidManifest(`${prefix}.path duplicates "${filePath}"`);
    }
    if (!isReleaseManifestFileRole(rawRecord.role)) {
      throw invalidManifest(`${prefix}.role must be installable, metadata, or ignored`);
    }
    if (!Number.isSafeInteger(rawRecord.size) || (rawRecord.size as number) < 0) {
      throw invalidManifest(`${prefix}.size must be a non-negative integer`);
    }
    if (typeof rawRecord.sha256 !== 'string' || !SHA256_PATTERN.test(rawRecord.sha256)) {
      throw invalidManifest(`${prefix}.sha256 must be sha256:<64 lowercase hexadecimal characters>`);
    }

    const actual = files.get(filePath);
    if (actual === undefined) {
      throw invalidManifest(`${prefix}.path "${filePath}" is missing from the archive`);
    }
    if (actual.byteLength !== rawRecord.size) {
      throw invalidManifest(`${prefix}.size does not match archive content for "${filePath}"`);
    }
    if (sha256(actual) !== rawRecord.sha256) {
      throw invalidManifest(`${prefix}.sha256 does not match archive content for "${filePath}"`);
    }

    inventory.set(filePath, {
      path: filePath,
      role: rawRecord.role,
      size: rawRecord.size,
      sha256: rawRecord.sha256
    });
  }

  for (const filePath of files.keys()) {
    if (filePath === MANIFEST_FILENAME) {
      continue;
    }
    assertCanonicalBundlePath(filePath, 'archive entry');
    if (!inventory.has(filePath)) {
      throw invalidManifest(`archive entry "${filePath}" is not declared in files`);
    }
  }
  return inventory;
};

/**
 * Validate canonical primitive entries and their installable inventory records.
 * @param value
 * @param inventory
 */
const validateReleaseItems = (
  value: unknown,
  inventory: ReadonlyMap<string, ReleaseManifestFile>
): void => {
  if (!Array.isArray(value)) {
    throw invalidManifest('governed release manifest requires an "items" array');
  }
  const ids = new Set<string>();
  const paths = new Set<string>();
  for (const [index, rawItem] of value.entries()) {
    const prefix = `items[${index}]`;
    if (!isRecord(rawItem)) {
      throw invalidManifest(`${prefix} must be an object`);
    }
    if (!isNonEmptyString(rawItem.id)) {
      throw invalidManifest(`${prefix}.id must be a non-empty string`);
    }
    if (ids.has(rawItem.id)) {
      throw invalidManifest(`${prefix}.id duplicates "${rawItem.id}"`);
    }
    ids.add(rawItem.id);
    const filePath = readCanonicalBundlePath(rawItem.path, `${prefix}.path`);
    if (paths.has(filePath)) {
      throw invalidManifest(`${prefix}.path duplicates "${filePath}"`);
    }
    paths.add(filePath);
    if (!isPrimitiveKind(rawItem.kind)) {
      throw invalidManifest(`${prefix}.kind must be a canonical primitive kind`);
    }
    assertInstallableInventoryPath(filePath, prefix, inventory);
    validateOptionalString(rawItem.name, `${prefix}.name`);
    validateOptionalString(rawItem.description, `${prefix}.description`);
    validateOptionalStringArray(rawItem.tags, `${prefix}.tags`);
    if (rawItem.evals !== undefined) {
      try {
        if (rawItem.kind !== 'skill' || !isRecord(rawItem.evals)) {
          throw invalidManifest(`${prefix}.evals must be an object on a skill`);
        }
        const evalPath = readCanonicalBundlePath(rawItem.evals.path, `${prefix}.evals.path`);
        assertMetadataInventoryPath(evalPath, `${prefix}.evals.path`, inventory);
        const sourcePath = readCanonicalBundlePath(rawItem.evals.sourcePath, `${prefix}.evals.sourcePath`);
        if (/^[a-z]:/i.test(sourcePath) || sourcePath.includes('\0')) {
          throw invalidManifest(`${prefix}.evals.sourcePath must be a safe repo-relative path`);
        }
        if (!isNonEmptyString(rawItem.evals.framework) || !rawItem.evals.framework.trim()) {
          throw invalidManifest(`${prefix}.evals.framework must be a non-empty string`);
        }
      } catch (error) {
        if (!(error instanceof ManifestValidationError)) {
          throw error;
        }
        delete rawItem.evals;
      }
    }
  }
};

/**
 * Validate the optional legacy `prompts[]` compatibility projection.
 * @param value
 * @param inventory
 */
const validateLegacyProjection = (
  value: unknown,
  inventory: ReadonlyMap<string, ReleaseManifestFile>
): void => {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value)) {
    throw invalidManifest('prompts must be an array when present');
  }
  for (const [index, rawItem] of value.entries()) {
    const prefix = `prompts[${index}]`;
    if (!isRecord(rawItem)) {
      throw invalidManifest(`${prefix} must be an object`);
    }
    if (!isNonEmptyString(rawItem.id) || !isNonEmptyString(rawItem.type)) {
      throw invalidManifest(`${prefix}.id and ${prefix}.type must be non-empty strings`);
    }
    const filePath = readCanonicalBundlePath(rawItem.file, `${prefix}.file`);
    assertInstallableInventoryPath(filePath, prefix, inventory);
    validateOptionalString(rawItem.name, `${prefix}.name`);
    validateOptionalString(rawItem.description, `${prefix}.description`);
    validateOptionalStringArray(rawItem.tags, `${prefix}.tags`);
  }
};

/**
 * Validate the provenance snapshot and embedded license relationship.
 * @param value
 * @param inventory
 */
const validateReleaseProvenance = (
  value: unknown,
  inventory: ReadonlyMap<string, ReleaseManifestFile>
): void => {
  if (!isRecord(value)) {
    throw invalidManifest('governed release manifest requires a "provenance" object');
  }
  for (const field of ['source', 'revision', 'license'] as const) {
    if (!isNonEmptyString(value[field])) {
      throw invalidManifest(`provenance.${field} must be a non-empty string`);
    }
  }
  readCanonicalBundlePath(value.collectionPath, 'provenance.collectionPath');
  const sourceSnapshotPath = readCanonicalBundlePath(
    value.sourceSnapshotPath,
    'provenance.sourceSnapshotPath'
  );
  const licensePath = readCanonicalBundlePath(value.licensePath, 'provenance.licensePath');
  assertMetadataInventoryPath(sourceSnapshotPath, 'provenance.sourceSnapshotPath', inventory);
  assertMetadataInventoryPath(licensePath, 'provenance.licensePath', inventory);
};

/**
 * Validate an optional top-level metadata path such as `readme`.
 * @param value
 * @param field
 * @param inventory
 */
const validateDeclaredMetadataPath = (
  value: unknown,
  field: string,
  inventory: ReadonlyMap<string, ReleaseManifestFile>
): void => {
  if (value === undefined) {
    return;
  }
  const filePath = readCanonicalBundlePath(value, field);
  assertMetadataInventoryPath(filePath, field, inventory);
};

const assertInstallableInventoryPath = (
  filePath: string,
  field: string,
  inventory: ReadonlyMap<string, ReleaseManifestFile>
): void => {
  const file = inventory.get(filePath);
  if (file === undefined) {
    throw invalidManifest(`${field} references undeclared archive file "${filePath}"`);
  }
  if (file.role !== 'installable') {
    throw invalidManifest(`${field} must reference an installable archive file`);
  }
};

const assertMetadataInventoryPath = (
  filePath: string,
  field: string,
  inventory: ReadonlyMap<string, ReleaseManifestFile>
): void => {
  const file = inventory.get(filePath);
  if (file === undefined) {
    throw invalidManifest(`${field} references undeclared archive file "${filePath}"`);
  }
  if (file.role !== 'metadata') {
    throw invalidManifest(`${field} must reference a metadata archive file`);
  }
};

/**
 * Strict archive-relative path validation; never normalize an ambiguous path.
 * @param value
 * @param field
 */
const readCanonicalBundlePath = (value: unknown, field: string): string => {
  if (!isNonEmptyString(value)) {
    throw invalidManifest(`${field} must be a non-empty string`);
  }
  assertCanonicalBundlePath(value, field);
  return value;
};

const assertCanonicalBundlePath = (filePath: string, field: string): void => {
  if (filePath.startsWith('/')
    || filePath.includes('\\')
    || filePath.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw invalidManifest(`${field} must be a canonical bundle-relative path`);
  }
};

const validateOptionalString = (value: unknown, field: string): void => {
  if (value !== undefined && typeof value !== 'string') {
    throw invalidManifest(`${field} must be a string when present`);
  }
};

const validateOptionalStringArray = (value: unknown, field: string): void => {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw invalidManifest(`${field} must be an array of strings when present`);
  }
};

const isReleaseManifestFileRole = (value: unknown): value is ReleaseManifestFileRole =>
  typeof value === 'string' && RELEASE_FILE_ROLES.has(value as ReleaseManifestFileRole);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const describeFormatVersion = (value: unknown): string => {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return `"${String(value)}"`;
  }
  return 'of a non-scalar type';
};

const sha256 = (bytes: Uint8Array): string =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

const invalidManifest = (message: string): ManifestValidationError =>
  new ManifestValidationError(`${MANIFEST_FILENAME} ${message}`, 'BUNDLE.MANIFEST_INVALID');
