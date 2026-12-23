/**
 * Extract primitives from a bundle's files + manifest.
 *
 * Heuristics (all deterministic):
 *  - Kind is decided by manifest item hint, then file suffix, then folder name.
 *  - Title/description come from frontmatter, falling back to first H1 and path.
 *  - Tags merge manifest-level tags, per-item tags, and frontmatter tags.
 *
 * Ported unchanged from the reference branch's
 * `infra/src/harvest/extractor.ts`; `BundleManifest`/`BundleRef`/
 * `HarvestedFile`/`Primitive`/`PrimitiveKind` now live directly in
 * `@ai-primitives-hub/core` rather than a `search/types` re-export layer.
 * @module harvest/extractor
 */

import * as crypto from 'node:crypto';
import type {
  BundleManifest,
  BundleRef,
  HarvestedFile,
  Primitive,
  PrimitiveKind,
} from '@ai-primitives-hub/core';
import * as yaml from 'js-yaml';

/**
 * Frontmatter parsed from a markdown file.
 */
interface Frontmatter {
  [key: string]: unknown;
}

/**
 * Result of extracting frontmatter from a file.
 */
export interface ExtractedFromFile {
  frontmatter: Frontmatter | null;
  body: string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n*/;

/**
 * Parse the leading YAML frontmatter block from a markdown string.
 * @param content - Raw file contents.
 * @returns Extracted frontmatter and body.
 */
export function parseFrontmatter(content: string): ExtractedFromFile {
  const match = FRONTMATTER_RE.exec(content);
  if (!match) {
    return { frontmatter: null, body: content };
  }
  let fm: Frontmatter | null = null;
  try {
    const loaded = yaml.load(match[1]);
    if (loaded && typeof loaded === 'object') {
      fm = loaded as Frontmatter;
    }
  } catch {
    fm = null;
  }
  return { frontmatter: fm, body: content.slice(match[0].length) };
}

/**
 * Infer the primitive kind from a file path suffix.
 * @param relPath - Path relative to the bundle root.
 * @returns Detected primitive kind or null.
 */
export function detectKindFromPath(relPath: string): PrimitiveKind | null {
  const p = relPath.toLowerCase();
  if (p.endsWith('/skill.md') || p.endsWith('skill.md')) {
    return 'skill';
  }
  if (p.endsWith('.prompt.md')) {
    return 'prompt';
  }
  if (p.endsWith('.instructions.md') || p.endsWith('.instruction.md')) {
    return 'instruction';
  }
  if (p.endsWith('.chatmode.md') || p.endsWith('.chat-mode.md')) {
    return 'chat-mode';
  }
  if (p.endsWith('.agent.md')) {
    return 'agent';
  }
  return null;
}

/**
 * Normalize a raw kind string to a PrimitiveKind.
 * @param raw Raw kind string.
 * @returns Normalized primitive kind or null.
 */
function normaliseKind(raw: string | undefined | null): PrimitiveKind | null {
  if (!raw) {
    return null;
  }
  const s = String(raw).toLowerCase().trim();
  switch (s) {
    case 'prompt':
    case 'prompts': {
      return 'prompt';
    }
    case 'instruction':
    case 'instructions': {
      return 'instruction';
    }
    case 'chat-mode':
    case 'chatmode':
    case 'chat_mode': {
      return 'chat-mode';
    }
    case 'agent':
    case 'agents': {
      return 'agent';
    }
    case 'skill':
    case 'skills': {
      return 'skill';
    }
    case 'mcp':
    case 'mcp-server': {
      return 'mcp-server';
    }
    default: {
      return null;
    }
  }
}

/**
 * Extract the first H1 heading from markdown body.
 * @param body Markdown body text.
 * @returns First heading text or null.
 */
function firstHeading(body: string): string | null {
  const m = /^\s*#\s+(.+?)\s*$/m.exec(body);
  return m ? m[1].trim() : null;
}

/**
 * Generate a human-readable title from a file path.
 * @param relPath Relative path to the file.
 * @returns Human-readable title.
 */
function humaniseFromPath(relPath: string): string {
  const leaf = relPath.split('/').pop() ?? relPath;
  return leaf
    .replaceAll(/\.(prompt|instructions?|chatmode|chat-mode|agent)\.md$/gi, '')
    .replaceAll(/\.md$/gi, '')
    .replaceAll(/[-_]+/g, ' ')
    .trim() || relPath;
}

/**
 * Extract unique string values from an array.
 * @param values Array of values.
 * @returns Array of unique trimmed strings.
 */
function uniqueStrings(values: unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    if (typeof v !== 'string') {
      continue;
    }
    const t = v.trim();
    if (!t || seen.has(t)) {
      continue;
    }
    seen.add(t);
    out.push(t);
  }
  return out;
}

/**
 * Convert a value to a string array.
 * @param v Value to convert.
 * @returns Array of unique strings.
 */
function asStringArray(v: unknown): string[] {
  if (Array.isArray(v)) {
    return uniqueStrings(v);
  }
  if (typeof v === 'string' && v.trim()) {
    // Support comma-separated tag strings.
    return uniqueStrings(v.split(/[,;]/));
  }
  return [];
}

