/**
 * `bundle build` subcommand.
 *
 * Generates a deployment manifest (delegating to `bundle manifest`'s
 * in-process helper) and zips it together with the referenced primitive
 * files into a reproducible `<collection-id>.bundle.zip`.
 *
 * Reproducibility:
 *   - All entries get the same fixed timestamp (`1980-01-01T00:00:00Z`).
 *   - File entries are sorted lexicographically before being added to
 *     the archive.
 *   - `archiver` is configured with maximum zlib compression for
 *     deterministic byte-identical output across runs.
 *   - Entry modes come from the release plan: `0755` for executable
 *     installable files (Git mode `100755`; the owner execute bit for legacy
 *     working-tree builds), `0644` otherwise. The umask is never consulted.
 * @module commands/bundle-build
 */
// archiver needs a real Node WriteStream. Context.fs is a high-level
// abstraction (read/write/exists/mkdir) and does not expose stream APIs. The
// bounded usage is the single createWriteStream call inside
// createDeterministicZip; the natural moment to add Context.fs.createWriteStream
// is when install downloads are added.
import {
  createWriteStream,
  existsSync,
  unlinkSync,
} from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  attachEvalSummaryToReleasePlan,
  planBundleRelease,
  prepareReleaseEvalInputs,
} from '@ai-primitives-hub/app';
import {
  generateBundleId,
  normalizeRepoRelativePath,
  serializeReleaseManifest,
  validateManifest,
} from '@ai-primitives-hub/core';
import {
  ZipBundleExtractor,
} from '@ai-primitives-hub/infra';
import archiver from 'archiver';
import {
  Command,
  type Context,
  formatOutput,
  Option,
  type OutputFormat,
  RegistryError,
  renderError,
} from '../framework';
import {
  resolveCollectionFile,
} from './bundle-manifest';

/**
 * Bundle build data.
 */
interface BundleBuildData {
  collectionId: string;
  version: string;
  outDir: string;
  manifestAsset: string;
  zipAsset: string;
  apmManifestAsset?: string;
  readmeAsset?: string;
  evalsAssets: string[];
  evalReportAssets: string[];
  bundleId: string;
}

/** Fixed date for reproducible bundle timestamps. */
const FIXED_DATE = new Date('1980-01-01T00:00:00.000Z');

/**
 * Create a deterministic ZIP archive with fixed timestamps and sorted entries.
 * @param input - Zip creation parameters.
 * @param input.zipPath
 * @param input.manifest
 * @param input.entries
 * @returns Promise that resolves when the ZIP is created.
 */
const createDeterministicZip = (input: {
  zipPath: string;
  manifest: string;
  entries: { path: string; bytes: Uint8Array; mode: number }[];
}): Promise<void> => {
  // The single archiver/streams use site in this command file.
  // Reproducible timestamps, sorted entry order, max zlib compression.
  return new Promise((resolve, reject) => {
    const output = createWriteStream(input.zipPath);
    const archive = archiver('zip', { zlib: { level: 9 } });

    // Flag to prevent double-cleanup if both output and archive error handlers fire
    let cleaned = false;

    // Cleanup function to remove partially written zip on error
    const cleanup = () => {
      if (cleaned) {
        return;
      }
      cleaned = true;
      try {
        // Use destroy() instead of close() for error cleanup - it aborts the stream
        // immediately without waiting for buffered data to flush
        output.destroy();
        if (existsSync(input.zipPath)) {
          unlinkSync(input.zipPath);
        }
      } catch {
        // Ignore cleanup errors
      }
    };

    output.on('close', resolve);
    output.on('error', (err) => {
      cleanup();
      reject(err);
    });
    archive.on('error', (err) => {
      cleanup();
      reject(err);
    });
    archive.pipe(output);
    archive.append(input.manifest, { name: 'deployment-manifest.yml', date: FIXED_DATE });
    const sorted = input.entries
      .map((entry) => ({
        path: normalizeRepoRelativePath(entry.path),
        bytes: entry.bytes,
        mode: entry.mode
      }))
      .toSorted((a, b) => (a.path < b.path ? -1 : (a.path > b.path ? 1 : 0)));
    for (const entry of sorted) {
      archive.append(Buffer.from(entry.bytes), { name: entry.path, date: FIXED_DATE, mode: entry.mode });
    }
    archive.finalize().catch(() => { /* handled by archive.on('error') above */ });
  });
};

