import {
  isPrimitiveKind,
} from '../primitive/types';
import {
  RegistryError,
} from '../registry-error';
import type {
  EvalSummary,
} from './types';

export const isSafeSuitePath = (value: unknown): value is string =>
  typeof value === 'string'
  && value.length > 0
  && !value.startsWith('/')
  && !value.includes('\\')
  && !/^[a-z]:/i.test(value)
  && !value.split('/').some((part) => part === '' || part === '.' || part === '..');

export const validateEvalSummary = (value: unknown): EvalSummary => {
  const errors: string[] = [];
  if (!isRecord(value)) {
    throw invalidSummary(['must be an object']);
  }
  validateKeys(value, ['schemaVersion', 'items'], '', errors);
  if (value.schemaVersion !== 1) {
    errors.push('schemaVersion must be 1');
  }
  if (!isRecord(value.items) || Object.keys(value.items).length === 0) {
    errors.push('items must be a non-empty object');
  } else {
    for (const [id, raw] of Object.entries(value.items)) {
      const prefix = `items.${id}`;
      if (!isRecord(raw)) {
        errors.push(`${prefix} must be an object`);
        continue;
      }
      validateKeys(raw, ['kind', 'framework', 'suite', 'latest', 'history'], prefix, errors);
      if (!isPrimitiveKind(raw.kind)) {
        errors.push(`${prefix}.kind must be a valid primitive kind`);
      }
      if (isRecord(raw.framework)) {
        validateKeys(raw.framework, ['name', 'version', 'url'], `${prefix}.framework`, errors);
        if (!isNonEmptyString(raw.framework.name)) {
          errors.push(`${prefix}.framework.name must be a non-empty string`);
        }
        if (!isNonEmptyString(raw.framework.version)) {
          errors.push(`${prefix}.framework.version must be a non-empty string`);
        }
        if (raw.framework.url !== undefined && !isHttpsUrl(raw.framework.url)) {
          errors.push(`${prefix}.framework.url must be an HTTPS URL`);
        }
      } else {
        errors.push(`${prefix}.framework must be an object`);
      }
      if (isRecord(raw.suite)) {
        validateKeys(raw.suite, ['evalCount', 'sha256', 'path', 'sourcePath'], `${prefix}.suite`, errors);
        if (!isNonNegativeInteger(raw.suite.evalCount)) {
          errors.push(`${prefix}.suite.evalCount must be a non-negative integer`);
        }
        if (!isNonEmptyString(raw.suite.sha256)) {
          errors.push(`${prefix}.suite.sha256 must be a non-empty string`);
        }
        if (raw.suite.path !== undefined && !isSafeSuitePath(raw.suite.path)) {
          errors.push(`${prefix}.suite.path must be a safe bundle-relative path`);
        }
        if (raw.suite.sourcePath !== undefined && !isSafeSuitePath(raw.suite.sourcePath)) {
          errors.push(`${prefix}.suite.sourcePath must be a safe repo-relative path`);
        }
      } else {
        errors.push(`${prefix}.suite must be an object`);
      }
      validateRun(raw.latest, `${prefix}.latest`, errors);
      if (Array.isArray(raw.history)) {
        raw.history.forEach((entry, index) => validateHistory(entry, `${prefix}.history[${index}]`, errors));
      } else {
        errors.push(`${prefix}.history must be an array`);
      }
    }
  }
  if (errors.length > 0) {
    throw invalidSummary(errors);
  }
  return value as unknown as EvalSummary;
};

export const parseEvalSummary = (value: unknown): EvalSummary | undefined => {
  try {
    return validateEvalSummary(value);
  } catch {
    return undefined;
  }
};

