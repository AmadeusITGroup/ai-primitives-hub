import {
  createHash,
} from 'node:crypto';
import * as path from 'node:path';
import {
  aggregateTrials,
  RegistryError,
  summarizeSkillEval,
  validateEvalSummary,
} from '@ai-primitives-hub/core';
import type {
  EvalSummary,
  FileSystem,
  PrimitiveKind,
  SkillEvalIterationInput,
} from '@ai-primitives-hub/core';

export interface SummarizeEvalWorkspaceOptions {
  fs: FileSystem;
  workspaceDir?: string;
  workspaceDirs?: string[];
  evalsFile: string;
  itemId: string;
  kind?: PrimitiveKind;
  harness: string;
  frameworkVersion: string;
  bundlePath?: string;
  sourcePath?: string;
  reportUrl?: string;
  upToIteration?: number;
  activationFile?: string;
}

export interface SummarizeEvalWorkspaceResult {
  summary: EvalSummary;
  warning: string | null;
}

const SKILL_EVAL_URL = 'https://github.com/AmadeusITGroup/community-collections';

/**
 * Summarize a skill-eval workspace using the declared cases and source paths.
 * @param options
 */
export async function summarizeEvalWorkspace(
  options: SummarizeEvalWorkspaceOptions
): Promise<SummarizeEvalWorkspaceResult> {
  const dirs = options.workspaceDirs ?? (options.workspaceDir ? [options.workspaceDir] : []);
  if (dirs.length === 0) {
    throw new RegistryError({ code: 'EVALS.INVALID_WORKSPACE', message: 'No workspace directory provided' });
  }
  if (options.kind !== undefined && options.kind !== 'skill') {
    throw new RegistryError({
      code: 'EVALS.INVALID_WORKSPACE',
      message: 'skill-eval summaries are supported for skills only'
    });
  }

  const casesBytes = await options.fs.readFileBytes(options.evalsFile);
  let cases: unknown;
  try {
    cases = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(casesBytes));
  } catch (error) {
    throw new RegistryError({
      code: 'EVALS.INVALID_WORKSPACE',
      message: `Cases file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
    });
  }
  if (!isRecord(cases) || !Array.isArray(cases.evals)) {
    throw new RegistryError({ code: 'EVALS.INVALID_WORKSPACE', message: 'Cases file must contain an evals array' });
  }
  const evalCount = cases.evals.filter((entry) =>
    isRecord(entry) && Array.isArray(entry.expectations) && entry.expectations.length > 0
  ).length;
  const sha256 = createHash('sha256').update(casesBytes).digest('hex');
  const activation = options.activationFile
    ? await options.fs.readJson(options.activationFile)
    : undefined;

  const summaries = await Promise.all(dirs.map(async (directory) => {
    const entries = await options.fs.readDirEntries(directory);
    const discovered = entries
      .filter((entry) => entry.isDirectory)
      .map((entry) => /^iteration-(\d+)$/.exec(entry.name)?.[1])
      .filter((value): value is string => value !== undefined)
      .map(Number)
      .filter((iteration) => Number.isSafeInteger(iteration))
      .toSorted((left, right) => left - right);
    if (options.upToIteration !== undefined && !discovered.includes(options.upToIteration)) {
      throw new RegistryError({
        code: 'EVALS.INVALID_WORKSPACE',
        message: `iteration-${options.upToIteration} not found in ${directory}`
      });
    }

    const selected = options.upToIteration === undefined
      ? discovered
      : discovered.filter((iteration) => iteration <= (options.upToIteration ?? Number.POSITIVE_INFINITY));
    const iterations: SkillEvalIterationInput[] = [];
    for (const iteration of selected) {
      const base = path.join(directory, `iteration-${iteration}`);
      const benchmarkPath = path.join(base, 'benchmark.json');
      if (!await options.fs.exists(benchmarkPath)) {
        throw new RegistryError({
          code: 'EVALS.INVALID_WORKSPACE',
          message: `iteration-${iteration} has no benchmark.json in ${directory}`
        });
      }
      const benchmark = await options.fs.readJson(benchmarkPath);
      const configPath = path.join(base, 'iteration_config.json');
      const usagePath = path.join(base, 'usage_summary.json');
      iterations.push({
        iteration,
        benchmark,
        ...(await options.fs.exists(configPath) ? { config: await options.fs.readJson(configPath) } : {}),
        ...(await options.fs.exists(usagePath) ? { usage: await options.fs.readJson(usagePath) } : {})
      });
    }
    return summarizeSkillEval({
      kind: 'skill',
      framework: { name: 'skill-eval', version: options.frameworkVersion, url: SKILL_EVAL_URL },
      harness: options.harness,
      suite: {
        evalCount,
        sha256,
        ...(options.bundlePath === undefined ? {} : { path: options.bundlePath }),
        ...(options.sourcePath === undefined ? {} : { sourcePath: options.sourcePath })
      },
      reportUrl: options.reportUrl ?? null,
      iterations,
      upToIteration: options.upToIteration,
      activation
    });
  }));
  const item = aggregateTrials(summaries);
  const summary: EvalSummary = { schemaVersion: 1, items: { [options.itemId]: item } };
  return { summary: validateEvalSummary(summary), warning: null };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
