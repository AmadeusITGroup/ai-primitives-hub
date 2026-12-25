/**
 * Pure validation for per-source governance configs
 * (`.config/sources/<org>/<id>.config.yaml`).
 * @module domain/source/validate-source-config
 *
 * These files layer governance metadata (quality gate, kinds, labels,
 * bundle catalog, security) on top of a `hub-config.yml` source entry.
 * This validator is pure: it takes already-parsed objects and the
 * allowlist vocabulary, and never touches the filesystem. File IO and
 * YAML parsing live in `@ai-primitives-hub/app`'s
 * `validateAllSourceConfigs`.
 *
 * Ported verbatim (behavior-preserving) from the hub repo's
 * `scripts/validate-source-configs.cjs`, which itself ported
 * `scripts/validate_source_configs.py`.
 */

/** Fields every source config must declare. */
export const SOURCE_CONFIG_REQUIRED_FIELDS = [
  'id',
  'version',
  'author',
  'kinds',
  'qualityGateStatus',
  'releaseDate',
  'labels'
] as const;

/** semver (optionally `v`-prefixed, with pre-release/build) or the literal `latest`. */
const VERSION_RE = /^(latest|v?\d+\.\d+\.\d+([-+].+)?)$/;
/** ISO calendar date `YYYY-MM-DD`. */
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Controlled-vocabulary allowlists a source config is checked against,
 * keyed by vocabulary name (the shape of `.config/allowlists.yaml`).
 */
export interface SourceConfigAllowlists {
  /* eslint-disable @typescript-eslint/naming-convention -- keys mirror the on-disk .config/allowlists.yaml vocabulary names (snake_case). */
  quality_gates?: string[];
  kinds?: string[];
  labels?: string[];
  risk_indicators?: string[];
  recommendations?: string[];
  /* eslint-enable @typescript-eslint/naming-convention */
  [vocabulary: string]: string[] | undefined;
}

/** Outcome of validating one source config. */
export interface SourceConfigValidationResult {
  errors: string[];
  warnings: string[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Validate a single parsed source config against the allowlists.
 * @param name File name, e.g. `acme-tool.config.yaml` (used for the id/filename
 *   check and in messages).
 * @param config Parsed config object (unknown — shape is validated here).
 * @param sourceIds Ids present in `hub-config.yml`.
 * @param allow Allowlists keyed by vocabulary.
 * @returns The errors (fatal) and warnings (advisory) found.
 */
export function validateSourceConfig(
  name: string,
  config: unknown,
  sourceIds: ReadonlySet<string>,
  allow: SourceConfigAllowlists
): SourceConfigValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const display = (v: unknown): string =>
    (typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v));
  if (!isRecord(config)) {
    return { errors: [`${name}: root must be a mapping.`], warnings };
  }

  for (const field of SOURCE_CONFIG_REQUIRED_FIELDS) {
    if (!(field in config)) {
      errors.push(`${name}: missing required field '${field}'.`);
    }
  }

  const fileId = config.id;
  const stemId = name.replace(/\.config\.yaml$/, '');
  if (fileId !== stemId) {
    errors.push(`${name}: id '${String(fileId)}' must match filename '${stemId}'.`);
  }
  if (typeof fileId === 'string' && !sourceIds.has(fileId)) {
    errors.push(`${name}: id '${fileId}' does not match any source in hub-config.yml.`);
  }

  const version = config.version;
  if (typeof version === 'string' && !VERSION_RE.test(version)) {
    errors.push(`${name}: version '${version}' is not semver or 'latest'.`);
  }

  const releaseDate = config.releaseDate;
  if (typeof releaseDate === 'string' && !DATE_RE.test(releaseDate)) {
    errors.push(`${name}: releaseDate '${releaseDate}' must be YYYY-MM-DD.`);
  }

  const vocab = (key: string): string[] => allow[key] ?? [];
  const checkIn = (value: unknown, field: string, key: string): void => {
    if (value !== undefined && value !== null && !vocab(key).includes(value as string)) {
      errors.push(`${name}: ${field} '${display(value)}' is not in allowlists.yaml:${key}.`);
    }
  };
  const checkSubset = (values: unknown, field: string, key: string): void => {
    if (!Array.isArray(values)) {
      errors.push(`${name}: ${field} must be a list.`);
      return;
    }
    for (const v of values) {
      if (!vocab(key).includes(v as string)) {
        errors.push(`${name}: ${field} '${String(v)}' is not in allowlists.yaml:${key}.`);
      }
    }
  };
  const checkCountMap = (value: unknown, field: string, key: string): void => {
    if (value === undefined || value === null) {
      return;
    }
    if (isRecord(value) && Object.keys(value).length === 0) {
      return;
    }
    if (!isRecord(value)) {
      errors.push(`${name}: ${field} must be a mapping of kind -> count.`);
      return;
    }
    for (const [k, v] of Object.entries(value)) {
      if (!vocab(key).includes(k)) {
        errors.push(`${name}: ${field} key '${k}' is not in allowlists.yaml:${key}.`);
      }
      if (typeof v === 'boolean' || !Number.isInteger(v) || (v as number) < 0) {
        errors.push(`${name}: ${field} count for '${k}' must be a non-negative integer.`);
      }
    }
  };

  checkIn(config.qualityGateStatus, 'qualityGateStatus', 'quality_gates');
  checkCountMap(config.kinds, 'kinds', 'kinds');
  checkSubset(config.labels, 'labels', 'labels');

  if (isRecord(config.security)) {
    checkIn(config.security.risk, 'security.risk', 'risk_indicators');
  }

  const bundles = Array.isArray(config.bundles) ? config.bundles : [];
  bundles.forEach((bundle: unknown, index: number) => {
    const label = isRecord(bundle)
      ? `bundles[${index}] '${display(bundle.id ?? '?')}'`
      : `bundles[${index}]`;
    if (!isRecord(bundle)) {
      errors.push(`${name}: ${label} must be a mapping.`);
      return;
    }
    checkIn(bundle.qualityGateStatus, `${label} qualityGateStatus`, 'quality_gates');
    checkIn(bundle.recommendation, `${label} recommendation`, 'recommendations');
    checkCountMap(bundle.kind, `${label} kind`, 'kinds');
    if (isRecord(bundle.security)) {
      checkIn(bundle.security.risk, `${label} security.risk`, 'risk_indicators');
    }
    if (!Array.isArray(bundle.versions) || bundle.versions.length === 0) {
      errors.push(`${name}: ${label} must list at least one version.`);
    }
  });

  if (!config.kinds || (isRecord(config.kinds) && Object.keys(config.kinds).length === 0)) {
    warnings.push(`${name}: 'kinds' is empty - add the primitive kinds this source provides.`);
  }
  if (!config.labels || (Array.isArray(config.labels) && config.labels.length === 0)) {
    warnings.push(`${name}: 'labels' is empty - add at least one allowlisted label.`);
  }

  return { errors, warnings };
}
