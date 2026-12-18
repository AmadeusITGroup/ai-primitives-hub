import {
  createHash,
} from 'node:crypto';
import * as path from 'node:path';
import {
  aggregateTrials,
  countSkillEvalCases,
  RegistryError,
  SKILL_EVAL_FRAMEWORK,
  SKILL_EVAL_URL,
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
import {
  readJsonFile,
} from './read-json-file';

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
}

/**
 * Summarize a skill-eval workspace using the declared cases and source paths.
 * @param options
 */
export async function summarizeEvalWorkspace(
  options: SummarizeEvalWorkspaceOptions
): Promise<SummarizeEvalWorkspaceResult> {
  const dirs = options.workspaceDirs ?? (options.workspaceDir ? [options.workspaceDir] : []);
  if (dirs.length === 0) {
    throw new RegistryError({ code: 'EVAL.INVALID_WORKSPACE', message: 'No workspace directory provided' });
  }
  if (options.kind !== undefined && options.kind !== 'skill') {
    throw new RegistryError({
      code: 'EVAL.INVALID_WORKSPACE',
      message: 'skill-eval summaries are supported for skills only'
    });
  }

  const casesBytes = options.casesBytes
    ?? (options.evalsFile === undefined
      ? undefined
      : await options.fs.readFileBytes(options.evalsFile));
  if (casesBytes === undefined) {
    throw new RegistryError({ code: 'EVAL.INVALID_WORKSPACE', message: 'No evaluation cases file or bytes provided' });
  }
  const evalCount = countSkillEvalCases(casesBytes);
  const sha256 = createHash('sha256').update(casesBytes).digest('hex');
  const activation = options.activationFile
    ? await readJsonFile(options.fs, options.activationFile, 'EVAL.INVALID_WORKSPACE')
    : undefined;

  const confine = (file: string, label: string): Promise<string> =>
    options.allowedDirectory === undefined
      ? Promise.resolve(file)
      : resolveConfinedRealPath(options.fs, options.allowedDirectory, file, label, 'EVAL.INVALID_INPUTS');

  const summaries = await Promise.all(dirs.map(async (directory) => {
    const workspacePath = await confine(directory, 'workspace');
    const entries = await options.fs.readDirEntries(workspacePath);
    const discovered = entries
      .filter((entry) => entry.isDirectory)
      .map((entry) => /^iteration-(0|[1-9]\d*)$/.exec(entry.name)?.[1])
      .filter((value): value is string => value !== undefined)
      .map(Number)
      .filter((iteration) => Number.isSafeInteger(iteration))
      .toSorted((left, right) => left - right);
    if (options.upToIteration !== undefined && !discovered.includes(options.upToIteration)) {
      throw new RegistryError({
        code: 'EVAL.INVALID_WORKSPACE',
        message: `iteration-${options.upToIteration} not found in ${directory}`
      });
    }

    const upToIteration = options.upToIteration;
    const selected = upToIteration === undefined
      ? discovered
      : discovered.filter((iteration) => iteration <= upToIteration);
    const iterations: SkillEvalIterationInput[] = [];
    for (const iteration of selected) {
      const base = path.join(workspacePath, `iteration-${iteration}`);
      const safeBase = await confine(base, `iteration-${iteration}`);
      const benchmarkCandidate = path.join(safeBase, 'benchmark.json');
      const benchmarkPath = await confine(benchmarkCandidate, `iteration-${iteration} benchmark`);
      const benchmark = await readJsonFile(options.fs, benchmarkPath, 'EVAL.INVALID_WORKSPACE');
      const configCandidate = path.join(safeBase, 'iteration_config.json');
      const usageCandidate = path.join(safeBase, 'usage_summary.json');
      const hasConfig = await options.fs.exists(configCandidate);
      const hasUsage = await options.fs.exists(usageCandidate);
      const configPath = hasConfig ? await confine(configCandidate, `iteration-${iteration} config`) : configCandidate;
      const usagePath = hasUsage ? await confine(usageCandidate, `iteration-${iteration} usage`) : usageCandidate;
      iterations.push({
        iteration,
        benchmark,
        ...(hasConfig ? { config: await readJsonFile(options.fs, configPath, 'EVAL.INVALID_WORKSPACE') } : {}),
        ...(hasUsage ? { usage: await readJsonFile(options.fs, usagePath, 'EVAL.INVALID_WORKSPACE') } : {})
      });
    }

    return summarizeSkillEval({
      kind: 'skill',
      framework: { name: SKILL_EVAL_FRAMEWORK, version: options.frameworkVersion, url: SKILL_EVAL_URL },
      harness: options.harness,
      suite: {
        evalCount,
        sha256,
        ...(options.bundlePath === undefined ? {} : { path: options.bundlePath }),
        ...(options.sourcePath === undefined ? {} : { sourcePath: options.sourcePath })
      },
      reportUrl: options.reportUrl ?? null,
      iterations,
      activation
    });
  }));
  const item = aggregateTrials(summaries);
  const summary: EvalSummary = { schemaVersion: 1, items: { [options.itemId]: item } };
  return { summary: validateEvalSummary(summary) };
}
