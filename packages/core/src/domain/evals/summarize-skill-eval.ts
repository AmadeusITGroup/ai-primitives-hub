import {
  RegistryError,
} from '../registry-error';
import {
  isRecord,
} from './guards';
import type {
  EvalHistoryEntry,
  EvalItemSummary,
  EvalRunSummary,
  SkillEvalIterationInput,
  SummarizeSkillEvalInput,
} from './types';
import {
  validateActivationData,
} from './validate-eval-summary';

/* eslint-disable @typescript-eslint/naming-convention -- input keys mirror skill-eval JSON */
interface Benchmark {
  metadata?: { timestamp?: string; evals_run?: unknown[]; skill_version?: string };
  runs?: { configuration?: string }[];
  run_summary?: {
    current_skill?: { pass_rate?: { mean?: number } };
    without_skill?: { pass_rate?: { mean?: number } };
    previous_skill?: { pass_rate?: { mean?: number } };
    models?: string[];
  };
  comparisons?: Record<string, unknown>;
}

interface IterationConfig {
  baseline_iteration?: number;
}

interface Usage {
  session?: { models?: string[]; total_tokens?: number; total_api_duration_ms?: number };
}
/* eslint-enable @typescript-eslint/naming-convention */

/**
 * Ensure repeated trials selected the same cases for each iteration.
 * @param trials
 */
export function assertTrialCaseSets(trials: SkillEvalIterationInput[][]): void {
  const first = trials[0] ?? [];
  for (const trial of trials.slice(1)) {
    for (const entry of trial) {
      const other = first.find((candidate) => candidate.iteration === entry.iteration);
      if (!other) {
        continue;
      }
      const left = benchmarkOf(entry).metadata?.evals_run;
      const right = benchmarkOf(other).metadata?.evals_run;
      if (!Array.isArray(left) || !Array.isArray(right)) {
        throw invalidIteration(entry.iteration, 'metadata evals_run is required');
      }
      const ids = new Set(right);
      if (new Set(left).size !== ids.size || left.some((id) => !ids.has(id))) {
        throw invalidIteration(entry.iteration, 'trial case ids do not match');
      }
    }
  }
}

/**
 * Convert one workspace to a full-precision trial for final aggregation.
 * @param input
 */
export function summarizeSkillEval(input: SummarizeSkillEvalInput): EvalItemSummary {
  const iterations = input.iterations
    .filter((entry) => input.upToIteration === undefined || entry.iteration <= input.upToIteration)
    .toSorted((left, right) => left.iteration - right.iteration);
  if (iterations.length === 0) {
    throw new RegistryError({ code: 'EVAL.INVALID_WORKSPACE', message: 'No iterations found' });
  }
  const history = iterations.map((entry) => buildHistory(entry, iterations));
  const latest = iterations.at(-1);
  if (!latest) {
    throw new RegistryError({ code: 'EVAL.INVALID_WORKSPACE', message: 'No iterations found after filtering' });
  }
  return {
    kind: input.kind,
    framework: input.framework,
    suite: input.suite,
    latest: buildRun(latest, iterations, input.harness, input.reportUrl, input.activation),
    history
  };
}

const benchmarkOf = (entry: SkillEvalIterationInput): Benchmark => {
  if (!isRecord(entry.benchmark)) {
    throw invalidIteration(entry.iteration, 'benchmark must be an object');
  }
  if (!Array.isArray(entry.benchmark.runs)) {
    throw invalidIteration(entry.iteration, 'benchmark runs must be an array');
  }
  const session = isRecord(entry.usage) && isRecord(entry.usage.session) ? entry.usage.session : undefined;
  const runSummary = isRecord(entry.benchmark.run_summary) ? entry.benchmark.run_summary : undefined;
  for (const models of [runSummary?.models, session?.models]) {
    if (models !== undefined && (!Array.isArray(models) || !models.every((model) => typeof model === 'string'))) {
      throw invalidIteration(entry.iteration, 'models must be an array of strings');
    }
  }
  if (session) {
    const tokens = session.total_tokens;
    const duration = session.total_api_duration_ms;
    if ((tokens !== undefined && tokens !== null && (typeof tokens !== 'number' || !Number.isFinite(tokens)))
      || (duration !== undefined && (typeof duration !== 'number' || !Number.isFinite(duration)))) {
      throw invalidIteration(entry.iteration, 'usage values must be finite numbers');
    }
  }
  return entry.benchmark;
};