export const validateActivationData = (value: unknown): NonNullable<EvalSummary['items'][string]['latest']['activation']> => {
  if (!isRecord(value)) {
    throw invalidActivation('activation file must be an object');
  }
  const errors: string[] = [];
  const validateCounts = (raw: unknown, field: string): { total: number; triggered: number } | undefined => {
    if (!isRecord(raw) || !isNonNegativeInteger(raw.total) || !isNonNegativeInteger(raw.triggered)) {
      errors.push(`${field} must contain non-negative integer total and triggered counts`);
      return undefined;
    }
    if (raw.triggered > raw.total) {
      errors.push(`${field}.triggered must not exceed total`);
    }
    return { total: raw.total, triggered: raw.triggered };
  };
  const shouldTrigger = validateCounts(value.shouldTrigger, 'shouldTrigger');
  const shouldNotTrigger = validateCounts(value.shouldNotTrigger, 'shouldNotTrigger');
  if (errors.length > 0 || !shouldTrigger || !shouldNotTrigger) {
    throw invalidActivation(errors.join('; '));
  }
  return { shouldTrigger, shouldNotTrigger };
};

const validateRun = (value: unknown, prefix: string, errors: string[]): void => {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  validateKeys(value, ['iteration', 'date', 'evalsRun', 'harness', 'models', 'passRate', 'blindComparison', 'usage', 'reportUrl', 'activation', 'trials'], prefix, errors);
  if (!isNonNegativeInteger(value.iteration)) {
    errors.push(`${prefix}.iteration must be a non-negative integer`);
  }
  if (typeof value.date !== 'string') {
    errors.push(`${prefix}.date must be a string`);
  }
  if (!isNonNegativeInteger(value.evalsRun)) {
    errors.push(`${prefix}.evalsRun must be a non-negative integer`);
  }
  if (typeof value.harness !== 'string') {
    errors.push(`${prefix}.harness must be a string`);
  }
  if (!Array.isArray(value.models) || !value.models.every((model) => typeof model === 'string')) {
    errors.push(`${prefix}.models must be an array of strings`);
  }
  if (isRecord(value.passRate)) {
    validateKeys(value.passRate, ['withSkill', 'withoutSkill', 'previous'], `${prefix}.passRate`, errors);
    validatePassRate(value.passRate.withSkill, `${prefix}.passRate.withSkill`, errors, false);
    validatePassRate(value.passRate.withoutSkill, `${prefix}.passRate.withoutSkill`, errors, true);
    validatePassRate(value.passRate.previous, `${prefix}.passRate.previous`, errors, true);
  } else {
    errors.push(`${prefix}.passRate must be an object`);
  }
  if (value.blindComparison !== null) {
    const comparison = value.blindComparison;
    if (!isRecord(comparison)
      || (comparison.mode !== 'baseline' && comparison.mode !== 'regression')
      || !isNonNegativeInteger(comparison.skillWins)
      || !isNonNegativeInteger(comparison.otherWins)
      || !isNonNegativeInteger(comparison.ties)) {
      errors.push(`${prefix}.blindComparison must be valid comparison counts or null`);
    } else {
      validateKeys(comparison, ['mode', 'skillWins', 'otherWins', 'ties'], `${prefix}.blindComparison`, errors);
    }
  }
  if (!isRecord(value.usage)
    || !isNullableNonNegative(value.usage.totalTokens)
    || !isNullableNonNegativeNumber(value.usage.durationSeconds)) {
    errors.push(`${prefix}.usage must contain non-negative or null usage values`);
  } else {
    validateKeys(value.usage, ['totalTokens', 'durationSeconds'], `${prefix}.usage`, errors);
  }
  if (value.reportUrl !== null && typeof value.reportUrl !== 'string') {
    errors.push(`${prefix}.reportUrl must be a string or null`);
  }
  if (value.activation !== undefined && value.activation !== null) {
    validateActivation(value.activation, `${prefix}.activation`, errors);
  }
  if (value.trials !== undefined) {
    validateTrials(value.trials, `${prefix}.trials`, errors);
  }
};

