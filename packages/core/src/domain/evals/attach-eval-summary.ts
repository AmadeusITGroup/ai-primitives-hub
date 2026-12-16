import {
  RegistryError,
} from '../registry-error';
import type {
  EvalSummary,
} from './types';

export const attachEvalSummary = (
  manifest: Record<string, unknown>,
  summary: EvalSummary
): Record<string, unknown> => {
  const rawItems = Array.isArray(manifest.items) && manifest.items.length > 0
    ? manifest.items
    : (Array.isArray(manifest.prompts) ? manifest.prompts : []);
  const items = new Map<string, Record<string, unknown>>();
  for (const raw of rawItems) {
    if (isRecord(raw) && typeof raw.id === 'string') {
      items.set(raw.id, raw);
    }
  }
  for (const [id, result] of Object.entries(summary.items)) {
    const item = items.get(id);
    if (!item) {
      throw new RegistryError({
        code: 'EVALS.UNKNOWN_ITEM',
        message: `Unknown eval summary item "${id}"`
      });
    }
    const kind = manifest.items === rawItems ? item.kind : item.type;
    const declaration = item.evals;
    if (kind !== 'skill' || result.kind !== 'skill' || !isRecord(declaration)) {
      throw new RegistryError({
        code: 'EVALS.INVALID_SUMMARY',
        message: `Eval summary item "${id}" must reference a skill with evals`
      });
    }
    if (typeof declaration.framework !== 'string' || declaration.framework !== result.framework.name) {
      throw new RegistryError({
        code: 'EVALS.INVALID_SUMMARY',
        message: `Eval summary framework for "${id}" does not match the declared eval framework`
      });
    }
  }
  return { ...manifest, evals: summary };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
