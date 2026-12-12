/**
 * `index search` — search a primitive index.
 *
 * Semantics: BM25 + facets, deterministic ranking. Output goes through
 * `formatOutput` so JSON callers get the canonical envelope and text
 * callers get a readable listing.
 *
 * Default index path is `<XDG cache>/primitive-index.json`; override
 * with `--index <FILE>`.
 * @module commands/index-search
 */
import * as path from 'node:path';
import {
  canonicalizeIndexHubId,
  resolveUserConfigPaths,
  searchIndex,
  SearchIndexError,
} from '@ai-primitives-hub/app';
import {
  generateSourceId,
  getBundleIdentityKey,
} from '@ai-primitives-hub/core';
import type {
  BundleRef,
  HttpClient,
  RegistrySource,
  Target,
  TokenProvider,
} from '@ai-primitives-hub/core';
import {
  ActiveHubStore,
  AppStoragePrimitiveIndexStore,
  defaultIndexFile,
  defaultTokenProvider,
  HubStore,
  NodeHttpClient,
  XdgAppStorage,
} from '@ai-primitives-hub/infra';
import type {
  PrimitiveKind,
  SearchQuery,
  SearchResult,
} from '@ai-primitives-hub/infra';
import {
  loadInquirer,
} from '../framework';
import {
  Command,
  type Context,
  createHubManager,
  failWith,
  formatOutput,
  loadTargets,
  Option,
  type OutputFormat,
  readTargetsSafely,
  RegistryError,
} from '../framework';
import {
  installBundleWithSource,
} from './install';

type SearchCandidate = { bundle: BundleRef; source: RegistrySource; key: string };

async function resolveActiveHubSources(
  ctx: Context,
  mgr: ReturnType<typeof createHubManager>
): Promise<RegistrySource[] | null> {
  const active = await mgr.getActiveHub();
  if (active !== null) {
    return active.config.sources;
  }

  const userPaths = resolveUserConfigPaths(ctx.env);
  const legacyRoot = path.join(path.dirname(userPaths.root), 'prompt-registry');
  const legacyActiveStore = new ActiveHubStore(path.join(legacyRoot, 'active-hub.json'), ctx.fs);
  const legacyHubId = await legacyActiveStore.get();
  if (legacyHubId === null) {
    return null;
  }
  const legacyStore = new HubStore(path.join(legacyRoot, 'hubs'), ctx.fs);
  if (!(await legacyStore.has(legacyHubId))) {
    return null;
  }
  const legacyHub = await legacyStore.load(legacyHubId);
  return legacyHub.config.sources;
}

function buildSearchCandidates(sources: RegistrySource[], hits: SearchResult['hits']): SearchCandidate[] {
  const sourceById = new Map<string, RegistrySource>();
  for (const src of sources) {
    sourceById.set(generateSourceId(src.type, src.url), src);
    sourceById.set(src.id, src);
  }
  const seen = new Set<string>();
  const result: SearchCandidate[] = [];
  for (const hit of hits) {
    const b = hit.primitive.bundle;
    const src = sourceById.get(b.sourceId);
    if (src !== undefined) {
      const key = getBundleIdentityKey({ sourceId: src.id, bundleId: b.bundleId });
      if (!seen.has(key)) {
        seen.add(key);
        result.push({ bundle: b, source: src, key });
      }
    }
  }
  return result;
}

async function selectBundleIds(candidates: SearchCandidate[], interactive: boolean, ctx: Context): Promise<string[] | null> {
  const inquirer = await loadInquirer();

  if (!interactive) {
    return candidates.map((c) => c.key);
  }
  const choices = candidates.map((c) => ({
    name: `${c.bundle.bundleId}${c.bundle.provenance ? `@${c.bundle.bundleVersion}` : ''}  (${c.source.name})`,
    value: c.key,
    short: c.bundle.bundleId
  }));
  const answer = await inquirer.prompt<{ selectedIds: string[] }>([
    {
      type: 'checkbox',
      name: 'selectedIds',
      message: 'Select bundles to install:',
      choices,
      validate: (input: string[]) => input.length > 0 || 'Select at least one bundle'
    }
  ]);
  if (answer.selectedIds.length === 0) {
    ctx.stdout.write('No bundles selected.\n');
    return null;
  }
  return answer.selectedIds;
}

