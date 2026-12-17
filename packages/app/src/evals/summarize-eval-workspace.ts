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
import {
  resolveConfinedRealPath,
} from './path-confinement';

export interface SummarizeEvalWorkspaceOptions {
  fs: FileSystem;
  workspaceDir?: string;
  workspaceDirs?: string[];
  allowedDirectory?: string;
  evalsFile?: string;
  casesBytes?: Uint8Array;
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

  const casesBytes = options.casesBytes
    ?? (options.evalsFile === undefined
      ? undefined
      : await options.fs.readFileBytes(options.evalsFile));
  if (casesBytes === undefined) {
    throw new RegistryError({ code: 'EVALS.INVALID_WORKSPACE', message: 'No evaluation cases file or bytes provided' });
  }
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
    const workspacePath = options.allowedDirectory === undefined
      ? directory
      : await resolveConfinedRealPath(
        options.fs,
        options.allowedDirectory,
        directory,
        'workspace',
        'EVALS.INVALID_WORKSPACE'
      );
    const entries = await options.fs.readDirEntries(workspacePath);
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
      const base = path.join(workspacePath, `iteration-${iteration}`);
      const safeBase = options.allowedDirectory === undefined
        ? base
        : await resolveConfinedRealPath(
          options.fs,
          options.allowedDirectory,
          base,
          `iteration-${iteration}`,
          'EVALS.INVALID_WORKSPACE'
        );
      const benchmarkCandidate = path.join(safeBase, 'benchmark.json');
      if (!await options.fs.exists(benchmarkCandidate)) {
        throw new RegistryError({
          code: 'EVALS.INVALID_WORKSPACE',
          message: `iteration-${iteration} has no benchmark.json in ${directory}`
        });
      }
      const benchmarkPath = options.allowedDirectory === undefined
        ? benchmarkCandidate
        : await resolveConfinedRealPath(
          options.fs,
          options.allowedDirectory,
          benchmarkCandidate,
          `iteration-${iteration} benchmark`,
          'EVALS.INVALID_WORKSPACE'
        );
      const benchmark = await options.fs.readJson(benchmarkPath);
      const configCandidate = path.join(safeBase, 'iteration_config.json');
      const usageCandidate = path.join(safeBase, 'usage_summary.json');
      const hasConfig = await options.fs.exists(configCandidate);
      const hasUsage = await options.fs.exists(usageCandidate);
      const configPath = options.allowedDirectory === undefined || !hasConfig
        ? configCandidate
        : await resolveConfinedRealPath(
          options.fs,
          options.allowedDirectory,
          configCandidate,
          `iteration-${iteration} config`,
          'EVALS.INVALID_WORKSPACE'
        );
      const usagePath = options.allowedDirectory === undefined || !hasUsage
        ? usageCandidate
        : await resolveConfinedRealPath(
          options.fs,
          options.allowedDirectory,
          usageCandidate,
          `iteration-${iteration} usage`,
          'EVALS.INVALID_WORKSPACE'
        );
      iterations.push({
        iteration,
        benchmark,
        ...(hasConfig ? { config: await options.fs.readJson(configPath) } : {}),
        ...(hasUsage ? { usage: await options.fs.readJson(usagePath) } : {})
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
