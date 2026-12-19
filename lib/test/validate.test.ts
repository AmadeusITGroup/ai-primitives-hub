/**
 * Validation module tests
 */
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  generateMarkdown,
  isSafeRepoRelativePath,
  normalizeRepoRelativePath,
  validateAllCollections,
  validateCollectionFile,
  validateCollectionId,
  validateCollectionObject,
  validateItemKind,
  validateVersion,
  VALIDATION_RULES,
} from '../src/validate';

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

describe('Validation Module', () => {
  describe('VALIDATION_RULES', () => {
    it('should have expected structure', () => {
      assert.ok(VALIDATION_RULES.collectionId);
      assert.ok(VALIDATION_RULES.collectionId.pattern instanceof RegExp);
      assert.strictEqual(typeof VALIDATION_RULES.collectionId.maxLength, 'number');
      assert.ok(VALIDATION_RULES.version);
      assert.ok(VALIDATION_RULES.version.pattern instanceof RegExp);
      assert.ok(Array.isArray(VALIDATION_RULES.itemKinds));
      assert.ok(VALIDATION_RULES.itemKinds.length > 0);
    });
  });

  describe('validateCollectionId()', () => {
    it('should accept valid lowercase IDs', () => {
      const result = validateCollectionId('my-collection');
      assert.strictEqual(result.valid, true);
    });

    it('should accept IDs with numbers', () => {
      const result = validateCollectionId('collection-123');
      assert.strictEqual(result.valid, true);
    });

    it('should reject empty ID', () => {
      const result = validateCollectionId('');
      assert.strictEqual(result.valid, false);
      assert.ok(result.error?.includes('required'));
    });

    it('should reject ID with uppercase', () => {
      const result = validateCollectionId('My-Collection');
      assert.strictEqual(result.valid, false);
      assert.ok(result.error?.includes('lowercase'));
    });

    it('should reject ID with spaces', () => {
      const result = validateCollectionId('my collection');
      assert.strictEqual(result.valid, false);
    });

    it('should reject ID exceeding max length', () => {
      const longId = 'a'.repeat(VALIDATION_RULES.collectionId.maxLength + 1);
      const result = validateCollectionId(longId);
      assert.strictEqual(result.valid, false);
      assert.ok(result.error?.includes('at most'));
    });
  });

  describe('validateVersion()', () => {
    it('should accept valid semver', () => {
      const result = validateVersion('1.0.0');
      assert.strictEqual(result.valid, true);
      assert.strictEqual(result.normalized, '1.0.0');
    });

    it('should return default for undefined', () => {
      const result = validateVersion(undefined);
      assert.strictEqual(result.valid, true);
      assert.strictEqual(result.normalized, VALIDATION_RULES.version.default);
    });

    it('should return default for null', () => {
      const result = validateVersion(null);
      assert.strictEqual(result.valid, true);
      assert.strictEqual(result.normalized, VALIDATION_RULES.version.default);
    });

    it('should reject invalid version format', () => {
      const result = validateVersion('1.0');
      assert.strictEqual(result.valid, false);
      assert.ok(result.error?.includes('semantic versioning'));
    });

    it('should reject non-string version', () => {
      const result = validateVersion(123 as unknown as string);
      assert.strictEqual(result.valid, false);
      assert.ok(result.error?.includes('string'));
    });
  });

  describe('validateItemKind()', () => {
    it('should accept valid kinds', () => {
      // Filter out deprecated kinds that may be in the schema but are rejected by validation
      const validKinds = VALIDATION_RULES.itemKinds.filter(
        (k) => !VALIDATION_RULES.deprecatedKinds[k.toLowerCase()]
      );
      for (const kind of validKinds) {
        const result = validateItemKind(kind);
        assert.strictEqual(result.valid, true, `Expected ${kind} to be valid`);
      }
    });

    it('should accept skill kind', () => {
      const result = validateItemKind('skill');
      assert.strictEqual(result.valid, true);
    });

    it('should reject deprecated chatmode', () => {
      const result = validateItemKind('chatmode');
      assert.strictEqual(result.valid, false);
      assert.strictEqual(result.deprecated, true);
      assert.strictEqual(result.replacement, 'agent');
    });

    it('should accept canonical chat-mode', () => {
      const result = validateItemKind('chat-mode');
      assert.strictEqual(result.valid, true);
    });

    it('should reject invalid kind', () => {
      const result = validateItemKind('invalid-kind');
      assert.strictEqual(result.valid, false);
      assert.ok(result.error?.includes('Must be one of'));
    });

    it('should reject empty kind', () => {
      const result = validateItemKind('');
      assert.strictEqual(result.valid, false);
    });
  });

  describe('normalizeRepoRelativePath()', () => {
    it('should normalize Windows paths', () => {
      const result = normalizeRepoRelativePath('prompts\\test.md');
      assert.strictEqual(result, 'prompts/test.md');
    });

    it('should remove leading slash', () => {
      const result = normalizeRepoRelativePath('/prompts/test.md');
      assert.strictEqual(result, 'prompts/test.md');
    });

    it('should normalize redundant slashes', () => {
      const result = normalizeRepoRelativePath('prompts//test.md');
      assert.strictEqual(result, 'prompts/test.md');
    });

    it('should throw for empty path', () => {
      assert.throws(() => normalizeRepoRelativePath(''), /non-empty string/);
    });

    it('should throw for path traversal', () => {
      assert.throws(() => normalizeRepoRelativePath('../outside'), /traverse outside/);
    });

    it('should handle dot segments', () => {
      const result = normalizeRepoRelativePath('prompts/./test.md');
      assert.strictEqual(result, 'prompts/test.md');
    });
  });

  describe('isSafeRepoRelativePath()', () => {
    it('should return true for valid paths', () => {
      assert.strictEqual(isSafeRepoRelativePath('prompts/test.md'), true);
    });

    it('should return false for traversal paths', () => {
      assert.strictEqual(isSafeRepoRelativePath('../outside'), false);
    });

    it('should return false for empty paths', () => {
      assert.strictEqual(isSafeRepoRelativePath(''), false);
    });
  });

  describe('validateCollectionObject()', () => {
    it('should accept valid collection', () => {
      const collection = {
        id: 'test-collection',
        name: 'Test Collection',
        items: [{ path: 'prompts/test.md', kind: 'prompt' }]
      };
      const result = validateCollectionObject(collection, 'test.yml');
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.errors.length, 0);
    });

    it('should accept a collection with a skill item', () => {
      const collection = {
        id: 'test-collection',
        name: 'Test Collection',
        items: [{ path: 'skills/my-skill/SKILL.md', kind: 'skill' }]
      };
      const result = validateCollectionObject(collection, 'test.yml');
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.errors.length, 0);
    });

    it('should reject missing id', () => {
      const collection = {
        name: 'Test Collection',
        items: []
      };
      const result = validateCollectionObject(collection, 'test.yml');
      assert.strictEqual(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes('id')));
    });

    it('should reject missing name', () => {
      const collection = {
        id: 'test',
        items: []
      };
      const result = validateCollectionObject(collection, 'test.yml');
      assert.strictEqual(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes('name')));
    });

    it('should reject missing items', () => {
      const collection = {
        id: 'test',
        name: 'Test'
      };
      const result = validateCollectionObject(collection, 'test.yml');
      assert.strictEqual(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes('items')));
    });

    it('should validate item paths', () => {
      const collection = {
        id: 'test',
        name: 'Test',
        items: [{ path: '../outside', kind: 'prompt' }]
      };
      const result = validateCollectionObject(collection, 'test.yml');
      assert.strictEqual(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes('repo-root relative')));
    });

    it('should validate item kinds', () => {
      const collection = {
        id: 'test',
        name: 'Test',
        items: [{ path: 'prompts/test.md', kind: 'invalid' }]
      };
      const result = validateCollectionObject(collection, 'test.yml');
      assert.strictEqual(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes('Invalid item kind')));
    });
  });

  describe('validateCollectionFile()', () => {
    let tempDir: string;

    beforeEach(() => {
      tempDir = createTempDir('validate-test-');
    });

    afterEach(() => {
      cleanup(tempDir);
    });

    it('should validate valid collection file', () => {
      writeFile(tempDir, 'collections/test.collection.yml', `
id: test
name: Test
items:
  - path: prompts/test.md
    kind: prompt
`);
      writeFile(tempDir, 'prompts/test.md', '# Test Prompt');

      const result = validateCollectionFile(tempDir, 'collections/test.collection.yml');
      assert.strictEqual(result.ok, true);
      assert.ok(result.collection);
      assert.strictEqual(result.collection.id, 'test');
    });

    it('should report missing referenced files', () => {
      writeFile(tempDir, 'collections/test.collection.yml', `
id: test
name: Test
items:
  - path: prompts/missing.md
    kind: prompt
`);

      const result = validateCollectionFile(tempDir, 'collections/test.collection.yml');
      assert.strictEqual(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes('not found')));
    });

    it('should report YAML parse errors', () => {
      writeFile(tempDir, 'collections/test.collection.yml', `
id: test
name: Test
items: [unclosed
`);

      const result = validateCollectionFile(tempDir, 'collections/test.collection.yml');
      assert.strictEqual(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes('YAML parse error')));
    });

    it('should report missing collection file', () => {
      const result = validateCollectionFile(tempDir, 'collections/missing.collection.yml');
      assert.strictEqual(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes('not found')));
    });

    it('rejects a symlinked eval cases file', function () {
      if (process.platform === 'win32') {
        this.skip();
      }
      writeFile(tempDir, 'collections/test.collection.yml', `
id: test
name: Test
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals: cases.json
`);
      writeFile(tempDir, 'skills/example/SKILL.md', '# Example');
      writeFile(tempDir, 'real.json', '{"evals":[]}');
      fs.symlinkSync('real.json', path.join(tempDir, 'cases.json'));
      const result = validateCollectionFile(tempDir, 'collections/test.collection.yml');
      assert.strictEqual(result.ok, false);
      assert.match(result.errors.join('\n'), /not a symlink/);
    });

    it('rejects a missing declared eval cases file', () => {
      writeFile(tempDir, 'collections/test.collection.yml', `
id: test
name: Test
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals: cases.json
`);
      writeFile(tempDir, 'skills/example/SKILL.md', '# Example');
      const result = validateCollectionFile(tempDir, 'collections/test.collection.yml');
      assert.strictEqual(result.ok, false);
      assert.match(result.errors.join('\n'), /items\[0\]\.evals.*not found/);
    });

    it('rejects generated item id collisions involving evals but preserves legacy validation', () => {
      const items = [
        { path: 'one/example/SKILL.md', kind: 'skill' },
        { path: 'two/example/SKILL.md', kind: 'skill', evals: 'cases.json' }
      ];
      assert.match(validateCollectionObject({ id: 'example', name: 'Example', items }, 'example').errors.join('\n'), /duplicate.*id/i);
      assert.strictEqual(validateCollectionObject({
        id: 'example', name: 'Example', items: items.map((item) => ({ path: item.path, kind: item.kind }))
      }, 'example').ok, true);
    });

    ([
      ['own entry', 'skills/example/SKILL.md', []],
      ['another item', 'skills/other/cases.yaml', [{ path: 'skills/other/SKILL.md', kind: 'skill' }]],
      ['fixture directory', 'evals/cases.json', [{ path: 'evals/files/prompt.md', kind: 'prompt' }]]
    ] as const).forEach(([label, casesPath, others]) => {
      it(`rejects cases overlapping ${label}`, () => {
        const evals = casesPath.endsWith('.json') ? casesPath : { path: casesPath, framework: 'custom' };
        const result = validateCollectionObject({
          id: 'example', name: 'Example',
          items: [{ path: 'skills/example/SKILL.md', kind: 'skill', evals }, ...others]
        }, 'example');
        assert.match(result.errors.join('\n'), /cases.*conflict/i);
      });
    });

    ['skills/example/SKILL.md', 'skills/other/cases.yaml'].forEach((casesPath) => {
      it(`reports overlapping cases ${casesPath} during collection validation`, () => {
        writeFile(tempDir, 'skills/example/SKILL.md', '# Example');
        writeFile(tempDir, 'skills/other/SKILL.md', '# Other');
        writeFile(tempDir, casesPath, 'cases');
        writeFile(tempDir, 'collections/test.collection.yml', `id: test
name: Test
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals: { path: ${casesPath}, framework: custom }
  - path: skills/other/SKILL.md
    kind: skill
`);
        assert.match(validateCollectionFile(tempDir, 'collections/test.collection.yml').errors.join('\n'), /cases.*conflict/i);
      });
    });

    it('rejects a skill entry inside its own excluded eval fixtures', () => {
      writeFile(tempDir, 'skills/example/evals/files/SKILL.md', '# Example');
      writeFile(tempDir, 'skills/example/evals/cases.json', '{"evals":[]}');
      writeFile(tempDir, 'collections/test.collection.yml', `id: test
name: Test
items:
  - path: skills/example/evals/files/SKILL.md
    kind: skill
    evals: skills/example/evals/cases.json
`);
      assert.match(validateCollectionFile(tempDir, 'collections/test.collection.yml').errors.join('\n'), /cases.*conflict/i);
    });
    [
      ['invalid JSON', 'not json', 'skill-eval', 'valid JSON'],
      ['missing evals array', '{}', 'skill-eval', 'evals array'],
      ['oversized cases', ' '.repeat(1_000_001), 'custom', '1 MB']
    ].forEach(([label, content, framework, message]) => {
      it(`rejects ${label}`, () => {
        writeFile(tempDir, 'collections/test.collection.yml', `
id: test
name: Test
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals:
      path: cases.json
      framework: ${framework}
`);
        writeFile(tempDir, 'skills/example/SKILL.md', '# Example');
        writeFile(tempDir, 'cases.json', content);
        const result = validateCollectionFile(tempDir, 'collections/test.collection.yml');
        assert.strictEqual(result.ok, false);
        assert.ok(result.errors.join('\n').includes(message));
      });
    });

    it('accepts custom YAML at the size boundary and normalizes backslashes', () => {
      writeFile(tempDir, 'collections/test.collection.yml', `
id: test
name: Test
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals:
      path: 'evals\\cases.yaml'
      framework: custom
`);
      writeFile(tempDir, 'skills/example/SKILL.md', '# Example');
      writeFile(tempDir, 'evals/cases.yaml', 'x'.repeat(1_000_000));
      assert.strictEqual(validateCollectionFile(tempDir, 'collections/test.collection.yml').ok, true);
    });

    it('rejects an oversized unreadable cases file before reading it', function () {
      if (process.platform === 'win32') {
        this.skip();
      }
      writeFile(tempDir, 'collections/test.collection.yml', `
id: test
name: Test
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals: cases.json
`);
      writeFile(tempDir, 'skills/example/SKILL.md', '# Example');
      writeFile(tempDir, 'cases.json', ' '.repeat(1_000_001));
      const casesPath = path.join(tempDir, 'cases.json');
      fs.chmodSync(casesPath, 0);
      try {
        let readable = true;
        try {
          fs.accessSync(casesPath, fs.constants.R_OK);
        } catch {
          readable = false;
        }
        if (readable) {
          this.skip();
        }
        const result = validateCollectionFile(tempDir, 'collections/test.collection.yml');
        assert.strictEqual(result.ok, false);
        assert.match(result.errors.join('\n'), /cases file exceeds 1 MB/);
      } finally {
        fs.chmodSync(casesPath, 0o600);
      }
    });

    it('rejects an eval cases directory', () => {
      writeFile(tempDir, 'collections/test.collection.yml', `
id: test
name: Test
items:
  - path: skills/example/SKILL.md
    kind: skill
    evals: cases
`);
      writeFile(tempDir, 'skills/example/SKILL.md', '# Example');
      fs.mkdirSync(path.join(tempDir, 'cases'));
      const result = validateCollectionFile(tempDir, 'collections/test.collection.yml');
      assert.strictEqual(result.ok, false);
      assert.ok(result.errors.join('\n').includes('regular cases file'));
    });

    [
      { kind: 'Skill', evals: { path: 'cases.json', framework: 'custom' } },
      { kind: 'skill', evals: { path: 'cases.json', framework: 'custom', extra: 1 } }
    ].forEach(({ kind, evals }) => {
      it(`rejects an invalid eval declaration for ${kind}`, () => {
        const result = validateCollectionObject({
          id: 'example', name: 'Example', items: [{ path: 'skills/example/SKILL.md', kind, evals }]
        }, 'example.collection.yml');
        assert.strictEqual(result.ok, false);
        assert.ok(result.errors.join('\n').includes('items[0].evals'));
      });
    });
  });

  describe('validateAllCollections()', () => {
    let tempDir: string;

    beforeEach(() => {
      tempDir = createTempDir('validate-all-test-');
    });

    afterEach(() => {
      cleanup(tempDir);
    });

    it('should validate multiple collections', () => {
      writeFile(tempDir, 'collections/first.collection.yml', `
id: first
name: First
items: []
`);
      writeFile(tempDir, 'collections/second.collection.yml', `
id: second
name: Second
items: []
`);

      const result = validateAllCollections(tempDir, [
        'collections/first.collection.yml',
        'collections/second.collection.yml'
      ]);
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.fileResults.length, 2);
    });

    it('should detect duplicate IDs', () => {
      writeFile(tempDir, 'collections/first.collection.yml', `
id: duplicate
name: First
items: []
`);
      writeFile(tempDir, 'collections/second.collection.yml', `
id: duplicate
name: Second
items: []
`);

      const result = validateAllCollections(tempDir, [
        'collections/first.collection.yml',
        'collections/second.collection.yml'
      ]);
      assert.strictEqual(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes('Duplicate collection ID')));
    });

    it('should detect duplicate names', () => {
      writeFile(tempDir, 'collections/first.collection.yml', `
id: first
name: Same Name
items: []
`);
      writeFile(tempDir, 'collections/second.collection.yml', `
id: second
name: Same Name
items: []
`);

      const result = validateAllCollections(tempDir, [
        'collections/first.collection.yml',
        'collections/second.collection.yml'
      ]);
      assert.strictEqual(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes('Duplicate collection name')));
    });
  });

  describe('generateMarkdown()', () => {
    it('should generate success markdown', () => {
      const result = {
        ok: true,
        errors: [],
        warnings: [],
        fileResults: []
      };
      const md = generateMarkdown(result, 2);
      assert.ok(md.includes('✅'));
      assert.ok(md.includes('2 collection(s)'));
    });

    it('should generate failure markdown with errors', () => {
      const result = {
        ok: false,
        errors: ['Error 1', 'Error 2'],
        warnings: [],
        fileResults: []
      };
      const md = generateMarkdown(result, 2);
      assert.ok(md.includes('❌'));
      assert.ok(md.includes('2 error(s)'));
      assert.ok(md.includes('Error 1'));
      assert.ok(md.includes('Error 2'));
    });

    it('should include warnings in markdown', () => {
      const result = {
        ok: true,
        errors: [],
        warnings: ['test.yml: Collection has no readme. Consider adding a readme to help users understand this collection.'],
        fileResults: []
      };
      const md = generateMarkdown(result, 1);
      assert.ok(md.includes('⚠️'));
      assert.ok(md.includes('no readme'));
    });
  });
});
