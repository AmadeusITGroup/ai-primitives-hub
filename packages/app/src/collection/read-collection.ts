/**
 * Collection file reading/writing utilities (file-IO dependent).
 * @module app/collection/read-collection
 *
 * File-IO dependent collection reading functions.
 * Pure validation functions are in `@ai-primitives-hub/core`'s
 * `domain/collection/validate.ts` and, for `kind: plugin` items,
 * `domain/plugin/agent-plugin-spec.ts`; this module only reads the files
 * and maps their results to errors and warnings.
 *
 * Ported from the reference branch's `app/src/collection/read-collection.ts`,
 * with one addition: `writeCollection`. The reference branch itself has
 * this function duplicated in a CLI-local `cli/src/collections.ts` (which
 * also re-implements `readCollection`/`listCollectionFiles`/
 * `resolveCollectionItemPaths` verbatim) rather than adding it here —
 * exactly the "two parallel domains" duplication this migration's `app`
 * layer exists to eliminate, so it's added here instead of carried
 * forward as a second copy.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  AllCollectionsResult,
  Collection,
  CollectionItem,
  FileValidationResult,
} from '@ai-primitives-hub/core';
import {
  normalizeEvalFileReference,
  normalizePrimitiveKind,
  normalizeRepoRelativePath,
  SCHEMA_DIR,
  validateAgentPluginItem,
  validateCollectionObject,
  validateEvalFileBytes,
  validateEvalFileSize,
} from '@ai-primitives-hub/core';
import * as yaml from 'js-yaml';
import {
  kindRouteMismatchWarning,
} from './kind-route-warning';
import {
  referencedFileNotFoundMessage,
  splitPluginItemIssues,
} from './plugin-item-issues';

/**
 * Load valid item kinds from the JSON schema (single source of truth).
 * Falls back to a default list if schema cannot be loaded.
 * @param schemaDir - Directory containing the schema file
 * @returns Array of valid item kinds
 */
export function loadItemKindsFromSchema(schemaDir?: string): string[] {
  try {
    const schemaPath = schemaDir
      ? path.join(schemaDir, 'collection.schema.json')
      : path.join(SCHEMA_DIR, 'collection.schema.json');
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- JSON.parse returns any
    const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- Dynamic schema access
    const kinds = schema?.properties?.items?.items?.properties?.kind?.enum;
    if (Array.isArray(kinds) && kinds.length > 0) {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-return -- Schema enum is string[]
      return kinds;
    }
  } catch {
    // Schema unavailable or malformed, use fallback
  }
  return ['prompt', 'instruction', 'agent', 'skill'];
}

/**
 * Read a plugin manifest for validation.
 * @param manifestAbs - Absolute path to the plugin item's `plugin.json`
 * @returns File content, or null when it is not a readable regular file
 */
function readPluginManifestText(manifestAbs: string): string | null {
  try {
    return fs.statSync(manifestAbs).isFile() ? fs.readFileSync(manifestAbs, 'utf8') : null;
  } catch {
    return null;
  }
}

/**
 * Check a declared evaluation case file on disk; returns an error message, or null when valid.
 * @param repoRoot - Repository root path
 * @param item - Collection item declaring the case file
 */
function evalFileError(repoRoot: string, item: CollectionItem): string | null {
  try {
    const reference = normalizeEvalFileReference(item.kind, item.evals);
    if (!reference) {
      return null;
    }
    const casesPath = path.join(repoRoot, reference.path);
    if (!fs.lstatSync(casesPath).isFile()) {
      return `expected a regular cases file (not a symlink) inside the repository: ${reference.path}`;
    }
    const resolved = fs.realpathSync(casesPath);
    const relative = path.relative(fs.realpathSync(repoRoot), resolved);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return `expected a regular cases file inside the repository: ${reference.path}`;
    }
    const stats = fs.statSync(resolved);
    if (!stats.isFile()) {
      return `expected a regular cases file inside the repository: ${reference.path}`;
    }
    validateEvalFileSize(stats.size);
    validateEvalFileBytes(fs.readFileSync(resolved), reference.framework);
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
      ? 'cases file not found'
      : message;
  }
}

/**
 * Validate a collection file from disk.
 * Checks YAML syntax, required fields, referenced file existence, and
 * Agent Plugins 1.0.0 manifests for `kind: plugin` items (fatal issues
 * become errors, non-fatal issues become warnings).
 * @param repoRoot - Repository root path
 * @param collectionFile - Collection file path (absolute or repo-relative)
 * @returns Validation result with parsed collection
 */
