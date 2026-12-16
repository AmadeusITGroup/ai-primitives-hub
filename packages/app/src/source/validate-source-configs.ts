/**
 * Source-config reading/validation utilities (file-IO dependent).
 * @module app/source/validate-source-configs
 *
 * Walks the source-config tree under `.config/sources` (every
 * `*.config.yaml`), loads the allowlist vocabulary
 * and the `hub-config.yml` source ids, and runs the pure
 * `validateSourceConfig` rule from `@ai-primitives-hub/core` over each file.
 *
 * The directory walk is layout-tolerant: it recurses, so both the current
 * org-nested layout (`.config/sources/<org>/<id>.config.yaml`) and the
 * legacy flat layout (`.config/sources/<id>.config.yaml`) are covered.
 *
 * Ported from the hub repo's `scripts/validate-source-configs.cjs` main(),
 * split here into IO (this file) and the pure rule (in `core`), mirroring
 * the collection validator's `app`/`core` split.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  SourceConfigAllowlists,
  SourceConfigValidationResult,
} from '@ai-primitives-hub/core';
import {
  validateSourceConfig,
} from '@ai-primitives-hub/core';
import * as yaml from 'js-yaml';

/** Default on-disk locations, relative to the repo root. */
const DEFAULT_SOURCES_DIR = path.join('.config', 'sources');
const DEFAULT_ALLOWLISTS = path.join('.config', 'allowlists.yaml');
const DEFAULT_HUB_CONFIG = 'hub-config.yml';

/** Per-file validation result, carrying the repo-relative file path. */
export interface SourceConfigFileResult extends SourceConfigValidationResult {
  file: string;
}

/** Aggregate result over every source config in the repo. */
export interface AllSourceConfigsResult {
  ok: boolean;
  totalFiles: number;
  fileResults: SourceConfigFileResult[];
  errors: string[];
  warnings: string[];
}

/** Options for {@link validateAllSourceConfigs}. */
export interface ValidateSourceConfigsOptions {
  /** Source-config root, relative to repoRoot (default `.config/sources`). */
  sourcesDir?: string;
  /** Allowlists file, relative to repoRoot (default `.config/allowlists.yaml`). */
  allowlistsPath?: string;
  /** Hub config file, relative to repoRoot (default `hub-config.yml`). */
  hubConfigPath?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Resolve a possibly-relative path against the repo root.
 * @param repoRoot Repository root.
 * @param p Absolute or repo-relative path.
 * @returns Absolute path.
 */
const resolve = (repoRoot: string, p: string): string =>
  path.isAbsolute(p) ? p : path.join(repoRoot, p);

/**
 * List every `*.config.yaml` under the source-config root, recursively.
 * @param repoRoot Repository root.
 * @param sourcesDir Source-config root, relative to repoRoot.
 * @returns Repo-relative file paths (forward-slashed), sorted.
 */
export function listSourceConfigFiles(
  repoRoot: string,
  sourcesDir: string = DEFAULT_SOURCES_DIR
): string[] {
  const root = resolve(repoRoot, sourcesDir);
  if (!fs.existsSync(root)) {
    return [];
  }
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith('.config.yaml')) {
        out.push(path.relative(repoRoot, full).replaceAll('\\', '/'));
      }
    }
  };
  walk(root);
  return out.toSorted();
}

/**
 * Load the allowlist vocabulary from `.config/allowlists.yaml`.
 * @param repoRoot Repository root.
 * @param allowlistsPath Allowlists file, relative to repoRoot.
 * @returns Parsed allowlists (empty object when the file is absent).
 */
export function loadAllowlists(
  repoRoot: string,
  allowlistsPath: string = DEFAULT_ALLOWLISTS
): SourceConfigAllowlists {
  const abs = resolve(repoRoot, allowlistsPath);
  if (!fs.existsSync(abs)) {
    return {};
  }
  const parsed = yaml.load(fs.readFileSync(abs, 'utf8'));
  return isRecord(parsed) ? (parsed as SourceConfigAllowlists) : {};
}

/**
 * Collect the source ids declared in `hub-config.yml`.
 * @param repoRoot Repository root.
 * @param hubConfigPath Hub config file, relative to repoRoot.
 * @returns The set of source ids (empty when the file is absent).
 */
export function loadHubSourceIds(
  repoRoot: string,
  hubConfigPath: string = DEFAULT_HUB_CONFIG
): Set<string> {
  const abs = resolve(repoRoot, hubConfigPath);
  if (!fs.existsSync(abs)) {
    return new Set();
  }
  const hub = yaml.load(fs.readFileSync(abs, 'utf8'));
  const sources = isRecord(hub) && Array.isArray(hub.sources) ? hub.sources : [];
  const ids = sources
    .filter((s): s is { id: string } => isRecord(s) && typeof s.id === 'string')
    .map((s) => s.id);
  return new Set(ids);
}

/**
 * Validate every source config under the source-config root.
 * @param repoRoot Repository root.
 * @param options Overrides for the on-disk locations.
 * @returns Aggregate validation result across all files.
 */
export function validateAllSourceConfigs(
  repoRoot: string,
  options: ValidateSourceConfigsOptions = {}
): AllSourceConfigsResult {
  const allow = loadAllowlists(repoRoot, options.allowlistsPath);
  const sourceIds = loadHubSourceIds(repoRoot, options.hubConfigPath);
  const files = listSourceConfigFiles(repoRoot, options.sourcesDir);

  const fileResults: SourceConfigFileResult[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const file of files) {
    const name = path.basename(file);
    let config: unknown;
    try {
      config = yaml.load(fs.readFileSync(resolve(repoRoot, file), 'utf8'));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const result: SourceConfigFileResult = {
        file,
        errors: [`${name}: YAML parse error: ${message}`],
        warnings: []
      };
      fileResults.push(result);
      errors.push(...result.errors);
      continue;
    }
    const res = validateSourceConfig(name, config, sourceIds, allow);
    fileResults.push({ file, ...res });
    errors.push(...res.errors);
    warnings.push(...res.warnings);
  }

  return { ok: errors.length === 0, totalFiles: files.length, fileResults, errors, warnings };
}

/**
 * Render an aggregate result as a Markdown report (for a PR comment).
 * @param result Result from {@link validateAllSourceConfigs}.
 * @returns Markdown content.
 */
export function generateSourceConfigMarkdown(result: AllSourceConfigsResult): string {
  let md = '## 🗂️ Source config validation\n\n';
  if (result.ok) {
    md += `✅ **All ${result.totalFiles} source config(s) valid.**\n`;
  } else {
    md += `❌ **Validation failed with ${result.errors.length} error(s).**\n\n`;
    md += '### Errors\n\n';
    for (const e of result.errors) {
      md += `- ${e}\n`;
    }
  }
  if (result.warnings.length > 0) {
    md += '\n### Warnings\n\n';
    for (const w of result.warnings) {
      md += `- ${w}\n`;
    }
  }
  return md;
}
