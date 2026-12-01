/**
 * Coverage tests for domain/source/validate-source-config.ts.
 *
 * Ported (behavior-preserving) from the hub repo's
 * tests/validators.test.cjs source-config cases, so the aph command and the
 * legacy script agree on exactly what is valid.
 */
import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  type SourceConfigAllowlists,
  validateSourceConfig,
} from '../../../src/domain/source/validate-source-config';

const ALLOW: SourceConfigAllowlists = {
  quality_gates: ['pending', 'approved', 'blocked'],
  kinds: ['prompt', 'agent', 'mcp'],
  labels: ['backend', 'frontend'],
  risk_indicators: ['low', 'medium', 'high', 'unknown'],
  recommendations: ['recommended', 'neutral']
};

const validConfig = (): Record<string, unknown> => ({
  id: 'acme-tool',
  version: '1.2.3',
  author: 'acme',
  kinds: { prompt: 2 },
  qualityGateStatus: 'approved',
  releaseDate: '2026-01-01',
  labels: ['backend']
});

const check = (
  config: unknown,
  name = 'acme-tool.config.yaml',
  ids: string[] = ['acme-tool']
) => validateSourceConfig(name, config, new Set(ids), ALLOW);

const has = (arr: string[], sub: string): boolean => arr.some((e) => e.includes(sub));

describe('validateSourceConfig', () => {
  it('a clean config has no errors', () => {
    expect(check(validConfig()).errors).toEqual([]);
  });

  it('filename must match id', () => {
    const errors = check(validConfig(), 'other.config.yaml', ['acme-tool', 'other']).errors;
    expect(has(errors, 'must match filename')).toBe(true);
  });

  it('id must exist in hub-config', () => {
    const errors = check(validConfig(), 'acme-tool.config.yaml', []).errors;
    expect(has(errors, 'does not match any source')).toBe(true);
  });

  it('bad version and release date', () => {
    const errors = check({ ...validConfig(), version: 'nope', releaseDate: '01-01-2026' }).errors;
    expect(has(errors, 'not semver')).toBe(true);
    expect(has(errors, 'YYYY-MM-DD')).toBe(true);
  });

  it('allowlist violations', () => {
    const errors = check({ ...validConfig(), qualityGateStatus: 'bogus', labels: ['nope'] }).errors;
    expect(has(errors, 'allowlists.yaml:quality_gates')).toBe(true);
    expect(has(errors, 'allowlists.yaml:labels')).toBe(true);
  });

  it('count map rejects bad keys and values', () => {
    const errors = check({ ...validConfig(), kinds: { prompt: -1, bogus: 2 } }).errors;
    expect(has(errors, 'non-negative integer')).toBe(true);
    expect(has(errors, 'allowlists.yaml:kinds')).toBe(true);
  });

  it('bundle requires at least one version', () => {
    const c = { ...validConfig(), bundles: [{ id: 'b', versions: [] }] };
    expect(has(check(c).errors, 'must list at least one version')).toBe(true);
  });

  it('bundle versions must be a list, not a scalar', () => {
    const c = { ...validConfig(), bundles: [{ id: 'b', versions: '1.0.0' }] };
    expect(has(check(c).errors, 'must list at least one version')).toBe(true);
  });

  it('non-mapping root is rejected', () => {
    expect(has(check(['not', 'a', 'mapping']).errors, 'root must be a mapping')).toBe(true);
  });

  it('missing required fields are reported', () => {
    expect(has(check({ id: 'acme-tool' }).errors, "missing required field 'version'")).toBe(true);
  });

  it('empty kinds and labels warn (but do not error)', () => {
    const res = check({ ...validConfig(), kinds: {}, labels: [] });
    expect(has(res.warnings, "'kinds' is empty")).toBe(true);
    expect(has(res.warnings, "'labels' is empty")).toBe(true);
  });
});
