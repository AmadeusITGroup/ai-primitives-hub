/**
 * Harvester — walks a BundleProvider and yields Primitives.
 *
 * Caller supplies the provider; the harvester stays adapter-agnostic so
 * identical code runs from the extension, the CLI, or a skill.
 *
 * Ported unchanged from the reference branch's
 * `infra/src/harvest/harvester.ts`; `BundleManifest`/`BundleProvider`/
 * `BundleRef`/`Primitive` now come directly from `@ai-primitives-hub/core`.
 * @module harvest/harvester
 */

import type {
  BundleManifest,
  BundleProvider,
  BundleRef,
  Primitive,
} from '@ai-primitives-hub/core';
import {
  extractFromFile,
  extractMcpPrimitives,
} from './extractor';

/**
 * Default cap on manifest items harvested per bundle. It bounds a runaway
 * provider; a whole repository harvested as one bundle (such as
 * github/awesome-copilot, about 900 primitives) must fit under it.
 */
export const DEFAULT_MAX_FILES_PER_BUNDLE = 5000;

/**
 * Files of one bundle read at the same time. Each read can be a network
 * request, so a large bundle must not start them all at once.
 */
export const HARVEST_READ_CONCURRENCY = 32;

/**
 * Options for harvesting primitives.
 */
export interface HarvestOptions {
  /** Hard cap to bound runaway providers (default {@link DEFAULT_MAX_FILES_PER_BUNDLE}). */
  maxFilesPerBundle?: number;
  /**
   * If the provider cannot enumerate files, we derive the candidate file
   * list from `manifest.items[].path`. Enabled by default.
   */
  useManifestItemPaths?: boolean;
  /** Optional per-bundle progress hook. */
  onBundle?: (ref: BundleRef, produced: number) => void;
  /** Optional error sink so a bad bundle does not abort the whole harvest. */
  onError?: (ref: BundleRef | null, err: unknown) => void;
  /**
   * Called when a bundle lists more items than `maxFilesPerBundle`, so the
   * caller can report the items left out instead of dropping them silently.
   */
  onLimit?: (ref: BundleRef, kept: number, listed: number) => void;
}

/**
 * Message for a bundle cut to the file cap, shared by every harvest caller.
 * @param ref Bundle that was cut.
 * @param kept Items harvested.
 * @param listed Items the manifest lists.
 * @returns A warning naming the bundle and both counts.
 */
export function formatHarvestLimitWarning(ref: BundleRef, kept: number, listed: number): string {
  return `warning: bundle ${ref.bundleId} lists ${listed} items; harvested the first ${kept} (maxFilesPerBundle), the other ${listed - kept} are not indexed`;
}

/**
 * Harvest primitives from every bundle produced by a provider.
 * @param provider - Bundle source.
 * @param opts - Optional per-run caps and hooks.
 * @returns Array of harvested primitives.
 */
export async function harvest(
  provider: BundleProvider,
  opts: HarvestOptions = {}
): Promise<Primitive[]> {
  const out: Primitive[] = [];
  for await (const ref of provider.listBundles()) {
    try {
      const produced = await harvestBundle(provider, ref, opts);
      out.push(...produced);
      opts.onBundle?.(ref, produced.length);
    } catch (err) {
      opts.onError?.(ref, err);
    }
  }
  return out;
}

/**
 * Harvest primitives from a single bundle reference.
 * @param provider - Bundle source.
 * @param ref - Bundle to harvest.
 * @param opts - Optional per-run caps and hooks.
 * @returns Array of harvested primitives.
 */
export async function harvestBundle(
  provider: BundleProvider,
  ref: BundleRef,
  opts: HarvestOptions = {}
): Promise<Primitive[]> {
  const useItems = opts.useManifestItemPaths !== false;
  const maxFiles = opts.maxFilesPerBundle ?? DEFAULT_MAX_FILES_PER_BUNDLE;

  const manifest = await provider.readManifest(ref);
  const produced: Primitive[] = [];
  const seenPaths = new Set<string>();

  if (useItems && Array.isArray(manifest.items)) {
    const itemPrims = await harvestManifestItems(provider, ref, manifest, maxFiles, seenPaths, opts);
    produced.push(...itemPrims);
  }

  const mcpPrims = extractMcpPrimitives({ ref, manifest });
  for (const p of mcpPrims) {
    if (!seenPaths.has(p.path)) {
      produced.push(p);
      seenPaths.add(p.path);
    }
  }

  return produced;
}

/**
 * Harvest primitives from manifest items.
 * @param provider Bundle provider.
 * @param ref Bundle reference.
 * @param manifest Bundle manifest.
 * @param maxFiles Maximum files to process.
 * @param seenPaths Set of already seen paths.
 * @param opts Harvest options.
 * @returns Array of harvested primitives.
 */
async function harvestManifestItems(
  provider: BundleProvider,
  ref: BundleRef,
  manifest: BundleManifest,
  maxFiles: number,
  seenPaths: Set<string>,
  opts: HarvestOptions
): Promise<Primitive[]> {
  const produced: Primitive[] = [];
  const listedPaths = (manifest.items ?? [])
    .map((i: unknown) => (i && typeof i === 'object' && 'path' in i && typeof i.path === 'string' ? i.path : ''))
    .filter(Boolean);
  const paths = listedPaths.slice(0, maxFiles);
  if (listedPaths.length > paths.length) {
    opts.onLimit?.(ref, paths.length, listedPaths.length);
  }
  const dedupedPaths = paths.filter((p: string) => {
    if (seenPaths.has(p)) {
      return false;
    }
    seenPaths.add(p);
    return true;
  });

  const settled: PromiseSettledResult<string>[] = [];
  for (let start = 0; start < dedupedPaths.length; start += HARVEST_READ_CONCURRENCY) {
    const batch = dedupedPaths.slice(start, start + HARVEST_READ_CONCURRENCY);
    settled.push(...await Promise.allSettled(batch.map((relPath: string) => provider.readFile(ref, relPath))));
  }

  for (const [i, r] of settled.entries()) {
    const relPath = dedupedPaths[i];
    if (r.status === 'rejected') {
      opts.onError?.(ref, r.reason);
      continue;
    }
    const prim = extractFromFile({ ref, manifest }, { path: relPath, content: r.value });
    if (prim) {
      produced.push(prim);
    }
  }

  return produced;
}
