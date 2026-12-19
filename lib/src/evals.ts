import {
  createHash,
} from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  EVAL_REPORT_MIN_BYTES,
  SKILL_EVAL_FRAMEWORK,
  SKILL_EVAL_URL,
} from './eval-constants';

export interface PrepareReleaseEvalItem {
  id: string;
  kind: string;
  evals?: { path?: string; sourcePath: string; framework: string };
}

interface SkillEvalInput {
  workspace: string;
  harness: string;
  frameworkVersion: string;
  report?: string;
}

interface SummaryEvalInput {
  summary: string;
  report?: string;
}

// Keep in sync with packages/core's primitive kinds.
export const PRIMITIVE_KINDS = new Set([
  'prompt', 'instruction', 'chat-mode', 'agent', 'skill', 'plugin', 'hook',
  'mcp-server', 'steering', 'spec', 'command', 'rule', 'output-style', 'tool',
  'power', 'knowledge', 'playbook'
]);

interface EvalRun {
  iteration: number;
  date: string;
  evalsRun: number;
  harness: string;
  models: string[];
  passRate: { withItem: number; baseline: number | null; previous: number | null };
  blindComparison: {
    mode: 'baseline' | 'regression';
    itemWins: number;
    baselineWins: number;
    ties: number;
  } | null;
  usage: { totalTokens: number | null; durationSeconds: number | null };
  reportUrl: string | null;
}

interface EvalItemSummary {
  kind: string;
  framework: { name: string; version: string; url?: string };
  suite: { evalCount: number; sha256: string; path?: string; sourcePath?: string };
  latest: EvalRun;
  history: {
    iteration: number;
    date: string;
    itemVersion: string | null;
    evalsRun: number;
    passRateWithItem: number;
    passRateBaseline: number | null;
    totalTokens: number | null;
  }[];
}

export interface PrepareReleaseEvalInputsOptions {
  inputsFile: string;
  collectionId: string;
  knownCollectionIds?: readonly string[];
  items: PrepareReleaseEvalItem[];
  caseFiles: ReadonlyMap<string, Uint8Array>;
  repositoryUrl?: string;
  releaseTag?: string;
}

export interface PrepareReleaseEvalInputsResult {
  summary?: { schemaVersion: 1; items: Record<string, EvalItemSummary> };
  reportAssets: { fileName: string; bytes: Uint8Array }[];
  warnings: string[];
}

/**
 * Prepare optional evaluation summaries and report assets for a collection release.
 * @param options - Release inputs and the collection's planned item declarations.
 * @returns The summary, usable report assets, and non-blocking warnings.
 */