/**
 * Emit error in appropriate format.
 * @param ctx CLI context.
 * @param output Output format.
 * @param err Registry error.
 */
const emitError = (ctx: Context, output: OutputFormat, err: RegistryError): void => {
  if (output === 'json' || output === 'yaml' || output === 'ndjson') {
    formatOutput({
      ctx,
      command: 'bundle.build',
      output,
      status: 'error',
      data: null,
      errors: [err.toJSON()]
    });
  } else {
    renderError(err, ctx);
  }
};

/**
 * Bundle build command class.
 */
export class BundleBuildCommand extends Command {
  public static readonly paths = [['bundle', 'build']];

  public static readonly usage = Command.Usage({
    description: 'Generate a deployment manifest and zip collection items into a bundle.',
    category: 'Build & Author',
    details: `
      Usage: ai-primitives-hub bundle build [options]

      Options:
        -o, --output <format>       Output format (text, json, yaml, ndjson)
        --collection-file <path>    Collection file path (repo-relative)
        --version <version>         Bundle version (e.g. 1.0.0)
        --out-dir <dir>             Output directory (default: dist)
        --repo-slug <slug>          Repo slug (owner-repo, or GITHUB_REPOSITORY env var, or cwd dirname)
        --layout <aph|apm>          Archive layout (default: aph; apm is experimental)
        --eval-inputs <file>        Optional eval summaries, workspaces, and reports
        --release-tag <tag>         GitHub release tag used to form report URLs
    `
  });

  public output = Option.String<OutputFormat>('-o,--output');
  public collectionFile = Option.String('--collection-file');
  public version = Option.String('--version');
  public outDir = Option.String('--out-dir');
  public repoSlug = Option.String('--repo-slug');
  public layout = Option.String('--layout', 'aph');
  public evalInputs = Option.String('--eval-inputs');
  public releaseTag = Option.String('--release-tag');
  public commandContext!: { ctx: Context };

