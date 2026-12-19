import * as assert from 'node:assert';
import {
  spawnSync,
} from 'node:child_process';
import {
  createHash,
} from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import {
  createLegacyReleaseManifestPlan,
  createReleaseManifestPlan,
} from '../src/release-manifest';

const createTempDir = (prefix: string): string => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const writeFile = (root: string, relativePath: string, content: string): void => {
  const fullPath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
};

const runGit = (root: string, args: string[]): string => {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  return result.stdout.trim();
};

const commitFixture = (root: string): string => {
  runGit(root, ['init']);
  runGit(root, ['config', 'user.email', 'test@example.com']);
  runGit(root, ['config', 'user.name', 'Release Manifest Test']);
  runGit(root, ['remote', 'add', 'origin', 'https://github.com/example/example.git']);
  runGit(root, ['add', '.']);
  runGit(root, ['commit', '-m', 'Fixture']);
  return runGit(root, ['rev-parse', 'HEAD']);
};

describe('createReleaseManifestPlan()', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = createTempDir('release-manifest-test-');
    writeFile(tempDir, 'LICENSE', 'Example license\n');
    writeFile(tempDir, 'README.md', '# Collection overview\n');
    writeFile(tempDir, 'prompts/hello.prompt.md', '# Hello\n');
    writeFile(tempDir, 'skills/example/SKILL.md', '# Example skill\n');
    writeFile(tempDir, 'skills/example/references/reference.md', '# Reference\n');
    writeFile(tempDir, 'skills/example/__pycache__/ignored.pyc', 'cache');
    writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
readme:
  path: README.md
items:
  - path: prompts/hello.prompt.md
    kind: prompt
  - path: skills/example/SKILL.md
    kind: skill
`);
    commitFixture(tempDir);
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('creates a canonical manifest with an integrity inventory over archive bytes', () => {
    const revision = runGit(tempDir, ['rev-parse', 'HEAD']);
    const plan = createReleaseManifestPlan({
      repoRoot: tempDir,
      collectionFile: 'collections/example.collection.yml',
      version: '1.2.3',
      source: 'https://github.com/example/example.git',
      revision,
      packageMetadata: { license: 'Example-License' }
    });

    const manifest = plan.manifest as {
      formatVersion: number;
      items: { path: string; kind: string }[];
      files: { path: string; role: string; size: number; sha256: string }[];
      provenance: { source: string; revision: string; sourceSnapshotPath: string; licensePath: string };
    };

    assert.strictEqual(manifest.formatVersion, 1);
    assert.deepStrictEqual(manifest.items.map((item) => item.kind), ['prompt', 'skill']);
    assert.deepStrictEqual(plan.entries.map((entry) => entry.path), [
      'LICENSE',
      'README.md',
      'metadata/source/collections/example.collection.yml',
      'prompts/hello.prompt.md',
      'skills/example/SKILL.md',
      'skills/example/references/reference.md'
    ]);
    assert.ok(!plan.entries.some((entry) => entry.path.includes('__pycache__')));
    assert.strictEqual(manifest.provenance.source, 'https://github.com/example/example');
    assert.strictEqual(manifest.provenance.revision, revision);
    assert.strictEqual(manifest.provenance.sourceSnapshotPath, 'metadata/source/collections/example.collection.yml');
    assert.strictEqual(manifest.provenance.licensePath, 'LICENSE');
    assert.ok(manifest.files.every((file) => /^sha256:[a-f0-9]{64}$/.test(file.sha256)));
    assert.ok(manifest.files.some((file) => file.path === 'README.md' && file.role === 'metadata'));
    assert.ok(manifest.files.some((file) => file.path === 'skills/example/references/reference.md' && file.role === 'installable'));
  });

  it('reports missing license before reading cases absent from the revision', () => {
    fs.rmSync(path.join(tempDir, 'LICENSE'));
    writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals: evals/cases.json
`);
    runGit(tempDir, ['add', '-A']);
    runGit(tempDir, ['commit', '-m', 'Remove license']);
    writeFile(tempDir, 'evals/cases.json', '{"evals":[]}');
    assert.throws(() => createReleaseManifestPlan({
      repoRoot: tempDir, collectionFile: 'collections/example.collection.yml', version: '1.0.0',
      source: 'https://github.com/example/example.git'
    }), /No source license/);
    assert.strictEqual(createLegacyReleaseManifestPlan({
      repoRoot: tempDir, collectionFile: 'collections/example.collection.yml', version: '1.0.0'
    }).evalsAssets?.length, 1);
  });

  it('builds a bundle with an eval summary, governed cases metadata, and a report asset', () => {
    const cases = JSON.stringify({ evals: [{ id: 'quality-1', expectations: ['answer'] }] });
    writeFile(tempDir, 'skills/example/evals/cases.json', cases);
    writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
readme:
  path: README.md
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals:
      path: skills/example/evals/cases.json
      framework: promptfoo
`);
    const sha256 = createHash('sha256').update(cases).digest('hex');
    writeFile(tempDir, 'ci/summaries/skill.json', JSON.stringify({
      kind: 'skill',
      framework: { name: 'promptfoo', version: '1.0.0' },
      suite: { evalCount: 1, sha256 },
      latest: {
        iteration: 1,
        date: '2026-12-01T00:00:00Z',
        evalsRun: 1,
        harness: 'test',
        models: [],
        passRate: { withItem: 1, baseline: null, previous: null },
        blindComparison: null,
        usage: { totalTokens: null, durationSeconds: null },
        reportUrl: null
      },
      history: []
    }));
    writeFile(tempDir, 'ci/reports/skill.html', `<html>${'x'.repeat(1024)}</html>`);
    writeFile(tempDir, 'ci/eval-inputs.json', JSON.stringify({
      schemaVersion: 1,
      collections: {
        example: {
          example: { summary: 'summaries/skill.json', report: 'reports/skill.html' }
        }
      }
    }));
    runGit(tempDir, ['add', '.']);
    runGit(tempDir, ['commit', '-m', 'Add eval release fixture']);

    const script = path.join(__dirname, '../../bin/build-collection-bundle.js');
    const result = spawnSync(process.execPath, [
      script,
      '--collection-file', 'collections/example.collection.yml',
      '--version', '1.2.3',
      '--repo-slug', 'example/example',
      '--out-dir', 'dist',
      '--eval-inputs', 'ci/eval-inputs.json',
      '--release-tag', 'example-v1.2.3'
    ], { cwd: tempDir, encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);

    const output = JSON.parse(result.stdout) as {
      manifestAsset: string;
      zipAsset: string;
      evalReportAssets?: string[];
      evalsAssets?: string[];
    };
    const resolveAsset = (asset: string): string => path.isAbsolute(asset) ? asset : path.join(tempDir, asset);
    const manifest = yaml.load(fs.readFileSync(resolveAsset(output.manifestAsset), 'utf8')) as {
      items: { id: string; evals: { path: string } }[];
      files: { path: string; role: string }[];
      evals?: { schemaVersion: number; items: Record<string, { framework: { name: string }; latest: { reportUrl: string | null } }> };
    };
    const skillId = manifest.items[0]?.id;
    assert.strictEqual(manifest.evals?.schemaVersion, 1);
    assert.strictEqual(manifest.evals?.items[skillId ?? '']?.framework.name, 'promptfoo');
    assert.ok(manifest.evals?.items[skillId ?? '']?.latest.reportUrl?.endsWith(`/example-v1.2.3/example.${skillId}.eval-report.html`));
    assert.ok(manifest.files.some((entry) => entry.role === 'metadata' && entry.path.endsWith('/cases.json')));
    assert.ok(fs.existsSync(resolveAsset(output.zipAsset)));
    assert.strictEqual(output.evalReportAssets?.length, 1);
    assert.ok(output.evalReportAssets?.every((asset) => fs.existsSync(resolveAsset(asset))));
    assert.ok(!output.evalsAssets || output.evalsAssets.length === 0);
  });

  it('keeps collection tags at the root and does not clone them onto items', () => {
    writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
tags: [argos, splunk]
readme:
  path: README.md
items:
  - path: prompts/hello.prompt.md
    kind: prompt
  - path: skills/example/SKILL.md
    kind: skill
    tags: [orchestration]
`);
    runGit(tempDir, ['add', 'collections/example.collection.yml']);
    runGit(tempDir, ['commit', '-m', 'Add collection tags']);

    const revision = runGit(tempDir, ['rev-parse', 'HEAD']);
    const plan = createReleaseManifestPlan({
      repoRoot: tempDir,
      collectionFile: 'collections/example.collection.yml',
      version: '1.2.3',
      source: 'https://github.com/example/example.git',
      revision,
      packageMetadata: { license: 'Example-License' }
    });
    const manifest = plan.manifest as {
      tags?: string[];
      items: { path: string; tags?: string[] }[];
    };

    assert.deepStrictEqual(manifest.tags, ['argos', 'splunk']);
    const prompt = manifest.items.find((item) => item.path === 'prompts/hello.prompt.md');
    const skill = manifest.items.find((item) => item.path === 'skills/example/SKILL.md');
    assert.strictEqual(prompt?.tags, undefined);
    assert.deepStrictEqual(skill?.tags, ['orchestration']);

    const legacy = createLegacyReleaseManifestPlan({
      repoRoot: tempDir,
      collectionFile: 'collections/example.collection.yml',
      version: '1.2.3'
    }).manifest as {
      tags?: string[];
      prompts: { file: string; tags?: string[] }[];
    };
    assert.deepStrictEqual(legacy.tags, ['argos', 'splunk']);
    assert.strictEqual(legacy.prompts.find((item) => item.file === 'prompts/hello.prompt.md')?.tags, undefined);
    assert.deepStrictEqual(legacy.prompts.find((item) => item.file === 'skills/example/SKILL.md')?.tags, ['orchestration']);
  });

  it('uses exact committed source bytes instead of later working-tree changes', () => {
    const revision = runGit(tempDir, ['rev-parse', 'HEAD']);
    writeFile(tempDir, 'prompts/hello.prompt.md', '# Changed only in the worktree\n');
    writeFile(tempDir, 'collections/example.collection.yml', 'id: changed\nname: Changed\nitems: []\n');

    const plan = createReleaseManifestPlan({
      repoRoot: tempDir,
      collectionFile: 'collections/example.collection.yml',
      version: '1.2.3',
      source: 'https://github.com/example/example.git',
      revision,
      packageMetadata: { license: 'Example-License' }
    });
    const manifest = plan.manifest as {
      id: string;
      provenance: { revision: string };
    };
    const prompt = plan.entries.find((entry) => entry.path === 'prompts/hello.prompt.md');
    const snapshot = plan.entries.find((entry) => entry.path === 'metadata/source/collections/example.collection.yml');

    assert.strictEqual(manifest.id, 'example');
    assert.strictEqual(manifest.provenance.revision, revision);
    assert.strictEqual(prompt?.bytes.toString('utf8'), '# Hello\n');
    assert.ok(snapshot?.bytes.toString('utf8').includes('id: example'));
  });

  it('packages committed evaluation cases as metadata and exposes legacy cases separately', () => {
    const content = '{"evals":[]}\n';
    const sourcePath = 'evals/example/evals.json';
    writeFile(tempDir, sourcePath, content);
    writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals: ${sourcePath}
`);
    runGit(tempDir, ['add', '.']);
    runGit(tempDir, ['commit', '-m', 'Add eval cases']);
    const revision = runGit(tempDir, ['rev-parse', 'HEAD']);
    writeFile(tempDir, sourcePath, '{"evals":[1]}\n');

    const plan = createReleaseManifestPlan({
      repoRoot: tempDir,
      collectionFile: 'collections/example.collection.yml',
      version: '1.2.3',
      source: 'https://github.com/example/example.git',
      revision
    });
    const manifest = plan.manifest as {
      items: { evals: unknown }[];
      files: { path: string; role: string; size: number; sha256: string }[];
    };
    const archivePath = 'metadata/evals/example/evals.json';
    assert.deepStrictEqual(manifest.items[0].evals, { path: archivePath, sourcePath, framework: 'skill-eval' });
    assert.strictEqual(plan.entries.find((entry) => entry.path === archivePath)?.bytes.toString(), content);
    assert.deepStrictEqual(plan.evalCaseFiles, [{
      itemId: 'example',
      sourcePath,
      framework: 'skill-eval',
      bytes: Buffer.from(content)
    }]);
    assert.deepStrictEqual(manifest.files.find((file) => file.path === archivePath), {
      path: archivePath, role: 'metadata', size: Buffer.byteLength(content),
      sha256: `sha256:${createHash('sha256').update(content).digest('hex')}`
    });

    const legacy = createLegacyReleaseManifestPlan({
      repoRoot: tempDir,
      collectionFile: 'collections/example.collection.yml',
      version: '1.2.3'
    });
    const legacyManifest = legacy.manifest as { prompts: { evals: unknown }[] };
    const assets = (legacy as typeof legacy & { evalsAssets?: { path: string; bytes: Buffer }[] }).evalsAssets;
    assert.deepStrictEqual(legacyManifest.prompts[0].evals, { sourcePath, framework: 'skill-eval' });
    assert.deepStrictEqual(assets, [{ path: 'example.example.evals.json', bytes: Buffer.from('{"evals":[1]}\n') }]);
    assert.deepStrictEqual(legacy.evalCaseFiles, [{
      itemId: 'example',
      sourcePath,
      framework: 'skill-eval',
      bytes: Buffer.from('{"evals":[1]}\n')
    }]);
    assert.ok(!legacy.entries.some((entry) => entry.path.includes('evals.json')));
  });

  it('rejects cases symlinks outside the repository in a legacy plan', function () {
    if (process.platform === 'win32') {
      this.skip();
    }
    writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals: { path: cases.yaml, framework: custom }
`);
    const outside = createTempDir('outside-eval-cases-');
    try {
      writeFile(outside, 'cases.yaml', 'test: true\n');
      fs.symlinkSync(path.join(outside, 'cases.yaml'), path.join(tempDir, 'cases.yaml'));
      assert.throws(() => createLegacyReleaseManifestPlan({
        repoRoot: tempDir,
        collectionFile: 'collections/example.collection.yml',
        version: '1.2.3'
      }), /regular|inside/i);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('rejects cases symlinks to files inside the repository in a legacy plan', function () {
    if (process.platform === 'win32') {
      this.skip();
    }
    writeFile(tempDir, 'actual.yaml', 'test: true\n');
    fs.symlinkSync('actual.yaml', path.join(tempDir, 'cases.yaml'));
    writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals: { path: cases.yaml, framework: custom }
`);
    assert.throws(() => createLegacyReleaseManifestPlan({
      repoRoot: tempDir, collectionFile: 'collections/example.collection.yml', version: '1.2.3'
    }), /regular|symlink/i);
  });

  ([
    ['cases', 'skills/example/SKILL.md', 'alias/evals/cases.json', 'alias/evals/cases.json'],
    ['item', 'alias/SKILL.md', 'skills/example/evals/cases.json', 'alias/SKILL.md']
  ] as const).forEach(([label, itemPath, casesPath, rejectedPath]) => {
    it(`rejects a symlinked ancestor in a legacy ${label} path`, function () {
      if (process.platform === 'win32') {
        this.skip();
      }
      writeFile(tempDir, 'skills/example/evals/cases.json', '{"evals":[]}');
      writeFile(tempDir, 'skills/example/evals/files/fixture.txt', 'fixture');
      fs.symlinkSync('skills/example', path.join(tempDir, 'alias'), 'dir');
      writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
items:
  - path: ${itemPath}
    kind: skill
    evals: ${casesPath}
`);
      assert.throws(() => createLegacyReleaseManifestPlan({
        repoRoot: tempDir, collectionFile: 'collections/example.collection.yml', version: '1.2.3'
      }), (error: Error) => /symlink/i.test(error.message) && error.message.includes(rejectedPath));
    });
  });

  it('rejects cases through a symlinked parent outside the repository', function () {
    if (process.platform === 'win32') {
      this.skip();
    }
    const outside = createTempDir('outside-eval-parent-');
    try {
      writeFile(outside, 'cases.yaml', 'test: true\n');
      fs.symlinkSync(outside, path.join(tempDir, 'evals'));
      writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals: { path: evals/cases.yaml, framework: custom }
`);
      assert.throws(() => createLegacyReleaseManifestPlan({
        repoRoot: tempDir, collectionFile: 'collections/example.collection.yml', version: '1.2.3'
      }), /inside the repository: evals\/cases\.yaml/);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('rejects cases declared inside another item directory', () => {
    writeFile(tempDir, 'skills/other/SKILL.md', '# Other\n');
    writeFile(tempDir, 'skills/other/evals.json', '{"evals":[]}');
    writeFile(tempDir, 'skills/other/files/needed.txt', 'needed');
    writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals: skills/other/evals.json
  - path: skills/other/SKILL.md
    kind: skill
`);
    runGit(tempDir, ['add', '.']);
    runGit(tempDir, ['commit', '-m', 'Add eval cases']);
    const options = {
      repoRoot: tempDir, collectionFile: 'collections/example.collection.yml', version: '1.2.3',
      revision: runGit(tempDir, ['rev-parse', 'HEAD']), source: 'https://github.com/example/example'
    };
    assert.throws(() => createReleaseManifestPlan(options), /cases.*another item/i);
    assert.throws(() => createLegacyReleaseManifestPlan(options), /cases.*another item/i);
  });

  it('rejects fixture exclusion overlapping another item', () => {
    writeFile(tempDir, 'evals/cases.json', '{"evals":[]}');
    writeFile(tempDir, 'evals/files/another.prompt.md', '# Prompt');
    writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals: evals/cases.json
  - path: evals/files/another.prompt.md
    kind: prompt
`);
    runGit(tempDir, ['add', '.']);
    runGit(tempDir, ['commit', '-m', 'Add eval cases']);
    const options = {
      repoRoot: tempDir, collectionFile: 'collections/example.collection.yml', version: '1.2.3',
      revision: runGit(tempDir, ['rev-parse', 'HEAD']), source: 'https://github.com/example/example'
    };
    assert.throws(() => createReleaseManifestPlan(options), /cases.*another item/i);
    assert.throws(() => createLegacyReleaseManifestPlan(options), /cases.*another item/i);
  });

  ([
    ['own entry', 'skills/example/SKILL.md', ''],
    ['aliased skill directory', 'skills/other/cases.yaml', '  - path: skills/other/SKILL.md\n    kind: skills\n'],
    ['aliased plugin directory', 'plugins/other/cases.yaml', '  - path: plugins/other/plugin.json\n    kind: plugins\n']
  ] as const).forEach(([label, casesPath, other]) => {
    it(`rejects cases overlapping ${label} in both planners`, () => {
      writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals: { path: ${casesPath}, framework: custom }
${other}`);
      writeFile(tempDir, casesPath, 'cases');
      runGit(tempDir, ['add', '.']);
      runGit(tempDir, ['commit', '-m', 'Add eval']);
      const options = { repoRoot: tempDir, collectionFile: 'collections/example.collection.yml', version: '1.0.0' };
      for (const plan of [createReleaseManifestPlan, createLegacyReleaseManifestPlan]) {
        assert.throws(() => plan(options), /cases.*conflict/i);
      }
    });
  });

  it('reports duplicate ids before colliding eval metadata paths', () => {
    writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
items:
  - path: one/example/SKILL.md
    kind: skill
    evals: one/evals.json
  - path: two/example/SKILL.md
    kind: skill
    evals: two/evals.json
`);
    for (const file of ['one/example/SKILL.md', 'two/example/SKILL.md', 'one/evals.json', 'two/evals.json']) {
      writeFile(tempDir, file, file.endsWith('.json') ? '{"evals":[]}' : '# Skill');
    }
    runGit(tempDir, ['add', '.']);
    runGit(tempDir, ['commit', '-m', 'Add evals']);
    const options = { repoRoot: tempDir, collectionFile: 'collections/example.collection.yml', version: '1.0.0' };
    for (const plan of [createReleaseManifestPlan, createLegacyReleaseManifestPlan]) {
      assert.throws(() => plan({
        ...options
      }), /duplicate item id: example/);
    }
  });

  [false, true].forEach((evalFirst) => {
    it(`rejects eval and non-eval ID collisions in either order (eval first: ${String(evalFirst)})`, () => {
      const evaluated = '  - path: skills/example/SKILL.md\n    kind: skill\n    evals: evals/cases.json\n';
      const ordinary = '  - path: prompts/example.md\n    kind: prompt\n';
      writeFile(tempDir, 'collections/example.collection.yml', `id: example\nname: Example\nitems:\n${evalFirst ? evaluated + ordinary : ordinary + evaluated}`);
      writeFile(tempDir, 'prompts/example.md', '# Prompt');
      writeFile(tempDir, 'evals/cases.json', '{"evals":[]}');
      runGit(tempDir, ['add', '.']);
      runGit(tempDir, ['commit', '-m', 'Add eval']);
      const options = { repoRoot: tempDir, collectionFile: 'collections/example.collection.yml', version: '1.0.0' };
      for (const plan of [createReleaseManifestPlan, createLegacyReleaseManifestPlan]) {
        assert.throws(() => plan(options), /duplicate item id: example/);
      }
    });
  });

  it('uses the legacy alias item ID when checking eval collisions', () => {
    writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals: evals/cases.json
  - path: legacy/other/example.md
    kind: skills
`);
    writeFile(tempDir, 'legacy/other/example.md', '# Alias');
    writeFile(tempDir, 'evals/cases.json', '{"evals":[]}');
    const options = { repoRoot: tempDir, collectionFile: 'collections/example.collection.yml', version: '1.0.0' };
    assert.throws(() => createLegacyReleaseManifestPlan(options), /duplicate item id: example/);
  });

  it('distinguishes governed and legacy IDs for directory aliases', () => {
    writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals: evals/cases.json
  - path: legacy/example/SKILL.md
    kind: skills
`);
    writeFile(tempDir, 'legacy/example/SKILL.md', '# Alias');
    writeFile(tempDir, 'evals/cases.json', '{"evals":[]}');
    runGit(tempDir, ['add', '.']);
    runGit(tempDir, ['commit', '-m', 'Add eval']);
    const options = { repoRoot: tempDir, collectionFile: 'collections/example.collection.yml', version: '1.0.0' };
    assert.throws(() => createReleaseManifestPlan(options), /duplicate item id: example/);
    assert.doesNotThrow(() => createLegacyReleaseManifestPlan(options));
  });

  it('keeps duplicate item IDs in legacy collections without evals', () => {
    writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
items:
  - path: first/example.prompt.md
    kind: prompt
  - path: second/example.prompt.md
    kind: prompt
`);
    writeFile(tempDir, 'first/example.prompt.md', '# First');
    writeFile(tempDir, 'second/example.prompt.md', '# Second');
    const plan = createLegacyReleaseManifestPlan({
      repoRoot: tempDir, collectionFile: 'collections/example.collection.yml', version: '1.0.0'
    });
    assert.deepStrictEqual(plan.entries.map((entry) => entry.path), ['first/example.prompt.md', 'second/example.prompt.md']);
    assert.strictEqual((plan.manifest.prompts as unknown[]).length, 2);
  });

  it('keeps duplicate non-eval IDs when another item declares evals', () => {
    writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
items:
  - path: first/example.prompt.md
    kind: prompt
  - path: second/example.prompt.md
    kind: prompt
  - path: skills/example/SKILL.md
    kind: skill
    evals: evals/cases.json
`);
    writeFile(tempDir, 'first/example.prompt.md', '# First');
    writeFile(tempDir, 'second/example.prompt.md', '# Second');
    writeFile(tempDir, 'evals/cases.json', '{"evals":[]}');
    const plan = createLegacyReleaseManifestPlan({
      repoRoot: tempDir, collectionFile: 'collections/example.collection.yml', version: '1.0.0'
    });
    assert.strictEqual((plan.manifest.prompts as unknown[]).length, 3);
    assert.strictEqual(plan.evalsAssets?.length, 1);
  });

  it('rejects a skill entry inside its own excluded fixtures in both planners', () => {
    writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
items:
  - path: skills/example/evals/files/SKILL.md
    kind: skill
    evals: skills/example/evals/cases.json
`);
    writeFile(tempDir, 'skills/example/evals/files/SKILL.md', '# Example');
    writeFile(tempDir, 'skills/example/evals/cases.json', '{"evals":[]}');
    runGit(tempDir, ['add', '.']);
    runGit(tempDir, ['commit', '-m', 'Add eval']);
    const options = { repoRoot: tempDir, collectionFile: 'collections/example.collection.yml', version: '1.0.0' };
    for (const plan of [createReleaseManifestPlan, createLegacyReleaseManifestPlan]) {
      assert.throws(() => plan(options), /cases.*conflict/i);
    }
  });

  it('keeps custom framework files inside a skill as installable files', () => {
    writeFile(tempDir, 'skills/example/evals/config.yaml', 'tests: []\n');
    writeFile(tempDir, 'skills/example/evals/files/input.txt', 'fixture\n');
    writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals: { path: skills/example/evals/config.yaml, framework: custom }
`);
    runGit(tempDir, ['add', '.']);
    runGit(tempDir, ['commit', '-m', 'Add custom cases']);
    const options = {
      repoRoot: tempDir,
      collectionFile: 'collections/example.collection.yml',
      version: '1.2.3',
      source: 'https://github.com/example/example.git',
      revision: runGit(tempDir, ['rev-parse', 'HEAD'])
    };
    const governed = createReleaseManifestPlan(options);
    const legacy = createLegacyReleaseManifestPlan(options);
    const manifest = governed.manifest as { items: { evals: unknown }[] };
    assert.deepStrictEqual(manifest.items[0].evals, {
      path: 'metadata/evals/example/config.yaml',
      sourcePath: 'skills/example/evals/config.yaml',
      framework: 'custom'
    });
    for (const plan of [governed, legacy]) {
      assert.ok(!plan.entries.some((entry) => entry.path === 'skills/example/evals/config.yaml'));
      assert.ok(plan.entries.some((entry) => entry.path === 'skills/example/evals/files/input.txt' && entry.role === 'installable'));
      assert.ok(plan.entries.some((entry) => entry.path === 'skills/example/references/reference.md'));
    }
    assert.strictEqual(legacy.evalsAssets?.[0].path, 'example.example.config.yaml');
    assert.strictEqual(legacy.evalsAssets?.[0].bytes.toString(), 'tests: []\n');
  });

  ([
    ['skills/example/evals.json', 'skill-eval', '{"evals":[]}', 'skills/example/files/needed.txt', true],
    ['skills/example/cases.yaml', 'custom', 'tests: []', 'skills/example/files/needed.txt', true],
    ['skills/example/evals/evals.json', 'skill-eval', '{"evals":[]}', 'skills/example/evals/files/input.txt', false]
  ] as const).forEach(([casesPath, framework, content, assetPath, shouldInstall]) => {
    it(`handles ${framework} cases at ${casesPath} without dropping skill assets`, () => {
      writeFile(tempDir, casesPath, content);
      writeFile(tempDir, assetPath, 'fixture');
      writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals: { path: ${casesPath}, framework: ${framework} }
`);
      runGit(tempDir, ['add', '.']);
      runGit(tempDir, ['commit', '-m', 'Add eval fixture']);
      const options = {
        repoRoot: tempDir,
        collectionFile: 'collections/example.collection.yml',
        version: '1.2.3',
        source: 'https://github.com/example/example.git',
        revision: runGit(tempDir, ['rev-parse', 'HEAD'])
      };
      for (const plan of [createReleaseManifestPlan(options), createLegacyReleaseManifestPlan(options)]) {
        assert.strictEqual(plan.entries.some((entry) => entry.path === casesPath), false);
        assert.strictEqual(plan.entries.some((entry) => entry.path === assetPath && entry.role === 'installable'), shouldInstall);
      }
    });
  });

  it('rejects a committed symlink as evaluation cases', () => {
    writeFile(tempDir, 'collections/example.collection.yml', `id: example
name: Example
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals: { path: cases.yaml, framework: custom }
`);
    runGit(tempDir, ['add', 'collections/example.collection.yml']);
    const result = spawnSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: tempDir, input: 'target.yaml', encoding: 'utf8'
    });
    assert.strictEqual(result.status, 0, result.stderr);
    runGit(tempDir, ['update-index', '--add', '--cacheinfo', `120000,${result.stdout.trim()},cases.yaml`]);
    runGit(tempDir, ['commit', '-m', 'Add symlink']);
    assert.throws(() => createReleaseManifestPlan({
      repoRoot: tempDir,
      collectionFile: 'collections/example.collection.yml',
      version: '1.2.3',
      source: 'https://github.com/example/example.git',
      revision: runGit(tempDir, ['rev-parse', 'HEAD'])
    }), /regular/i);
  });

  it('plans a legacy archive without fabricating governed license evidence', () => {
    fs.rmSync(path.join(tempDir, 'LICENSE'));

    const plan = createLegacyReleaseManifestPlan({
      repoRoot: tempDir,
      collectionFile: 'collections/example.collection.yml',
      version: '1.2.3'
    });
    const manifest = plan.manifest as Record<string, unknown> & {
      prompts: { file: string }[];
    };

    assert.strictEqual(manifest.formatVersion, undefined);
    assert.strictEqual(manifest.files, undefined);
    assert.strictEqual(manifest.provenance, undefined);
    assert.strictEqual(manifest.license, 'MIT');
    assert.deepStrictEqual(plan.entries.map((entry) => entry.path), [
      'prompts/hello.prompt.md',
      'skills/example/SKILL.md',
      'skills/example/references/reference.md'
    ]);
    assert.deepStrictEqual(manifest.prompts.map((item) => item.file), [
      'prompts/hello.prompt.md',
      'skills/example/SKILL.md'
    ]);
  });
});