/**
 * Compute a stable primitive id from its owning bundle + path.
 * @param sourceId - Source id within the active hub.
 * @param bundleId - Bundle id.
 * @param relPath - Path relative to the bundle root.
 * @returns Stable primitive ID.
 */
export function computePrimitiveId(
  sourceId: string,
  bundleId: string,
  relPath: string
): string {
  return crypto
    .createHash('sha256')
    .update(`${sourceId}|${bundleId}|${relPath}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * SHA-256 hash of a content string, used for staleness detection.
 * @param body - Full file body.
 * @returns Hex digest of the content.
 */
export function hashContent(body: string): string {
  return crypto.createHash('sha256').update(body).digest('hex');
}

/**
 * Strip common markdown constructs and normalise whitespace.
 * @param body - Raw markdown body.
 * @returns Plain-text body suitable for previews/summaries.
 */
function cleanBodyText(body: string): string {
  return body
    .replaceAll(/```[\s\S]*?```/g, ' ')
    .replaceAll(/`[^`]+`/g, ' ')
    .replaceAll(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replaceAll(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replaceAll(/[*_~#>]+/g, ' ')
    .replaceAll(/\s/g, ' ')
    .trim();
}

/**
 * The whole body as plain text for keyword ranking version 2. Unlike the
 * preview it keeps the text of inline code, which is often the identifier a
 * user searches for, such as `flamegraph`. Fenced code blocks are still left
 * out: their tokens would mostly add noise to the body terms.
 * @param body - Full file body.
 * @returns The body text.
 */
function bodyTextOf(body: string): string {
  return cleanBodyText(body.replaceAll(/```[\s\S]*?```/g, ' ').replaceAll(/`([^`]+)`/g, '$1'));
}

function firstWords(text: string, maxWords: number): string {
  const words = text.split(/\s+/).filter((w) => w.length > 0);
  return words.slice(0, maxWords).join(' ');
}

/**
 * Build a short, whitespace-normalised preview suitable for BM25 indexing.
 * @param body - Full file body.
 * @param max - Maximum character length of the preview.
 * @returns Body preview text.
 */
export function buildBodyPreview(body: string, max = 400): string {
  const cleaned = cleanBodyText(body);
  return cleaned.length > max ? cleaned.slice(0, max - 1) + '…' : cleaned;
}

/**
 * Build an extractive body summary targeting a word budget.
 * @param body - Full file body.
 * @param maxWords - Maximum word count of the summary.
 * @returns Body summary text.
 */
export function buildBodySummary(body: string, maxWords = 80): string {
  const cleaned = cleanBodyText(body);
  return firstWords(cleaned, maxWords);
}

/**
 * Manifest item hint for primitive extraction.
 */
interface ManifestItemHint {
  kind?: PrimitiveKind;
  title?: string;
  description?: string;
  tags?: string[];
}

/**
 * Build item hints from manifest items.
 * @param manifest Bundle manifest.
 * @returns Map of paths to item hints.
 */
function buildItemHints(manifest: BundleManifest): Map<string, ManifestItemHint> {
  const hints = new Map<string, ManifestItemHint>();
  const items = manifest.items ?? [];
  for (const item of items) {
    if (!item || typeof item.path !== 'string') {
      continue;
    }
    hints.set(item.path, {
      kind: normaliseKind(item.kind) ?? undefined,
      title: typeof item.title === 'string' ? item.title : undefined,
      description: typeof item.description === 'string' ? item.description : undefined,
      tags: Array.isArray(item.tags) ? uniqueStrings(item.tags) : undefined
    });
  }
  return hints;
}

/**
 * Context for primitive extraction.
 */
export interface ExtractContext {
  ref: BundleRef;
  manifest: BundleManifest;
}

/**
 * Extract a primitive record from a single harvested file.
 * @param ctx - Bundle context (ref + manifest).
 * @param file - File read from the bundle.
 * @returns Extracted primitive or null.
 */
export function extractFromFile(
  ctx: ExtractContext,
  file: HarvestedFile
): Primitive | null {
  const hints = buildItemHints(ctx.manifest);
  const hint = hints.get(file.path) ?? {};
  const kind = determineKind(hint, file.path);
  if (!kind) {
    return null;
  }

  const parsed = parseFrontmatter(file.content);
  const fm = parsed.frontmatter ?? {};

  const title = extractTitle(fm, hint, parsed.body, file.path);
  const description = extractDescription(fm, hint);
  const tags = extractTags(ctx.manifest, hint, fm);
  const ownTags = new Set(extractTags({ ...ctx.manifest, tags: [] }, hint, fm));
  const bundleTags = tags.filter((t) => !ownTags.has(t));
  const authors = extractAuthors(fm, ctx.manifest);
  const applyTo = typeof fm.applyTo === 'string' ? fm.applyTo : undefined;
  const tools = asStringArray(fm.tools);
  const model = typeof fm.model === 'string' ? fm.model : undefined;

  return {
    id: computePrimitiveId(ctx.ref.sourceId, ctx.ref.bundleId, file.path),
    bundle: ctx.ref,
    kind,
    path: file.path,
    title: title.trim(),
    description: description.trim(),
    tags,
    bundleTags: bundleTags.length > 0 ? bundleTags : undefined,
    authors: authors.length > 0 ? authors : undefined,
    applyTo,
    tools: tools.length > 0 ? tools : undefined,
    model,
    bodyPreview: buildBodyPreview(parsed.body),
    bodySummary: buildBodySummary(parsed.body),
    bodyText: bodyTextOf(parsed.body),
    contentHash: hashContent(file.content)
  };
}

/**
 * Determine the primitive kind from hint and file path.
 * @param hint Manifest item hint.
 * @param filePath File path.
 * @returns Primitive kind or null.
 */
function determineKind(hint: ManifestItemHint, filePath: string): PrimitiveKind | null {
  return hint.kind
    ?? detectKindFromPath(filePath)
    ?? (filePath.toLowerCase().includes('/skills/') && filePath.toLowerCase().endsWith('.md')
      ? 'skill'
      : null);
}

/**
 * Extract title from frontmatter, hint, body, or file path.
 * @param fm Frontmatter.
 * @param hint Manifest item hint.
 * @param body File body.
 * @param filePath File path.
 * @returns Extracted title.
 */
function extractTitle(fm: Frontmatter, hint: ManifestItemHint, body: string, filePath: string): string {
  return (typeof fm.title === 'string' && fm.title.trim())
    || (typeof fm.name === 'string' && fm.name.trim())
    || hint.title
    || firstHeading(body)
    || humaniseFromPath(filePath);
}

/**
 * Extract description from frontmatter or hint.
 * @param fm Frontmatter.
 * @param hint Manifest item hint.
 * @returns Extracted description.
 */
function extractDescription(fm: Frontmatter, hint: ManifestItemHint): string {
  return (typeof fm.description === 'string' && fm.description.trim())
    || hint.description
    || '';
}

/**
 * Extract tags from manifest, hint, and frontmatter.
 * @param manifest Bundle manifest.
 * @param hint Manifest item hint.
 * @param fm Frontmatter.
 * @returns Extracted tags.
 */
function extractTags(manifest: BundleManifest, hint: ManifestItemHint, fm: Frontmatter): string[] {
  return uniqueStrings([
    ...(manifest.tags ?? []),
    ...(hint.tags ?? []),
    ...asStringArray(fm.tags)
  ]);
}

/**
 * Extract authors from frontmatter and manifest.
 * @param fm Frontmatter.
 * @param manifest Bundle manifest.
 * @returns Array of author names.
 */
function extractAuthors(fm: Frontmatter, manifest: BundleManifest): string[] {
  const authorsRaw: unknown[] = [];
  if (typeof fm.author === 'string') {
    authorsRaw.push(fm.author);
  } else if (Array.isArray(fm.authors)) {
    authorsRaw.push(...(fm.authors as unknown[]));
  }
  if (typeof manifest.author === 'string') {
    authorsRaw.push(manifest.author);
  }
  return uniqueStrings(authorsRaw);
}

/**
 * The bundle tags of an MCP server primitive: the manifest's tags except `mcp`.
 * @param tags - Manifest tags.
 * @returns The tags, or `undefined` when there are none.
 */
const bundleTagsOf = (tags: readonly string[] | undefined): string[] | undefined => {
  const own = uniqueStrings((tags ?? []).filter((tag) => tag !== 'mcp'));
  return own.length > 0 ? own : undefined;
};

/**
 * Synthesise MCP-server primitives from the manifest's `mcp.items`.
 * @param ctx - Bundle context (ref + manifest).
 * @returns Array of MCP server primitives.
 */
export function extractMcpPrimitives(ctx: ExtractContext): Primitive[] {
  const servers = ctx.manifest.mcp?.items;
  if (!servers) {
    return [];
  }
  const out: Primitive[] = [];
  for (const [key, cfg] of Object.entries(servers)) {
    if (!cfg || typeof cfg !== 'object') {
      continue;
    }
    const synthPath = `mcp/${key}`;
    const parts = [
      cfg.command,
      ...(cfg.args ?? []),
      cfg.url
    ].filter((x): x is string => typeof x === 'string' && x.length > 0);
    const preview = `MCP server "${key}"${parts.length > 0 ? ': ' + parts.join(' ') : ''}`;
    const description = typeof cfg.description === 'string' ? cfg.description : preview;
    out.push({
      id: computePrimitiveId(ctx.ref.sourceId, ctx.ref.bundleId, synthPath),
      bundle: ctx.ref,
      kind: 'mcp-server',
      path: synthPath,
      title: key,
      description,
      tags: uniqueStrings([...(ctx.manifest.tags ?? []), 'mcp']),
      // As for files: the manifest's tags are the bundle's, `mcp` is the server's own.
      ...(bundleTagsOf(ctx.manifest.tags) === undefined ? {} : { bundleTags: bundleTagsOf(ctx.manifest.tags) }),
      bodyPreview: preview,
      bodySummary: preview,
      contentHash: hashContent(JSON.stringify(cfg))
    });
  }
  return out;
}
