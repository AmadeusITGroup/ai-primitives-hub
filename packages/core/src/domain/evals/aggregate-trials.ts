import {
  RegistryError,
} from '../registry-error';
import type {
  EvalHistoryEntry,
  EvalItemSummary,
  EvalRunSummary,
} from './types';

export const aggregateTrials = (trials: EvalItemSummary[]): EvalItemSummary => {
  if (trials.length === 0) {
    throw new RegistryError({ code: 'EVALS.INVALID_WORKSPACE', message: 'No trials provided' });
  }
  if (trials.length === 1) {
    return trials[0];
  }
  const first = trials[0];
  for (const trial of trials.slice(1)) {
    if (trial.latest.iteration !== first.latest.iteration
      || trial.latest.evalsRun !== first.latest.evalsRun
      || trial.suite.sha256 !== first.suite.sha256
      || trial.latest.blindComparison?.mode !== first.latest.blindComparison?.mode) {
      throw new RegistryError({ code: 'EVALS.INVALID_WORKSPACE', message: 'Trial metadata does not match' });
    }
  }
  const latest = aggregateRuns(trials.map((trial) => trial.latest));
  const history = aggregateHistories(trials.map((trial) => trial.history));
  return { ...first, latest, history };
};

const aggregateRuns = (runs: EvalRunSummary[]): EvalRunSummary => {
  const first = runs[0];
  const nullableMean = (values: (number | null)[]): number | null =>
    values.every((value): value is number => value !== null)
      ? values.reduce((sum, value) => sum + value, 0) / values.length
      : null;
  const withSkill = runs.reduce((sum, run) => sum + run.passRate.withSkill, 0) / runs.length;
  const withoutSkill = nullableMean(runs.map((run) => run.passRate.withoutSkill));
  const previous = nullableMean(runs.map((run) => run.passRate.previous));
  const blind = runs.every((run) => run.blindComparison !== null)
    ? {
      mode: first.blindComparison?.mode ?? 'baseline',
      skillWins: runs.reduce((sum, run) => sum + (run.blindComparison?.skillWins ?? 0), 0),
      otherWins: runs.reduce((sum, run) => sum + (run.blindComparison?.otherWins ?? 0), 0),
      ties: runs.reduce((sum, run) => sum + (run.blindComparison?.ties ?? 0), 0)
    }
    : null;
  const rates = runs.map((run) => run.passRate.withSkill);
  const withoutRates = runs.map((run) => run.passRate.withoutSkill);
  const knownWithoutRates = withoutRates.filter((rate): rate is number => rate !== null);
  return {
    ...first,
    date: runs.map((run) => run.date).toSorted().at(-1) ?? first.date,
    models: [...new Set(runs.flatMap((run) => run.models))].toSorted(),
    passRate: { withSkill, withoutSkill, previous },
    blindComparison: blind,
    usage: {
      totalTokens: sumNullable(runs.map((run) => run.usage.totalTokens)),
      durationSeconds: sumNullable(runs.map((run) => run.usage.durationSeconds))
    },
    trials: {
      count: runs.length,
      passRateWithSkill: { min: Math.min(...rates), max: Math.max(...rates) },
      passRateWithoutSkill: withoutSkill === null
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
        code: 'EVALS.INVALID_WORKSPACE',
        message: `Not all trials have history entry for iteration ${iteration}`
      });
    }
    const values = entries as EvalHistoryEntry[];
    const withSkill = values.map((entry) => entry.passRateWithSkill);
    const withoutSkill = values.map((entry) => entry.passRateWithoutSkill);
    return {
      ...values[0],
      date: values.map((entry) => entry.date).toSorted().at(-1) ?? values[0].date,
      passRateWithSkill: withSkill.reduce((sum, value) => sum + value, 0) / withSkill.length,
      passRateWithoutSkill: meanNullable(withoutSkill),
      totalTokens: sumNullable(values.map((entry) => entry.totalTokens))
    };
  });
};

const meanNullable = (values: (number | null)[]): number | null =>
  values.every((value): value is number => value !== null)
    ? values.reduce((sum, value) => sum + value, 0) / values.length
    : null;
const sumNullable = (values: (number | null)[]): number | null =>
  values.every((value): value is number => value !== null)
    ? values.reduce((sum, value) => sum + value, 0)
    : null;