  public async execute(): Promise<number> {
    const { ctx } = this.commandContext;
    const fmt = (this.output ?? 'text');
    const version = this.version ?? '0.0.0-dev';

    try {
      if (this.layout !== 'aph' && this.layout !== 'apm') {
        throw new RegistryError({
          code: 'USAGE.INVALID_ARGUMENT',
          message: `Unknown bundle layout "${this.layout}"; expected aph or apm`
        });
      }
      const cwd = ctx.cwd();
      const collectionFile = await resolveCollectionFile(ctx, cwd, this.collectionFile);
      const repoSlug = (this.repoSlug
        ?? (ctx.env.GITHUB_REPOSITORY ?? '').replaceAll('/', '-'))
      || path.basename(cwd);
      // Resolve outDir against ctx.cwd() so the command honors
      // injected working directories (Context invariant).
      const outDirRel = this.outDir ?? 'dist';
      const outDir = path.isAbsolute(outDirRel) ? outDirRel : path.join(cwd, outDirRel);
      const plannedRelease = await planBundleRelease({
        repoRoot: cwd,
        collectionFile,
        version,
        layout: this.layout
      });
      let releasePlan = plannedRelease.plan;
      const warnings = [...plannedRelease.warnings];
      const collectionId = String(releasePlan.manifest.id);
      if (typeof collectionId !== 'string' || collectionId.length === 0) {
        throw new RegistryError({
          code: 'BUNDLE.INVALID_MANIFEST',
          message: 'collection.id is required'
        });
      }
      const reportAssets: { fileName: string; bytes: Uint8Array }[] = [];
      if (this.evalInputs !== undefined) {
        const prepared = await prepareReleaseEvalInputs({
          fs: ctx.fs,
          inputsFile: path.resolve(cwd, this.evalInputs),
          collectionId,
          caseFiles: new Map((releasePlan.evalCaseFiles ?? []).map((file) => [file.itemId, file.bytes] as const)),
          items: readReleaseItems(releasePlan.manifest),
          ...(typeof releasePlan.manifest.repository === 'string'
            ? { repositoryUrl: releasePlan.manifest.repository }
            : {}),
          ...(this.releaseTag === undefined ? {} : { releaseTag: this.releaseTag })
        });
        warnings.push(...prepared.warnings);
        reportAssets.push(...prepared.reportAssets);
        if (prepared.summary !== undefined) {
          releasePlan = attachEvalSummaryToReleasePlan(releasePlan, prepared.summary);
        }
      }

      const bundleId = generateBundleId(repoSlug, collectionId, version);
      const collectionOutDir = path.join(outDir, collectionId);
      await ctx.fs.mkdir(collectionOutDir, { recursive: true });
      const evalsAssets: string[] = [];
      for (const asset of releasePlan.evalsAssets ?? []) {
        const assetPath = path.join(collectionOutDir, asset.path);
        await ctx.fs.writeFileBytes(assetPath, asset.bytes);
        evalsAssets.push(assetPath.replaceAll('\\', '/'));
      }
      const evalReportAssets: string[] = [];
      for (const asset of reportAssets) {
        const reportPath = path.join(collectionOutDir, asset.fileName);
        await ctx.fs.writeFileBytes(reportPath, asset.bytes);
        evalReportAssets.push(reportPath.replaceAll('\\', '/'));
      }

      const standaloneManifestPath = path.join(collectionOutDir, 'deployment-manifest.yml');
      const manifestYaml = serializeReleaseManifest(releasePlan.manifest);
      await ctx.fs.writeFile(standaloneManifestPath, manifestYaml);
      const apmEntry = releasePlan.entries.find((entry) => entry.path === 'apm.yml');
      const apmManifestPath = apmEntry === undefined ? undefined : path.join(collectionOutDir, 'apm.yml');
      if (apmEntry !== undefined && apmManifestPath !== undefined) {
        await ctx.fs.writeFile(apmManifestPath, new TextDecoder().decode(apmEntry.bytes));
      }
      const zipPath = path.join(collectionOutDir, `${collectionId}.bundle.zip`);
      await createDeterministicZip({
        zipPath,
        manifest: manifestYaml,
        entries: releasePlan.entries
      });
      await validateBuiltArchive(zipPath, collectionId, version);

      const data: BundleBuildData = {
        collectionId,
        version,
        outDir: collectionOutDir.replaceAll('\\', '/'),
        manifestAsset: standaloneManifestPath.replaceAll('\\', '/'),
        zipAsset: zipPath.replaceAll('\\', '/'),
        ...(apmManifestPath === undefined ? {} : { apmManifestAsset: apmManifestPath.replaceAll('\\', '/') }),
        ...(releasePlan.readmeSourcePath ? { readmeAsset: releasePlan.readmeSourcePath.replaceAll('\\', '/') } : {}),
        evalsAssets,
        evalReportAssets,
        bundleId
      };
      formatOutput({
        ctx,
        command: 'bundle.build',
        output: fmt,
        status: warnings.length > 0 ? 'warning' : 'ok',
        data,
        warnings,
        textRenderer: (d) =>
          `Built ${d.zipAsset} (bundle id: ${d.bundleId}, version: ${d.version})\n`
      });
      return 0;
    } catch (err) {
      const re = err instanceof RegistryError
        ? err
        : new RegistryError({
          code: 'INTERNAL.UNEXPECTED',
          message: err instanceof Error ? err.message : String(err),
          cause: err
        });
      emitError(ctx, fmt, re);
      return 1;
    }
  }
}

const readReleaseItems = (manifest: Record<string, unknown>): {
  id: string;
  kind: string;
  evals?: { path?: string; sourcePath: string; framework: string };
}[] => {
  const rawItems = Array.isArray(manifest.items)
    ? manifest.items
    : (Array.isArray(manifest.prompts) ? manifest.prompts : []);
  return rawItems.flatMap((raw) => {
    if (!isRecord(raw) || typeof raw.id !== 'string') {
      return [];
    }
    const kind = typeof raw.kind === 'string' ? raw.kind : raw.type;
    if (typeof kind !== 'string') {
      return [];
    }
    const evals = raw.evals;
    if (!isRecord(evals)
      || typeof evals.sourcePath !== 'string'
      || typeof evals.framework !== 'string'
      || (evals.path !== undefined && typeof evals.path !== 'string')) {
      return [{ id: raw.id, kind }];
    }
    return [{
      id: raw.id,
      kind,
      evals: {
        ...(typeof evals.path === 'string' ? { path: evals.path } : {}),
        sourcePath: evals.sourcePath,
        framework: evals.framework
      }
    }];
  });
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Verify the exact bytes written to the ZIP satisfy the release contract.
 * @param zipPath
 * @param collectionId
 * @param version
 */
const validateBuiltArchive = async (
  zipPath: string,
  collectionId: string,
  version: string
): Promise<void> => {
  const files = await new ZipBundleExtractor().extract(await fs.readFile(zipPath));
  validateManifest(files, { expectedId: collectionId, expectedVersion: version });
};
