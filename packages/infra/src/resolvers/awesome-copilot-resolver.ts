/**
 * `awesome-copilot` BundleResolver.
 *
 * Mirrors `AwesomeCopilotAdapter.downloadBundle` from the VS Code
 * extension: the source is a GitHub repo (or local clone) with
 * `<collectionsPath>/*.collection.yml` files. Each collection lists
 * `items: [{ path, kind }]`. We fetch the collection YAML, fetch
 * every referenced file, build the same `deployment-manifest.yml` and
 * archive layout as the adapter (`createAwesomeCopilotManifest`), and
 * return everything as an in-memory zip via `Installable.inlineBytes`
 * (extension to the Installable shape).
 *
 * Local clones use `LocalAwesomeCopilotBundleResolver` from the
 * companion file; same parser, different IO.
 *
 * Talks to `raw.githubusercontent.com` through the shared `GitHubApi`
 * port (same as `github-resolver.ts` and `adapters/github-adapter.ts`)
 * rather than a raw `HttpClient` + `TokenProvider` — see
 * `github-resolver.ts`'s module doc for why that consolidation happened.
 * @module resolvers/awesome-copilot-resolver
 */
import {
  type BundleResolver,
  type BundleSpec,
  generateSourceId,
  type GitHubApi,
  type Installable,
} from '@ai-primitives-hub/core';
import * as yaml from 'js-yaml';
import {
  assertDistinctArchivePaths,
  awesomeCopilotArchivePath,
  type AwesomeCopilotItemKind,
  createAwesomeCopilotManifest,
} from '../adapters/awesome-copilot-manifest';
import {
  buildZip,
} from '../writers/zip-writer';

function resolveManifestVersion(spec: BundleSpec): string {
  if (spec.bundleVersion === 'latest') {
    return '0.0.0';
  }
  return spec.bundleVersion ?? '0.0.0';
}

/** Subset of the `*.collection.yml` shape we consume. */
interface CollectionManifest {
  id?: string;
  name?: string;
  description?: string;
  version?: string;
  author?: string;
  tags?: string[];
  items?: { path: string; kind?: string }[];
  mcpServers?: Record<string, unknown>;
  mcp?: { items?: Record<string, unknown> };
}

export interface AwesomeCopilotResolverOptions {
  /** GitHub repo slug, e.g. `github/awesome-copilot`. */
  repoSlug: string;
  /** Default branch (`main` if not given). */
  branch?: string;
  /** Collections directory (`collections` if not given). */
  collectionsPath?: string;
  githubApi: GitHubApi;
}

/**
 * Resolver that builds an awesome-copilot bundle on the fly by
 * fetching the collection manifest + every referenced file from
 * `raw.githubusercontent.com`.
 */
export class AwesomeCopilotBundleResolver implements BundleResolver {
  public constructor(private readonly opts: AwesomeCopilotResolverOptions) {}

  /**
   * Build a raw.githubusercontent.com URL.
   * @param branch
   * @param p
   */
  private rawUrl(branch: string, p: string): string {
    return `https://raw.githubusercontent.com/${this.opts.repoSlug}/${branch}/${p}`;
  }

  /**
   * Fetch text via the shared `GitHubApi`; return null on 404.
   * @param url
   */
  private async fetchText(url: string): Promise<string | null> {
    try {
      return await this.opts.githubApi.getText(url);
    } catch (error) {
      if (error instanceof Error && error.message.includes('404')) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Build an Installable carrying the synthesized bundle bytes.
   * @param spec Parsed BundleSpec — `bundleId` matches the
   *             `<id>.collection.yml` filename minus the suffix.
   * @returns Installable with `inlineBytes` set, or `null` when the
   *          collection cannot be located or has no items.
   */
  public async resolve(spec: BundleSpec): Promise<Installable | null> {
    const branch = this.opts.branch ?? 'main';
    const collectionsPath = (this.opts.collectionsPath ?? 'collections').replaceAll(/^\/+|\/+$/g, '');
    const collectionFile = `${spec.bundleId}.collection.yml`;
    const collectionUrl = this.rawUrl(branch, `${collectionsPath}/${collectionFile}`);
    const yamlText = await this.fetchText(collectionUrl);
    if (yamlText === null) {
      return null;
    }
    let collection: CollectionManifest | null;
    try {
      collection = yaml.load(yamlText) as CollectionManifest | null;
    } catch {
      return null;
    }
    if (collection === null || collection === undefined) {
      return null;
    }
    const items = (collection.items ?? []).filter((item) => item.path !== undefined && item.path.length > 0);
    assertDistinctArchivePaths(items);
    // Fetch every referenced item file. Items are typically tiny
    // markdown/yaml docs; sequential fetch keeps the code simple
    // and is still parallelizable later if needed.
    const files: { path: string; bytes: Uint8Array }[] = [];
    const fetched: typeof items = [];
    for (const item of items) {
      const text = await this.fetchText(this.rawUrl(branch, item.path));
      if (text === null) {
        // Missing item -> skip rather than fail; the resolver mirrors
        // the extension's tolerant behavior here.
        continue;
      }
      files.push({ path: awesomeCopilotArchivePath(item), bytes: Buffer.from(text, 'utf8') });
      fetched.push(item);
    }
    if (files.length === 0) {
      // No real content. Treat as not-found so the activator can produce
      // a helpful error.
      return null;
    }
    // The manifest lists every fetched item, so the target writer places
    // each one by type, as for a bundle the extension downloads.
    const manifestId = collection.id ?? spec.bundleId;
    const manifestVersion = collection.version ?? resolveManifestVersion(spec);
    const manifest = createAwesomeCopilotManifest(
      {
        ...collection,
        id: manifestId,
        name: collection.name ?? manifestId,
        version: manifestVersion,
        items: fetched as { path: string; kind?: AwesomeCopilotItemKind }[]
      },
      { author: this.opts.repoSlug.split('/')[0], repository: `https://github.com/${this.opts.repoSlug}` }
    );
    files.push({ path: 'deployment-manifest.yml', bytes: Buffer.from(yaml.dump(manifest), 'utf8') });
    const zipBytes = buildZip(files);
    const sourceId = generateSourceId('awesome-copilot', `https://github.com/${this.opts.repoSlug}`);
    return {
      ref: {
        sourceId,
        sourceType: 'awesome-copilot',
        bundleId: spec.bundleId,
        bundleVersion: manifestVersion,
        installed: false
      },
      downloadUrl: '',
      inlineBytes: zipBytes
    };
  }
}
