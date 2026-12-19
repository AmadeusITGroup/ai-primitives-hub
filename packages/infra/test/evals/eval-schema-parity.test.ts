import path from 'node:path';
import {
  createReleaseManifestPlan,
  EVAL_CASES_MAX_BYTES,
  EVAL_FRAMEWORK_HTTPS_URL_PATTERN,
  EVAL_REPORT_MIN_BYTES,
  DEPLOYMENT_MANIFEST_SCHEMA as manifestSchema,
  PRIMITIVE_KINDS,
  SKILL_EVAL_FRAMEWORK,
  SKILL_EVAL_URL,
  EVAL_SUMMARY_SCHEMA as summarySchema,
  validateEvalSummary,
} from '@ai-primitives-hub/core';
import type {
  EvalSummary,
} from '@ai-primitives-hub/core';
import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  EVAL_CASES_MAX_BYTES as libCasesMaxBytes,
  EVAL_REPORT_MIN_BYTES as libReportMinBytes,
  SKILL_EVAL_FRAMEWORK as libSkillEvalFramework,
  SKILL_EVAL_URL as libSkillEvalUrl,
} from '../../../../lib/src/eval-constants';
import {
  PRIMITIVE_KINDS as libPrimitiveKinds,
  EVAL_FRAMEWORK_HTTPS_URL_PATTERN as libUrlPattern,
} from '../../../../lib/src/evals';
import {
  JsonSchemaValidator,
} from '../../src/governance/json-schema-validator';

const sample = (): EvalSummary => ({
  schemaVersion: 1,
  items: { demo: {
    kind: 'skill', framework: { name: 'example', version: '1', url: 'https://example.com' },
    suite: { evalCount: 1, sha256: 'abc', path: 'metadata/evals/cases.json', sourcePath: 'evals/cases.json' },
    latest: { iteration: 1, date: '', evalsRun: 1, harness: '', models: [],
      passRate: { withItem: 1, baseline: null, previous: null }, blindComparison: null,
      usage: { totalTokens: null, durationSeconds: null }, reportUrl: null }, history: []
  } }
});
const summaryValidator = new JsonSchemaValidator();

it('keeps lib evaluation contract copies in sync with core', () => {
  expect(libUrlPattern).toBe(EVAL_FRAMEWORK_HTTPS_URL_PATTERN);
  expect([...libPrimitiveKinds]).toEqual([...PRIMITIVE_KINDS]);
  expect([libCasesMaxBytes, libReportMinBytes, libSkillEvalFramework, libSkillEvalUrl])
    .toEqual([EVAL_CASES_MAX_BYTES, EVAL_REPORT_MIN_BYTES, SKILL_EVAL_FRAMEWORK, SKILL_EVAL_URL]);
});

