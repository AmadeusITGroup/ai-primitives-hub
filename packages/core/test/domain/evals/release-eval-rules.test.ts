import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  countSkillEvalCases,
  createEvalReportUrl,
  evalReportAssetName,
  isEvalReportLargeEnough,
  parseEvalItemInput,
  validateEvalCollectionInputs,
  validateReleaseEvalItem,
} from '../../../src/domain/evals/release-eval-rules';

describe('release eval rules', () => {
  it('accepts absent and valid collection entries', () => {
    const entry = { demo: { summary: 'summary.json' } };
    expect(validateEvalCollectionInputs(undefined, 'example')).toBeUndefined();
    expect(validateEvalCollectionInputs(entry, 'example')).toBe(entry);
  });

  it.each([[null], [[]], ['invalid'], [1]])('rejects invalid collection entry %s', (value) => {
    expect(() => validateEvalCollectionInputs(value, 'example')).toThrow(
      expect.objectContaining({
        code: 'EVAL.INVALID_INPUTS',
        message: 'collection "example" inputs must be an object'
      })
    );
  });

  it('accepts valid skill declarations with and without a bundle path', () => {
    const item = { id: 'demo', kind: 'skill', evals: { framework: 'runner', sourcePath: 'cases.json' } };
    expect(validateReleaseEvalItem(item, 'demo')).toBe(item);
    const governed = { ...item, evals: { ...item.evals, path: 'metadata/cases.json' } };
    expect(validateReleaseEvalItem(governed, 'demo')).toBe(governed);
  });

  it('rejects an unknown item with its existing error', () => {
    expect(() => validateReleaseEvalItem(undefined, 'demo')).toThrow(
      expect.objectContaining({
        code: 'EVAL.UNKNOWN_ITEM',
        message: 'Eval inputs reference unknown item "demo"'
      })
    );
  });

  it.each([
    ['non-skill', { kind: 'prompt', evals: { framework: 'runner', sourcePath: 'cases.json' } }],
    ['missing declaration', { kind: 'skill' }],
    ['null declaration', { kind: 'skill', evals: null }],
    ['array declaration', { kind: 'skill', evals: [] }],
    ['missing framework', { kind: 'skill', evals: { sourcePath: 'cases.json' } }],
    ['invalid framework', { kind: 'skill', evals: { framework: 1, sourcePath: 'cases.json' } }],
    ['missing source path', { kind: 'skill', evals: { framework: 'runner' } }],
    ['invalid source path', { kind: 'skill', evals: { framework: 'runner', sourcePath: 1 } }],
    ['invalid bundle path', { kind: 'skill', evals: { framework: 'runner', sourcePath: 'cases.json', path: null } }]
  ])('rejects %s with its existing error', (_label, value) => {
    expect(() => validateReleaseEvalItem({ id: 'demo', ...value }, 'demo')).toThrow(
      expect.objectContaining({
        code: 'EVAL.INVALID_INPUTS',
        message: 'Item "demo" must be a skill with a valid evals declaration'
      })
    );
  });

  it('validates input formats and rejects ambiguous entries', () => {
    expect(parseEvalItemInput({ summary: 'a.json' }, 'demo')).toEqual({
      type: 'summary', value: { summary: 'a.json' }
    });
    expect(() => parseEvalItemInput({ summary: 'a.json', workspace: 'run' }, 'demo'))
      .toThrow('cannot combine summary and format inputs');
  });

  it('derives report metadata and honors the size boundary', () => {
    const name = evalReportAssetName('foo', 'demo');
    expect(name).toBe('foo.demo.eval-report.html');
    expect(isEvalReportLargeEnough(1023)).toBe(false);
    expect(isEvalReportLargeEnough(1024)).toBe(true);
    expect(createEvalReportUrl('https://github.com/example/repo.git', 'v/1', name))
      .toBe('https://github.com/example/repo/releases/download/v%2F1/foo.demo.eval-report.html');
    expect(createEvalReportUrl('https://example.com/a/b', 'v1', name)).toBeNull();
  });

  it('counts only cases with expectations and rejects invalid JSON', () => {
    expect(countSkillEvalCases(new TextEncoder().encode(JSON.stringify({
      evals: [{ expectations: ['ok'] }, { expectations: [] }, null]
    })))).toBe(1);
    expect(() => countSkillEvalCases(new TextEncoder().encode('{'))).toThrow(
      expect.objectContaining({ code: 'BUNDLE.INVALID_EVAL_CASES', message: expect.stringContaining('valid JSON') })
    );
  });
});
