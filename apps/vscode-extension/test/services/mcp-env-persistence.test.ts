import * as assert from 'node:assert';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import * as path from 'node:path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
  McpServerManager,
} from '../../src/services/mcp-server-manager';
import type {
  McpServersManifest,
} from '../../src/types/mcp';

const WORKSPACE_FOLDERS_GLOBAL = '__mockWorkspaceFolders';

suite('MCP environment persistence', () => {
  for (const scope of ['user', 'repository'] as const) {
    test(`VS Code writes and removes native Copilot MCP servers at ${scope} scope`, async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-mcp-'));
      const sandbox = sinon.createSandbox();
      const env = vscode.env as { appName: string; uriScheme: string };
      sandbox.stub(env, 'appName').value('Visual Studio Code');
      sandbox.stub(env, 'uriScheme').value('vscode');
      sandbox.stub(os, 'homedir').returns(root);
      const copilotHome = path.join(root, 'custom-copilot-home');
      const originalCopilotHome = process.env.COPILOT_HOME;
      process.env.COPILOT_HOME = copilotHome;
      try {
        const config = scope === 'user' ? path.join(copilotHome, 'mcp-config.json') : path.join(root, '.mcp.json');
        const manual = { type: 'stdio', command: 'my-server', tools: ['read'] };
        await fs.mkdir(path.dirname(config), { recursive: true });
        await fs.writeFile(config, JSON.stringify({ mcpServers: { manual } }));
        const manifest: McpServersManifest = {
          gateway: { type: 'http', url: 'https://example.invalid/mcp', disabled: true, headers: { Authorization: 'Bearer ${env:TEST_MCP_TOKEN}' } },
          legacy: { type: 'stdio', command: 'legacy', envFile: '.env' }
        };
        const manager = new McpServerManager();
        const result = scope === 'user'
          ? await manager.installServers('bundle-env', '1.0.0', root, manifest, { scope: 'user' })
          : await manager.installServersToWorkspace('bundle-env', '1.0.0', root, manifest, { commitMode: 'commit' });
        assert.strictEqual(result.success, true, result.errors?.join(', '));
        assert.match(result.warnings?.join(' ') ?? '', /envFile/);
        assert.match(result.warnings?.join(' ') ?? '', /installed enabled by default/i);
        assert.match(result.warnings?.join(' ') ?? '', /recommends that it be disabled by default/i);
        assert.match(result.warnings?.join(' ') ?? '', /copilot mcp disable <configured-server-name>/i);
        assert.match(result.warnings?.join(' ') ?? '', /Chat: Open Customizations from Ctrl\+Shift\+P/i);
        assert.deepStrictEqual(JSON.parse(await fs.readFile(config, 'utf8')), {
          mcpServers: {
            manual,
            'ai-primitives-hub:bundle-env:gateway': {
              type: 'http', url: 'https://example.invalid/mcp', tools: ['*'],
              headers: { Authorization: 'Bearer ${TEST_MCP_TOKEN}' }
            }
          }
        });
        const removed = scope === 'user'
          ? await manager.uninstallServers('bundle-env', 'user')
          : await manager.uninstallServersFromWorkspace('bundle-env', root);
        assert.strictEqual(removed.success, true, removed.errors?.join(', '));
        assert.deepStrictEqual(JSON.parse(await fs.readFile(config, 'utf8')), { mcpServers: { manual } });
      } finally {
        if (originalCopilotHome === undefined) {
          delete process.env.COPILOT_HOME;
        } else {
          process.env.COPILOT_HOME = originalCopilotHome;
        }
        sandbox.restore();
        await fs.rm(root, { recursive: true, force: true });
      }
    });
  }

  for (const scope of ['user', 'repository'] as const) {
    for (const exported of [true, false]) {
      for (const disabled of [true, false]) {
        test(`Kiro ${scope}: exported=${exported}, disabled=${disabled} writes references, not environment values`, async () => {
          const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kiro-env-'));
          const sandbox = sinon.createSandbox();
          const globals = global as unknown as Record<string, unknown>;
          const folders = globals[WORKSPACE_FOLDERS_GLOBAL];
          const env = vscode.env as { appName: string; uriScheme: string };
          const appName = env.appName;
          const uriScheme = env.uriScheme;
          const original = process.env.APH_TEST_MCP_TOKEN;
          try {
            // Redirect only the home boundary; retain real host/layout resolution and writers.
            sandbox.stub(os, 'homedir').returns(root);
            globals[WORKSPACE_FOLDERS_GLOBAL] = [{ uri: { fsPath: root }, name: 'workspace', index: 0 }];
            env.appName = 'Kiro';
            env.uriScheme = 'kiro';
            if (exported) {
              process.env.APH_TEST_MCP_TOKEN = 'synthetic-regression-sentinel';
            } else {
              delete process.env.APH_TEST_MCP_TOKEN;
            }
            const manifest: McpServersManifest = {
              gateway: {
                type: 'http', url: 'https://example.invalid/mcp', disabled,
                headers: {
                  'x-token': '${env:APH_TEST_MCP_TOKEN}',
                  Authorization: 'Token ${env:APH_TEST_MCP_TOKEN}',
                  'x-empty': '${env:APH_TEST_MCP_TOKEN:-}',
                  'x-default': '${env:APH_TEST_MCP_TOKEN:-anonymous}'
                }
              }
            };
            const manager = new McpServerManager();
            const result = scope === 'user'
              ? await manager.installServers('bundle-env', '1.0.0', root, manifest,
                { scope: 'user', overwrite: false, skipOnConflict: false })
              : await manager.installServersToWorkspace('bundle-env', '1.0.0', root, manifest,
                { commitMode: 'commit' });
            assert.strictEqual(result.success, true, result.errors?.join(', '));
            const content = await fs.readFile(path.join(root, '.kiro', 'settings', 'mcp.json'), 'utf8');
            assert.ok(!content.includes('synthetic-regression-sentinel'), 'installer environment value must not reach disk');
            const written = JSON.parse(content) as {
              mcpServers: Record<string, { headers: Record<string, string>; disabled: boolean }>;
            };
            assert.deepStrictEqual(written.mcpServers['ai-primitives-hub:bundle-env:gateway'], {
              type: 'http', url: 'https://example.invalid/mcp', disabled,
              headers: {
                'x-token': '${APH_TEST_MCP_TOKEN}',
                Authorization: 'Token ${APH_TEST_MCP_TOKEN}',
                'x-empty': '${APH_TEST_MCP_TOKEN:-}',
                'x-default': '${APH_TEST_MCP_TOKEN:-anonymous}'
              }
            });
            const tracking = await fs.readFile(path.join(root, '.kiro', 'settings', 'prompt-registry-mcp-tracking.json'), 'utf8');
            assert.ok(!tracking.includes('synthetic-regression-sentinel'), 'tracking must not persist environment values');
          } finally {
            if (original === undefined) {
              delete process.env.APH_TEST_MCP_TOKEN;
            } else {
              process.env.APH_TEST_MCP_TOKEN = original;
            }
            env.appName = appName;
            env.uriScheme = uriScheme;
            globals[WORKSPACE_FOLDERS_GLOBAL] = folders;
            sandbox.restore();
            await fs.rm(root, { recursive: true, force: true });
          }
        });
      }
    }
  }
});