const validateHistory = (value: unknown, prefix: string, errors: string[]): void => {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object`);
    return;
  }
  validateKeys(value, ['iteration', 'date', 'skillVersion', 'evalsRun', 'passRateWithSkill', 'passRateWithoutSkill', 'totalTokens'], prefix, errors);
  if (!isNonNegativeInteger(value.iteration)) {
    errors.push(`${prefix}.iteration must be a non-negative integer`);
  }
  if (typeof value.date !== 'string') {
    errors.push(`${prefix}.date must be a string`);
  }
  if (value.skillVersion !== null && typeof value.skillVersion !== 'string') {
    errors.push(`${prefix}.skillVersion must be a string or null`);
  }
  if (!isNonNegativeInteger(value.evalsRun)) {
    errors.push(`${prefix}.evalsRun must be a non-negative integer`);
  }
  validatePassRate(value.passRateWithSkill, `${prefix}.passRateWithSkill`, errors, false);
  validatePassRate(value.passRateWithoutSkill, `${prefix}.passRateWithoutSkill`, errors, true);
  if (!isNullableNonNegative(value.totalTokens)) {
    errors.push(`${prefix}.totalTokens must be a non-negative integer or null`);
  }
};

const validateActivation = (value: unknown, prefix: string, errors: string[]): void => {
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object or null`);
    return;
  }
  validateKeys(value, ['shouldTrigger', 'shouldNotTrigger'], prefix, errors);
  for (const field of ['shouldTrigger', 'shouldNotTrigger']) {
    const counts = value[field];
    if (!isRecord(counts) || !isNonNegativeInteger(counts.total) || !isNonNegativeInteger(counts.triggered)
      || counts.triggered > counts.total) {
      errors.push(`${prefix}.${field} must contain valid total and triggered counts`);
    } else {
      validateKeys(counts, ['total', 'triggered'], `${prefix}.${field}`, errors);
    }
  }
};

const validateTrials = (value: unknown, prefix: string, errors: string[]): void => {
  if (!isRecord(value) || !Number.isSafeInteger(value.count) || (value.count as number) < 2) {
    errors.push(`${prefix}.count must be an integer >= 2`);
    return;
  }
  validateKeys(value, ['count', 'passRateWithSkill', 'passRateWithoutSkill'], prefix, errors);
  validateRange(value.passRateWithSkill, `${prefix}.passRateWithSkill`, errors, false);
  validateRange(value.passRateWithoutSkill, `${prefix}.passRateWithoutSkill`, errors, true);
};

const validateRange = (value: unknown, prefix: string, errors: string[], nullable: boolean): void => {
  if (nullable && value === null) {
    return;
  }
  if (!isRecord(value)) {
    errors.push(`${prefix} must be an object${nullable ? ' or null' : ''}`);
    return;
  }
  validateKeys(value, ['min', 'max'], prefix, errors);
  validatePassRate(value.min, `${prefix}.min`, errors, false);
  validatePassRate(value.max, `${prefix}.max`, errors, false);
  if (typeof value.min === 'number' && typeof value.max === 'number' && value.min > value.max) {
    errors.push(`${prefix}.min must not be greater than max`);
  }
};

const validatePassRate = (value: unknown, field: string, errors: string[], nullable: boolean): void => {
  if (nullable && value === null) {
    return;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    errors.push(`${field} must be a number in [0,1]${nullable ? ' or null' : ''}`);
  }
};

const isHttpsUrl = (value: unknown): boolean => {
  if (typeof value !== 'string') {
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
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const isNonNegativeInteger = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isNullableNonNegative = (value: unknown): value is number | null => value === null || isNonNegativeInteger(value);
const isNullableNonNegativeNumber = (value: unknown): value is number | null =>
  value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);

const invalidSummary = (errors: string[]): RegistryError => new RegistryError({
  code: 'EVALS.INVALID_SUMMARY',
  message: errors.join('; ')
});

const validateKeys = (
  value: Record<string, unknown>,
  allowed: string[],
  prefix: string,
  errors: string[]
): void => {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      errors.push(`${prefix ? `${prefix}.` : ''}unexpected property "${key}"`);
    }
  }
};
const invalidActivation = (message: string): RegistryError => new RegistryError({
  code: 'EVALS.INVALID_ACTIVATION',
  message
});
