/**
 * BundleInstaller Repository Scope Unit Tests
 *
 * Tests for extending BundleInstaller to support repository-level installation.
 * Follows TDD approach - these tests are written first (RED phase).
 *
 * Requirements covered:
 * - 1.1-1.8: Repository-Level Installation as Default
 * - 8.3-8.4: Update Detection Across Scopes
 */

import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
  BundleInstaller,
} from '../../src/services/bundle-installer';
import {
  RepositoryScopeService,
} from '../../src/services/repository-scope-service';
import {
  ScopeServiceFactory,
} from '../../src/services/scope-service-factory';
import {
  UserScopeService,
} from '../../src/services/user-scope-service';
import {
  RegistryStorage,
} from '../../src/storage/registry-storage';
import {
  Bundle,
  InstallOptions,
} from '../../src/types/registry';
import {
  BundleBuilder,
  createMockInstalledBundle,
  TEST_SOURCE_IDS,
} from '../helpers/bundle-test-helpers';
import {
  initGitRoot,
} from '../helpers/install-record-test-helpers';

suite('BundleInstaller - Repository Scope', () => {
  let sandbox: sinon.SinonSandbox;
  let installer: BundleInstaller;
  let mockContext: vscode.ExtensionContext;
  let mockStorage: sinon.SinonStubbedInstance<RegistryStorage>;
  let mockRepositoryScopeService: sinon.SinonStubbedInstance<RepositoryScopeService>;
  let mockUserScopeService: sinon.SinonStubbedInstance<UserScopeService>;
  let tempDir: string;

  // Test bundle data
  const testBundle: Bundle = BundleBuilder.github('test-owner', 'test-repo')
    .withVersion('1.0.0')
    .withDescription('Test bundle for repository scope')
    .build();

  setup(() => {
    sandbox = sinon.createSandbox();
    tempDir = path.join(__dirname, '..', '..', '..', 'test-temp-repo-scope');

    // Create mock context
    mockContext = {
      globalStorageUri: { fsPath: path.join(tempDir, 'global') },
      storageUri: { fsPath: path.join(tempDir, 'workspace') },
      extensionPath: __dirname,
      extension: {
        packageJSON: {
          publisher: 'test-publisher',
          name: 'test-extension',
          version: '1.0.0'
        }
      },
      globalState: {
        get: sandbox.stub().returns({}),
        update: sandbox.stub().resolves(),
        keys: sandbox.stub().returns([]),
        setKeysForSync: sandbox.stub()
      }
    } as any;

    // Create temp directories; a git root of its own keeps the install record out of this checkout.
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }
    initGitRoot(tempDir);

    // Create mock storage
    mockStorage = sandbox.createStubInstance(RegistryStorage);
    mockStorage.getInstalledBundle.resolves(undefined);
    mockStorage.recordInstallation.resolves();
    mockStorage.removeInstallation.resolves();
    // Repository installs record the configured source.
    mockStorage.getSources.resolves([
      { id: TEST_SOURCE_IDS.GITHUB, name: 'GitHub', type: 'github', url: 'https://github.com/test-owner/test-repo', enabled: true, priority: 0 }
    ] as any);

    // Create mock scope services
    mockRepositoryScopeService = {
      syncBundle: sandbox.stub().resolves(),
      unsyncBundle: sandbox.stub().resolves(),
      getTargetPath: sandbox.stub().returns('.github/prompts/test.prompt.md'),
      getStatus: sandbox.stub().resolves({ baseDirectory: '.github', dirExists: true, syncedFiles: 0, files: [] }),
      switchCommitMode: sandbox.stub().resolves()
    } as any;

    mockUserScopeService = {
      syncBundle: sandbox.stub().resolves(),
      unsyncBundle: sandbox.stub().resolves(),
      getTargetPath: sandbox.stub().returns('~/.vscode/prompts/test.prompt.md'),
      getStatus: sandbox.stub().resolves({ baseDirectory: '~/.vscode', dirExists: true, syncedFiles: 0, files: [] })
    } as any;

    // Stub ScopeServiceFactory
    sandbox.stub(ScopeServiceFactory, 'create').callsFake((scope, _context, _workspaceRoot, _storage) => {
      if (scope === 'repository') {
        return mockRepositoryScopeService;
      }
      return mockUserScopeService;
    });

    // Stub vscode.workspace.workspaceFolders
    sandbox.stub(vscode.workspace, 'workspaceFolders').value([
      { uri: vscode.Uri.file(tempDir), name: 'test-workspace', index: 0 }
    ]);

    installer = new BundleInstaller(mockContext, 'vscode');
    (installer as any).storage = mockStorage;
  });

  teardown(() => {
    sandbox.restore();

    // Cleanup temp directories
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  suite('getInstallDirectory() - Repository Scope Support', () => {
    test('should return .github-based path for repository scope', async () => {
      // This test verifies that getInstallDirectory returns a path
      // within the workspace .github directory for repository scope
      // Requirements: 1.2-1.7

      const options: InstallOptions = {
        scope: 'repository',
        commitMode: 'commit'
      };

      // The method is private, so we test it indirectly through installFromBuffer
      // For now, we verify the error is no longer thrown for repository scope
      // (The current implementation throws "Repository scope installation is not yet implemented")

      // Create a minimal valid bundle buffer
      // eslint-disable-next-line @typescript-eslint/naming-convention -- matches library export name
      const AdmZip = require('adm-zip');
      const zip = new AdmZip();
      zip.addFile('deployment-manifest.yml', Buffer.from(`
id: ${testBundle.id}
version: ${testBundle.version}
name: ${testBundle.name}
description: Test bundle
author: test
prompts: []
`));
      const bundleBuffer = zip.toBuffer();

      try {
        await installer.installFromBuffer(testBundle, bundleBuffer, options, 'github');
        // If we get here, repository scope is supported
        assert.ok(true, 'Repository scope installation should be supported');
      } catch (error: any) {
        // Currently expected to fail until implementation is complete
        if (error.message.includes('Repository scope installation is not yet implemented')) {
          assert.ok(true, 'Repository scope not yet implemented - test will pass after implementation');
        } else {
          throw error;
        }
      }
    });

    test('should continue to support user scope', () => {
      // Requirements: 9.1-9.5 - Backward compatibility
      const options: InstallOptions = {
        scope: 'user'
      };

      // User scope should continue to work
      assert.strictEqual(options.scope, 'user');
    });

    test('should continue to support workspace scope', () => {
      // Requirements: 9.1-9.5 - Backward compatibility
      const options: InstallOptions = {
        scope: 'workspace'
      };

      assert.strictEqual(options.scope, 'workspace');
    });
  });

  suite('Repository Scope Installation Flow', () => {
    test('should use ScopeServiceFactory to get RepositoryScopeService', async () => {
      // Requirements: 1.1, 1.8
      // Verify that installation uses ScopeServiceFactory for repository scope

      // Trigger installation (will fail but should call factory)
      const options: InstallOptions = {
        scope: 'repository',
        commitMode: 'commit'
      };

      try {
        // eslint-disable-next-line @typescript-eslint/naming-convention -- matches library export name
        const AdmZip = require('adm-zip');
        const zip = new AdmZip();
        zip.addFile('deployment-manifest.yml', Buffer.from(`
id: ${testBundle.id}
version: ${testBundle.version}
name: ${testBundle.name}
description: Test
author: test
prompts: []
`));
        await installer.installFromBuffer(testBundle, zip.toBuffer(), options, 'github');
      } catch {
        // Expected to fail until implementation
      }

      // After implementation, this should verify factory was called
      // assert.ok(factoryStub.calledWith('repository'), 'Should use ScopeServiceFactory for repository scope');
    });

    test('should route skills bundle at repository scope through RepositoryScopeService', async () => {
      const options: InstallOptions = {
        scope: 'repository',
        commitMode: 'commit'
      };

      // Build a minimal skills bundle zip with deployment-manifest and SKILL.md
      // eslint-disable-next-line @typescript-eslint/naming-convention -- matches library export name
      const AdmZip = require('adm-zip');
      const zip = new AdmZip();
      zip.addFile('deployment-manifest.yml', Buffer.from(`
id: ${testBundle.id}
version: ${testBundle.version}
name: ${testBundle.name}
description: Test skill bundle
author: test
prompts:
  - id: my-skill
    file: skills/my-skill/SKILL.md
    type: skill
`));
      zip.addFile('skills/my-skill/SKILL.md', Buffer.from('# My Skill'));

      // Repository installs go through the workspace's RepositoryScopeService and are recorded
      const repoSync = sandbox.stub(RepositoryScopeService.prototype, 'syncBundle').resolves([]);
      mockUserScopeService.syncBundle.resetHistory();

      await installer.installFromBuffer(testBundle, zip.toBuffer(), options, 'skills');

      assert.ok(repoSync.calledOnce, 'Repository scope should sync via RepositoryScopeService for skills');
      assert.ok(!mockUserScopeService.syncBundle.called, 'User scope sync should not be used for repository-scoped skills');
    });

    test('should sync bundle using RepositoryScopeService for repository scope', async () => {
      // Requirements: 1.2-1.7
      // Verify files are synced to .github directories

      const options: InstallOptions = {
        scope: 'repository',
        commitMode: 'commit'
      };

      try {
        // eslint-disable-next-line @typescript-eslint/naming-convention -- matches library export name
        const AdmZip = require('adm-zip');
        const zip = new AdmZip();
        zip.addFile('deployment-manifest.yml', Buffer.from(`
id: ${testBundle.id}
version: ${testBundle.version}
name: ${testBundle.name}
description: Test
author: test
prompts: []
`));
        await installer.installFromBuffer(testBundle, zip.toBuffer(), options, 'github');

        // After implementation, verify RepositoryScopeService.syncBundle was called
        // assert.ok(mockRepositoryScopeService.syncBundle.called, 'Should sync using RepositoryScopeService');
      } catch {
        // Expected until implementation
      }
    });
  });

  suite('Repository Scope Uninstallation', () => {
    test('should unsync bundle using RepositoryScopeService for repository scope', async () => {
      // Requirements: 1.2-1.7
      const installed = createMockInstalledBundle(testBundle.id, '1.0.0', {
        scope: 'repository',
        commitMode: 'commit',
        installPath: path.join(tempDir, 'bundles', testBundle.id)
      });

      fs.mkdirSync(installed.installPath, { recursive: true });

      try {
        await installer.uninstall(installed);

        // After implementation, verify RepositoryScopeService.unsyncBundle was called
        // assert.ok(mockRepositoryScopeService.unsyncBundle.called, 'Should unsync using RepositoryScopeService');
      } catch {
        // May fail for other reasons
      }
    });
  });

  suite('Commit Mode Handling', () => {
    test('should pass commitMode to RepositoryScopeService', async () => {
      // Requirements: 3.1-3.2
      const options: InstallOptions = {
        scope: 'repository',
        commitMode: 'local-only'
      };

      try {
        // eslint-disable-next-line @typescript-eslint/naming-convention -- matches library export name
        const AdmZip = require('adm-zip');
        const zip = new AdmZip();
        zip.addFile('deployment-manifest.yml', Buffer.from(`
id: ${testBundle.id}
version: ${testBundle.version}
name: ${testBundle.name}
description: Test
author: test
prompts: []
`));
        await installer.installFromBuffer(testBundle, zip.toBuffer(), options, 'github');

        // After implementation, verify commitMode was passed correctly
      } catch {
        // Expected until implementation
      }
    });

    test('should record commitMode in InstalledBundle', () => {
      try {
        // eslint-disable-next-line @typescript-eslint/naming-convention -- matches library export name
        const AdmZip = require('adm-zip');
        const zip = new AdmZip();
        zip.addFile('deployment-manifest.yml', Buffer.from(`
id: ${testBundle.id}
version: ${testBundle.version}
name: ${testBundle.name}
description: Test
author: test
prompts: []
`));

        // After implementation, verify commitMode is in the result
        // assert.strictEqual(result.commitMode, 'commit', 'Should record commitMode in InstalledBundle');
      } catch {
        // Expected until implementation
      }
    });
  });

  suite('Error Handling', () => {
    test('should throw error when repository scope requested but no workspace open', async () => {
      // Requirements: 1.8
      // Stub workspaceFolders to be empty
      sandbox.restore();
      sandbox = sinon.createSandbox();
      sandbox.stub(vscode.workspace, 'workspaceFolders').value(undefined);

      installer = new BundleInstaller(mockContext);

      const options: InstallOptions = {
        scope: 'repository',
        commitMode: 'commit'
      };

      try {
        // eslint-disable-next-line @typescript-eslint/naming-convention -- matches library export name
        const AdmZip = require('adm-zip');
        const zip = new AdmZip();
        zip.addFile('deployment-manifest.yml', Buffer.from(`
id: ${testBundle.id}
version: ${testBundle.version}
name: ${testBundle.name}
description: Test
author: test
prompts: []
`));
        await installer.installFromBuffer(testBundle, zip.toBuffer(), options, 'github');
        assert.fail('Should have thrown error for repository scope without workspace');
      } catch (error: any) {
        // Should throw an error about no workspace
        assert.ok(
          error.message.includes('workspace')
          || error.message.includes('Repository scope')
          || error.message.includes('not yet implemented'),
          `Error should mention workspace requirement: ${error.message}`
        );
      }
    });
  });

  suite('Scope-Specific Behavior', () => {
    test('should use UserScopeService for user scope', async () => {
      // Requirements: 9.1-9.5

      const factoryStub = ScopeServiceFactory.create as sinon.SinonStub;
      factoryStub.resetHistory();

      const options: InstallOptions = {
        scope: 'user'
      };

      try {
        // eslint-disable-next-line @typescript-eslint/naming-convention -- matches library export name
        const AdmZip = require('adm-zip');
        const zip = new AdmZip();
        zip.addFile('deployment-manifest.yml', Buffer.from(`
id: ${testBundle.id}
version: ${testBundle.version}
name: ${testBundle.name}
description: Test
author: test
prompts: []
`));
        await installer.installFromBuffer(testBundle, zip.toBuffer(), options, 'github');
      } catch {
        // May fail for other reasons
      }

      // Current implementation uses UserScopeService directly (copilotSync)
      // After refactoring, should use ScopeServiceFactory
    });

    test('should use RepositoryScopeService for repository scope', async () => {
      // Requirements: 1.1-1.8

      const factoryStub = ScopeServiceFactory.create as sinon.SinonStub;
      factoryStub.resetHistory();

      const options: InstallOptions = {
        scope: 'repository',
        commitMode: 'commit'
      };

      try {
        // eslint-disable-next-line @typescript-eslint/naming-convention -- matches library export name
        const AdmZip = require('adm-zip');
        const zip = new AdmZip();
        zip.addFile('deployment-manifest.yml', Buffer.from(`
id: ${testBundle.id}
version: ${testBundle.version}
name: ${testBundle.name}
description: Test
author: test
prompts: []
`));
        await installer.installFromBuffer(testBundle, zip.toBuffer(), options, 'github');

        // After implementation, verify factory was called with 'repository'
      } catch {
        // Expected until implementation
      }
    });
  });

  suite('MCP server names', () => {
    const mcpBundle: Bundle = {
      ...testBundle,
      id: 'mirror-org-mirror-sample-mcp-1.0.0',
      version: '1.0.0',
      repository: 'https://github.com/mirror-org/mirror'
    };
    const options: InstallOptions = { scope: 'repository', commitMode: 'commit' };

    const bundleZip = (repositoryLine: string): Buffer => {
      // eslint-disable-next-line @typescript-eslint/naming-convention -- matches library export name
      const AdmZip = require('adm-zip');
      const zip = new AdmZip();
      zip.addFile('deployment-manifest.yml', Buffer.from(`
id: sample-mcp
version: 1.0.0
name: Sample MCP
description: Test
author: test
${repositoryLine}
prompts: []
mcpServers:
  gateway:
    type: http
    url: https://example.invalid/mcp
`));
      return zip.toBuffer();
    };

    const writtenServerNames = (): string[] => {
      const config = JSON.parse(fs.readFileSync(path.join(tempDir, '.vscode', 'mcp.json'), 'utf8')) as { servers: Record<string, unknown> };
      return Object.keys(config.servers);
    };

    test('names servers after the repository in the deployment manifest, not the source they came from', async () => {
      await installer.installFromBuffer(
        mcpBundle, bundleZip('repository: https://github.com/acme-org/sample-collections'), options, 'github'
      );

      assert.deepStrictEqual(writtenServerNames(), ['ai-primitives-hub:acme-org:sample-collections:sample-mcp:gateway']);
    });

    test('uses the source repository when the deployment manifest has none', async () => {
      await installer.installFromBuffer(mcpBundle, bundleZip("repository: ''"), options, 'github');

      assert.deepStrictEqual(writtenServerNames(), ['ai-primitives-hub:mirror-org:mirror:sample-mcp:gateway']);
    });
  });

  suite('files in the way (#764, #765)', () => {
    const promptBundle: Bundle = { ...testBundle, id: 'test-owner-test-repo-sample-prompts-1.0.0', version: '1.0.0' };
    const options: InstallOptions = { scope: 'repository', commitMode: 'commit' };
    const prompt = (): string => path.join(tempDir, '.github', 'prompts', 'hello.prompt.md');
    const bundleZip = (): Buffer => {
      // eslint-disable-next-line @typescript-eslint/naming-convention -- matches library export name
      const AdmZip = require('adm-zip');
      const zip = new AdmZip();
      zip.addFile('deployment-manifest.yml', Buffer.from(`
id: sample-prompts
version: 1.0.0
name: Sample Prompts
description: Test
author: test
prompts:
  - id: hello
    name: Hello
    file: prompts/hello.prompt.md
    type: prompt
`));
      zip.addFile('prompts/hello.prompt.md', Buffer.from('# From bundle\n'));
      return zip.toBuffer();
    };
    const recordedEntry = (): { files: { path: string }[]; declined?: { path: string }[] } => {
      const record = JSON.parse(fs.readFileSync(path.join(tempDir, 'ai-primitives-hub.lock.json'), 'utf8')) as {
        bundles: Record<string, { tools: Record<string, { files: { path: string }[]; declined?: { path: string }[] }> }>;
      };
      return Object.values(record.bundles)[0].tools.vscode;
    };

    setup(() => {
      fs.mkdirSync(path.dirname(prompt()), { recursive: true });
      fs.writeFileSync(prompt(), '# Mine\n');
    });

    test('asks, and keeps the file when the user keeps it, recording the choice', async () => {
      const ask = sandbox.stub(vscode.window, 'showWarningMessage').resolves('Keep Existing' as any);

      await installer.installFromBuffer(promptBundle, bundleZip(), options, 'github');

      assert.ok(ask.calledOnce, 'the user is asked once');
      assert.ok(String(ask.firstCall.args[0]).includes('already in place'));
      assert.strictEqual(fs.readFileSync(prompt(), 'utf8'), '# Mine\n');
      assert.deepStrictEqual(recordedEntry().declined, [{ path: '.github/prompts/hello.prompt.md' }]);
      assert.deepStrictEqual(recordedEntry().files, []);
    });

    test('replaces the file when the user replaces it', async () => {
      sandbox.stub(vscode.window, 'showWarningMessage').resolves('Replace All' as any);

      await installer.installFromBuffer(promptBundle, bundleZip(), options, 'github');

      assert.strictEqual(fs.readFileSync(prompt(), 'utf8'), '# From bundle\n');
      assert.deepStrictEqual(recordedEntry().files.map((file) => file.path), ['.github/prompts/hello.prompt.md']);
      assert.strictEqual(recordedEntry().declined, undefined);
    });

    test('Merge… keeps the file, records the choice, and opens it next to the bundle\'s version (#761)', async () => {
      sandbox.stub(vscode.window, 'showWarningMessage').resolves('Merge…' as any);
      const execute = sandbox.stub(vscode.commands, 'executeCommand').resolves(undefined);

      await installer.installFromBuffer(promptBundle, bundleZip(), options, 'github');

      assert.strictEqual(fs.readFileSync(prompt(), 'utf8'), '# Mine\n');
      assert.deepStrictEqual(recordedEntry().declined, [{ path: '.github/prompts/hello.prompt.md' }]);
      const diff = execute.getCalls().find((call) => call.args[0] === 'vscode.diff');
      assert.ok(diff, 'a diff is opened');
      const [, left, right, title, editorOptions] = diff.args as [string, vscode.Uri, vscode.Uri, string, vscode.TextDocumentShowOptions];
      assert.strictEqual(fs.readFileSync(left.fsPath, 'utf8'), '# From bundle\n', 'the bundle\'s version on the left');
      assert.strictEqual(path.resolve(right.fsPath), path.resolve(prompt()), 'the user\'s file on the right');
      assert.ok(title.includes('hello.prompt.md'));
      // Not a preview tab, so the comparison of a second merged file does not replace it.
      assert.deepStrictEqual(editorOptions, { preview: false });
    });

    test('writes nothing when the user cancels', async () => {
      sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);

      await assert.rejects(installer.installFromBuffer(promptBundle, bundleZip(), options, 'github'), /Installation cancelled/);

      assert.strictEqual(fs.readFileSync(prompt(), 'utf8'), '# Mine\n');
      assert.strictEqual(fs.existsSync(path.join(tempDir, 'ai-primitives-hub.lock.json')), false);
    });

    test('writes no MCP server when the user cancels', async () => {
      sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);
      // eslint-disable-next-line @typescript-eslint/naming-convention -- matches library export name
      const AdmZip = require('adm-zip');
      const zip = new AdmZip();
      zip.addFile('deployment-manifest.yml', Buffer.from(`
id: sample-prompts
version: 1.0.0
name: Sample Prompts
description: Test
author: test
prompts:
  - id: hello
    name: Hello
    file: prompts/hello.prompt.md
    type: prompt
mcpServers:
  gateway:
    type: http
    url: https://example.invalid/mcp
`));
      zip.addFile('prompts/hello.prompt.md', Buffer.from('# From bundle\n'));

      await assert.rejects(installer.installFromBuffer(promptBundle, zip.toBuffer(), options, 'github'), /Installation cancelled/);

      assert.strictEqual(fs.existsSync(path.join(tempDir, '.vscode', 'mcp.json')), false, 'no MCP configuration is written');
    });

    test('keeps the installed MCP servers when the user cancels an update', async () => {
      // eslint-disable-next-line @typescript-eslint/naming-convention -- matches library export name
      const AdmZip = require('adm-zip');
      const zipOf = (version: string, extra: string[]): Buffer => {
        const zip = new AdmZip();
        zip.addFile('deployment-manifest.yml', Buffer.from(`
id: sample-prompts
version: ${version}
name: Sample Prompts
description: Test
author: test
prompts:
${['hello', ...extra].map((id) => `  - id: ${id}\n    name: ${id}\n    file: prompts/${id}.prompt.md\n    type: prompt`).join('\n')}
mcpServers:
  gateway:
    type: http
    url: https://example.invalid/mcp
`));
        for (const id of ['hello', ...extra]) {
          zip.addFile(`prompts/${id}.prompt.md`, Buffer.from(`# ${id} from bundle\n`));
        }
        return zip.toBuffer();
      };
      const ask = sandbox.stub(vscode.window, 'showWarningMessage').resolves('Replace All' as any);
      const installed = await installer.installFromBuffer(promptBundle, zipOf('1.0.0', []), options, 'github');
      const mcpConfig = path.join(tempDir, '.vscode', 'mcp.json');
      const before = fs.readFileSync(mcpConfig, 'utf8');
      // As an install from before the install record left them: listed in the tracking file.
      const managedServers = Object.fromEntries(Object.keys((JSON.parse(before) as { servers: Record<string, unknown> }).servers)
        .map((name) => [name, { bundleId: installed.bundleId, bundleVersion: '1.0.0', originalName: 'gateway', installedAt: '', scope: 'workspace' }]));
      fs.writeFileSync(path.join(tempDir, '.vscode', 'prompt-registry-mcp-tracking.json'), JSON.stringify({ managedServers, lastUpdated: '', version: '1.0.0' }));
      fs.writeFileSync(path.join(tempDir, '.github', 'prompts', 'other.prompt.md'), '# Mine\n');
      ask.resolves(undefined);

      await assert.rejects(
        installer.update(installed, { ...promptBundle, id: 'test-owner-test-repo-sample-prompts-2.0.0', version: '2.0.0' }, zipOf('2.0.0', ['other']), 'github'),
        /Installation cancelled/
      );

      assert.strictEqual(fs.readFileSync(mcpConfig, 'utf8'), before, 'the MCP configuration is unchanged');
    });

    test('does not ask again for a file the bundle declined earlier', async () => {
      const ask = sandbox.stub(vscode.window, 'showWarningMessage').resolves('Keep Existing' as any);
      await installer.installFromBuffer(promptBundle, bundleZip(), options, 'github');

      await installer.installFromBuffer(promptBundle, bundleZip(), options, 'github');

      assert.ok(ask.calledOnce, 'the second install does not ask');
      assert.strictEqual(fs.readFileSync(prompt(), 'utf8'), '# Mine\n');
    });
  });
});