describe('evaluation summary schema parity', () => {
  it.each([
    ['valid', (_s: EvalSummary) => {}, true, true],
    ['additive fields', (s: EvalSummary) => {
      Object.assign(s, { future: 1 });
      Object.assign(s.items.demo.framework, { future: 1 });
      Object.assign(s.items.demo.latest.passRate, { future: 1 });
    }, true, true],
    ['invalid known field', (s: EvalSummary) => {
      s.items.demo.latest.passRate.withItem = 2;
    }, false, false],
    ['unsafe integer count', (s: EvalSummary) => {
      s.items.demo.suite.evalCount = Number.MAX_SAFE_INTEGER + 1;
    }, false, false],
    ['blank name', (s: EvalSummary) => {
      s.items.demo.framework.name = '  ';
    }, false, false],
    ['blank version', (s: EvalSummary) => {
      s.items.demo.framework.version = '  ';
    }, false, false],
    ['blank hash', (s: EvalSummary) => {
      s.items.demo.suite.sha256 = '  ';
    }, false, false],
    ['empty segment', (s: EvalSummary) => {
      s.items.demo.suite.path = 'a//b';
    }, false, false],
    ['trailing slash', (s: EvalSummary) => {
      s.items.demo.suite.path = 'a/';
    }, false, false],
    ['dot segment', (s: EvalSummary) => {
      s.items.demo.suite.path = 'a/./b';
    }, false, false],
    ['uppercase HTTPS', (s: EvalSummary) => {
      s.items.demo.framework.url = 'HTTPS://example.com';
    }, true, true],
    ['numeric port and path', (s: EvalSummary) => {
      s.items.demo.framework.url = 'https://example.com:8443/path?q=1#fragment';
    }, true, true],
    ['largest port', (s: EvalSummary) => {
      s.items.demo.framework.url = 'https://example.com:65535/';
    }, true, true],
    ['out-of-range port', (s: EvalSummary) => {
      s.items.demo.framework.url = 'https://example.com:65536/';
    }, false, false],
    ['unicode path', (s: EvalSummary) => {
      s.items.demo.framework.url = 'https://example.com/café';
    }, false, false],
    ['encoded unicode path', (s: EvalSummary) => {
      s.items.demo.framework.url = 'https://example.com/caf%C3%A9';
    }, true, true],
    ['IPv6 host', (s: EvalSummary) => {
      s.items.demo.framework.url = 'https://[::1]:8443/';
    }, true, true],
    ['scheme without slashes', (s: EvalSummary) => {
      s.items.demo.framework.url = 'https:example.com';
    }, false, false],
    ['non-numeric port', (s: EvalSummary) => {
      s.items.demo.framework.url = 'https://example.com:bad';
    }, false, false],
    ['space in URL', (s: EvalSummary) => {
      s.items.demo.framework.url = 'https://example.com/a b';
    }, false, false],
    ['trailing newline', (s: EvalSummary) => {
      s.items.demo.framework.url = 'https://example.com\n';
    }, false, false],
    ['userinfo', (s: EvalSummary) => {
      s.items.demo.framework.url = 'https://user@example.com';
    }, false, false],
    ['non HTTPS', (s: EvalSummary) => {
      s.items.demo.framework.url = 'http://example.com';
    }, false, false],
    ['range ordering (cross-field)', (s: EvalSummary) => {
      s.items.demo.latest.trials = { count: 2, passRateWithItem: { min: 0.9, max: 0.1 }, passRateBaseline: null };
    }, true, false],
    ['activation counts (cross-field)', (s: EvalSummary) => {
      s.items.demo.latest.activation = { shouldTrigger: { total: 1, triggered: 2 }, shouldNotTrigger: { total: 0, triggered: 0 } };
    }, true, false]
  ])('%s', (_name, mutate, schemaAccepts, runtimeAccepts) => {
    const value = sample();
    mutate(value);
    const schemaResult = summaryValidator.validate(summarySchema, value);
    expect(schemaResult.valid, JSON.stringify(schemaResult.issues)).toBe(schemaAccepts);
    let accepted = true;
    try {
      validateEvalSummary(value);
    } catch {
      accepted = false;
    }
    expect(accepted).toBe(runtimeAccepts);
  });
});

describe('deployment manifest schema', () => {
  it('validates built manifests and rejects invalid evaluation metadata', async () => {
    const validator = new JsonSchemaValidator({ schemas: [summarySchema] });
    const files = new Map([
      ['LICENSE', 'License'], ['skills/demo/SKILL.md', '# Demo'], ['evals/cases.json', '{"evals":[]}'],
      ['collections/demo.collection.yml', 'id: demo\nname: Demo\nitems:\n  - path: skills/demo/SKILL.md\n    kind: skill\n    evals: evals/cases.json\n']
    ]);
    const readFile = (p: string) => Promise.resolve(new TextEncoder().encode(files.get(p)));
    const tree = {
      readFile,
      readRegularFile: readFile,
      listFiles: (p: string) => Promise.resolve([...files.keys()].filter((f) => p === '.' || f.startsWith(`${p}/`)))
    };
    const revision = 'abcdef0123456789abcdef0123456789abcdef01';
    const plan = await createReleaseManifestPlan({
      repoRoot: path.resolve('/repo'), collectionFile: 'collections/demo.collection.yml',
      version: '1.0.0', source: 'https://github.com/example/example', revision, packageMetadata: { license: 'Example' }
    }, {
      openRevision: () => Promise.resolve({ revision, ...tree }),
      openWorkingTree: () => tree,
      readRemoteUrl: () => Promise.resolve('https://github.com/example/example')
    });
    const value = { ...plan.manifest, evals: sample() };
    const valid = validator.validate(manifestSchema, value);
    expect(valid.valid, JSON.stringify(valid.issues)).toBe(true);
    expect(validator.validate(manifestSchema, { ...value, evals: { schemaVersion: 2, future: true } }).valid).toBe(true);
    expect(validator.validate(manifestSchema, { ...value, evals: { schemaVersion: 1, items: {} } }).valid).toBe(false);
    const item = value.items![0];
    expect(validator.validate(manifestSchema, { ...value, items: [{ ...item, kind: 'prompt' }] }).valid).toBe(true);
    expect(validator.validate(manifestSchema, { ...value, items: [{ ...item, evals: { sourcePath: 'evals/cases.json', framework: 'skill-eval' } }] }).valid).toBe(false);
    expect(validator.validate(manifestSchema, { ...value, items: [{ ...item, evals: { path: 'metadata/cases.json', sourcePath: '../../secret', framework: 'skill-eval' } }] }).valid).toBe(false);
  });
});