export function validateCollectionFile(
  repoRoot: string,
  collectionFile: string
): FileValidationResult {
  const rel = collectionFile.replace(/\\/g, '/');
  const abs = path.isAbsolute(collectionFile)
    ? collectionFile
    : path.join(repoRoot, collectionFile);

  const errors: string[] = [];
  const warnings: string[] = [];

  if (!fs.existsSync(abs)) {
    return { ok: false, errors: [`${rel}: Collection file not found`] };
  }

  let collection: Collection;
  try {
    collection = yaml.load(fs.readFileSync(abs, 'utf8')) as Collection;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, errors: [`${rel}: YAML parse error: ${message}`] };
  }

  const schema = validateCollectionObject(collection, rel);
  errors.push(...schema.errors);

  if (Array.isArray(collection?.items)) {
    collection.items.forEach((item, idx) => {
      if (!item?.path || typeof item.path !== 'string') {
        return;
      }
      let relPath: string;
      try {
        relPath = normalizeRepoRelativePath(item.path);
      } catch {
        return;
      }

      const itemAbs = path.join(repoRoot, relPath);
      if (!fs.existsSync(itemAbs)) {
        errors.push(referencedFileNotFoundMessage(rel, idx, relPath));
        return;
      }
      const routeWarning = kindRouteMismatchWarning(rel, idx, relPath, item.kind);
      if (routeWarning !== null) {
        warnings.push(routeWarning);
      }
      if (normalizePrimitiveKind(item.kind) === 'plugin') {
        const plugin = validateAgentPluginItem({ itemPath: relPath, manifestText: readPluginManifestText(itemAbs) });
        const findings = splitPluginItemIssues(rel, idx, relPath, plugin.issues);
        errors.push(...findings.errors);
        warnings.push(...findings.warnings);
      }
    });
  }

  let readmePath: string | null = null;
  try {
    readmePath = resolveCollectionReadmePath(collection);
  } catch {
    // Invalid paths are already reported by validateCollectionObject.
  }
  if (!collection?.readme?.path) {
    warnings.push(`${rel}: Collection has no readme. Consider adding a readme to help users understand this collection.`);
  } else if (readmePath && !fs.existsSync(path.join(repoRoot, readmePath))) {
    errors.push(`${rel}: readme referenced file not found: ${readmePath}`);
  }

  if (schema.ok && Array.isArray(collection?.items)) {
    collection.items.forEach((item, idx) => {
      const evalError = item?.evals === undefined ? null : evalFileError(repoRoot, item);
      if (evalError) {
        errors.push(`${rel}: items[${idx}].evals: ${evalError}`);
      }
    });
  }

  return { ok: errors.length === 0, errors, warnings, collection };
}

/**
 * Validate all collections in a repository, including duplicate detection.
 * @param repoRoot - Repository root path
 * @param collectionFiles - Array of collection file paths (repo-relative)
 * @returns Validation result
 */
