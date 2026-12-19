import {
  createHash,
} from 'node:crypto';
import * as path from 'node:path';
import {
  attachEvalSummary,
  createEvalReportUrl,
  evalReportAssetName,
  isEvalInputsFile,
  isEvalReportLargeEnough,
  parseEvalItemInput,
  RegistryError,
  validateEvalCollectionInputs,
  validateEvalSummary,
  validateReleaseEvalItem,
} from '@ai-primitives-hub/core';
import type {
  EvalItemSummary,
  EvalSummary,
  FileSystem,
  ReleaseEvalItem,
} from '@ai-primitives-hub/core';
import {
  ensurePathWithinDirectory,
  resolveConfinedRealPath,
  resolveRealPath,
} from './path-confinement';
import {
  readJsonFile,
} from './read-json-file';
import {
  summarizeEvalWorkspace,
} from './summarize-eval-workspace';

export interface PrepareReleaseEvalInputsOptions {
  fs: FileSystem;
  inputsFile: string;
  collectionId: string;
  knownCollectionIds?: readonly string[];
  items: ReleaseEvalItem[];
  caseFiles: ReadonlyMap<string, Uint8Array>;
  repositoryUrl?: string;
  releaseTag?: string;
}

export interface PrepareReleaseEvalInputsResult {
  summary?: EvalSummary;
  reportAssets: { fileName: string; bytes: Uint8Array }[];
  warnings: string[];
}

/**
 * Validate and prepare one collection's optional eval summaries and report assets.
 * @param options - Release inputs and the collection's planned item declarations.
 * @returns The summary, usable report assets, and non-blocking warnings.
 */