async function installSelectedBundles(
  selectedIds: string[],
  candidates: SearchCandidate[],
  target: Target,
  ctx: Context,
  http: HttpClient,
  tokens: TokenProvider,
  fmt: OutputFormat
): Promise<number> {
  let installed = 0;
  for (const key of selectedIds) {
    const c = candidates.find((x) => x.key === key);
    if (c === undefined) {
      continue;
    }
    const { bundle } = c;
    try {
      const code = await installBundleWithSource(bundle.bundleId, c.source, target, ctx, http, tokens, fmt,
        bundle.provenance ? bundle : undefined);
      if (code === 0) {
        installed++;
      }
    } catch (err) {
      ctx.stderr.write(`Failed to install ${bundle.bundleId}: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
  ctx.stdout.write(`Installed ${installed}/${selectedIds.length} bundle(s)\n`);
  return installed === selectedIds.length ? 0 : 1;
}

async function searchAndInstall(
  result: SearchResult,
  opts: { installTarget?: string; interactive?: boolean; http?: HttpClient; tokens?: TokenProvider },
  ctx: Context,
  fmt: OutputFormat
): Promise<number> {
  const inquirer = await loadInquirer();
  const http = opts.http ?? new NodeHttpClient();
  const tokens = opts.tokens ?? defaultTokenProvider(ctx.env);
  const mgr = createHubManager({ ctx, http, tokens });
  const activeSources = await resolveActiveHubSources(ctx, mgr);
  if (activeSources === null) {
    ctx.stderr.write('No active hub found. Run `ai-primitives-hub hub use <id>` first.\n');
    return 1;
  }

  const candidates = buildSearchCandidates(activeSources, result.hits);

  if (candidates.length === 0) {
    ctx.stdout.write('No bundles from the active hub matched the search results.\n');
    return 0;
  }

  const selectedIds = await selectBundleIds(candidates, opts.interactive ?? false, ctx);
  if (selectedIds === null) {
    return 0;
  }

  const targets = await readTargetsSafely(loadTargets(ctx));
  let target: Target | undefined;
  if (opts.installTarget && opts.installTarget.length > 0) {
    target = targets.find((t) => t.name === opts.installTarget);
  } else if (targets.length === 1) {
    target = targets[0];
  } else if (targets.length > 1 && opts.interactive) {
    const { chosenTarget } = await inquirer.prompt<{ chosenTarget: string }>([
      { type: 'select', name: 'chosenTarget', message: 'Select target:', choices: targets.map((t) => ({ name: `${t.name} (${t.type})`, value: t.name })) }
    ]);
    target = targets.find((t) => t.name === chosenTarget);
  } else if (targets.length > 1) {
    ctx.stderr.write('Multiple targets configured. Use --install-target <name> to specify one.\n');
    return 1;
  }

  if (target === undefined) {
    ctx.stderr.write('No target found. Run `ai-primitives-hub target add` first.\n');
    return 1;
  }

  ctx.stdout.write(`\nInstalling ${selectedIds.length} bundle(s) to target "${target.name}"\n`);
  if (opts.interactive) {
    const { proceed } = await inquirer.prompt<{ proceed: boolean }>([
      { type: 'confirm', name: 'proceed', message: 'Proceed with installation?', default: true }
    ]);
    if (!proceed) {
      ctx.stdout.write('Installation cancelled.\n');
      return 0;
    }
  }

  return installSelectedBundles(selectedIds, candidates, target, ctx, http, tokens, fmt);
}

const classifyError = (cause: unknown, indexPath: string): RegistryError => {
  if (cause instanceof RegistryError) {
    return cause;
  }
  const msg = cause instanceof Error ? cause.message : String(cause);
  // Missing-file is the most common operator error and deserves a
  // dedicated code so scripts can branch on it.
  if (/ENOENT|no such file/i.test(msg)) {
    return new RegistryError({
      code: 'INDEX.NOT_FOUND',
      message: `index not found: ${indexPath}`,
      hint: 'Run `ai-primitives-hub index build` or `ai-primitives-hub index harvest` first.',
      cause: cause instanceof Error ? cause : undefined
    });
  }
  return new RegistryError({
    code: 'INDEX.LOAD_FAILED',
    message: `failed to load index ${indexPath}: ${msg}`,
    cause: cause instanceof Error ? cause : undefined
  });
};

const renderSearchText = (r: SearchResult): string => {
  const lines: string[] = [
    `total: ${String(r.total)}  took: ${String(r.tookMs)}ms`,
    `profile: ${r.searchProfileId ?? 'unknown'}  ranking: ${r.ranking ?? 'unknown'}  embeddings: ${String(r.embeddingUsed === true)}`
  ];
  for (const hit of r.hits) {
    const p = hit.primitive;
    lines.push(
      `${hit.score.toFixed(3)}  [${p.kind}] ${p.title}`
      + `  (${p.bundle.sourceId}/${p.bundle.bundleId})  ${p.id}`
    );
    if (p.description.length > 0) {
      lines.push(`      ${p.description}`);
    }
  }
  return lines.join('\n') + '\n';
};

async function resolveDefaultIndexPath(
  ctx: Context,
  ranking: string | undefined
): Promise<{ indexPath: string; overlayIndexPath?: string }> {
  const profileIds = ranking === 'hybrid'
    ? ['ternlight-single-v1']
    : (ranking === 'multi'
      ? ['ternlight-dual-v1']
      : ['ternlight-dual-v1', 'ternlight-single-v1', 'bm25-v1']);
  const userPaths = resolveUserConfigPaths(ctx.env);
  const legacyRoot = path.join(path.dirname(userPaths.root), 'prompt-registry');
  const activePointers = [
    userPaths.activeHub,
    path.join(legacyRoot, 'active-hub.json')
  ];
  const store = new AppStoragePrimitiveIndexStore(new XdgAppStorage(ctx.env));
  for (const activePointer of activePointers) {
    const activeHubId = await new ActiveHubStore(activePointer, ctx.fs).get();
    if (activeHubId !== null) {
      const indexHubId = canonicalizeIndexHubId(activeHubId);
      for (const profileId of profileIds) {
        const latest = await store.findLatestIndexPath(indexHubId, profileId);
        if (latest !== undefined) {
          const pinned = latest === await store.findPinnedIndexPath(indexHubId, profileId);
          return { indexPath: latest, overlayIndexPath: pinned ? store.getOverlayIndexPath(indexHubId, profileId) : undefined };
        }
      }
    }
  }
  return { indexPath: defaultIndexFile(ctx.env) };
}

/**
 * Index search command class.
 * Supports free-text query and facet filters.
 */
export class IndexSearchCommand extends Command {
  public static readonly paths = [['index', 'search'], ['search']];

  public static readonly usage = Command.Usage({
    description: 'Search a primitive index by free text + facets.',
    category: 'Index & Search',
    details: `
      Usage: ai-primitives-hub index search [options] [query]

      Options:
        --query <text>           Search query text
        --index <path>           Path to index file
        --kinds <kinds>          Filter by primitive kind (comma-separated)
        --sources <sources>       Filter by source IDs (comma-separated)
        --bundles <bundles>      Filter by bundle IDs (comma-separated)
        --tags <tags>            Filter by tags (comma-separated)
        --installed-only          Show only installed primitives
        --limit <n>              Limit number of results
        --offset <n>             Skip first n results
        --explain                 Show search scoring explanation
        --ranking <bm25|hybrid|multi>  Ranking strategy (default: bm25)
        --install                Install matching primitives
        --interactive            Interactive mode for installation
        --install-target <name>  Target name for installation
        -o, --output <format>    Output format (text, json, yaml, ndjson)

      Examples:
        ai-primitives-hub index search "docker"
        ai-primitives-hub index search --query "docker" --kinds skill
        ai-primitives-hub index search --query "docker" --ranking hybrid
        ai-primitives-hub index search --sources github --limit 10
    `
  });

  public query = Option.String('--query');
  public index = Option.String('--index');
  public output = Option.String('-o,--output');
  public kinds = Option.Array('--kinds');
  public sources = Option.Array('--sources');
  public bundles = Option.Array('--bundles');
  public tags = Option.Array('--tags');
  public installedOnly = Option.Boolean('--installed-only');
  public limit = Option.String('--limit');
  public offset = Option.String('--offset');
  public explain = Option.Boolean('--explain');
  public ranking = Option.String('--ranking');
  public install = Option.Boolean('--install', false);
  public interactive = Option.Boolean('--interactive', false);
  public installTarget = Option.String('--install-target');
  public commandContext!: { ctx: Context };

  public async execute(): Promise<number> {
    const { ctx } = this.commandContext;

    const fmt = (this.output ?? 'text') as OutputFormat;
    const { indexPath, overlayIndexPath } = this.index === undefined
      ? await resolveDefaultIndexPath(ctx, this.ranking)
      : { indexPath: this.index, overlayIndexPath: undefined };

    if (this.ranking !== undefined && this.ranking !== 'bm25' && this.ranking !== 'hybrid' && this.ranking !== 'multi') {
      return failWith(ctx, fmt, 'index.search', new RegistryError({
        code: 'USAGE.INVALID_FLAG',
        message: `Invalid --ranking value: ${this.ranking}`,
        hint: 'Use `bm25` (default), `hybrid`, or `multi`.'
      }));
    }

    try {
      const query: SearchQuery = {
        q: this.query,
        kinds: this.kinds as PrimitiveKind[],
        sources: this.sources,
        bundles: this.bundles,
        tags: this.tags,
        installedOnly: this.installedOnly,
        limit: this.limit ? Number.parseInt(this.limit, 10) : undefined,
        offset: this.offset ? Number.parseInt(this.offset, 10) : undefined,
        explain: this.explain,
        ranking: this.ranking
      };
      const result = await searchIndex({ indexPath, overlayIndexPath, query, ranking: query.ranking });
      formatOutput({
        ctx,
        command: 'index.search',
        output: fmt,
        status: 'ok',
        data: result,
        textRenderer: (r) => renderSearchText(r)
      });
      if (this.install && result.hits.length > 0) {
        return await searchAndInstall(
          result,
          { installTarget: this.installTarget, interactive: this.interactive },
          ctx,
          fmt
        );
      }
      return 0;
    } catch (cause) {
      if (cause instanceof SearchIndexError) {
        return failWith(ctx, fmt, 'index.search', new RegistryError({
          code: `INDEX.${cause.code}`,
          message: cause.message
        }));
      }
      return failWith(ctx, fmt, 'index.search', classifyError(cause, indexPath));
    }
  }
}
