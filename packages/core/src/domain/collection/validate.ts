/**
 * Collection validation utilities (pure functions).
 * @module domain/collection/validate
 *
 * Pure validation logic for collection files.
 * File-IO dependent functions are in `app/collection/read-collection.ts`.
 *
 * Ported unchanged from the reference branch's
 * `core/src/domain/collection/validate.ts`, save for dropping its trailing
 * `export { type ValidationResult, type ObjectValidationResult } from
 * './types'` — this barrel already re-exports every `./collection/types`
 * name via `domain/index.ts`'s own `export * from './collection/types'`,
 * so repeating it here would create an ambiguous star-export binding.
 */
import * as path from 'node:path';
import {
  EVAL_CASES_MAX_BYTES,
  SKILL_EVAL_FRAMEWORK,
} from '../evals/constants';
import {
  categoryOf,
} from '../install/category';
import {
  normalizePrimitiveKind,
  PRIMITIVE_KINDS,
} from '../primitive/types';
import {
  RegistryError,
} from '../registry-error';
import type {
  CollectionFieldValidationResult,
  EvalFileReference,
  ObjectValidationResult,
  ValidationRules,
} from './types';

/**
 * The single collection-id pattern. `collection.schema.json` carries the same
 * pattern for editors; a test keeps the two in step.
 */
export const COLLECTION_ID_PATTERN = /^[a-z0-9-]+$/;

/**
 * Default validation rules for collections.
 * Item kinds are sourced from the canonical PRIMITIVE_KINDS list.
 */
export const DEFAULT_VALIDATION_RULES: ValidationRules = {
  collectionId: {
    maxLength: 100,
    pattern: COLLECTION_ID_PATTERN,
    description: 'lowercase letters, numbers, and hyphens only'
  },
  version: {
    pattern: /^\d+\.\d+\.\d+$/,
    default: '1.0.0',
    description: 'semantic versioning format (X.Y.Z)'
  },
  itemKinds: [...PRIMITIVE_KINDS],
  deprecatedKinds: {
    chatmode: 'agent'
  }
};

/**
 * Validate a collection ID.
 * @param id - Collection ID to validate
 * @param rules - Validation rules (uses DEFAULT_VALIDATION_RULES if not provided)
 * @returns Validation result
 */
export function validateCollectionId(id: string, rules: ValidationRules = DEFAULT_VALIDATION_RULES): CollectionFieldValidationResult {
  if (!id || typeof id !== 'string') {
    return { valid: false, error: 'Collection ID is required and must be a string' };
  }

  if (id.length > rules.collectionId.maxLength) {
    return {
      valid: false,
      error: `Collection ID must be at most ${rules.collectionId.maxLength} characters (got ${id.length})`
    };
  }

  if (!rules.collectionId.pattern.test(id)) {
    return {
      valid: false,
      error: `Collection ID must contain only ${rules.collectionId.description}`
    };
  }

  return { valid: true };
}

/**
 * Validate a version string.
 * @param version - Version string to validate
 * @param rules - Validation rules (uses DEFAULT_VALIDATION_RULES if not provided)
 * @returns Validation result with normalized version
 */
export function validateVersion(version?: string | null, rules: ValidationRules = DEFAULT_VALIDATION_RULES): CollectionFieldValidationResult {
  // If no version provided, use default
  if (version === undefined || version === null) {
    return { valid: true, normalized: rules.version.default };
  }

  if (typeof version !== 'string') {
    return { valid: false, error: 'Version must be a string' };
  }

  if (!rules.version.pattern.test(version)) {
    return {
      valid: false,
      error: `Version must follow ${rules.version.description} (got "${version}")`
    };
  }

  return { valid: true, normalized: version };
}

/**
 * Validate an item kind.
 * @param kind - Item kind to validate
 * @param rules - Validation rules (uses DEFAULT_VALIDATION_RULES if not provided)
 * @returns Validation result
 */
export function validateItemKind(kind: string, rules: ValidationRules = DEFAULT_VALIDATION_RULES): CollectionFieldValidationResult {
  if (!kind || typeof kind !== 'string') {
    return { valid: false, error: 'Item kind is required and must be a string' };
  }

  const normalizedKind = kind.toLowerCase();

  // Check for deprecated kinds (chatmode)
  if (rules.deprecatedKinds[normalizedKind]) {
    const replacement = rules.deprecatedKinds[normalizedKind];
    return {
      valid: false,
      error: `Item kind '${kind}' is deprecated. Use '${replacement}' instead`,
      deprecated: true,
      replacement
    };
  }

  // Check for valid kinds
  if (!rules.itemKinds.includes(normalizedKind)) {
    return {
      valid: false,
      error: `Invalid item kind '${kind}'. Must be one of: ${rules.itemKinds.join(', ')}`
    };
  }

  return { valid: true };
}

/**
 * Normalize a path to be repo-root relative.
 * Uses POSIX normalization since collection paths are repo-root relative
 * and should work consistently across platforms.
 * @param p - Path to normalize
 * @returns Normalized repo-relative path
 * @throws {Error} if path is empty, traverses outside repo, or is absolute
 */
