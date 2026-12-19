import type {
  PrimitiveKind,
} from '../primitive/types';

export interface EvalSummary {
  schemaVersion: 1;
  items: Record<string, EvalItemSummary>;
}

export interface EvalItemSummary {
  kind: PrimitiveKind;
  framework: { name: string; version: string; url?: string };
  suite: { evalCount: number; sha256: string; path?: string; sourcePath?: string };
  latest: EvalRunSummary;
  history: EvalHistoryEntry[];
}

export interface EvalRunSummary {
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
  activation?: {
    shouldTrigger: { total: number; triggered: number };
    shouldNotTrigger: { total: number; triggered: number };
  } | null;
  trials?: {
    count: number;
    passRateWithItem: { min: number; max: number };
    passRateBaseline: { min: number; max: number } | null;
  };
}

export interface EvalHistoryEntry {
  iteration: number;
  date: string;
  itemVersion: string | null;
  evalsRun: number;
  passRateWithItem: number;
  passRateBaseline: number | null;
  totalTokens: number | null;
}

export interface SkillEvalIterationInput {
  iteration: number;
  benchmark: unknown;
  config?: unknown;
  usage?: unknown;
}

export interface SummarizeSkillEvalInput {
  kind: PrimitiveKind;
  framework: EvalItemSummary['framework'];
  harness: string;
  suite: EvalItemSummary['suite'];
  reportUrl: string | null;
  iterations: SkillEvalIterationInput[];
  upToIteration?: number;
  activation?: unknown;
}
