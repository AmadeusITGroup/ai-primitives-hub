/* global require, process, __dirname -- isolated real VS Code acceptance launcher */
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { runTests } = require('@vscode/test-electron');
const { createFixtures, HUB_ID } = require('./acceptance/shared-index/fixtures');
const { runCli } = require('./acceptance/shared-index/cli');
const { prepareLiveRelease } = require('./acceptance/shared-index/live-release');

const extensionPath = path.resolve(__dirname, '..');

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function findCode() {
  const candidates = process.env.VSCODE_EXECUTABLE_PATH
    ? [process.env.VSCODE_EXECUTABLE_PATH]
    : ['/usr/share/code/code', '/usr/share/code-insiders/code-insiders'];
  return candidates.find((candidate) => {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

// Same precedence as the CLI's github: index source, so a `gh auth login` session is enough.
function liveToken() {
  const token = process.env.APH_SHARED_INDEX_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) {
    return token;
  }
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

async function main() {
  const args = process.argv.slice(2).filter((arg) => arg !== '--');
  let hubUrl = process.env.APH_SHARED_INDEX_HUB_URL;
  if (args.length) {
    if (args.length !== 2 || args[0] !== '--hub-url') {
      throw new Error('Usage: run-shared-index-acceptance.js [--hub-url https://github.com/OWNER/REPOSITORY]');
    }
    hubUrl = args[1];
  }
  const executable = findCode();
  if (!executable || (process.platform === 'linux' && !process.env.DISPLAY)) {
    throw new Error('A VS Code executable and, on Linux, DISPLAY are required; this campaign does not download VS Code.');
  }
  const from1 = process.env.APH_SHARED_INDEX_FROM_1;
  const from2 = process.env.APH_SHARED_INDEX_FROM_2;
  if (hubUrl && (from1 || from2)) {
    throw new Error('--hub-url cannot be combined with APH_SHARED_INDEX_FROM_1 or APH_SHARED_INDEX_FROM_2.');
  }
  if (Boolean(from1) !== Boolean(from2)) {
    throw new Error('Set both APH_SHARED_INDEX_FROM_1 and APH_SHARED_INDEX_FROM_2, or neither for local fixtures.');
  }
  if ((from1?.startsWith('github:') || from2?.startsWith('github:')) && !process.env.APH_SHARED_INDEX_TOKEN) {
    throw new Error('Set APH_SHARED_INDEX_TOKEN to a read-only token for the test releases.');
  }
  const observeMs = Number(process.env.APH_SHARED_INDEX_OBSERVE_MS || '0');
  if (!Number.isInteger(observeMs) || observeMs < 0 || observeMs > 30000) {
    throw new Error('APH_SHARED_INDEX_OBSERVE_MS must be an integer from 0 to 30000.');
  }
  if (hubUrl && !process.env.APH_SHARED_INDEX_TOKEN) {
    const token = liveToken();
    if (!token) {
      throw new Error('--hub-url needs GitHub read access: set APH_SHARED_INDEX_TOKEN, GITHUB_TOKEN or GH_TOKEN, or run `gh auth login`.');
    }
    process.env.APH_SHARED_INDEX_TOKEN = token;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aph-shared-index-'));
  const saved = { ...process.env };
  let success = false;
  try {
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    const userData = path.join(root, 'vscode-user-data');
    const extensions = path.join(root, 'vscode-extensions');
    for (const dir of [home, workspace, path.join(userData, 'User'), extensions]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    execFileSync('git', ['init', '-q', workspace]);
    const live = hubUrl ? await prepareLiveRelease(hubUrl, saved.APH_SHARED_INDEX_TOKEN, root) : undefined;
    const hubConfig = live?.configFile || path.join(root, 'hub-config.yml');
    const sourceDir = path.join(root, 'source');
    const bundleDir = path.join(sourceDir, 'acceptance-orchard');
    if (!live) {
      fs.mkdirSync(path.join(bundleDir, 'prompts'), { recursive: true });
      fs.writeFileSync(path.join(bundleDir, 'deployment-manifest.yml'), JSON.stringify({
        id: 'acceptance-orchard', name: 'Acceptance Fruit Collection', version: '1.0.0',
        description: 'Synthetic collection fixture', author: 'Acceptance',
        prompts: [{ id: 'orchard', name: 'Aurora Orchard', file: 'prompts/orchard.prompt.md', type: 'prompt' }],
        items: [{ path: 'prompts/orchard.prompt.md', kind: 'prompt' }]
      }));
      fs.writeFileSync(path.join(bundleDir, 'prompts', 'orchard.prompt.md'), 'Explore a synthetic aurora orchard.\n');
      fs.writeFileSync(hubConfig, JSON.stringify({
        version: '1.0.0',
        metadata: { name: 'Synthetic index acceptance', description: 'Isolated test hub', maintainer: 'tests', updatedAt: '2026-01-01T00:00:00Z' },
        sources: [],
        profiles: []
      }));
    }
    fs.writeFileSync(path.join(userData, 'User', 'settings.json'), JSON.stringify({
      'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'extensions.autoCheckUpdates': false,
      'extensions.autoUpdate': false, 'workbench.enableExperiments': false, 'git.autofetch': false,
      'json.schemaDownload.enable': false, 'security.workspace.trust.enabled': false,
      'http.proxySupport': 'off'
    }));
    if (!live) {
      await createFixtures(root);
    }
    const port = await availablePort();
    const env = {
      PATH: saved.PATH, DISPLAY: saved.DISPLAY, XAUTHORITY: saved.XAUTHORITY,
      DBUS_SESSION_BUS_ADDRESS: saved.DBUS_SESSION_BUS_ADDRESS, LANG: saved.LANG,
      HOME: home, USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(root, 'xdg-config'),
      XDG_DATA_HOME: path.join(root, 'xdg-data'),
      XDG_STATE_HOME: path.join(root, 'xdg-state'),
      XDG_CACHE_HOME: path.join(root, 'xdg-cache'),
      APH_SHARED_INDEX_ROOT: root,
      APH_SHARED_INDEX_HUB_CONFIG: hubConfig,
      APH_SHARED_INDEX_SOURCE_DIR: sourceDir,
      APH_SHARED_INDEX_CDP_PORT: String(port),
      APH_SHARED_INDEX_FROM_1: live?.from || from1 || path.join(root, 'generation-1'),
      APH_SHARED_INDEX_FROM_2: live ? undefined : from2 || path.join(root, 'generation-2'),
      APH_SHARED_INDEX_LIVE: live ? JSON.stringify(live) : undefined,
      APH_SHARED_INDEX_OBSERVE_MS: String(observeMs),
      GITHUB_TOKEN: saved.APH_SHARED_INDEX_TOKEN
    };
    for (const key of Object.keys(process.env)) {
      delete process.env[key];
    }
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined) {
        process.env[key] = value;
      }
    }
    runCli(['hub', 'add', '--type', 'local', '--location', hubConfig, '--id', live?.hubId || HUB_ID]);
    const pulled = runCli(['index', 'pull', '--from', process.env.APH_SHARED_INDEX_FROM_1]);
    if (pulled.status !== 'installed') {
      throw new Error(`First generation was not installed: ${pulled.status}`);
    }
    process.env.APH_SHARED_INDEX_INDEX_FILE = pulled.path;
    if (live) {
      process.stdout.write(`Testing latest release ${live.releaseUrl || live.from}: ${pulled.manifest.totals.primitives} indexed primitives.\n`);
    }
    await runTests({
      vscodeExecutablePath: executable,
      extensionDevelopmentPath: extensionPath,
      extensionTestsPath: path.join(__dirname, 'acceptance/shared-index/index.js'),
      launchArgs: [workspace, '--user-data-dir', userData, '--extensions-dir', extensions,
        '--disable-extensions', '--disable-gpu', '--disable-updates', '--disable-telemetry',
        '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust', `--remote-debugging-port=${port}`]
    });
    success = true;
    process.stdout.write('Shared-index consumer acceptance passed.\n');
  } finally {
    for (const key of Object.keys(process.env)) {
      delete process.env[key];
    }
    Object.assign(process.env, saved);
    if (success && saved.APH_SHARED_INDEX_KEEP !== '1') {
      fs.rmSync(root, { recursive: true, force: true });
    } else {
      process.stdout.write(`Acceptance files retained at ${root}\n`);
    }
  }
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
