import {
  RegistryError,
} from '../registry-error';
import {
  isRecord,
} from './guards';
import type {
  EvalSummary,
} from './types';
import {
  validateEvalSummary,
} from './validate-eval-summary';

export interface ReleaseEvalItem {
  id: string;
  kind: unknown;
  evals?: unknown;
}

/**
 * Read governed or legacy manifest items consistently for eval planning.
 * @param manifest
 */
export const readReleaseEvalItems = (manifest: Record<string, unknown>): ReleaseEvalItem[] => {
  const governed = Array.isArray(manifest.items) && manifest.items.length > 0;
  const rawItems = governed
    ? manifest.items as unknown[]
    : (Array.isArray(manifest.prompts) ? manifest.prompts : []);
  return rawItems.flatMap((raw) => isRecord(raw) && typeof raw.id === 'string'
    ? [{ id: raw.id, kind: governed ? raw.kind : raw.type, evals: raw.evals }]
    : []);
};

export const attachEvalSummary = (
  manifest: Record<string, unknown>,
  summary: EvalSummary
): Record<string, unknown> => {
  validateEvalSummary(summary);
  const items = new Map(readReleaseEvalItems(manifest).map((item) => [item.id, item]));
  for (const [id, result] of Object.entries(summary.items)) {
    const item = items.get(id);
    if (!item) {
      throw new RegistryError({
        code: 'EVAL.UNKNOWN_ITEM',
        message: `Unknown eval summary item "${id}"`
      });
    }
    const kind = item.kind;
    const declaration = item.evals;
    if (kind !== 'skill' || result.kind !== 'skill' || !isRecord(declaration)) {
      throw new RegistryError({
        code: 'EVAL.INVALID_SUMMARY',
        message: `Eval summary item "${id}" must reference a skill with evals`
      });
    }
    if (typeof declaration.framework !== 'string' || declaration.framework !== result.framework.name) {
      throw new RegistryError({
        code: 'EVAL.INVALID_SUMMARY',
        message: `Eval summary framework for "${id}" does not match the declared eval framework`
      });
    }
  }
  return { ...manifest, evals: summary };
};
