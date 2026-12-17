import {
  createHash,
} from 'node:crypto';
import * as path from 'node:path';
import {
  attachEvalSummary,
  RegistryError,
  validateEvalSummary,
} from '@ai-primitives-hub/core';
import type {
  EvalItemSummary,
  EvalSummary,
  FileSystem,
} from '@ai-primitives-hub/core';
import {
  ensurePathWithinDirectory,
  resolveConfinedRealPath,
  resolveRealPath,
} from './path-confinement';
import {
  summarizeEvalWorkspace,
} from './summarize-eval-workspace';

interface ReleaseEvalItem {
  id: string;
  kind: string;
  evals?: { path?: string; sourcePath: string; framework: string };
}

interface SummaryEvalInput {
  summary: string;
  report?: string;
}

interface SkillEvalInput {
  format: 'skill-eval';
  workspace: string;
  harness: string;
  frameworkVersion: string;
  report?: string;
}

interface EvalInputsFile {
  schemaVersion: 1;
  collections: Record<string, unknown>;
}

export interface PrepareReleaseEvalInputsOptions {
  fs: FileSystem;
  inputsFile: string;
  collectionId: string;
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
  const rawInputs = await readJsonFile(options.fs, inputsFile, 'eval inputs');
  if (!isEvalInputsFile(rawInputs)) {
    throw invalidInputs('eval inputs must contain schemaVersion 1 and a collections object');
  }
  const collectionInputs = rawInputs.collections[options.collectionId];
  if (collectionInputs === undefined) {
    return { reportAssets: [], warnings: [] };
  }
  if (!isRecord(collectionInputs)) {
    throw invalidInputs(`collection "${options.collectionId}" inputs must be an object`);
  }

  const inputEntries = Object.entries(collectionInputs);
  if (inputEntries.length === 0) {
    return { reportAssets: [], warnings: [] };
  }
  const realInputsDirectory = await resolveRealPath(
    options.fs,
    inputsDirectory,
    'eval inputs directory',
    'EVALS.INVALID_INPUTS'
  );
  const items = new Map(options.items.map((item) => [item.id, item]));
  const resultItems: Record<string, EvalItemSummary> = {};
  const reportAssets: PrepareReleaseEvalInputsResult['reportAssets'] = [];
  const warnings: string[] = [];

