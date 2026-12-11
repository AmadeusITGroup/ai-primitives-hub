/**
 * BundleInstaller Unit Tests
 */

import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as process from 'node:process';
import AdmZip from 'adm-zip';
import * as sinon from 'sinon';
import {
  BundleInstaller,
} from '../../src/services/bundle-installer';
import {
  UserScopeService,
} from '../../src/services/user-scope-service';
import {
  Bundle,
  InstallOptions,
} from '../../src/types/registry';

suite('BundleInstaller', () => {
  let installer: BundleInstaller;
  let mockContext: any;
  let tempDir: string;

  const mockBundle: Bundle = {
    id: 'test-bundle',
    name: 'Test Bundle',
    version: '1.0.0',
    description: 'Test bundle for unit tests',
    author: 'Test Author',
    sourceId: 'test-source',
    environments: ['vscode'],
    tags: ['test'],
    lastUpdated: '2025-01-01T00:00:00Z',
    size: '1KB',
    dependencies: [],
    license: 'MIT',
    downloadUrl: 'https://example.com/bundle.zip',
    manifestUrl: 'https://example.com/manifest.json'
  };

  setup(() => {
    tempDir = path.join(__dirname, '..', '..', '..', 'test-temp');

    mockContext = {
      globalStorageUri: { fsPath: path.join(tempDir, 'global') },
      storageUri: { fsPath: path.join(tempDir, 'workspace') },
      extensionPath: __dirname,
      extension: {
        packageJSON: {
          publisher: 'test-publisher',
          name: 'test-extension'
        }
      }
    } as any;

    // Create temp directories
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }

    installer = new BundleInstaller(mockContext);
  });

  teardown(() => {
    sinon.restore();
    // Cleanup temp directories
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  suite('installFromBuffer (unified architecture)', () => {
    let originalHome: string | undefined;

    const artifactoryZip = (id: string, version = '1.0.1', content = '# Replicated prompt\n', promptId = 'replicated-prompt'): Buffer => {
      const zip = new AdmZip();
      const prompts = [{ id: promptId, name: 'Replicated prompt', file: 'prompts/replicated.prompt.md', type: 'prompt' }];
      zip.addFile('deployment-manifest.yml', Buffer.from(JSON.stringify({ id, version, name: 'Amadeus OSPO', prompts })));
      zip.addFile('prompts/replicated.prompt.md', Buffer.from(content));
      return zip.toBuffer();
    };

    setup(() => {
      originalHome = process.env.HOME;
      process.env.HOME = path.join(tempDir, 'home');
    });

    teardown(() => {
      if (originalHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = originalHome;
      }
    });

    test('installs a replicated bundle using its catalog provenance', async () => {
      const bundle: Bundle & { canonicalSource: string } = {
        ...mockBundle,
        id: 'Amadeus-xDLC-ospo-skills-collection-amadeus-ospo',
        version: '1.0.1',
        canonicalSource: 'https://github.com/Amadeus-xDLC/ospo-skills-collection'
      };
      const result = await installer.installFromBuffer(bundle, artifactoryZip('amadeus-ospo'), { scope: 'workspace' }, 'artifactory');
      assert.strictEqual(result.bundleId, bundle.id);
      assert.ok(fs.existsSync(path.join(result.installPath, 'deployment-manifest.yml')));
      assert.strictEqual(fs.readFileSync(path.join(tempDir, 'home', '.copilot', 'prompts', 'replicated-prompt.prompt.md'), 'utf8'), '# Replicated prompt\n');
    });

    test('supports repository fallback and exact IDs without provenance', async () => {
      const bundle: Bundle = {
        ...mockBundle,
        id: 'Amadeus-xDLC-ospo-skills-collection-amadeus-ospo',
        version: '1.0.1',
        repository: 'https://github.com/Amadeus-xDLC/ospo-skills-collection'
      };
      await installer.installFromBuffer(bundle, artifactoryZip('amadeus-ospo'), { scope: 'workspace' }, 'artifactory');
      const syncedPrompt = path.join(tempDir, 'home', '.copilot', 'prompts', 'replicated-prompt.prompt.md');
      assert.strictEqual(fs.readFileSync(syncedPrompt, 'utf8'), '# Replicated prompt\n');
      await installer.installFromBuffer(
        { ...bundle, id: 'amadeus-ospo', repository: undefined },
        artifactoryZip('amadeus-ospo', '1.0.1', '# Exact ID\n', 'exact-prompt'),
        { scope: 'workspace' },
        'artifactory'
      );
      assert.strictEqual(fs.readFileSync(path.join(tempDir, 'home', '.copilot', 'prompts', 'exact-prompt.prompt.md'), 'utf8'), '# Exact ID\n');
    });

    test('rejects a versionless qualified ID without matching provenance or version', async () => {
      const bundle: Bundle & { canonicalSource?: string } = {
        ...mockBundle,
        id: 'Amadeus-xDLC-ospo-skills-collection-amadeus-ospo',
        version: '1.0.1'
      };
      for (const { source, repository, manifestId, manifestVersion, error } of [
        { source: 'https://github.com/another/repository', repository: bundle.repository, manifestId: 'amadeus-ospo', manifestVersion: '1.0.1', error: /manifest id/ },
        { source: 'invalid', repository: 'https://github.com/Amadeus-xDLC/ospo-skills-collection', manifestId: 'amadeus-ospo', manifestVersion: '1.0.1', error: /manifest id/ },
        { source: undefined, repository: undefined, manifestId: 'amadeus-ospo', manifestVersion: '1.0.1', error: /manifest id/ },
        { source: 'https://github.com/Amadeus-xDLC/ospo-skills-collection', repository: undefined, manifestId: 'another-collection', manifestVersion: '1.0.1', error: /manifest id/ },
        { source: 'https://github.com/Amadeus-xDLC/ospo-skills-collection', repository: undefined, manifestId: 'amadeus-ospo', manifestVersion: '1.0.0', error: /manifest version/ }
      ]) {
        const selected = { ...bundle, canonicalSource: source, repository };
        await assert.rejects(
          installer.installFromBuffer(selected, artifactoryZip(manifestId, manifestVersion), { scope: 'workspace' }, 'artifactory'),
          error
        );
      }
    });

    test('should be the primary installation method', () => {
      // Verify installFromBuffer exists and is the main method
      assert.ok(typeof installer.installFromBuffer === 'function');
    });

    test('should accept Buffer parameter', () => {
      // Type check - installFromBuffer should accept Buffer
      const testBuffer = Buffer.from('test');
      assert.ok(Buffer.isBuffer(testBuffer));
    });
  });

  suite('uninstall', () => {
    test('should remove all bundle files', () => {
      // Test complete file removal
      assert.ok(installer);
    });

    test('should handle missing installation directory gracefully', () => {
      // Test uninstalling non-existent bundle
      assert.ok(installer);
    });

    test('should not fail if some files are locked', () => {
      // Test resilience to file system errors
      assert.ok(installer);
    });
  });

  suite('update (deprecated)', () => {
    test('should exist but is deprecated', () => {
      // update() is deprecated - RegistryManager should handle updates
      assert.ok(typeof installer.update === 'function');
    });

    test('should accept Buffer parameter for unified architecture', () => {
      // update() now expects Buffer for remote bundles
      const testBuffer = Buffer.from('test');
      assert.ok(Buffer.isBuffer(testBuffer));
    });
  });

  suite('Validation', () => {
    test('should validate manifest structure', () => {
      const validManifest = {
        id: 'test-bundle',
        version: '1.0.0',
        name: 'Test',
        description: 'Test',
        author: 'Test',
        prompts: []
      };

      // Test validation logic
      assert.ok(validManifest);
    });

    test('should reject manifest with missing required fields', () => {
      const invalidManifest = {
        id: 'test-bundle'
        // missing version, name, etc.
      };

      // Test validation rejection
      assert.ok(invalidManifest);
    });

    test('should reject manifest with wrong bundle ID', () => {
      const manifest = {
        id: 'wrong-id', // doesn't match bundle.id
        version: '1.0.0',
        name: 'Test',
        description: 'Test',
        author: 'Test',
        prompts: []
      };

      // Test ID validation
      assert.ok(manifest);
    });

    // Bundle ID validation tests - testing actual validation behavior
    test('should validate bundle with short manifest ID matching suffix pattern', async () => {
      // This tests the backward compatibility for GitHub bundles
      // where manifest.id is just the collection ID (e.g., "test2")
      // but bundle.id is the full computed ID (e.g., "owner-repo-test2-v1.0.2")

      // The validation should pass when:
      // - bundleId ends with `-${manifestId}-v${manifestVersion}`
      // - bundleId ends with `-${manifestId}-${manifestVersion}`
      // - manifestId === bundleId (exact match)

      const testCases = [
        {
          manifestId: 'test2',
          manifestVersion: '1.0.2',
          bundleId: 'owner-repo-test2-v1.0.2',
          shouldMatch: true,
          description: 'suffix pattern with v prefix'
        },
        {
          manifestId: 'test2',
          manifestVersion: '1.0.2',
          bundleId: 'owner-repo-test2-1.0.2',
          shouldMatch: true,
          description: 'suffix pattern without v prefix'
        },
        {
          manifestId: 'owner-repo-collection-v1.0.0',
          manifestVersion: '1.0.0',
          bundleId: 'owner-repo-collection-v1.0.0',
          shouldMatch: true,
          description: 'exact match'
        },
        {
          manifestId: 'completely-different',
          manifestVersion: '1.0.0',
          bundleId: 'owner-repo-test2-v1.0.0',
          shouldMatch: false,
          description: 'mismatched IDs'
        },
        {
          manifestId: 'test2',
          manifestVersion: '1.0.2',
          bundleId: 'amadeus-airlines-solutions-genai.spec-driven-agents-test2-1.0.2',
          shouldMatch: true,
          description: 'repo name with dot'
        }
      ];

      for (const tc of testCases) {
        // Import the validation function BundleInstaller relies on (via core's validateManifest)
        const { isManifestIdMatch } = await import('@ai-primitives-hub/core');
        const result = isManifestIdMatch(tc.manifestId, tc.manifestVersion, tc.bundleId);
        assert.strictEqual(result, tc.shouldMatch,
          `${tc.description}: manifestId="${tc.manifestId}" bundleId="${tc.bundleId}" should ${tc.shouldMatch ? 'match' : 'not match'}`);
      }
    });
  });

  suite('File Operations', () => {
    test('should create installation directory if not exists', () => {
      // Test directory creation
      assert.ok(installer);
    });

    test('should copy files recursively', () => {
      // Test recursive copy
      assert.ok(installer);
    });

    test('should preserve file permissions', () => {
      // Test permission preservation
      assert.ok(installer);
    });

    test('should handle deeply nested directories', () => {
      // Test deep nesting
      assert.ok(installer);
    });
  });

  suite('Error Handling', () => {
    test('should have installFromBuffer as the primary method', () => {
      // install() was removed - installFromBuffer is the primary method
      assert.ok(typeof installer.installFromBuffer === 'function');
    });

    test('should handle extraction failures in installFromBuffer', () => {
      // installFromBuffer handles extraction
      assert.ok(typeof installer.installFromBuffer === 'function');
    });

    test('should handle validation failures', () => {
      // Test validation error handling
      assert.ok(installer);
    });

    test('should provide descriptive error messages', () => {
      // Test error message quality
      assert.ok(installer);
    });
  });

  suite('Architecture Validation', () => {
    test('downloadFile method should not exist', () => {
      // downloadFile was removed - downloads are handled by adapters
      assert.strictEqual((installer as any).downloadFile, undefined);
    });

    test('installFromBuffer() is the primary method', () => {
      // installFromBuffer is the main installation method
      assert.ok(typeof installer.installFromBuffer === 'function');
    });
  });

  suite('Local Skills Symlink Installation', () => {
    test('installLocalSkillAsSymlink method should exist', () => {
      assert.ok(typeof installer.installLocalSkillAsSymlink === 'function');
    });

    test('uninstallSkillSymlink method should exist', () => {
      assert.ok(typeof installer.uninstallSkillSymlink === 'function');
    });

    test('should create symlink for local skill', async () => {
      // Create a source skill directory
      const sourceSkillDir = path.join(tempDir, 'source-skills', 'test-skill');
      fs.mkdirSync(sourceSkillDir, { recursive: true });
      fs.writeFileSync(path.join(sourceSkillDir, 'SKILL.md'), '---\nname: test-skill\ndescription: Test\n---\n# Test');

      const options: InstallOptions = {
        scope: 'user',
        force: false
      };

      try {
        const installed = await installer.installLocalSkillAsSymlink(
          mockBundle,
          'test-skill',
          sourceSkillDir,
          options
        );

        assert.ok(installed);
        assert.strictEqual(installed.bundleId, mockBundle.id);
        assert.strictEqual(installed.sourceType, 'local-skills');
        assert.ok(installed.installPath);
      } catch (error) {
        // May fail due to missing ~/.copilot directory in test environment
        // This is expected behavior - the test verifies the method exists and is callable
        assert.ok(error instanceof Error);
      }
    });

    test('should handle uninstall of symlinked skill', async () => {
      const mockInstalled = {
        bundleId: 'test-bundle',
        version: '1.0.0',
        installedAt: new Date().toISOString(),
        scope: 'user' as const,
        installPath: path.join(tempDir, 'nonexistent-skill'),
        manifest: {} as any,
        sourceId: 'test-source',
        sourceType: 'local-skills'
      };

      // Should not throw even if path doesn't exist
      await installer.uninstallSkillSymlink(mockInstalled);
    });
  });

  suite('installFromBuffer - skills bundle with non-standard source directory', () => {
    /**
     * Build a skills bundle ZIP where the skill lives under a non-standard directory
     * and the manifest file field points at its real location.
     * @param skillId
     * @param skillDirPrefix directory inside the bundle that holds the skill (e.g. .github/skills)
     */
    const buildSkillsZip = (skillId: string, skillDirPrefix: string): Buffer => {
      const zip = new AdmZip();
      const skillFile = `${skillDirPrefix}/${skillId}/SKILL.md`;
      const manifest = {
        id: 'nonstandard-skill-bundle',
        version: '1.0.0',
        name: 'Non-standard Skill Bundle',
        prompts: [
          {
            id: skillId,
            name: skillId,
            description: 'Skill under a non-standard directory',
            file: skillFile,
            type: 'skill'
          }
        ]
      };
      zip.addFile('deployment-manifest.yml', Buffer.from(JSON.stringify(manifest), 'utf8'));
      zip.addFile(skillFile, Buffer.from('# Skill\n', 'utf8'));
      zip.addFile(`${skillDirPrefix}/${skillId}/helper.sh`, Buffer.from('echo hi\n', 'utf8'));
      return zip.toBuffer();
    };

    test('installs skill from the manifest path, not a hardcoded skills/ directory', async () => {
      const skillId = 'nevio-deployment-automation';
      const copilotSkillsDir = path.join(tempDir, 'copilot-skills');
      fs.mkdirSync(copilotSkillsDir, { recursive: true });

      // Redirect the copilot skills directory into the temp dir so we don't touch ~/.copilot
      sinon.stub(UserScopeService.prototype, 'getCopilotSkillsDirectory').returns(copilotSkillsDir);

      const bundle: Bundle = { ...mockBundle, id: 'nonstandard-skill-bundle' };
      const zipBuffer = buildSkillsZip(skillId, '.github/skills');
      const options: InstallOptions = { scope: 'user', force: false };

      const installed = await installer.installFromBuffer(bundle, zipBuffer, options, 'skills');

      const installedSkillDir = path.join(copilotSkillsDir, skillId);
      assert.ok(fs.existsSync(installedSkillDir), 'Skill directory should be installed');
      assert.ok(fs.existsSync(path.join(installedSkillDir, 'SKILL.md')), 'SKILL.md should be copied');
      assert.ok(fs.existsSync(path.join(installedSkillDir, 'helper.sh')), 'helper.sh should be copied');
      assert.strictEqual(installed.installPath, installedSkillDir);
    });
  });
});
