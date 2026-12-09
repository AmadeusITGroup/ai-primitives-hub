import * as assert from 'node:assert';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  McpConfigLocator,
} from '../../src/utils/mcp-config-locator';

suite('McpConfigLocator Test Suite', () => {
  test('VS Code user scope resolves to the Copilot home on every platform', () => {
    const configPath = McpConfigLocator.getMcpConfigPath('user', 'vscode');
    assert.strictEqual(configPath, path.resolve(process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot'), 'mcp-config.json'));
  });

  test('tracking path sits parallel to the config file', () => {
    const location = McpConfigLocator.getMcpConfigLocation('user', 'vscode');

    assert.ok(location, 'Should resolve a user-scope location');
    assert.ok(location.trackingPath.includes('prompt-registry-mcp-tracking.json'),
      'Path should contain tracking filename');
    assert.strictEqual(
      path.dirname(location.trackingPath),
      path.dirname(location.configPath),
      'Tracking file should be in same directory as mcp.json'
    );
  });

  test('getMcpConfigLocation returns location info for user scope', () => {
    const location = McpConfigLocator.getMcpConfigLocation('user');

    assert.ok(location, 'Should return location object');
    assert.ok(location.configPath, 'Should have config path');
    assert.ok(location.trackingPath, 'Should have tracking path');
    assert.strictEqual(typeof location.exists, 'boolean', 'Should have exists flag');
    assert.ok(location.serversKey, 'Should carry the serversKey for the scope');
  });
});