const passRates = (
  entry: SkillEvalIterationInput,
  iterations: SkillEvalIterationInput[]
): { withItem: number; baseline: number | null; previous: number | null } => {
  const benchmark = benchmarkOf(entry);
  const current = benchmark.run_summary?.current_skill?.pass_rate?.mean;
  if (typeof current !== 'number') {
    throw invalidIteration(entry.iteration, 'missing current skill pass rate');
  }
  if (!hasRuns(benchmark, 'current_skill')) {
    throw invalidIteration(entry.iteration, 'no current_skill runs in benchmark');
  }

  let baseline: number | null = null;
  const direct = benchmark.run_summary?.without_skill?.pass_rate?.mean;
  if (typeof direct === 'number' && hasRuns(benchmark, 'without_skill')) {
    baseline = direct;
  } else {
    const baselineIteration = (entry.config as IterationConfig | undefined)?.baseline_iteration;
    const baselineEntry = iterations.find((candidate) => candidate.iteration === baselineIteration);
    if (baselineEntry) {
      const base = benchmarkOf(baselineEntry);
      const value = base.run_summary?.without_skill?.pass_rate?.mean;
      if (typeof value === 'number' && hasRuns(base, 'without_skill')) {
        baseline = value;
      }
    }
  }
  const previousValue = benchmark.run_summary?.previous_skill?.pass_rate?.mean;
  const previous = typeof previousValue === 'number' && hasRuns(benchmark, 'previous_skill') ? previousValue : null;
  if ([current, baseline, previous].some((value) =>
    value !== null && (!Number.isFinite(value) || value < 0 || value > 1))) {
    throw invalidIteration(entry.iteration, 'pass rates must be finite numbers between 0 and 1');
  }
  return { withItem: current, baseline, previous };
};

const buildRun = (
  entry: SkillEvalIterationInput,
  iterations: SkillEvalIterationInput[],
  harness: string,
  reportUrl: string | null,
  activationInput?: unknown
): EvalRunSummary => {
  const benchmark = benchmarkOf(entry);
  const metadata = benchmark.metadata;
  if (!metadata || typeof metadata.timestamp !== 'string' || !Array.isArray(metadata.evals_run)) {
    throw invalidIteration(entry.iteration, 'metadata timestamp and evals_run are required');
  }
  const usage = isRecord(entry.usage) ? entry.usage as Usage : undefined;
  const rates = passRates(entry, iterations);
  const comparisons = benchmark.comparisons ?? {};
  const regression = comparison(comparisons, 'current_wins', 'previous_wins', 'regression_ties', 'regression');
  const baseline = comparison(comparisons, 'current_skill_wins', 'without_skill_wins', 'ties', 'baseline');
  const models = benchmark.run_summary?.models?.length
    ? benchmark.run_summary.models
    : usage?.session?.models ?? [];
  const result: EvalRunSummary = {
    iteration: entry.iteration,
    date: metadata.timestamp,
    evalsRun: metadata.evals_run.length,
    harness,
    models,
    passRate: rates,
    blindComparison: regression ?? baseline ?? null,
    usage: {
      totalTokens: usage?.session?.total_tokens ?? null,
      durationSeconds: usage?.session?.total_api_duration_ms === undefined
        ? null
        : usage.session.total_api_duration_ms / 1000
    },
    reportUrl
  };
  if (activationInput !== undefined) {
    result.activation = validateActivationData(activationInput);
  }
  return result;
};

const buildHistory = (entry: SkillEvalIterationInput, iterations: SkillEvalIterationInput[]): EvalHistoryEntry => {
  const benchmark = benchmarkOf(entry);
  const metadata = benchmark.metadata;
  if (!metadata || typeof metadata.timestamp !== 'string' || !Array.isArray(metadata.evals_run)) {
    throw invalidIteration(entry.iteration, 'metadata timestamp and evals_run are required');
  }
  const usage = isRecord(entry.usage) ? entry.usage as Usage : undefined;
  const rates = passRates(entry, iterations);
  return {
    iteration: entry.iteration,
    date: metadata.timestamp,
    itemVersion: metadata.skill_version ?? null,
    evalsRun: metadata.evals_run.length,
    passRateWithItem: rates.withItem,
    passRateBaseline: rates.baseline,
    totalTokens: usage?.session?.total_tokens ?? null
  };
};

const comparison = (
  source: Record<string, unknown>,
  skillKey: string,
  otherKey: string,
  tiesKey: string,
  mode: 'baseline' | 'regression'
): EvalRunSummary['blindComparison'] | undefined => {
  const itemWins = source[skillKey];
  const baselineWins = source[otherKey];
  const ties = source[tiesKey];
  if ([itemWins, baselineWins, ties].every((value) => typeof value === 'number')) {
    return { mode, itemWins: itemWins as number, baselineWins: baselineWins as number, ties: ties as number };
  }
  return undefined;
};

const hasRuns = (benchmark: Benchmark, configuration: string): boolean =>
  benchmark.runs?.some((run) => isRecord(run) && run.configuration === configuration) ?? false;

const invalidIteration = (iteration: number, detail: string): RegistryError =>
  new RegistryError({ code: 'EVAL.INVALID_WORKSPACE', message: `Iteration ${iteration}: ${detail}` });
