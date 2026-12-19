import {
  RegistryError,
} from '../registry-error';
import type {
  EvalHistoryEntry,
  EvalItemSummary,
  EvalRunSummary,
} from './types';
import {
  validateEvalSummary,
} from './validate-eval-summary';

export const aggregateTrials = (trials: EvalItemSummary[]): EvalItemSummary => {
  if (trials.length === 0) {
    throw new RegistryError({ code: 'EVAL.INVALID_WORKSPACE', message: 'No trials provided' });
  }
  for (const trial of trials) {
    try {
      validateEvalSummary({ schemaVersion: 1, items: { trial } });
    } catch (error) {
      throw new RegistryError({ code: 'EVAL.INVALID_WORKSPACE', message: 'Invalid trial summary', cause: error });
    }
  }
  if (trials.length === 1) {
    return roundSummary(trials[0]);
  }
  const first = trials[0];
  for (const trial of trials.slice(1)) {
    if (trial.latest.iteration !== first.latest.iteration
      || trial.latest.evalsRun !== first.latest.evalsRun
      || trial.kind !== first.kind
      || trial.framework.name !== first.framework.name
      || trial.framework.version !== first.framework.version
      || trial.framework.url !== first.framework.url
      || trial.suite.evalCount !== first.suite.evalCount
      || trial.suite.sha256 !== first.suite.sha256
      || trial.suite.path !== first.suite.path
      || trial.suite.sourcePath !== first.suite.sourcePath
      || trial.latest.harness !== first.latest.harness
      || trial.latest.reportUrl !== first.latest.reportUrl
      || !sameActivation(trial.latest.activation, first.latest.activation)
      || trial.latest.blindComparison?.mode !== first.latest.blindComparison?.mode) {
      throw new RegistryError({ code: 'EVAL.INVALID_WORKSPACE', message: 'Trial metadata does not match' });
    }
  }
  const latest = aggregateRuns(trials.map((trial) => trial.latest));
  const history = aggregateHistories(trials.map((trial) => trial.history));
  return roundSummary({ ...first, latest, history });
};

const sameActivation = (a: EvalRunSummary['activation'], b: EvalRunSummary['activation']): boolean => {
  if (a == null || b == null) {
    return a === b;
  }
  return a.shouldTrigger.total === b.shouldTrigger.total
    && a.shouldTrigger.triggered === b.shouldTrigger.triggered
    && a.shouldNotTrigger.total === b.shouldNotTrigger.total
    && a.shouldNotTrigger.triggered === b.shouldNotTrigger.triggered;
};

const aggregateRuns = (runs: EvalRunSummary[]): EvalRunSummary => {
  const first = runs[0];
  const withItem = runs.reduce((sum, run) => sum + run.passRate.withItem, 0) / runs.length;
  const baseline = meanNullable(runs.map((run) => run.passRate.baseline));
  const previous = meanNullable(runs.map((run) => run.passRate.previous));
  const blind = runs.every((run) => run.blindComparison !== null)
    ? {
      mode: first.blindComparison?.mode ?? 'baseline',
      itemWins: runs.reduce((sum, run) => sum + (run.blindComparison?.itemWins ?? 0), 0),
      baselineWins: runs.reduce((sum, run) => sum + (run.blindComparison?.baselineWins ?? 0), 0),
      ties: runs.reduce((sum, run) => sum + (run.blindComparison?.ties ?? 0), 0)
    }
    : null;
  const rates = runs.map((run) => run.passRate.withItem);
  const withoutRates = runs.map((run) => run.passRate.baseline);
  const knownWithoutRates = withoutRates.filter((rate): rate is number => rate !== null);
  return {
    ...first,
    date: latestDate(runs.map((run) => run.date)),
    models: [...new Set(runs.flatMap((run) => run.models))].toSorted(),
    passRate: { withItem, baseline, previous },
    blindComparison: blind,
    usage: {
      totalTokens: sumNullable(runs.map((run) => run.usage.totalTokens)),
      durationSeconds: sumNullable(runs.map((run) => run.usage.durationSeconds))
    },
    trials: {
      count: runs.length,
      passRateWithItem: { min: Math.min(...rates), max: Math.max(...rates) },
      passRateBaseline: baseline === null
        ? null
        : {
          min: Math.min(...knownWithoutRates),
          max: Math.max(...knownWithoutRates)
        }
    }
  };
};

const aggregateHistories = (histories: EvalHistoryEntry[][]): EvalHistoryEntry[] => {
  const iterations = [...new Set(histories.flatMap((history) => history.map((entry) => entry.iteration)))].toSorted((a, b) => a - b);
  return iterations.map((iteration) => {
    const entries = histories.map((history) => history.find((entry) => entry.iteration === iteration));
    if (entries.includes(undefined)) {
      throw new RegistryError({
        code: 'EVAL.INVALID_WORKSPACE',
        message: `Not all trials have history entry for iteration ${iteration}`
      });
    }
    const values = entries as EvalHistoryEntry[];
    if (values.some((entry) => entry.itemVersion !== values[0].itemVersion || entry.evalsRun !== values[0].evalsRun)) {
      throw new RegistryError({
        code: 'EVAL.INVALID_WORKSPACE',
        message: `Trial metadata does not match for history iteration ${iteration}`
      });
    }
    const withItem = values.map((entry) => entry.passRateWithItem);
    const baseline = values.map((entry) => entry.passRateBaseline);
    return {
      ...values[0],
      date: latestDate(values.map((entry) => entry.date)),
      passRateWithItem: withItem.reduce((sum, value) => sum + value, 0) / withItem.length,
      passRateBaseline: meanNullable(baseline),
      totalTokens: sumNullable(values.map((entry) => entry.totalTokens))
    };
  });
};

const meanNullable = (values: (number | null)[]): number | null =>
  values.every((value): value is number => value !== null)
    ? values.reduce((sum, value) => sum + value, 0) / values.length
    : null;

const roundRate = (value: number): number => Math.round(value * 10_000) / 10_000;
const roundNullable = (value: number | null): number | null => value === null ? null : roundRate(value);
const roundSummary = (item: EvalItemSummary): EvalItemSummary => {
  const trials = item.latest.trials;
  return {
    ...item,
    latest: {
      ...item.latest,
      passRate: {
        withItem: roundRate(item.latest.passRate.withItem),
        baseline: roundNullable(item.latest.passRate.baseline),
        previous: roundNullable(item.latest.passRate.previous)
      },
      ...(trials === undefined
        ? {}
        : {
          trials: {
            ...trials,
            passRateWithItem: { min: roundRate(trials.passRateWithItem.min), max: roundRate(trials.passRateWithItem.max) },
            passRateBaseline: trials.passRateBaseline === null
              ? null
              : {
                min: roundRate(trials.passRateBaseline.min), max: roundRate(trials.passRateBaseline.max)
              }
          }
        })
    },
    history: item.history.map((entry) => ({
      ...entry,
      passRateWithItem: roundRate(entry.passRateWithItem),
      passRateBaseline: roundNullable(entry.passRateBaseline)
    }))
  };
};
const latestDate = (dates: string[]): string => dates.reduce((latest, date) =>
  Date.parse(date) > Date.parse(latest) ? date : latest);
const sumNullable = (values: (number | null)[]): number | null =>
  values.every((value): value is number => value !== null)
    ? values.reduce((sum, value) => sum + value, 0)
    : null;