export async function prepareReleaseEvalInputs(
  options: PrepareReleaseEvalInputsOptions
): Promise<PrepareReleaseEvalInputsResult> {
  const inputsFile = path.resolve(options.inputsFile);
  const inputsDirectory = path.dirname(inputsFile);
  const rawInputs = await readJsonFile(inputsFile, 'eval inputs');
  if (!isRecord(rawInputs) || rawInputs.schemaVersion !== 1 || !isRecord(rawInputs.collections)) {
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
  const collectionInputs = Object.prototype.hasOwnProperty.call(rawInputs.collections, options.collectionId)
    ? rawInputs.collections[options.collectionId]
    : undefined;
  if (collectionInputs === undefined) {
    return { reportAssets: [], warnings };
  }
  if (!isRecord(collectionInputs)) {
    throw invalidInputs(`collection "${options.collectionId}" inputs must be an object`);
  }

  const inputEntries = Object.entries(collectionInputs);
  if (inputEntries.length === 0) {
    return { reportAssets: [], warnings };
  }
  const realInputsDirectory = await resolveRealPath(inputsDirectory, 'eval inputs directory');
  const plannedItems = new Map(options.items.map((item) => [item.id, item]));
  const resultItems = new Map<string, EvalItemSummary>();
  const reportAssets: PrepareReleaseEvalInputsResult['reportAssets'] = [];

  for (const [itemId, rawEntry] of inputEntries) {
    const item = plannedItems.get(itemId);
    if (!item) {
      throw new Error(`Eval inputs reference unknown item "${itemId}"`);
    }
    if (item.kind !== 'skill' || !isRecord(item.evals)
      || typeof item.evals.framework !== 'string'
      || typeof item.evals.sourcePath !== 'string'
      || (item.evals.path !== undefined && typeof item.evals.path !== 'string')) {
      throw invalidInputs(`Item "${itemId}" must be a skill with a valid evals declaration`);
    }

    const entry = parseItemInput(rawEntry, itemId);
    const caseBytes = options.caseFiles.get(itemId);
    if (caseBytes === undefined) {
      throw invalidInputs(`No planned cases file bytes are available for "${itemId}"`);
    }
    const itemSummary = 'summary' in entry
      ? await readSummaryInput(
        await resolveConfinedPath(
          realInputsDirectory,
          resolveInputPath(inputsDirectory, entry.summary, 'summary'),
          'summary'
        ),
        itemId
      )
      : await summarizeWorkspace({
        workspaceDir: await resolveConfinedPath(
          realInputsDirectory,
          resolveInputPath(inputsDirectory, entry.workspace, 'workspace'),
          'workspace'
        ),
        allowedDirectory: realInputsDirectory,
        casesBytes: caseBytes,
        itemId,
        harness: entry.harness,
        frameworkVersion: entry.frameworkVersion
      });

    const suite = { ...itemSummary.suite };
    delete suite.path;
    const normalizedItem: EvalItemSummary = {
      ...itemSummary,
      suite: {
        ...suite,
        ...(item.evals.path === undefined ? {} : { path: item.evals.path }),
        sourcePath: item.evals.sourcePath
      },
      latest: { ...itemSummary.latest, reportUrl: null }
    };
    validateItemSummary(normalizedItem);
    if (normalizedItem.kind !== 'skill' || normalizedItem.framework.name !== item.evals.framework) {
      throw new Error(`Eval summary framework for "${itemId}" does not match the declared eval framework`);
    }
    if (normalizedItem.suite.sha256 !== createHash('sha256').update(caseBytes).digest('hex')) {
      warnings.push(`eval results for "${itemId}" were measured on a different cases file`);
    }

    if (entry.report !== undefined) {
      const reportPath = resolveInputPath(inputsDirectory, entry.report, 'report');
      let realReportPath: string | undefined;
      try {
        realReportPath = await fs.realpath(reportPath);
      } catch (error) {
        if (isMissingFile(error)) {
          warnings.push(`Eval report for "${itemId}" is missing; reportUrl was cleared`);
        } else {
          warnings.push(`Eval report for "${itemId}" could not be resolved: ${errorMessage(error)}; reportUrl was cleared`);
        }
      }
      if (realReportPath !== undefined) {
        ensurePathWithinDirectory(realInputsDirectory, realReportPath, 'report');
        try {
          const reportStat = await fs.stat(realReportPath);
          if (reportStat.isFile()) {
            const reportBytes = await fs.readFile(realReportPath);
            if (reportBytes.byteLength < EVAL_REPORT_MIN_BYTES) {
              warnings.push(`Eval report for "${itemId}" is smaller than 1 KB; reportUrl was cleared`);
            } else {
              const fileName = `${options.collectionId}.${itemId}.eval-report.html`;
              reportAssets.push({ fileName, bytes: reportBytes });
              normalizedItem.latest.reportUrl = createReportUrl(options.repositoryUrl, options.releaseTag, fileName);
              if (normalizedItem.latest.reportUrl === null) {
                warnings.push(`Eval report for "${itemId}" was emitted but reportUrl is null; provide a GitHub origin and release tag`);
              }
            }
          } else {
            warnings.push(`Eval report for "${itemId}" is not a regular file; reportUrl was cleared`);
          }
        } catch (error) {
          warnings.push(`Eval report for "${itemId}" could not be read: ${errorMessage(error)}; reportUrl was cleared`);
        }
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

const parseItemInput = (value: unknown, itemId: string): SummaryEvalInput | SkillEvalInput => {
  if (!isRecord(value)) {
    throw invalidInputs(`Eval input for "${itemId}" must be an object`);
  }
  if (typeof value.summary === 'string') {
    if (value.format !== undefined || value.workspace !== undefined || value.harness !== undefined || value.frameworkVersion !== undefined) {
      throw invalidInputs(`Eval input for "${itemId}" cannot combine summary and format inputs`);
    }
    validateKeys(value, ['summary', 'report'], itemId);
    validateOptionalReport(value, itemId);
    return { summary: value.summary, ...(typeof value.report === 'string' ? { report: value.report } : {}) };
  }
  if (value.summary !== undefined) {
    throw invalidInputs(`Eval input for "${itemId}" summary must be a path`);
  }
  if (value.format !== SKILL_EVAL_FRAMEWORK) {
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
    workspace: value.workspace,
    harness: value.harness,
    frameworkVersion: value.frameworkVersion,
    ...(typeof value.report === 'string' ? { report: value.report } : {})
  };
};

const readSummaryInput = async (file: string, itemId: string): Promise<EvalItemSummary> => {
  const raw = await readJsonFile(file, `summary for "${itemId}"`);
  let summary = raw;
  if (isRecord(raw) && 'schemaVersion' in raw && isRecord(raw.items)) {
    if (raw.schemaVersion !== 1) {
      throw invalidInputs(`Summary at "${file}" has unsupported schemaVersion`);
    }
    if (!Object.prototype.hasOwnProperty.call(raw.items, itemId)) {
      throw invalidInputs(`Summary at "${file}" does not contain item "${itemId}"`);
    }
    summary = raw.items[itemId];
  }
  validateItemSummary(summary);
  return summary as EvalItemSummary;
};

const summarizeWorkspace = async (options: {
  workspaceDir: string;
  allowedDirectory: string;
  casesBytes: Uint8Array;
  itemId: string;
  harness: string;
  frameworkVersion: string;
}): Promise<EvalItemSummary> => {
  const casesBytes = options.casesBytes;
  let cases: unknown;
  try {
    cases = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(casesBytes)) as unknown;
  } catch (error) {
    throw invalidInputs(`Cases file is not valid JSON: ${errorMessage(error)}`);
  }
  if (!isRecord(cases) || !Array.isArray(cases.evals)) {
    throw invalidInputs('Cases file must contain an evals array');
  }
  const evalCount = cases.evals.filter((entry) =>
    isRecord(entry) && Array.isArray(entry.expectations) && entry.expectations.length > 0
  ).length;
  const workspacePath = await resolveConfinedPath(options.allowedDirectory, options.workspaceDir, 'workspace');
  const iterations = await readIterations(workspacePath, options.allowedDirectory);
  if (iterations.length === 0) {
    throw invalidInputs('No iterations found');
  }
  const history = iterations.map((entry) => buildHistory(entry, iterations));
  const latest = iterations.at(-1);
  if (!latest) {
    throw invalidInputs('No iterations found after filtering');
  }

  const summary: EvalItemSummary = {
    kind: 'skill',
    framework: {
      name: SKILL_EVAL_FRAMEWORK,
      version: options.frameworkVersion,
      url: SKILL_EVAL_URL
    },
    suite: {
      evalCount,
      sha256: createHash('sha256').update(casesBytes).digest('hex')
    },
    latest: buildRun(latest, iterations, options.harness),
    history
  };
  summary.latest.passRate = {
    withItem: roundRate(summary.latest.passRate.withItem),
    baseline: roundNullable(summary.latest.passRate.baseline),
    previous: roundNullable(summary.latest.passRate.previous)
  };
  summary.history = summary.history.map((entry) => ({
    ...entry,
    passRateWithItem: roundRate(entry.passRateWithItem),
    passRateBaseline: roundNullable(entry.passRateBaseline)
  }));
  validateItemSummary(summary);
  return summary;
};

interface SkillEvalIteration {
  iteration: number;
  benchmark: Record<string, unknown>;
  config?: unknown;
  usage?: unknown;
}

const readIterations = async (workspaceDir: string, allowedDirectory: string): Promise<SkillEvalIteration[]> => {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(workspaceDir, { withFileTypes: true });
  } catch (error) {
    throw invalidInputs(`Cannot read skill-eval workspace at "${workspaceDir}": ${errorMessage(error)}`);
  }
  const iterationNumbers = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => /^iteration-(0|[1-9]\d*)$/.exec(entry.name)?.[1])
    .filter((value): value is string => value !== undefined)
    .map(Number)
    .filter((iteration) => Number.isSafeInteger(iteration));
  // Node 18 is the supported runtime; Array.prototype.toSorted is unavailable there.
  iterationNumbers.sort((left, right) => left - right);
  const iterations: SkillEvalIteration[] = [];
  for (const iteration of iterationNumbers) {
    const directory = await resolveConfinedPath(
      allowedDirectory,
      path.join(workspaceDir, `iteration-${iteration}`),
      `iteration-${iteration}`
    );
    const benchmarkPath = path.join(directory, 'benchmark.json');
    if (!await fileExists(benchmarkPath)) {
      throw Object.assign(invalidInputs(`iteration-${iteration} has no benchmark.json in ${directory}`), { code: 'FS.NOT_FOUND' });
    }
    const safeBenchmarkPath = await resolveConfinedPath(
      allowedDirectory,
      benchmarkPath,
      `iteration-${iteration} benchmark`
    );
    const benchmark = await readJsonFile(safeBenchmarkPath, `iteration-${iteration} benchmark`);
    if (!isRecord(benchmark)) {
      throw invalidInputs(`Iteration ${iteration}: benchmark must be an object`);
    }
    const configPath = path.join(directory, 'iteration_config.json');
    const usagePath = path.join(directory, 'usage_summary.json');
    const hasConfig = await fileExists(configPath);
    const hasUsage = await fileExists(usagePath);
    iterations.push({
      iteration,
      benchmark,
      ...(hasConfig
        ? {
          config: await readJsonFile(
            await resolveConfinedPath(allowedDirectory, configPath, `iteration-${iteration} config`),
            `iteration-${iteration} config`
          )
        }
        : {}),
      ...(hasUsage
        ? {
          usage: await readJsonFile(
            await resolveConfinedPath(allowedDirectory, usagePath, `iteration-${iteration} usage`),
            `iteration-${iteration} usage`
          )
        }
        : {})
    });
  }
  return iterations;
};

const buildRun = (
  entry: SkillEvalIteration,
  iterations: SkillEvalIteration[],
  harness: string
): EvalRun => {
  const metadata = entry.benchmark.metadata;
  if (!isRecord(metadata) || typeof metadata.timestamp !== 'string' || !Array.isArray(metadata.evals_run)) {
    throw invalidIteration(entry.iteration, 'metadata timestamp and evals_run are required');
  }
  const rates = passRates(entry, iterations);
  const comparisons = isRecord(entry.benchmark.comparisons) ? entry.benchmark.comparisons : {};
  const runSummary = isRecord(entry.benchmark.run_summary) ? entry.benchmark.run_summary : {};
  const usage = isRecord(entry.usage) && isRecord(entry.usage.session) ? entry.usage.session : {};
  const runModels = runSummary.models;
  const models = runModels === null || runModels === undefined
    || (Array.isArray(runModels) && runModels.length === 0)
    ? (usage.models ?? [])
    : runModels;
  if (!Array.isArray(models) || !models.every((model) => typeof model === 'string')) {
    throw invalidIteration(entry.iteration, 'models must be an array of strings');
  }
  const totalTokens = (usage.total_tokens ?? null) as number | null;
  const durationSeconds = usage.total_api_duration_ms === undefined
    ? null
    : (typeof usage.total_api_duration_ms === 'number'
      ? usage.total_api_duration_ms / 1000
      : Number.NaN);
  const result: EvalRun = {
    iteration: entry.iteration,
    date: metadata.timestamp,
    evalsRun: metadata.evals_run.length,
    harness,
    models,
    passRate: rates,
    blindComparison: comparison(comparisons, 'current_wins', 'previous_wins', 'regression_ties', 'regression')
      ?? comparison(comparisons, 'current_skill_wins', 'without_skill_wins', 'ties', 'baseline')
      ?? null,
    usage: {
      totalTokens,
      durationSeconds
    },
    reportUrl: null
  };
  return result;
};

const buildHistory = (
  entry: SkillEvalIteration,
  iterations: SkillEvalIteration[]
): EvalItemSummary['history'][number] => {
  const metadata = entry.benchmark.metadata;
  if (!isRecord(metadata) || typeof metadata.timestamp !== 'string' || !Array.isArray(metadata.evals_run)) {
    throw invalidIteration(entry.iteration, 'metadata timestamp and evals_run are required');
  }
  const usage = isRecord(entry.usage) && isRecord(entry.usage.session) ? entry.usage.session : {};
  validateUsage(entry.iteration, usage);
  const rates = passRates(entry, iterations);
  const itemVersion = metadata.skill_version ?? null;
  const totalTokens = usage.total_tokens ?? null;
  if ((itemVersion !== null && typeof itemVersion !== 'string')
    || (totalTokens !== null && typeof totalTokens !== 'number')) {
    throw invalidIteration(entry.iteration, 'history metadata and usage values are invalid');
  }
  return {
    iteration: entry.iteration,
    date: metadata.timestamp,
    itemVersion,
    evalsRun: metadata.evals_run.length,
    passRateWithItem: rates.withItem,
    passRateBaseline: rates.baseline,
    totalTokens
  };
};

const passRates = (
  entry: SkillEvalIteration,
  iterations: SkillEvalIteration[]
): { withItem: number; baseline: number | null; previous: number | null } => {
  const runSummary = isRecord(entry.benchmark.run_summary) ? entry.benchmark.run_summary : {};
  const current = nestedMean(runSummary, 'current_skill');
  if (current === undefined) {
    throw invalidIteration(entry.iteration, 'missing current skill pass rate');
  }
  if (!hasRuns(entry.benchmark, 'current_skill')) {
    throw invalidIteration(entry.iteration, 'no current_skill runs in benchmark');
  }

  let baseline: number | null = null;
  const direct = nestedMean(runSummary, 'without_skill');
  if (direct !== undefined && hasRuns(entry.benchmark, 'without_skill')) {
    baseline = direct;
  } else {
    const baselineIteration = isRecord(entry.config) ? entry.config.baseline_iteration : undefined;
    const baselineEntry = iterations.find((candidate) => candidate.iteration === baselineIteration);
    if (baselineEntry) {
      const baselineSummary = isRecord(baselineEntry.benchmark.run_summary) ? baselineEntry.benchmark.run_summary : {};
      const value = nestedMean(baselineSummary, 'without_skill');
      if (value !== undefined && hasRuns(baselineEntry.benchmark, 'without_skill')) {
        baseline = value;
      }
    }
  }
  const previous = nestedMean(runSummary, 'previous_skill');
  const previousRate = previous !== undefined && hasRuns(entry.benchmark, 'previous_skill') ? previous : null;
  if ([current, baseline, previousRate].some((value) =>
    value !== null && (!Number.isFinite(value) || value < 0 || value > 1))) {
    throw invalidIteration(entry.iteration, 'pass rates must be finite numbers between 0 and 1');
  }
  return { withItem: current, baseline, previous: previousRate };
};

const roundRate = (value: number): number => Math.round(value * 10_000) / 10_000;
const roundNullable = (value: number | null): number | null => value === null ? null : roundRate(value);
const validateUsage = (iteration: number, usage: Record<string, unknown>): void => {
  const tokens = usage.total_tokens;
  const duration = usage.total_api_duration_ms;
  if ((tokens !== undefined && tokens !== null && (typeof tokens !== 'number' || !Number.isFinite(tokens)))
    || (duration !== undefined && (typeof duration !== 'number' || !Number.isFinite(duration)))) {
    throw invalidIteration(iteration, 'usage values must be finite numbers');
  }
};

const nestedMean = (source: Record<string, unknown>, key: string): number | undefined => {
  const item = source[key];
  if (!isRecord(item) || !isRecord(item.pass_rate) || typeof item.pass_rate.mean !== 'number') {
    return undefined;
  }
  return item.pass_rate.mean;
};

const hasRuns = (benchmark: Record<string, unknown>, configuration: string): boolean =>
  Array.isArray(benchmark.runs)
  && benchmark.runs.some((run) => isRecord(run) && run.configuration === configuration);

const comparison = (
  source: Record<string, unknown>,
  skillKey: string,
  otherKey: string,
  tiesKey: string,
  mode: 'baseline' | 'regression'
): EvalRun['blindComparison'] | undefined => {
  const itemWins = source[skillKey];
  const baselineWins = source[otherKey];
  const ties = source[tiesKey];
  if ([itemWins, baselineWins, ties].every((value) => typeof value === 'number')) {
    return { mode, itemWins: itemWins as number, baselineWins: baselineWins as number, ties: ties as number };
  }
  return undefined;
};

const validateItemSummary = (value: unknown): void => {
  if (!isRecord(value)) {
    throw invalidSummary('summary item must be an object');
  }

  if (typeof value.kind !== 'string' || !PRIMITIVE_KINDS.has(value.kind)) {
    throw invalidSummary('summary kind must be a valid primitive kind');
  }
  if (!isRecord(value.framework)) {
    throw invalidSummary('summary framework must be an object');
  }

  if (!nonEmptyString(value.framework.name) || !nonEmptyString(value.framework.version)) {
    throw invalidSummary('framework.name and framework.version must be non-empty strings');
  }
  if (value.framework.url !== undefined && !isHttpsUrl(value.framework.url)) {
    throw invalidSummary('framework.url must be an HTTPS URL');
  }
  if (!isRecord(value.suite)
    || !Number.isSafeInteger(value.suite.evalCount) || (value.suite.evalCount as number) < 0
    || !nonEmptyString(value.suite.sha256)) {
    throw invalidSummary('suite must contain a non-negative evalCount and non-empty sha256');
  }

  if (value.suite.path !== undefined && !isSafeSuitePath(value.suite.path)) {
    throw invalidSummary('suite.path must be a safe bundle-relative path');
  }
  if (value.suite.sourcePath !== undefined && !isSafeSuitePath(value.suite.sourcePath)) {
    throw invalidSummary('suite.sourcePath must be a safe repo-relative path');
  }
  validateRun(value.latest);
  if (!Array.isArray(value.history)) {
    throw invalidSummary('history must be an array');
  }
  value.history.forEach((entry) => validateHistory(entry));
};

const validateRun = (value: unknown): void => {
  if (!isRecord(value)) {
    throw invalidSummary('latest must be an object');
  }

  if (!isNonNegativeInteger(value.iteration) || typeof value.date !== 'string'
    || !isNonNegativeInteger(value.evalsRun) || typeof value.harness !== 'string'
    || !Array.isArray(value.models) || !value.models.every((model) => typeof model === 'string')) {
    throw invalidSummary('latest contains invalid run metadata');
  }
  if (!isRecord(value.passRate)) {
    throw invalidSummary('latest.passRate must be an object');
  }

  if (!isPassRate(value.passRate.withItem) || !isNullablePassRate(value.passRate.baseline)
    || !isNullablePassRate(value.passRate.previous)) {
    throw invalidSummary('latest.passRate contains invalid rates');
  }
  if (value.blindComparison !== null && (!isRecord(value.blindComparison)
    || (value.blindComparison.mode !== 'baseline' && value.blindComparison.mode !== 'regression')
    || !isNonNegativeInteger(value.blindComparison.itemWins)
    || !isNonNegativeInteger(value.blindComparison.baselineWins)
    || !isNonNegativeInteger(value.blindComparison.ties))) {
    throw invalidSummary('latest.blindComparison must be valid comparison counts or null');
  }
  if (!isRecord(value.usage) || !isNullableNonNegative(value.usage.totalTokens)
    || !isNullableNonNegativeNumber(value.usage.durationSeconds)) {
    throw invalidSummary('latest.usage must contain non-negative or null usage values');
  }

  if (value.reportUrl !== null && typeof value.reportUrl !== 'string') {
    throw invalidSummary('latest.reportUrl must be a string or null');
  }
  if (value.activation !== undefined && value.activation !== null) {
    validateActivation(value.activation);
  }
  if (value.trials !== undefined) {
    validateTrials(value.trials);
  }
};

const validateHistory = (value: unknown): void => {
  if (!isRecord(value)) {
    throw invalidSummary('history entry must be an object');
  }
  if (!isNonNegativeInteger(value.iteration) || typeof value.date !== 'string'
    || (value.itemVersion !== null && typeof value.itemVersion !== 'string')
    || !isNonNegativeInteger(value.evalsRun) || !isPassRate(value.passRateWithItem)
    || !isNullablePassRate(value.passRateBaseline) || !isNullableNonNegative(value.totalTokens)) {
    throw invalidSummary('history entry contains invalid values');
  }
};

const validateActivation = (value: unknown): void => {
  if (!isRecord(value)) {
    throw invalidSummary('latest.activation must be an object or null');
  }

  for (const field of ['shouldTrigger', 'shouldNotTrigger']) {
    const counts = value[field];
    if (!isRecord(counts)) {
      throw invalidSummary(`latest.activation.${field} must contain valid counts`);
    }

    if (!isNonNegativeInteger(counts.total) || !isNonNegativeInteger(counts.triggered)
      || counts.triggered > counts.total) {
      throw invalidSummary(`latest.activation.${field} must contain valid counts`);
    }
  }
};

const validateTrials = (value: unknown): void => {
  if (!isRecord(value) || !isNonNegativeInteger(value.count) || value.count < 2) {
    throw invalidSummary('latest.trials.count must be an integer >= 2');
  }

  validateRange(value.passRateWithItem, false, 'latest.trials.passRateWithItem');
  validateRange(value.passRateBaseline, true, 'latest.trials.passRateBaseline');
};

const validateRange = (value: unknown, nullable: boolean, label: string): void => {
  if (nullable && value === null) {
    return;
  }
  if (!isRecord(value)) {
    throw invalidSummary(`${label} must be an object${nullable ? ' or null' : ''}`);
  }

  if (!isPassRate(value.min) || !isPassRate(value.max) || value.min > value.max) {
    throw invalidSummary(`${label} must contain a valid min/max range`);
  }
};

const validateKeys = (value: Record<string, unknown>, allowed: string[], label: string): void => {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw invalidInputs(`Eval input for "${label}" contains unsupported fields: ${unknown.join(', ')}`);
  }
};

const readJsonFile = async (file: string, label: string): Promise<unknown> => {
  let contents: string;
  try {
    contents = await fs.readFile(file, 'utf8');
  } catch (error) {
    throw filesystemError(`Cannot read ${label} at "${file}": ${errorMessage(error)}`, error);
  }
  try {
    return JSON.parse(contents) as unknown;
  } catch (error) {
    throw invalidInputs(`${label} at "${file}" is not valid JSON: ${errorMessage(error)}`);
  }
};

const resolveRealPath = async (file: string, label: string): Promise<string> => {
  try {
    return await fs.realpath(file);
  } catch (error) {
    throw filesystemError(`Cannot resolve ${label} at "${file}": ${errorMessage(error)}`, error);
  }
};

const resolveConfinedPath = async (directory: string, file: string, label: string): Promise<string> => {
  const resolved = await resolveRealPath(file, label);
  ensurePathWithinDirectory(directory, resolved, label);
  return resolved;
};

const ensurePathWithinDirectory = (directory: string, file: string, label: string): void => {
  const relative = path.relative(directory, file);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw invalidInputs(`${label} path escapes its allowed directory`);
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

const createReportUrl = (
  repositoryUrl: string | undefined,
  releaseTag: string | undefined,
  fileName: string
): string | null => {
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

const isSafeSuitePath = (value: unknown): boolean =>
  typeof value === 'string' && value.length > 0 && !value.startsWith('/') && !value.includes('\\')
  && !/^[a-z]:/i.test(value) && !value.split('/').some((part) => part === '' || part === '.' || part === '..');

// Keep in sync with eval-summary.schema.json in packages/core.
export const EVAL_FRAMEWORK_HTTPS_URL_PATTERN =
  '^(?=[\\x21-\\x7e]+(?![\\s\\S]))[hH][tT][tT][pP][sS]://(?:\\[[0-9A-Fa-f:.]+\\]|[^\\s/@:?#\\\\]+)'
  + '(?::(?:0*[0-9]{1,4}|0*[1-5][0-9]{4}|0*6[0-4][0-9]{3}|0*65[0-4][0-9]{2}|0*655[0-2][0-9]|0*6553[0-5]))?(?:[/?#][^\\s]*)?(?![\\s\\S])';
const evalFrameworkHttpsUrl = new RegExp(EVAL_FRAMEWORK_HTTPS_URL_PATTERN);

const isHttpsUrl = (value: unknown): boolean => {
  if (typeof value !== 'string' || !evalFrameworkHttpsUrl.test(value)) {
    return false;
  }
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const nonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const isNonNegativeInteger = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isPassRate = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
const isNullablePassRate = (value: unknown): value is number | null => value === null || isPassRate(value);
const isNullableNonNegative = (value: unknown): value is number | null => value === null || isNonNegativeInteger(value);
const isNullableNonNegativeNumber = (value: unknown): value is number | null =>
  value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);

const invalidIteration = (iteration: number, detail: string): Error =>
  invalidInputs(`Iteration ${iteration}: ${detail}`);

const invalidInputs = (message: string): Error => new Error(message);
// Mirrors the `FS.NOT_FOUND` / `FS.READ_FAILED` codes of the packages implementation.
const filesystemError = (message: string, cause: unknown): Error =>
  Object.assign(new Error(message), { code: isMissingFile(cause) ? 'FS.NOT_FOUND' : 'FS.READ_FAILED', cause });
const invalidSummary = (message: string): Error => new Error(`Invalid eval summary: ${message}`);
const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);
const isMissingFile = (error: unknown): boolean =>
  isRecord(error) && 'code' in error && error.code === 'ENOENT';

const fileExists = async (file: string): Promise<boolean> => {
  try {
    await fs.access(file);
    return true;
  } catch (error) {
    if (isMissingFile(error)) {
      return false;
    }
    throw error;
  }
};