export function validateAllCollections(
  repoRoot: string,
  collectionFiles: string[]
): AllCollectionsResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const fileResults: ({ file: string } & FileValidationResult)[] = [];
  const seenIds = new Map<string, string>(); // id -> file path
  const seenNames = new Map<string, string>(); // name -> file path

  for (const file of collectionFiles) {
    const result = validateCollectionFile(repoRoot, file);
    fileResults.push({ file, ...result });
    errors.push(...result.errors);
    warnings.push(...(result.warnings ?? []));

    // Check for duplicate IDs and names
    if (result.collection) {
      const { id, name } = result.collection;

      if (id && seenIds.has(id)) {
        errors.push(`${file}: Duplicate collection ID '${id}' (also in ${seenIds.get(id)})`);
      } else if (id) {
        seenIds.set(id, file);
      }

      if (name && seenNames.has(name)) {
        errors.push(`${file}: Duplicate collection name '${name}' (also in ${seenNames.get(name)})`);
      } else if (name) {
        seenNames.set(name, file);
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings, fileResults };
}

/**
 * Generate markdown content for PR comment from validation result.
 * @param result - Result from validateAllCollections
 * @param totalFiles - Total number of collection files
 * @returns Markdown content
 */
export function generateMarkdown(result: AllCollectionsResult, totalFiles: number): string {
  let md = '## 📋 Collection Validation Results\n\n';

  if (result.ok) {
    md += `✅ **All ${totalFiles} collection(s) validated successfully!**\n`;
  } else {
    md += `❌ **Validation failed with ${result.errors.length} error(s)**\n\n`;
    md += '### Errors\n\n';
    result.errors.forEach((err) => {
      md += `- ${err}\n`;
    });
  }

  const warnings = result.warnings;
  if (warnings.length > 0) {
    md += '\n### Warnings\n\n';
    warnings.forEach((warning) => {
      md += `- ${warning}\n`;
    });
  }

  return md;
}

/**
 * List all collection files in the repository.
 * @param repoRoot - Repository root path
 * @returns Array of collection file paths (repo-relative)
 */
export function listCollectionFiles(repoRoot: string): string[] {
  const collectionsDir = path.join(repoRoot, 'collections');
  return fs
    .readdirSync(collectionsDir)
    .filter((f) => f.endsWith('.collection.yml'))
    .map((f) => path.join('collections', f));
}

/**
 * Read and parse a collection YAML file.
 * @param repoRoot - Repository root path
 * @param collectionFile - Collection file path (absolute or repo-relative)
 * @returns Parsed collection object
 * @throws {Error} if file is invalid YAML or not an object
 */
export function readCollection(repoRoot: string, collectionFile: string): Collection {
  const abs = path.isAbsolute(collectionFile)
    ? collectionFile
    : path.join(repoRoot, collectionFile);
  const content = fs.readFileSync(abs, 'utf8');
  const collection = yaml.load(content) as Collection;

  if (!collection || typeof collection !== 'object') {
    throw new Error(`Invalid collection YAML: ${collectionFile}`);
  }

  // Ensure items array is initialized
  if (!collection.items) {
    collection.items = [];
  }

  return collection;
}

/**
 * Write a collection object to a YAML file.
 * @param repoRoot - Repository root path
 * @param collectionFile - Collection file path (absolute or repo-relative)
 * @param collection - Collection object to write
 */
export function writeCollection(repoRoot: string, collectionFile: string, collection: Collection): void {
  const abs = path.isAbsolute(collectionFile)
    ? collectionFile
    : path.join(repoRoot, collectionFile);
  const content = yaml.dump(collection, { indent: 2, lineWidth: -1 });
  fs.writeFileSync(abs, content, 'utf8');
}

/**
 * Recursively list all files in a directory.
 * @param dirPath - Absolute path to directory
 * @param basePath - Base path for relative paths
 * @returns Array of repo-relative file paths
 */
function listFilesRecursively(dirPath: string, basePath: string): string[] {
  const results: string[] = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursively(fullPath, basePath));
    } else {
      const relPath = path.relative(basePath, fullPath).replaceAll('\\', '/');
      results.push(relPath);
    }
  }
  return results;
}

/**
 * Resolve all item paths referenced in a collection.
 * Always retains declared paths, including missing files. For skills, also includes directory files.
 * @param repoRoot - Repository root path
 * @param collection - Parsed collection object
 * @returns Array of normalized repo-relative paths
 */
export function resolveCollectionItemPaths(repoRoot: string, collection: Collection): string[] {
  const items = Array.isArray(collection.items) ? collection.items : [];
  const allPaths: string[] = [];

  for (const item of items) {
    if (!item?.path) {
      continue;
    }

    const normalizedPath = normalizeRepoRelativePath(item.path);
    allPaths.push(normalizedPath);

    if (item.kind === 'skill') {
      // For skills, the path points to SKILL.md but we need the entire directory
      const skillDir = path.dirname(path.join(repoRoot, normalizedPath));
      if (fs.existsSync(skillDir) && fs.statSync(skillDir).isDirectory()) {
        const skillFiles = listFilesRecursively(skillDir, repoRoot);
        allPaths.push(...skillFiles.filter((file) => file !== normalizedPath));
      }
    }
  }

  return allPaths;
}

/**
 * Resolve the README path declared by a collection.
 * @param collection Parsed collection.
 * @param collection.readme
 * @param collection.readme.path
 * @returns Normalized repo-relative path or null when no README is declared.
 * @throws {Error} if the declared path escapes the repository root.
 */
export function resolveCollectionReadmePath(collection: { readme?: { path?: string } }): string | null {
  if (!collection.readme?.path) {
    return null;
  }
  return normalizeRepoRelativePath(collection.readme.path);
}