export async function prepareReleaseEvalInputs(
  options: PrepareReleaseEvalInputsOptions
): Promise<PrepareReleaseEvalInputsResult> {
  const inputsFile = path.resolve(options.inputsFile);
  const inputsDirectory = path.dirname(inputsFile);
  const rawInputs = await readJsonFile(options.fs, inputsFile, 'EVAL.INVALID_INPUTS', 'eval inputs');
  if (!isEvalInputsFile(rawInputs)) {
    throw invalidInputs('eval inputs must contain schemaVersion 1 and a collections object');
  }
  const knownIds = options.knownCollectionIds === undefined
    ? undefined
    : new Set([options.collectionId, ...options.knownCollectionIds]);
  const warnings = knownIds === undefined
    ? []
    : Object.keys(rawInputs.collections)
      .filter((id) => !knownIds.has(id))
      .map((id) => `Eval inputs collection "${id}" does not match a collection in the repository`);
  const collectionInputs = validateEvalCollectionInputs(
    Object.hasOwn(rawInputs.collections, options.collectionId) ? rawInputs.collections[options.collectionId] : undefined,
    options.collectionId
  );
  if (collectionInputs === undefined) {
    return { reportAssets: [], warnings };
  }

  const inputEntries = Object.entries(collectionInputs);
  if (inputEntries.length === 0) {
    return { reportAssets: [], warnings };
  }
  const realInputsDirectory = await resolveRealPath(
    options.fs,
    inputsDirectory,
    'eval inputs directory',
    'EVAL.INVALID_INPUTS'
  );
  const items = new Map(options.items.map((item) => [item.id, item]));
  const resultItems = new Map<string, EvalItemSummary>();
  const reportAssets: PrepareReleaseEvalInputsResult['reportAssets'] = [];

  for (const [itemId, rawEntry] of inputEntries) {
    const item = validateReleaseEvalItem(items.get(itemId), itemId);

    const entry = parseEvalItemInput(rawEntry, itemId);
    const bundlePath = item.evals.path;
    const caseBytes = options.caseFiles.get(itemId);
    if (caseBytes === undefined) {
      throw invalidInputs(`No planned cases file bytes are available for "${itemId}"`);
    }
    let itemSummary: EvalItemSummary;
    if (entry.type === 'summary') {
      itemSummary = await readSummaryInput(
        options.fs,
        await resolveConfinedRealPath(
          options.fs,
          realInputsDirectory,
          resolveInputPath(inputsDirectory, entry.value.summary, 'summary'),
          'summary',
          'EVAL.INVALID_INPUTS'
        ),
        itemId
      );
    } else {
      const workspaceSummary = await summarizeEvalWorkspace({
        fs: options.fs,
        workspaceDir: await resolveConfinedRealPath(
          options.fs,
          realInputsDirectory,
          resolveInputPath(inputsDirectory, entry.value.workspace, 'workspace'),
          'workspace',
          'EVAL.INVALID_INPUTS'
        ),
        allowedDirectory: realInputsDirectory,
        casesBytes: caseBytes,
        itemId,
        kind: 'skill',
        harness: entry.value.harness,
        frameworkVersion: entry.value.frameworkVersion
      });
      itemSummary = workspaceSummary.summary.items[itemId];
    }

    const suite = { ...itemSummary.suite };
    delete suite.path;
    const normalizedItem: EvalItemSummary = {
      ...itemSummary,
      suite: {
        ...suite,
        ...(bundlePath === undefined ? {} : { path: bundlePath }),
        sourcePath: item.evals.sourcePath
      },
      latest: { ...itemSummary.latest, reportUrl: null }
    };
    const summary: EvalSummary = { schemaVersion: 1, items: { [itemId]: normalizedItem } };
    attachEvalSummary({ items: options.items }, validateEvalSummary(summary));

    if (normalizedItem.suite.sha256 !== createHash('sha256').update(caseBytes).digest('hex')) {
      warnings.push(`eval results for "${itemId}" were measured on a different cases file`);
    }

    if (entry.value.report !== undefined) {
      const reportPath = resolveInputPath(inputsDirectory, entry.value.report, 'report');
      if (await options.fs.exists(reportPath)) {
        let realReportPath: string | undefined;
        try {
          realReportPath = await resolveRealPath(options.fs, reportPath, 'reports', 'EVAL.INVALID_INPUTS');
        } catch (error) {
          if (!options.fs.realpath) {
            throw error;
          }
          const cause = error instanceof RegistryError ? error.cause : error;
          warnings.push(`Eval report for "${itemId}" could not be resolved: ${errorMessage(cause)}; reportUrl was cleared`);
        }
        if (realReportPath !== undefined) {
          ensurePathWithinDirectory(realInputsDirectory, realReportPath, 'report', 'EVAL.INVALID_INPUTS');
          try {
            const reportStat = await options.fs.stat(realReportPath);
            if (reportStat.isFile) {
              const reportBytes = await options.fs.readFileBytes(realReportPath);
              if (isEvalReportLargeEnough(reportBytes.byteLength)) {
                const fileName = evalReportAssetName(options.collectionId, itemId);
                reportAssets.push({ fileName, bytes: reportBytes });
                normalizedItem.latest.reportUrl = createEvalReportUrl(options.repositoryUrl, options.releaseTag, fileName);
                if (normalizedItem.latest.reportUrl === null) {
                  warnings.push(`Eval report for "${itemId}" was emitted but reportUrl is null; provide a GitHub origin and release tag`);
                }
              } else {
                warnings.push(`Eval report for "${itemId}" is smaller than 1 KB; reportUrl was cleared`);
              }
            } else {
              warnings.push(`Eval report for "${itemId}" is not a regular file; reportUrl was cleared`);
            }
          } catch (error) {
            warnings.push(`Eval report for "${itemId}" could not be read: ${errorMessage(error)}; reportUrl was cleared`);
          }
        }
      } else {
        warnings.push(`Eval report for "${itemId}" is missing; reportUrl was cleared`);
      }
    }
    resultItems.set(itemId, normalizedItem);
  }

  return {
    ...(resultItems.size === 0 ? {} : { summary: { schemaVersion: 1, items: Object.fromEntries(resultItems) } }),
    reportAssets,
    warnings
  };
}

const readSummaryInput = async (fileSystem: FileSystem, file: string, itemId: string): Promise<EvalItemSummary> => {
  const raw = await readJsonFile(fileSystem, file, 'EVAL.INVALID_INPUTS', `summary for "${itemId}"`);
  let item = raw;
  if (isRecord(raw) && 'schemaVersion' in raw && isRecord(raw.items)) {
    if (raw.schemaVersion !== 1) {
      throw invalidInputs(`Summary at "${file}" has unsupported schemaVersion`);
    }
    if (!Object.hasOwn(raw.items, itemId)) {
      throw invalidInputs(`Summary at "${file}" does not contain item "${itemId}"`);
    }
    item = raw.items[itemId];
  }
  const validated = validateEvalSummary({ schemaVersion: 1, items: { [itemId]: item } });
  return validated.items[itemId];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const resolveInputPath = (base: string, value: string, label: string): string => {
  if (value.length === 0 || path.isAbsolute(value) || path.win32.isAbsolute(value) || value.includes('\\')) {
    throw invalidInputs(`${label} path must be relative to the eval inputs file`);
  }
  const resolved = path.resolve(base, value);
  ensurePathWithinDirectory(base, resolved, label, 'EVAL.INVALID_INPUTS');
  return resolved;
};

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

const invalidInputs = (message: string): RegistryError =>
  new RegistryError({ code: 'EVAL.INVALID_INPUTS', message });
