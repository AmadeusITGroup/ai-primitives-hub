import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  parseGovernanceConfig,
} from '../../src/governance/governance-config';
import {
  JsonSchemaValidator,
} from '../../src/governance/json-schema-validator';

describe('parseGovernanceConfig', () => {
  it('accepts an empty file as all defaults', () => {
    expect(parseGovernanceConfig('', 'hub-governance.yml')).toEqual({ policy: {}, findings: [] });
  });

  it('returns the policy for a valid file', () => {
    expect(parseGovernanceConfig('rules:\n  COL003:\n    enabled: false\n    reason: legacy\n').policy)
      .toEqual({ rules: { COL003: { enabled: false, reason: 'legacy' } } });
  });

  it('reports YAML and schema problems as CFG001 with the file path', () => {
    expect(parseGovernanceConfig('rules: [', 'hub-governance.yml').findings)
      .toEqual([expect.objectContaining({ ruleId: 'CFG001', file: 'hub-governance.yml', message: expect.stringContaining('YAML') })]);
    expect(parseGovernanceConfig('typo: 1\n').findings).toEqual([expect.objectContaining({ ruleId: 'CFG001' })]);
    expect(parseGovernanceConfig('rules:\n  COL003:\n    severity: info\n').findings[0].ruleId).toBe('CFG001');
  });

  it('leaves semantic checks (unknown ids and floor rules) to core', () => {
    expect(parseGovernanceConfig('rules:\n  NOPE:\n    enabled: false\n').findings).toEqual([]);
  });
});

describe('JsonSchemaValidator', () => {
  it('resolves explicitly supplied referenced schemas', () => {
    const dependency = { $id: 'https://example.invalid/dependency.json', type: 'string' };
    const validator = new JsonSchemaValidator({ schemas: [dependency] });
    expect(validator.validate({ $ref: dependency.$id }, 'value').valid).toBe(true);
    expect(validator.validate({ ...dependency }, 1).valid).toBe(false);
  });

  it('resolves previously compiled schema ids and recompiles equivalent schemas', () => {
    const validator = new JsonSchemaValidator();
    const schema = { $id: 'https://example.invalid/test.schema.json', type: 'string' };
    expect(validator.validate(schema, 'value').valid).toBe(true);
    expect(validator.validate({ $ref: schema.$id }, 'value').valid).toBe(true);
    expect(validator.validate({ ...schema }, 'value').valid).toBe(true);
  });

  it('validates with formats and caches compiled schemas by identity', () => {
    const validator = new JsonSchemaValidator();
    const schema = { type: 'object', required: ['version'], properties: { version: { type: 'string', format: 'semver' } } };
    expect(validator.validate(schema, { version: '1.2.3' })).toEqual({ valid: true, issues: [] });
    expect(validator.validate(schema, { version: 'one' })).toMatchObject({ valid: false, issues: [{ instancePath: '/version', keyword: 'format' }] });
    expect(validator.validate(schema, {}).issues[0]).toMatchObject({ keyword: 'required', params: { missingProperty: 'version' } });
  });
});