export function normalizeRepoRelativePath(p: string): string {
  if (!p || typeof p !== 'string') {
    throw new Error('path must be a non-empty string');
  }

  const s = String(p).trim().replaceAll('\\', '/').replace(/^\//, '');
  if (!s) {
    throw new Error('path must be a non-empty string');
  }

  // Use posix normalization since collection paths are repo-root relative.
  const normalized = path.posix.normalize(s);
  if (normalized.startsWith('../') || normalized === '..') {
    throw new Error('path must not traverse outside repo');
  }
  if (normalized.startsWith('/')) {
    throw new Error('path must be repo-root relative');
  }
  return normalized;
}

/**
 * Check if a path is a safe repo-relative path.
 * @param p - Path to check
 * @returns True if path is valid and safe
 */
export function isSafeRepoRelativePath(p: string): boolean {
  try {
    normalizeRepoRelativePath(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate and normalize the optional skill evaluation declaration.
 * @param kind
 * @param value
 */
export function normalizeEvalFileReference(kind: unknown, value: unknown): EvalFileReference | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (kind !== 'skill') {
    throw new Error('evals are supported for skills only');
  }
  const reference = typeof value === 'string' ? { path: value, framework: SKILL_EVAL_FRAMEWORK } : value;
  if (!reference || typeof reference !== 'object' || !('path' in reference)
    || !('framework' in reference) || typeof reference.framework !== 'string' || !reference.framework.trim()) {
    throw new Error('expected a path or an object with path and framework');
  }
  if (Object.keys(reference).some((key) => key !== 'path' && key !== 'framework')) {
    throw new Error('evals object contains unsupported fields');
  }
  const raw = typeof reference.path === 'string' ? reference.path.trim().replaceAll('\\', '/') : '';
  if (!raw || raw.includes('\0') || /^(\/|[a-z]:)/i.test(raw) || !isSafeRepoRelativePath(raw)
    || path.posix.normalize(raw) === '.') {
    throw new Error('expected a safe repo-relative path');
  }
  return { path: normalizeRepoRelativePath(raw), framework: reference.framework };
}

const contains = (directory: string, file: string): boolean => directory === '.' || file === directory || file.startsWith(`${directory}/`);

/**
 * Derive the release item id from its repository path and canonical kind.
 * @param itemPath
 * @param kind
 */
export const generateItemId = (itemPath: string, kind: string): string => {
  const extension = path.extname(itemPath);
  if (kind === 'skill' || kind === 'plugin') {
    const parts = itemPath.split('/');
    return parts.length >= 2 ? (parts.at(-2) ?? path.basename(itemPath, extension)) : path.basename(itemPath, extension);
  }
  return path.basename(itemPath, extension);
};

/**
 * Return the conflict caused by excluding evaluation cases or fixtures, if any.
 * @param item
 * @param item.path
 * @param reference
 * @param items
 */
export function evalCasesOverlap(item: { path: string }, reference: EvalFileReference, items: unknown[]): string | undefined {
  const itemPath = normalizeRepoRelativePath(item.path);
  const itemDirectory = path.posix.dirname(itemPath);
  const fixtureDirectory = reference.framework === SKILL_EVAL_FRAMEWORK && path.posix.dirname(reference.path) !== itemDirectory
    ? path.posix.join(path.posix.dirname(reference.path), 'files')
    : undefined;
  for (const candidate of items) {
    if (!candidate || typeof candidate !== 'object') {
      continue;
    }
    const other = candidate as { path?: unknown; kind?: unknown };
    if (typeof other.path !== 'string' || !isSafeRepoRelativePath(other.path)) {
      continue;
    }
    const otherPath = normalizeRepoRelativePath(other.path);
    if (candidate === item) {
      if (reference.path === itemPath || (fixtureDirectory !== undefined && contains(fixtureDirectory, itemPath))) {
        return `Evaluation cases "${reference.path}" or their fixtures for "${item.path}" conflict with the item's own entry file; move the cases elsewhere.`;
      }
      continue;
    }
    const kind = normalizePrimitiveKind(other.kind);
    const directory = kind && categoryOf(kind) === 'directory' ? path.posix.dirname(otherPath) : undefined;
    if (reference.path === otherPath || (directory !== undefined && contains(directory, reference.path))
      || (fixtureDirectory !== undefined && (contains(fixtureDirectory, otherPath)
        || (directory !== undefined && contains(directory, fixtureDirectory))))) {
      return `Evaluation cases "${reference.path}" for "${item.path}" conflict with another item "${other.path}"; move the cases and fixtures elsewhere.`;
    }
  }
  return undefined;
}

/**
 * Check the size of a cases file.
 * @param size - File size in bytes.
 */
export function validateEvalFileSize(size: number): void {
  if (size > EVAL_CASES_MAX_BYTES) {
    throw new RegistryError({ code: 'BUNDLE.INVALID_EVAL_CASES', message: 'cases file exceeds 1 MB' });
  }
}

/**
 * Check the exact cases bytes before packaging.
 * @param bytes
 * @param framework
 * @param enforceSize
 */
export function validateEvalFileBytes(bytes: Uint8Array, framework: string, enforceSize = true): unknown {
  if (enforceSize) {
    validateEvalFileSize(bytes.byteLength);
  }
  if (framework === SKILL_EVAL_FRAMEWORK) {
    let data: unknown;
    try {
      data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch (error) {
      throw new RegistryError({ code: 'BUNDLE.INVALID_EVAL_CASES', message: `Cases file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, cause: error });
    }
    if (!data || typeof data !== 'object' || !('evals' in data) || !Array.isArray(data.evals)) {
      throw new RegistryError({ code: 'BUNDLE.INVALID_EVAL_CASES', message: 'cases file must contain an evals array' });
    }
    return data;
  }
  return undefined;
}

/**
 * Validate a collection object structure.
 * @param collection - Parsed collection object
 * @param sourceLabel - Label for error messages
 * @param rules - Validation rules (uses DEFAULT_VALIDATION_RULES if not provided)
 * @returns Validation result
 */
export function validateCollectionObject(
  collection: unknown,
  sourceLabel: string,
  rules: ValidationRules = DEFAULT_VALIDATION_RULES
): ObjectValidationResult {
  const errors: string[] = [];

  if (!collection || typeof collection !== 'object') {
    return { ok: false, errors: [`${sourceLabel}: YAML did not parse to an object`] };
  }

  const col = collection as Record<string, unknown>;

  // Validate collection ID
  if (!col.id || typeof col.id !== 'string') {
    errors.push(`${sourceLabel}: Missing required field: id`);
  } else {
    const idResult = validateCollectionId(col.id, rules);
    if (!idResult.valid) {
      errors.push(`${sourceLabel}: ${idResult.error}`);
    }
  }

  if (!col.name || typeof col.name !== 'string') {
    errors.push(`${sourceLabel}: Missing required field: name`);
  }

  // Validate version if present
  if (col.version !== undefined) {
    const versionResult = validateVersion(col.version as string, rules);
    if (!versionResult.valid) {
      errors.push(`${sourceLabel}: ${versionResult.error}`);
    }
  }

  if (col.readme !== undefined) {
    if (!col.readme || typeof col.readme !== 'object') {
      errors.push(`${sourceLabel}: readme must be an object with a "path" property`);
    } else {
      const readme = col.readme as Record<string, unknown>;
      if (!readme.path || typeof readme.path !== 'string' || readme.path.trim() === '') {
        errors.push(`${sourceLabel}: readme.path must be a non-empty string`);
      } else if (!isSafeRepoRelativePath(readme.path)) {
        errors.push(`${sourceLabel}: readme.path has an invalid path (must be repo-root relative): ${readme.path}`);
      }
    }
  }

  if (!Array.isArray(col.items)) {
    errors.push(`${sourceLabel}: Missing required field: items (array)`);
  }

  if (Array.isArray(col.items)) {
    const seenIds = new Map<string, boolean>();
    col.items.forEach((item: unknown, idx: number) => {
      const prefix = `${sourceLabel}: items[${idx}]`;
      if (!item || typeof item !== 'object') {
        errors.push(`${prefix}: must be an object`);
        return;
      }
      const it = item as Record<string, unknown>;
      if (typeof it.path === 'string' && isSafeRepoRelativePath(it.path) && typeof it.kind === 'string') {
        const rawKind = it.kind.trim().toLowerCase();
        const kind = normalizePrimitiveKind(rawKind) ?? rawKind;
        const id = generateItemId(normalizeRepoRelativePath(it.path), kind);
        const hasEvals = it.evals !== undefined;
        if (seenIds.has(id) && (hasEvals || seenIds.get(id))) {
          errors.push(`${prefix}: duplicate item id: ${id}`);
        }
        seenIds.set(id, hasEvals || seenIds.get(id) === true);
      }
      if (!it.path || typeof it.path !== 'string') {
        errors.push(`${prefix}: Missing required field: path`);
      } else {
        try {
          normalizeRepoRelativePath(it.path);
        } catch {
          errors.push(`${prefix}: Invalid path (must be repo-root relative): ${it.path}`);
        }
      }
      if (!it.kind || typeof it.kind !== 'string') {
        errors.push(`${prefix}: Missing required field: kind`);
      } else {
        // Validate item kind (including chatmode rejection)
        const kindResult = validateItemKind(it.kind, rules);
        if (!kindResult.valid) {
          errors.push(`${prefix}: ${kindResult.error}`);
        }
      }
      try {
        const reference = normalizeEvalFileReference(it.kind, it.evals);
        if (reference && typeof it.path === 'string' && isSafeRepoRelativePath(it.path)) {
          const conflict = evalCasesOverlap(it as { path: string }, reference, col.items as unknown[]);
          if (conflict) {
            errors.push(`${prefix}.evals: ${conflict}`);
          }
        }
      } catch (error) {
        errors.push(`${prefix}.evals: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  return { ok: errors.length === 0, errors };
}
