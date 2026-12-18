import {
  validateEvalFileBytes,
} from '../collection/validate';
import {
  RegistryError,
} from '../registry-error';
import type {
  ReleaseEvalItem,
} from './attach-eval-summary';
import {
  EVAL_REPORT_MIN_BYTES,
  SKILL_EVAL_FRAMEWORK,
} from './constants';
import {
  isRecord,
} from './guards';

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

export interface EvalInputsFile {
  schemaVersion: 1;
  collections: Record<string, unknown>;
}

export const isEvalInputsFile = (value: unknown): value is EvalInputsFile =>
  isRecord(value) && value.schemaVersion === 1 && isRecord(value.collections);

export const validateEvalCollectionInputs = (
  value: unknown,
  collectionId: string
): Record<string, unknown> | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw invalidInputs(`collection "${collectionId}" inputs must be an object`);
  }
  return value;
};

export const validateReleaseEvalItem = (
  item: ReleaseEvalItem | undefined,
  itemId: string
): ReleaseEvalItem & { kind: 'skill'; evals: { framework: string; sourcePath: string; path?: string } } => {
  if (!item) {
    throw new RegistryError({
      code: 'EVAL.UNKNOWN_ITEM',
      message: `Eval inputs reference unknown item "${itemId}"`
    });
  }
  if (item.kind !== 'skill' || !isRecord(item.evals)
    || typeof item.evals.framework !== 'string'
    || typeof item.evals.sourcePath !== 'string'
    || (item.evals.path !== undefined && typeof item.evals.path !== 'string')) {
    throw invalidInputs(`Item "${itemId}" must be a skill with a valid evals declaration`);
  }
  return item as ReleaseEvalItem & { kind: 'skill'; evals: { framework: string; sourcePath: string; path?: string } };
};

export const parseEvalItemInput = (value: unknown, itemId: string): { type: 'summary'; value: SummaryEvalInput } | { type: 'format'; value: SkillEvalInput } => {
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

export const createEvalReportUrl = (repositoryUrl: string | undefined, releaseTag: string | undefined, fileName: string): string | null => {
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

export const evalReportAssetName = (collectionId: string, itemId: string): string =>
  `${collectionId}.${itemId}.eval-report.html`;

export const isEvalReportLargeEnough = (size: number): boolean => size >= EVAL_REPORT_MIN_BYTES;

export const countSkillEvalCases = (bytes: Uint8Array): number => {
  const cases = validateEvalFileBytes(bytes, SKILL_EVAL_FRAMEWORK, false) as { evals: unknown[] };
  return cases.evals.filter((entry) =>
    isRecord(entry) && Array.isArray(entry.expectations) && entry.expectations.length > 0
  ).length;
};

const invalidInputs = (message: string): RegistryError =>
  new RegistryError({ code: 'EVAL.INVALID_INPUTS', message });
