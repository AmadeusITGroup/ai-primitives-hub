import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  UserScopeService,
} from '../../src/services/user-scope-service';

suite('UserScopeService - Unsync Bundle Fix', () => {
  let tempDir: string;
  let bundlesDir: string;
  let copilotDir: string;
  let context: vscode.ExtensionContext;
  let service: UserScopeService;

  setup(() => {
    // Create temp directory structure
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-sync-test-'));

    // Mock a realistic structure: .../User/globalStorage/prompt-registry
    const userDir = path.join(tempDir, 'User');
    const globalStorageDir = path.join(userDir, 'globalStorage', 'prompt-registry');

    bundlesDir = path.join(globalStorageDir, 'bundles');
    // Default prompts dir is .../.copilot/prompts
    copilotDir = path.join(tempDir, '.copilot', 'prompts');

    fs.mkdirSync(bundlesDir, { recursive: true });
    fs.mkdirSync(copilotDir, { recursive: true });

    // Mock context
    context = {
      globalStorageUri: { fsPath: globalStorageDir },
      storageUri: { fsPath: tempDir },
      extensionPath: __dirname,
      subscriptions: []
    } as any;

    service = new UserScopeService(context, tempDir);
  });

  teardown(() => {
    // Cleanup
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (e) {
      console.error('Cleanup failed:', e);
    }
  });

  test('should delete copied file (not symlink) if content matches source', async () => {
    const bundleId = 'test-bundle';
    const bundlePath = path.join(bundlesDir, bundleId);

    // 1. Create bundle with manifest and prompt
    fs.mkdirSync(bundlePath, { recursive: true });

    const promptContent = '# Test Prompt\nThis is a test prompt.';
    const promptFile = 'test.prompt.md';

    fs.writeFileSync(path.join(bundlePath, promptFile), promptContent);

    const manifest = {
      id: bundleId,
      version: '1.0.0',
      name: 'Test Bundle',
      prompts: [
        {
          id: 'test-prompt',
          name: 'Test Prompt',
          file: promptFile,
          type: 'prompt'
        }
      ]
    };

    fs.writeFileSync(
      path.join(bundlePath, 'deployment-manifest.yml'),
      JSON.stringify(manifest) // JSON is valid YAML
    );

    // 2. Simulate "copied" file in Copilot directory (as happens in WSL fallback)
    // Target filename format: id.type.md
    const targetFile = path.join(copilotDir, 'test-prompt.prompt.md');
    fs.writeFileSync(targetFile, promptContent); // Same content

    // Verify setup
    assert.ok(fs.existsSync(targetFile), 'Target file should exist');
    assert.strictEqual(fs.lstatSync(targetFile).isSymbolicLink(), false, 'Target file should NOT be a symlink');

    // 3. Run unsyncBundle
    await service.unsyncBundle(bundleId);

    // 4. Verify deletion
    assert.strictEqual(fs.existsSync(targetFile), false, 'Target file should be deleted because content matched');
  });

  test('removes a file synced under the name earlier releases used for an id ending in its type (#184)', async () => {
    const bundleId = 'built-ids-bundle';
    const bundlePath = path.join(bundlesDir, bundleId);
    fs.mkdirSync(bundlePath, { recursive: true });
    const content = '# Summarize';
    fs.writeFileSync(path.join(bundlePath, 'summarize.prompt.md'), content);
    fs.writeFileSync(path.join(bundlePath, 'deployment-manifest.yml'), JSON.stringify({
      id: bundleId,
      version: '1.0.0',
      name: 'Built Ids',
      prompts: [{ id: 'summarize.prompt', name: 'Summarize', file: 'summarize.prompt.md', type: 'prompt' }]
    }));
    // Name before the fix: the id's `.prompt` became `-prompt`.
    const earlierName = path.join(copilotDir, 'summarize-prompt.prompt.md');
    fs.symlinkSync(path.join(bundlePath, 'summarize.prompt.md'), earlierName);
    const unrelated = path.join(copilotDir, 'mine.prompt.md');
    fs.writeFileSync(unrelated, content);

    await service.unsyncBundle(bundleId);

    assert.strictEqual(fs.existsSync(earlierName), false, 'The file under the earlier name should be removed');
    assert.strictEqual(fs.existsSync(unrelated), true, 'Other files stay');
  });

  test('removes every file when two items share a name', async () => {
    const bundleId = 'overlapping-names-bundle';
    const bundlePath = path.join(bundlesDir, bundleId);
    fs.mkdirSync(bundlePath, { recursive: true });
    fs.writeFileSync(path.join(bundlePath, 'a.md'), '# A');
    fs.writeFileSync(path.join(bundlePath, 'b.md'), '# B');
    fs.writeFileSync(path.join(bundlePath, 'c.md'), '# C');
    fs.writeFileSync(path.join(bundlePath, 'd.md'), '# D');
    fs.writeFileSync(path.join(bundlePath, 'deployment-manifest.yml'), JSON.stringify({
      id: bundleId,
      version: '1.0.0',
      name: 'Overlapping Names',
      prompts: [
        // The earlier name of `foo.prompt` is `foo-prompt.prompt.md`, the current name of `foo-prompt.prompt`.
        { id: 'foo.prompt', name: 'Foo', file: 'a.md', type: 'prompt' },
        { id: 'foo-prompt.prompt', name: 'Foo Prompt', file: 'b.md', type: 'prompt' },
        // Both are named `bar.prompt.md`.
        { id: 'bar', name: 'Bar', file: 'c.md', type: 'prompt' },
        { id: 'bar.prompt', name: 'Bar Prompt', file: 'd.md', type: 'prompt' }
      ]
    }));
    const synced = ['foo.prompt.md', 'foo-prompt.prompt.md', 'bar.prompt.md'];
    fs.symlinkSync(path.join(bundlePath, 'a.md'), path.join(copilotDir, synced[0]));
    fs.symlinkSync(path.join(bundlePath, 'b.md'), path.join(copilotDir, synced[1]));
    fs.symlinkSync(path.join(bundlePath, 'd.md'), path.join(copilotDir, synced[2]));

    await service.unsyncBundle(bundleId);

    assert.deepStrictEqual(synced.filter((name) => fs.existsSync(path.join(copilotDir, name))), []);
  });

  test('should NOT delete copied file if content differs', async () => {
    const bundleId = 'test-bundle-diff';
    const bundlePath = path.join(bundlesDir, bundleId);

    // 1. Create bundle with manifest and prompt
    fs.mkdirSync(bundlePath, { recursive: true });

    const promptContent = '# Original Prompt';
    const promptFile = 'test.prompt.md';

    fs.writeFileSync(path.join(bundlePath, promptFile), promptContent);

    const manifest = {
      id: bundleId,
      version: '1.0.0',
      name: 'Test Bundle Diff',
      prompts: [
        {
          id: 'test-prompt-diff',
          name: 'Test Prompt Diff',
          file: promptFile,
          type: 'prompt'
        }
      ]
    };

    fs.writeFileSync(
      path.join(bundlePath, 'deployment-manifest.yml'),
      JSON.stringify(manifest)
    );

    // 2. Simulate "modified" file in Copilot directory
    const targetFile = path.join(copilotDir, 'test-prompt-diff.prompt.md');
    const modifiedContent = '# Modified Prompt\nUser changed this.';
    fs.writeFileSync(targetFile, modifiedContent); // Different content

    // Verify setup
    assert.ok(fs.existsSync(targetFile), 'Target file should exist');
    assert.strictEqual(fs.lstatSync(targetFile).isSymbolicLink(), false, 'Target file should NOT be a symlink');

    // 3. Run unsyncBundle
    await service.unsyncBundle(bundleId);

    // 4. Verify persistence
    assert.ok(fs.existsSync(targetFile), 'Target file should NOT be deleted because content differed');
  });

  test('should handle line ending differences (CRLF vs LF)', async () => {
    const bundleId = 'test-bundle-crlf';
    const bundlePath = path.join(bundlesDir, bundleId);

    // 1. Create bundle with manifest and prompt (using LF)
    fs.mkdirSync(bundlePath, { recursive: true });

    const promptContentLF = '# Test Prompt\nLine 2\nLine 3';
    const promptFile = 'test.prompt.md';

    fs.writeFileSync(path.join(bundlePath, promptFile), promptContentLF);

    const manifest = {
      id: bundleId,
      version: '1.0.0',
      name: 'Test Bundle CRLF',
      prompts: [
        {
          id: 'test-prompt-crlf',
          name: 'Test Prompt CRLF',
          file: promptFile,
          type: 'prompt'
        }
      ]
    };

    fs.writeFileSync(
      path.join(bundlePath, 'deployment-manifest.yml'),
      JSON.stringify(manifest)
    );

    // 2. Simulate file with CRLF in Copilot directory
    const targetFile = path.join(copilotDir, 'test-prompt-crlf.prompt.md');
    const promptContentCRLF = '# Test Prompt\r\nLine 2\r\nLine 3';
    fs.writeFileSync(targetFile, promptContentCRLF);

    // Verify setup
    assert.ok(fs.existsSync(targetFile), 'Target file should exist');

    // 3. Run unsyncBundle
    await service.unsyncBundle(bundleId);

    // 4. Verify deletion (normalization should handle it)
    assert.strictEqual(fs.existsSync(targetFile), false, 'Target file should be deleted despite line ending differences');
  });
});
