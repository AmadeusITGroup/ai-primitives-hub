/**
 * Domain layer — Primitive types.
 *
 * New in `ai-primitives-hub-next` (no equivalent exists on `main` today):
 * a `Primitive` is a single harvested, searchable unit inside a bundle —
 * one prompt, one instruction file, one agent, etc. Needed by both
 * `infra/search` (Phase 3) and `app/discovery` (Phase 4) per migration plan
 * §8 decision 4.
 *
 * Nests `bundle: BundleRef` rather than flat `sourceId`/`bundleId`/
 * `bundleVersion` fields — matches the reference branch's shape. Phase 2
 * originally flattened these fields (no prior need for `BundleRef`); now
 * that Phase 3b's harvest subsystem (`infra/harvest/extractor.ts`) is the
 * first real producer, adopted the richer nested shape since it carries
 * `sourceType`/`installed` too and nothing outside this module consumed
 * the flat fields in the interim, so this is a safe, non-breaking change.
 *
 * `tags`, `kind`, and `bundle.sourceId` together are the facets a
 * search/browse UI filters on — there is no separate "facets" bag;
 * faceting is just grouping/filtering by these existing fields.
 * @module domain/primitive/types
 */
import type {
  BundleRef,
} from '../bundle/types';

export const PRIMITIVE_KINDS = [
  'prompt',
  'instruction',
  'chat-mode',
  'agent',
  'skill',
  'plugin',
  'hook',
  'mcp-server',
  'steering',
  'spec',
  'command',
  'rule',
  'output-style',
  'tool',
  'power',
  'knowledge',
  'playbook'
] as const;

export type PrimitiveKind = typeof PRIMITIVE_KINDS[number];

/**
 * Type guard for `PrimitiveKind`.
 * @param value - Candidate value.
 */
export function isPrimitiveKind(value: unknown): value is PrimitiveKind {
  return typeof value === 'string' && (PRIMITIVE_KINDS as readonly string[]).includes(value);
}

/**
 * Translate legacy route names and manifest aliases into canonical primitive
 * kinds. Persisted target configuration may contain route names from older
 * releases, but all runtime comparisons use the semantic vocabulary above.
 * @param value - Canonical kind or legacy route/manifest alias.
 * @returns Canonical primitive kind, or null for an unknown value.
 */
export function normalizePrimitiveKind(value: unknown): PrimitiveKind | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  const aliases: Record<string, PrimitiveKind> = {
    prompt: 'prompt',
    prompts: 'prompt',
    instruction: 'instruction',
    instructions: 'instruction',
    'chat-mode': 'chat-mode',
    chatmode: 'chat-mode',
    'chat-modes': 'chat-mode',
    agent: 'agent',
    agents: 'agent',
    skill: 'skill',
    skills: 'skill',
    plugin: 'plugin',
    plugins: 'plugin',
    hook: 'hook',
    hooks: 'hook',
    'mcp-server': 'mcp-server',
    mcp: 'mcp-server',
    steering: 'steering',
    spec: 'spec',
    specs: 'spec',
    command: 'command',
    commands: 'command',
    rule: 'rule',
    rules: 'rule',
    'output-style': 'output-style',
    'output-styles': 'output-style',
    tool: 'tool',
    tools: 'tool',
    power: 'power',
    powers: 'power',
    knowledge: 'knowledge',
    playbook: 'playbook',
    playbooks: 'playbook'
  };
  return aliases[normalized] ?? null;
}

/**
 * A single harvested, searchable primitive.
 */
export interface Primitive {
  /** Stable identifier, typically derived from `bundle.bundleId` + `path`. */
  id: string;
  /** The bundle this primitive was harvested from. */
  bundle: BundleRef;
  kind: PrimitiveKind;
  title: string;
  description: string;
  /** Path relative to the bundle root. */
  path: string;
  tags: string[];
  /**
   * The tags in `tags` that come only from the bundle manifest, not from the
   * primitive itself. Set when there are any.
   */
  bundleTags?: string[];
  authors?: string[];
  /** Glob the primitive applies to, for instruction-like kinds. */
  applyTo?: string;
  /** Declared tool dependencies, for agent/skill-like kinds. */
  tools?: string[];
  /** Preferred/required model, when declared. */
  model?: string;
  /** Short excerpt of the primitive's body, for search result previews. */
  bodyPreview: string;
  /** Optional longer extractive summary of the primitive's body (~80 words). */
  bodySummary?: string;
  /**
   * Whole body as plain text, set by harvest for keyword ranking that indexes
   * the body. An index keeps only its terms, not this text.
   */
  bodyText?: string;
  /** Content hash, for change detection between harvests. */
  contentHash: string;
  rating?: number;
  updatedAt?: string;
}
