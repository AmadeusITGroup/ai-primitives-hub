/* global require, module, process -- isolated acceptance CLI */
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const cli = path.resolve(__dirname, '../../../../../packages/cli/bin/ai-primitives-hub.js');

function runCli(args) {
  const result = spawnSync(process.execPath, [cli, ...args, '--output', 'json'], {
    cwd: process.env.APH_SHARED_INDEX_ROOT,
    env: process.env,
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 10 * 1024 * 1024
  });
  if (result.error || result.status !== 0) {
    const token = process.env.GITHUB_TOKEN;
    const detail = `${result.stdout || ''}\n${result.stderr || ''}`;
    throw new Error(`CLI ${args.join(' ')} failed: ${token ? detail.replaceAll(token, '[REDACTED]') : detail}`);
  }
  return JSON.parse(result.stdout).data;
}

module.exports = { runCli };
