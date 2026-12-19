/**
 * Publish Collections CLI Tests
 *
 * Tests for the publish-collections.js CLI script functions.
 * These tests cover the critical CI/CD workflow functionality.
 */
import * as assert from 'node:assert';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';

// Import the publish-collections module - use require for CommonJS
// When compiled to dist-test/test/, need to resolve back to lib/bin/
const libRoot = path.resolve(__dirname, '..', '..');
const publishModule = require(path.join(libRoot, 'bin', 'publish-collections.js'));

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(root: string, relativePath: string, content: string): void {
  const fullPath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

describe('Publish Collections CLI', () => {
  describe('computeChangedPathsFromGitDiff()', () => {
    const { computeChangedPathsFromGitDiff } = publishModule;

    it('should parse and de-dupe git output', () => {
      const mockSpawnSync = (cmd: string, args: string[]) => {
        if (cmd === 'git' && args[0] === 'rev-parse') {
          return { status: 0 };
        }
        if (cmd === 'git' && args[0] === 'diff') {
          return {
            status: 0,
            stdout: 'prompts/a.md\nprompts/b.md\nprompts/a.md\n'
          };
        }
        return { status: 1 };
      };

      const result = computeChangedPathsFromGitDiff({
        repoRoot: '/tmp/test',
        base: 'abc123',
        head: 'def456',
        env: {},
        spawnSync: mockSpawnSync
      });

      assert.strictEqual(result.isInitialCommit, false);
      assert.deepStrictEqual(result.paths, ['prompts/a.md', 'prompts/b.md']);
    });

    it('should return isInitialCommit=true when HEAD~1 does not exist (initial commit)', () => {
      const mockSpawnSync = () => ({ status: 1 });

      const result = computeChangedPathsFromGitDiff({
        repoRoot: '/tmp/test',
        base: '0000000000000000000000000000000000000000',
        head: 'abc123',
        env: {},
        spawnSync: mockSpawnSync
      });

      assert.strictEqual(result.isInitialCommit, true);
      assert.deepStrictEqual(result.paths, []);
    });

    it('should return isInitialCommit=true when base SHA is empty string and no HEAD~1', () => {
      const mockSpawnSync = () => ({ status: 1 });

      const result = computeChangedPathsFromGitDiff({
        repoRoot: '/tmp/test',
        base: '',
        head: 'abc123',
        env: {},
        spawnSync: mockSpawnSync
      });

      assert.strictEqual(result.isInitialCommit, true);
    });

    it('should fall back to HEAD~1 when base commit does not exist (force-push scenario)', () => {
      let diffCalled = false;
      const mockSpawnSync = (cmd: string, args: string[]) => {
        if (cmd === 'git' && args[0] === 'rev-parse') {
          const ref = args[2];
          if (ref === 'nonexistent^{commit}') {
            return { status: 1 };
          }
          if (ref === 'abc123~1^{commit}') {
            return { status: 0 };
          }
          return { status: 0 };
        }
        if (cmd === 'git' && args[0] === 'diff') {
          diffCalled = true;
          assert.ok(args.includes('abc123~1'), 'Should fall back to HEAD~1');
          return { status: 0, stdout: 'prompts/changed.md\n' };
        }
        return { status: 1 };
      };

      const result = computeChangedPathsFromGitDiff({
        repoRoot: '/tmp/test',
        base: 'nonexistent',
        head: 'abc123',
        env: {},
        spawnSync: mockSpawnSync
      });

      assert.strictEqual(diffCalled, true);
      assert.strictEqual(result.isInitialCommit, false);
      assert.deepStrictEqual(result.paths, ['prompts/changed.md']);
    });

    it('should return empty paths when head is not provided', () => {
      const result = computeChangedPathsFromGitDiff({
        repoRoot: '/tmp/test',
        base: 'abc123',
        head: '',
        env: {},
        spawnSync: () => ({ status: 0 })
      });

      assert.strictEqual(result.isInitialCommit, false);
      assert.deepStrictEqual(result.paths, []);
    });
  });

  describe('listZipEntries()', () => {
    const { listZipEntries } = publishModule;
    let tempDir: string;

    beforeEach(() => {
      tempDir = createTempDir('zip-test-');
    });

    afterEach(() => {
      cleanup(tempDir);
    });

    it('should return entry names from a zip file', async function () {
      this.timeout(5000);

      const archiver = require('archiver');
      const zipPath = path.join(tempDir, 'test.zip');
      const output = fs.createWriteStream(zipPath);
      const archive = archiver('zip', { zlib: { level: 9 } });

      await new Promise<void>((resolve, reject) => {
        output.on('close', resolve);
        output.on('error', reject);
        archive.on('error', reject);

        archive.pipe(output);
        archive.append('content1', { name: 'file1.txt' });
        archive.append('content2', { name: 'dir/file2.txt' });
        archive.finalize();
      });

      const result = await listZipEntries(zipPath);

      assert.ok(Array.isArray(result.entries));
      assert.ok(result.entries.includes('file1.txt'));
      assert.ok(result.entries.includes('dir/file2.txt'));
    });
  });

  describe('validateGovernedReleaseAssets()', () => {
    const { validateGovernedReleaseAssets, PublishError } = publishModule;
    let tempDir: string;

    beforeEach(() => {
      tempDir = createTempDir('governed-release-validation-');
    });

    afterEach(() => {
      cleanup(tempDir);
    });

    it('accepts an exact standalone manifest and complete archive inventory', async () => {
      const prompt = Buffer.from('# Hello\n');
      const manifest = {
        formatVersion: 1,
        files: [{
          path: 'prompts/hello.md',
          role: 'installable',
          size: prompt.byteLength,
          sha256: `sha256:${crypto.createHash('sha256').update(prompt).digest('hex')}`
        }],
        provenance: { source: 'https://example.test/repo', revision: 'a'.repeat(40) }
      };
      const manifestPath = path.join(tempDir, 'deployment-manifest.yml');
      const manifestText = yaml.dump(manifest, { lineWidth: -1 });
      fs.writeFileSync(manifestPath, manifestText);

      await assert.doesNotReject(validateGovernedReleaseAssets({
        manifestAsset: manifestPath,
        zipAsset: path.join(tempDir, 'bundle.zip'),
        readArchive: async () => new Map([
          ['deployment-manifest.yml', Buffer.from(manifestText)],
          ['prompts/hello.md', prompt]
        ])
      }));
    });

    it('rejects an archive integrity mismatch before publication', async () => {
      const manifest = {
        formatVersion: 1,
        files: [{ path: 'prompts/hello.md', role: 'installable', size: 1, sha256: `sha256:${'0'.repeat(64)}` }],
        provenance: { source: 'https://example.test/repo', revision: 'a'.repeat(40) }
      };
      const manifestPath = path.join(tempDir, 'deployment-manifest.yml');
      const manifestText = yaml.dump(manifest, { lineWidth: -1 });
      fs.writeFileSync(manifestPath, manifestText);

      await assert.rejects(
        validateGovernedReleaseAssets({
          manifestAsset: manifestPath,
          zipAsset: path.join(tempDir, 'bundle.zip'),
          readArchive: async () => new Map([
            ['deployment-manifest.yml', Buffer.from(manifestText)],
            ['prompts/hello.md', Buffer.from('bad')]
          ])
        }),
        (error: unknown) => {
          if (!(error instanceof PublishError)) {
            return false;
          }
          return (error as { code?: string }).code === 'ARCHIVE_INTEGRITY_MISMATCH';
        }
      );
    });

    it('rejects archive content that is not declared by the inventory', async () => {
      const prompt = Buffer.from('# Hello\n');
      const manifest = {
        formatVersion: 1,
        files: [{
          path: 'prompts/hello.md',
          role: 'installable',
          size: prompt.byteLength,
          sha256: `sha256:${crypto.createHash('sha256').update(prompt).digest('hex')}`
        }],
        provenance: { source: 'https://example.test/repo', revision: 'a'.repeat(40) }
      };
      const manifestPath = path.join(tempDir, 'deployment-manifest.yml');
      const manifestText = yaml.dump(manifest, { lineWidth: -1 });
      fs.writeFileSync(manifestPath, manifestText);

      await assert.rejects(
        validateGovernedReleaseAssets({
          manifestAsset: manifestPath,
          zipAsset: path.join(tempDir, 'bundle.zip'),
          readArchive: async () => new Map([
            ['deployment-manifest.yml', Buffer.from(manifestText)],
            ['prompts/hello.md', prompt],
            ['metadata/untracked.txt', Buffer.from('not declared')]
          ])
        }),
        (error: unknown) => error instanceof PublishError
          && (error as { code?: string }).code === 'INCOMPLETE_ARCHIVE_INVENTORY'
      );
    });

    it('rejects a historical legacy manifest at the governed publication gate', async () => {
      const manifestText = yaml.dump({
        id: 'legacy-bundle',
        version: '1.0.0',
        name: 'Legacy Bundle',
        prompts: [{ id: 'hello', file: 'prompts/hello.md', type: 'prompt' }]
      });
      const manifestPath = path.join(tempDir, 'deployment-manifest.yml');
      fs.writeFileSync(manifestPath, manifestText);

      await assert.rejects(
        validateGovernedReleaseAssets({
          manifestAsset: manifestPath,
          zipAsset: path.join(tempDir, 'bundle.zip'),
          readArchive: async () => new Map([
            ['deployment-manifest.yml', Buffer.from(manifestText)],
            ['prompts/hello.md', Buffer.from('# Hello\n')]
          ])
        }),
        (error: unknown) => error instanceof PublishError
          && (error as { code?: string }).code === 'INVALID_RELEASE_MANIFEST'
      );
    });
  });

  describe('getAllCollectionFiles()', () => {
    const { getAllCollectionFiles } = publishModule;
    let tempDir: string;

    beforeEach(() => {
      tempDir = createTempDir('collections-test-');
    });

    afterEach(() => {
      cleanup(tempDir);
    });

    it('should return all collection files with their IDs', () => {
      writeFile(tempDir, 'collections/first.collection.yml', `
id: first-collection
name: First Collection
items: []
`);
      writeFile(tempDir, 'collections/second.collection.yml', `
id: second-collection
name: Second Collection
items: []
`);

      const result = getAllCollectionFiles(tempDir);

      assert.strictEqual(result.length, 2);
      assert.ok(result.some((r: any) => r.id === 'first-collection'));
      assert.ok(result.some((r: any) => r.id === 'second-collection'));
    });

    it('should return empty array when no collections exist', () => {
      fs.mkdirSync(path.join(tempDir, 'collections'), { recursive: true });

      const result = getAllCollectionFiles(tempDir);

      assert.strictEqual(result.length, 0);
    });
  });

  describe('main() --dry-run', () => {
    const { main } = publishModule;
    let tempDir: string;

    beforeEach(() => {
      tempDir = createTempDir('publish-dry-run-');
    });

    afterEach(() => {
      cleanup(tempDir);
    });

    it('should not invoke gh release create in dry-run mode', async function () {
      this.timeout(10_000);

      writeFile(tempDir, 'package.json', JSON.stringify({
        name: 'test',
        description: 'test',
        license: 'MIT',
        repository: { url: 'https://example.com/test' },
        keywords: []
      }));
      writeFile(tempDir, 'collections/test.collection.yml', `
id: test-collection
name: Test Collection
items:
  - path: prompts/test.md
    kind: prompt
`);
      writeFile(tempDir, 'prompts/test.md', '# Test Prompt');
      writeFile(tempDir, 'LICENSE', 'Test fixture license\n');

      const { spawnSync } = require('node:child_process');
      spawnSync('git', ['init'], { cwd: tempDir });
      spawnSync('git', ['config', 'user.email', 'test@test.com'], { cwd: tempDir });
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: tempDir });
      spawnSync('git', ['add', '.'], { cwd: tempDir });
      spawnSync('git', ['commit', '-m', 'initial'], { cwd: tempDir });

      let ghReleaseCalled = false;
      const logs: string[] = [];
      const mockSpawnSync = (cmd: string, args: string[], opts: any) => {
        if (cmd === 'gh' && args[0] === 'release' && args[1] === 'create') {
          ghReleaseCalled = true;
          return { status: 0, stdout: '' };
        }
        return spawnSync(cmd, args, opts);
      };

      await main({
        repoRoot: tempDir,
        argv: ['--dry-run', '--changed-path', 'collections/test.collection.yml', '--repo-slug', 'test-owner/test-repo'],
        env: { GITHUB_TOKEN: 'fake-token' },
        logger: { log: (message: string) => logs.push(message) },
        spawnSync: mockSpawnSync
      });

      assert.strictEqual(ghReleaseCalled, false, 'gh release create should not be called in dry-run mode');
      assert.ok(!logs.some((message) => message.includes('--release-tag requires --eval-inputs')));
    });
  });

  describe('main() eval release publishing', () => {
    const { main } = publishModule;
    let tempDir: string;

    beforeEach(() => {
      tempDir = createTempDir('publish-eval-release-');
    });

    afterEach(() => {
      cleanup(tempDir);
    });

    it('rejects a legacy bundle before creating a release', async function () {
      this.timeout(10_000);
      writeFile(tempDir, 'package.json', JSON.stringify({
        name: 'test',
        repository: { url: 'https://github.com/example/test.git' }
      }));
      writeFile(tempDir, 'collections/test.collection.yml', `
id: test-collection
name: Test Collection
items:
  - path: prompts/test.md
    kind: prompt
`);
      writeFile(tempDir, 'prompts/test.md', '# Test\n');
      const { spawnSync } = require('node:child_process');
      for (const args of [
        ['init'],
        ['config', 'user.email', 'test@example.com'],
        ['config', 'user.name', 'Test'],
        ['add', '.'],
        ['commit', '-m', 'Initial fixture']
      ]) {
        const result = spawnSync('git', args, { cwd: tempDir, encoding: 'utf8' });
        assert.strictEqual(result.status, 0, result.stderr);
      }

      let releaseCreated = false;
      const mockSpawnSync = (command: string, args: string[], options: { cwd: string }) => {
        if (command === 'git' && args[0] === 'fetch') {
          return { status: 0, stdout: '', stderr: '' };
        }
        if (command === 'gh') {
          if (args[1] === 'create') {
            releaseCreated = true;
          }
          return { status: args[1] === 'view' ? 1 : 0, stdout: '', stderr: '' };
        }
        return spawnSync(command, args, options);
      };

      await assert.rejects(main({
        repoRoot: tempDir,
        argv: ['--changed-path', 'collections/test.collection.yml', '--repo-slug', 'example/test'],
        env: { GITHUB_TOKEN: 'fake-token' },
        logger: { log: () => undefined },
        spawnSync: mockSpawnSync
      }), (error: Error & { code?: string }) => error.code === 'INVALID_RELEASE_MANIFEST'
        && /not a governed formatVersion: 1/.test(error.message));
      assert.strictEqual(releaseCreated, false);
    });

    it('forwards the computed tag and uploads the report for a governed release', async () => {
      const cases = JSON.stringify({ evals: [{ id: 'quality-1', expectations: ['answer'] }] });
      writeFile(tempDir, 'package.json', JSON.stringify({
        name: 'test',
        description: 'test',
        license: 'MIT',
        repository: { url: 'https://github.com/test-owner/test-repo.git' },
        keywords: []
      }));
      writeFile(tempDir, 'README.md', '# Test collection\n');
      writeFile(tempDir, 'LICENSE', 'Example license\n');
      writeFile(tempDir, 'skills/sample/SKILL.md', '# Sample skill\n');
      writeFile(tempDir, 'skills/sample/evals/cases.json', cases);
      writeFile(tempDir, 'collections/test.collection.yml', `
id: test-collection
name: Test Collection
readme:
  path: README.md
items:
  - path: skills/sample/SKILL.md
    kind: skill
    evals:
      path: skills/sample/evals/cases.json
      framework: promptfoo
`);
      writeFile(tempDir, 'ci/summaries/sample.json', JSON.stringify({
        kind: 'skill',
        framework: { name: 'promptfoo', version: '1.0.0' },
        suite: { evalCount: 1, sha256: crypto.createHash('sha256').update(cases).digest('hex') },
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
      writeFile(tempDir, 'ci/reports/sample.html', `<html>${'x'.repeat(1024)}</html>`);
      writeFile(tempDir, 'ci/eval-inputs.json', JSON.stringify({
        schemaVersion: 1,
        collections: {
          'test-collection': {
            sample: { summary: 'summaries/sample.json', report: 'reports/sample.html' }
          }
        }
      }));

      const { spawnSync } = require('node:child_process');
      for (const args of [
        ['init'],
        ['config', 'user.email', 'test@example.com'],
        ['config', 'user.name', 'Test'],
        ['remote', 'add', 'origin', 'https://github.com/test-owner/test-repo.git'],
        ['add', '.'],
        ['commit', '-m', 'Initial fixture']
      ]) {
        const result = spawnSync('git', args, { cwd: tempDir, encoding: 'utf8' });
        assert.strictEqual(result.status, 0, result.stderr);
      }

      const releaseCalls: string[][] = [];
      const mockSpawnSync = (command: string, args: string[], options: { cwd: string }) => {
        if (command === 'git' && args[0] === 'fetch') {
          return { status: 0, stdout: '', stderr: '' };
        }
        if (command === 'gh' && args[0] === 'release' && args[1] === 'view') {
          return { status: 1, stdout: '', stderr: '' };
        }
        if (command === 'gh' && args[0] === 'release' && args[1] === 'create') {
          releaseCalls.push(args);
          return { status: 0, stdout: '', stderr: '' };
        }
        return spawnSync(command, args, options);
      };

      await main({
        repoRoot: tempDir,
        argv: [
          '--changed-path', 'collections/test.collection.yml',
          '--repo-slug', 'test-owner/test-repo',
          '--eval-inputs', 'ci/eval-inputs.json'
        ],
        env: { GITHUB_TOKEN: 'fake-token' },
        logger: { log: () => undefined },
        spawnSync: mockSpawnSync
      });

      assert.strictEqual(releaseCalls.length, 1);
      const releaseArgs = releaseCalls[0] ?? [];
      const tag = releaseArgs[2];
      assert.ok(tag);
      assert.ok(!releaseArgs.some((asset) => path.basename(asset) === 'test-collection.sample.cases.json'));
      assert.ok(releaseArgs.some((asset) => path.basename(asset) === 'test-collection.sample.eval-report.html'));
      const manifestAsset = releaseArgs.find((asset) => path.basename(asset) === 'deployment-manifest.yml');
      assert.ok(manifestAsset);
      const manifest = yaml.load(fs.readFileSync(manifestAsset, 'utf8')) as {
        evals: { items: Record<string, { latest: { reportUrl: string | null } }> };
      };
      assert.ok(manifest.evals.items.sample?.latest.reportUrl?.includes(`/releases/download/${encodeURIComponent(tag)}/`));
    });

    it('publishes ordinary bundles when eval inputs are omitted', async () => {
      writeFile(tempDir, 'package.json', JSON.stringify({
        name: 'test',
        description: 'test',
        license: 'MIT',
        repository: { url: 'https://github.com/test-owner/test-repo.git' },
        keywords: []
      }));
      writeFile(tempDir, 'LICENSE', 'Example license\n');
      writeFile(tempDir, 'README.md', '# Test collection\n');
      writeFile(tempDir, 'prompts/test.md', '# Test prompt\n');
      writeFile(tempDir, 'collections/test.collection.yml', `
id: test-collection
name: Test Collection
readme:
  path: README.md
items:
  - path: prompts/test.md
    kind: prompt
`);
      const { spawnSync } = require('node:child_process');
      for (const args of [
        ['init'],
        ['config', 'user.email', 'test@example.com'],
        ['config', 'user.name', 'Test'],
        ['remote', 'add', 'origin', 'https://github.com/test-owner/test-repo.git'],
        ['add', '.'],
        ['commit', '-m', 'Initial fixture']
      ]) {
        const result = spawnSync('git', args, { cwd: tempDir, encoding: 'utf8' });
        assert.strictEqual(result.status, 0, result.stderr);
      }

      const releaseCalls: string[][] = [];
      const mockSpawnSync = (command: string, args: string[], options: { cwd: string }) => {
        if (command === 'git' && args[0] === 'fetch') {
          return { status: 0, stdout: '', stderr: '' };
        }
        if (command === 'gh' && args[0] === 'release' && args[1] === 'view') {
          return { status: 1, stdout: '', stderr: '' };
        }
        if (command === 'gh' && args[0] === 'release' && args[1] === 'create') {
          releaseCalls.push(args);
          return { status: 0, stdout: '', stderr: '' };
        }
        return spawnSync(command, args, options);
      };

      await main({
        repoRoot: tempDir,
        argv: ['--changed-path', 'collections/test.collection.yml', '--repo-slug', 'test-owner/test-repo'],
        env: { GITHUB_TOKEN: 'fake-token' },
        logger: { log: () => undefined },
        spawnSync: mockSpawnSync
      });

      assert.strictEqual(releaseCalls.length, 1);
      const assets = (releaseCalls[0] ?? []).slice(7);
      const assetNames = assets.map((asset) => path.basename(asset));
      assert.strictEqual(assetNames.length, 3);
      assert.ok([
        'deployment-manifest.yml',
        'README.md',
        'test-collection.bundle.zip'
      ].every((asset) => assetNames.includes(asset)));
    });
  });
});