  for (const [itemId, rawEntry] of inputEntries) {
    const item = items.get(itemId);
    if (!item) {
      throw new RegistryError({
        code: 'EVALS.UNKNOWN_ITEM',
        message: `Eval inputs reference unknown item "${itemId}"`
      });
    }
    if (item.kind !== 'skill' || !isRecord(item.evals)
      || typeof item.evals.framework !== 'string'
      || typeof item.evals.sourcePath !== 'string'
      || (item.evals.path !== undefined && typeof item.evals.path !== 'string')) {
      throw invalidInputs(`Item "${itemId}" must be a skill with a valid evals declaration`);
    }

    const entry = parseItemInput(rawEntry, itemId);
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
          'EVALS.INVALID_INPUTS'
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
          'EVALS.INVALID_INPUTS'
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
    validateEvalSummary(summary);
    attachEvalSummary({ items: options.items }, summary);

    if (normalizedItem.suite.sha256 !== createHash('sha256').update(caseBytes).digest('hex')) {
      warnings.push(`eval results for "${itemId}" were measured on a different cases file`);
    }

    if (entry.value.report !== undefined) {
      const reportPath = resolveInputPath(inputsDirectory, entry.value.report, 'report');
      if (await options.fs.exists(reportPath)) {
        if (!options.fs.realpath) {
          throw invalidInputs('Cannot securely validate reports: filesystem does not support realpath');
        }
        let realReportPath: string | undefined;
        try {
          realReportPath = await options.fs.realpath(reportPath);
        } catch (error) {
          warnings.push(`Eval report for "${itemId}" could not be resolved: ${errorMessage(error)}; reportUrl was cleared`);
        }
        if (realReportPath !== undefined) {
          ensurePathWithinDirectory(realInputsDirectory, realReportPath, 'report', 'EVALS.INVALID_INPUTS');
          try {
            const reportStat = await options.fs.stat(realReportPath);
            if (reportStat.isFile) {
              const reportBytes = await options.fs.readFileBytes(realReportPath);
              if (reportBytes.byteLength < 1024) {
                warnings.push(`Eval report for "${itemId}" is smaller than 1 KB; reportUrl was cleared`);
              } else {
                const fileName = `${options.collectionId}.${itemId}.eval-report.html`;
                reportAssets.push({ fileName, bytes: reportBytes });
                normalizedItem.latest.reportUrl = createReportUrl(options.repositoryUrl, options.releaseTag, fileName);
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
    resultItems[itemId] = normalizedItem;
  }

  return {
    ...(Object.keys(resultItems).length === 0 ? {} : { summary: { schemaVersion: 1, items: resultItems } }),
    reportAssets,
    warnings
  };
}

const parseItemInput = (value: unknown, itemId: string): { type: 'summary'; value: SummaryEvalInput } | { type: 'format'; value: SkillEvalInput } => {
  if (!isRecord(value)) {
    throw invalidInputs(`Eval input for "${itemId}" must be an object`);
  }
  if (typeof value.summary === 'string') {
    if (value.format !== undefined || value.workspace !== undefined || value.harness !== undefined || value.frameworkVersion !== undefined) {
      throw invalidInputs(`Eval input for "${itemId}" cannot combine summary and format inputs`);
    }
    validateKeys(value, ['summary', 'report'], itemId);
    validateOptionalReport(value, itemId);
    return { type: 'summary', value: { summary: value.summary, ...(typeof value.report === 'string' ? { report: value.report } : {}) } };
  }
  if (value.summary !== undefined) {
    throw invalidInputs(`Eval input for "${itemId}" summary must be a path`);
  }
  if (value.format !== 'skill-eval') {
    throw invalidInputs(`Eval input for "${itemId}" must specify summary or format: skill-eval`);
  }
  validateKeys(value, ['format', 'workspace', 'harness', 'frameworkVersion', 'report'], itemId);
  validateOptionalReport(value, itemId);
  if (typeof value.workspace !== 'string' || value.workspace.length === 0
    || typeof value.harness !== 'string' || value.harness.trim().length === 0
    || typeof value.frameworkVersion !== 'string' || value.frameworkVersion.trim().length === 0) {
    throw invalidInputs(`Eval input for "${itemId}" skill-eval format requires workspace, harness, and frameworkVersion`);
  }
  return {
    type: 'format',
    value: {
      format: 'skill-eval',
      workspace: value.workspace,
      harness: value.harness,
      frameworkVersion: value.frameworkVersion,
      ...(typeof value.report === 'string' ? { report: value.report } : {})
    }
  };
};

const readSummaryInput = async (fileSystem: FileSystem, file: string, itemId: string): Promise<EvalItemSummary> => {
  const raw = await readJsonFile(fileSystem, file, `summary for "${itemId}"`);
  const validated = validateEvalSummary({ schemaVersion: 1, items: { [itemId]: raw } });
  return validated.items[itemId];
};

const readJsonFile = async (fileSystem: FileSystem, file: string, label: string): Promise<unknown> => {
  let contents: string;
  try {
    contents = await fileSystem.readFile(file);
  } catch (error) {
    throw invalidInputs(`Cannot read ${label} at "${file}": ${errorMessage(error)}`);
  }
  try {
    return JSON.parse(contents) as unknown;
  } catch (error) {
    throw invalidInputs(`${label} at "${file}" is not valid JSON: ${errorMessage(error)}`);
  }
};

const resolveInputPath = (base: string, value: string, label: string): string => {
  if (value.length === 0 || path.isAbsolute(value) || path.win32.isAbsolute(value) || value.includes('\\')) {
    throw invalidInputs(`${label} path must be relative to the eval inputs file`);
  }
  const resolved = path.resolve(base, value);
  const relative = path.relative(base, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw invalidInputs(`${label} path escapes the eval inputs file directory`);
  }
  return resolved;
};

const createReportUrl = (repositoryUrl: string | undefined, releaseTag: string | undefined, fileName: string): string | null => {
  if (!repositoryUrl || !releaseTag) {
    return null;
  }
  let repository: URL;
  try {
    repository = new URL(repositoryUrl);
  } catch {
    return null;
  }
  const parts = repository.pathname.replace(/\.git\/?$/, '').split('/').filter(Boolean);
  if (repository.hostname !== 'github.com' || parts.length !== 2) {
    return null;
  }
  return `https://github.com/${parts.map((part) => encodeURIComponent(part)).join('/')}/releases/download/${encodeURIComponent(releaseTag)}/${encodeURIComponent(fileName)}`;
};

const validateOptionalReport = (value: Record<string, unknown>, itemId: string): void => {
  if (value.report !== undefined && (typeof value.report !== 'string' || value.report.length === 0)) {
    throw invalidInputs(`Eval report path for "${itemId}" must be a non-empty string`);
  }
};

const validateKeys = (value: Record<string, unknown>, keys: string[], label: string): void => {
  const unknown = Object.keys(value).filter((key) => !keys.includes(key));
  if (unknown.length > 0) {
    throw invalidInputs(`Eval input for "${label}" contains unsupported fields: ${unknown.join(', ')}`);
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isEvalInputsFile = (value: unknown): value is EvalInputsFile =>
  isRecord(value)
  && value.schemaVersion === 1
  && isRecord(value.collections);

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

const invalidInputs = (message: string): RegistryError =>
  new RegistryError({ code: 'EVALS.INVALID_INPUTS', message });
