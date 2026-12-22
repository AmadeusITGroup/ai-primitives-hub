/**
 * Cross-delivery tests in both directions: the built CLI installs a local
 * bundle and the extension lists it; the extension installs it and the CLI
 * lists and uninstalls it. Real temp git folders, no network. At user level
 * both share one temp `HOME` and `XDG_CONFIG_HOME`, so they use the same user record.
 * Older records: whichever delivery writes the user level first imports the
 * old user lockfile once.
 */
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  pathToFileURL,
} from 'node:url';
import {
  resolveUserConfigPaths,
} from '@ai-primitives-hub/app';
import {
  NodeFileSystem,
} from '@ai-primitives-hub/infra';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
  RegistryManager,
} from '../../src/services/registry-manager';
import {
  RegistryStorage,
} from '../../src/storage/registry-storage';
import type {
  Bundle,
} from '../../src/types/registry';
import {
  createMockContext,
  initGitRoot,
  isOnDisk,
  overrideEnv,
  readRecordView,
  RECORD_FILE,
  recordProfileInstall,
  setupUserRecordManager,
  testBundle,
  writeOldLockfile,
} from '../helpers/install-record-test-helpers';

const BUNDLE_ID = 'cross-delivery-bundle';

const BUNDLE_FILES: Record<string, string> = {
  'deployment-manifest.yml': `id: ${BUNDLE_ID}
version: 1.4.2
name: Cross Delivery Bundle
prompts:
  - id: hello
    file: prompts/hello.prompt.md
    type: prompt
  - id: style
    name: Style Rules
    file: instructions/style.instructions.md
    type: instructions
`,
  'prompts/hello.prompt.md': '# Hello Prompt\n',
  'instructions/style.instructions.md': '---\napplyTo: "**/*.ts"\n---\nUse strict TypeScript.\n'
};

/** Files the vscode writer installs for {@link BUNDLE_FILES}, root-relative. */
const INSTALLED_FILES = ['.github/prompts/hello.prompt.md', '.github/instructions/style.instructions.md'];

interface CliRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface CliModules {
  runCommand: (argv: string[], options: Record<string, unknown>) => Promise<CliRunResult>;
  commandClasses: unknown[];
}

/** Load the built CLI from `packages/cli/dist`; the extension has no package dependency on it. */
const loadCli = (): CliModules => {
  let dir = __dirname;
  while (!fs.existsSync(path.join(dir, 'packages', 'cli', 'package.json'))) {
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error('packages/cli not found above the test; build the monorepo packages first');
    }
    dir = parent;
  }
  const dist = path.join(dir, 'packages', 'cli', 'dist');
  const framework = require(path.join(dist, 'framework', 'index.js'));
  const install = require(path.join(dist, 'commands', 'install.js'));
  const targetAdd = require(path.join(dist, 'commands', 'target-add.js'));
  const status = require(path.join(dist, 'commands', 'status.js'));
  const uninstall = require(path.join(dist, 'commands', 'uninstall.js'));
  return {
    runCommand: framework.runCommand,
    commandClasses: [targetAdd.TargetAddCommand, install.InstallCommand, status.StatusCommand, uninstall.UninstallCommand]
  };
};

/**
 * A runner for the CLI in one folder, with an isolated home.
 * @param cli - Loaded CLI.
 * @param cwd - Working folder.
 * @param home - Home folder for the CLI's user config.
 * @param userProfile - `USERPROFILE`; the home folder by default.
 */
const cliIn = (cli: CliModules, cwd: string, home: string, userProfile = home) => async (argv: string[]): Promise<CliRunResult> => {
  const result = await cli.runCommand(argv, {
    commandClasses: cli.commandClasses,
    context: {
      cwd,
      fs: new NodeFileSystem(),
      env: {
        HOME: home,
        USERPROFILE: userProfile,
        XDG_CONFIG_HOME: path.join(home, 'xdg-config'),
        XDG_CACHE_HOME: path.join(home, 'xdg-cache')
      }
    }
  });
  assert.strictEqual(result.exitCode, 0, `ai-primitives-hub ${argv.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result;
};

/**
 * Create a temp root with a git repository and the fixture bundle folder.
 * @returns The realpath'd temp root, the repository root and the bundle folder.
 */
const createFixture = (): { tempRoot: string; root: string; bundleDir: string } => {
  const tempRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'install-record-cross-')));
  const root = path.join(tempRoot, 'repo');
  const bundleDir = path.join(tempRoot, 'bundle');
  fs.mkdirSync(root, { recursive: true });
  initGitRoot(root);
  for (const [relative, content] of Object.entries(BUNDLE_FILES)) {
    fs.mkdirSync(path.dirname(path.join(bundleDir, relative)), { recursive: true });
    fs.writeFileSync(path.join(bundleDir, relative), content);
  }
  return { tempRoot, root, bundleDir };
};

/**
 * Zip the fixture bundle folder, as a source adapter hands it to the installer.
 * @param files - Bundle files; the fixture bundle's by default.
 */
const bundleZip = (files: Record<string, string> = BUNDLE_FILES): Buffer => {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- matches library export name
  const AdmZip = require('adm-zip');
  const zip = new AdmZip();
  for (const [relative, content] of Object.entries(files)) {
    zip.addFile(relative, Buffer.from(content));
  }
  return zip.toBuffer();
};

/**
 * The fixture bundle as the extension's configured local source lists it.
 * @param bundleDir - Fixture bundle folder.
 */
const fixtureBundle = (bundleDir: string): Bundle => testBundle({
  id: BUNDLE_ID, name: 'Cross Delivery Bundle', version: '1.4.2', sourceId: `local-${path.basename(bundleDir)}`,
  manifestUrl: pathToFileURL(path.join(bundleDir, 'deployment-manifest.yml')).href, downloadUrl: pathToFileURL(bundleDir).href
});

suite('Cross-delivery: CLI install record listed by the extension', function () {
  this.timeout(60_000);

  let sandbox: sinon.SinonSandbox;
  let tempRoot: string;
  let root: string;
  let bundleDir: string;
  let cli: CliModules;

  suiteSetup(() => {
    cli = loadCli();
  });

  setup(async () => {
    sandbox = sinon.createSandbox();
    ({ tempRoot, root, bundleDir } = createFixture());
    const runCli = cliIn(cli, root, path.join(tempRoot, 'home'));

    // The CLI writes the record: one bundle, installed for vscode, then kiro.
    for (const [name, type] of [['repo-vscode', 'vscode'], ['repo-kiro', 'kiro']]) {
      await runCli(['target', 'add', name, '--type', type, '--scope', 'repository', '--workspace-root', root, '-o', 'json']);
    }
    for (const target of ['repo-vscode', 'repo-kiro']) {
      const result = await runCli(['install', BUNDLE_ID, '--from', bundleDir, '--target', target, '-o', 'json']);
      assert.strictEqual(JSON.parse(result.stdout).data.lockfile, path.join(root, RECORD_FILE));
    }

    (RegistryManager as any).instance = undefined;
    const manager = RegistryManager.getInstance(createMockContext(sandbox));
    const storage = sandbox.createStubInstance(RegistryStorage);
    storage.getInstalledBundles.resolves([]);
    storage.getSources.resolves([]);
    (manager as any).storage = storage;
    const scopeSelectionUI = require('../../src/utils/scope-selection-ui');
    sandbox.stub(scopeSelectionUI, 'getWorkspaceRoot').returns(root);
    sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);
  });

  teardown(() => {
    sandbox.restore();
    (RegistryManager as any).instance = undefined;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test('the extension lists the bundle the CLI installed for vscode and kiro, with its version and scope', async () => {
    const items = await RegistryManager.getInstance().listInstalledBundles('repository');

    assert.deepStrictEqual(items.map(({ bundleId, version, scope, recordOrigin }) => ({ bundleId, version, scope, recordOrigin })), [
      { bundleId: BUNDLE_ID, version: '1.4.2', scope: 'repository', recordOrigin: 'install-record' }
    ]);
  });
});

suite('Cross-delivery: extension install record read and removed by the CLI', function () {
  this.timeout(60_000);

  let sandbox: sinon.SinonSandbox;
  let tempRoot: string;
  let root: string;
  let bundleDir: string;
  let cli: CliModules;

  /**
   * Record bytes with the fields that differ per writer and per run replaced.
   * @param file - Record file.
   */
  const normalisedRecord = (file: string): string =>
    fs.readFileSync(file, 'utf8').replaceAll(/"(generatedBy|generatedAt|installedAt)": "[^"]*"/g, '"$1": "<normalised>"');

  suiteSetup(() => {
    cli = loadCli();
  });

  setup(async () => {
    sandbox = sinon.createSandbox();
    ({ tempRoot, root, bundleDir } = createFixture());

    (RegistryManager as any).instance = undefined;
    const manager = RegistryManager.getInstance({
      ...createMockContext(sandbox),
      globalStorageUri: vscode.Uri.file(path.join(tempRoot, 'global'))
    });
    const storage = sandbox.createStubInstance(RegistryStorage);
    storage.getInstalledBundles.resolves([]);
    // The configured source matching the CLI's `--from <bundleDir>` source.
    storage.getSources.resolves([
      { id: `local-${path.basename(bundleDir)}`, name: 'Local bundle', type: 'local', url: bundleDir, enabled: true, priority: 0 }
    ] as any);
    (manager as any).storage = storage;
    const scopeSelectionUI = require('../../src/utils/scope-selection-ui');
    sandbox.stub(scopeSelectionUI, 'getWorkspaceRoot').returns(root);
    sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: vscode.Uri.file(root), name: 'repo', index: 0 }]);
    sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);
    sandbox.stub(vscode.window, 'showErrorMessage').resolves(undefined);

    // The extension writes the record: one bundle, installed for vscode.
    await manager.getBundleInstaller().installFromBuffer(fixtureBundle(bundleDir), bundleZip(), { scope: 'repository', commitMode: 'commit' }, 'local');
  });

  teardown(() => {
    sandbox.restore();
    (RegistryManager as any).instance = undefined;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test('the CLI lists the bundle the extension installed for vscode and uninstalls it with its files; the record matches the CLI\'s', async () => {
    // The same install by the CLI, from the same source, in another repository.
    const cliRoot = path.join(tempRoot, 'cli-repo');
    fs.mkdirSync(cliRoot, { recursive: true });
    initGitRoot(cliRoot);
    const home = path.join(tempRoot, 'home');
    const runCliRef = cliIn(cli, cliRoot, home);
    await runCliRef(['target', 'add', 'cli-vscode', '--type', 'vscode', '--scope', 'repository', '--workspace-root', cliRoot, '-o', 'json']);
    await runCliRef(['install', BUNDLE_ID, '--from', bundleDir, '--target', 'cli-vscode', '-o', 'json']);
    assert.strictEqual(normalisedRecord(path.join(root, RECORD_FILE)), normalisedRecord(path.join(cliRoot, RECORD_FILE)));

    const runCli = cliIn(cli, root, home);
    await runCli(['target', 'add', 'repo-vscode', '--type', 'vscode', '--scope', 'repository', '--workspace-root', root, '-o', 'json']);
    const status = JSON.parse((await runCli(['status', '-o', 'json'])).stdout).data;
    assert.deepStrictEqual(status.entries.map(({ bundleId, tool, version }: Record<string, string>) => ({ bundleId, tool, version })), [
      { bundleId: BUNDLE_ID, tool: 'vscode', version: '1.4.2' }
    ]);
    for (const file of INSTALLED_FILES) {
      assert.ok(fs.existsSync(path.join(root, ...file.split('/'))), `${file} installed`);
    }

    await runCli(['uninstall', '--bundle', BUNDLE_ID, '--target', 'repo-vscode', '-o', 'json']);

    assert.ok(!fs.existsSync(path.join(root, RECORD_FILE)), 'the emptied record is removed');
    for (const file of INSTALLED_FILES) {
      assert.ok(!fs.existsSync(path.join(root, ...file.split('/'))), `${file} removed`);
    }
  });
});

suite('Cross-delivery: the shared user record, CLI and extension', function () {
  this.timeout(60_000);

  /** Files the vscode user layout installs for {@link BUNDLE_FILES}, home-relative. */
  const USER_INSTALLED_FILES = ['.copilot/prompts/hello.prompt.md', '.copilot/instructions/style.instructions.md'];

  let sandbox: sinon.SinonSandbox;
  let tempRoot: string;
  let bundleDir: string;
  let home: string;
  /** `USERPROFILE`, a folder other than `HOME`: nothing may be written under it. */
  let userProfile: string;
  let cli: CliModules;
  let manager: RegistryManager;
  let dispose: () => void;
  /** The CLI run in the home folder, outside any git root, so it selects the user record. */
  let runCli: (argv: string[]) => Promise<CliRunResult>;

  const userFile = (relative: string): string => path.join(home, ...relative.split('/'));

  suiteSetup(() => {
    cli = loadCli();
  });

  setup(async () => {
    sandbox = sinon.createSandbox();
    ({ tempRoot, bundleDir } = createFixture());
    home = path.join(tempRoot, 'home');
    fs.mkdirSync(home, { recursive: true });
    // A different USERPROFILE: both must use HOME as the one home.
    userProfile = path.join(tempRoot, 'profile');
    fs.mkdirSync(userProfile, { recursive: true });
    runCli = cliIn(cli, home, home, userProfile);

    ({ manager, dispose } = await setupUserRecordManager(sandbox, {
      tempRoot,
      // The same HOME, USERPROFILE and XDG_CONFIG_HOME as `cliIn` gives the CLI.
      env: { HOME: home, USERPROFILE: userProfile, XDG_CONFIG_HOME: path.join(home, 'xdg-config') },
      // The configured source matching the CLI's `--from <bundleDir>` source.
      source: { id: `local-${path.basename(bundleDir)}`, name: 'Local bundle', type: 'local', url: bundleDir, enabled: true, priority: 0 }
    }));
  });

  teardown(() => {
    dispose();
  });

  test('CLI → extension: the extension lists the bundle the CLI installed for a vscode user target and uninstalls it with its files', async () => {
    await runCli(['target', 'add', 'user-vscode', '--type', 'vscode', '-o', 'json']);
    const install = JSON.parse((await runCli(['install', BUNDLE_ID, '--from', bundleDir, '--target', 'user-vscode', '-o', 'json'])).stdout).data;
    assert.strictEqual(install.lockfile, manager.getStorage().getPaths().userRecord, 'both use the same user record');
    for (const file of USER_INSTALLED_FILES) {
      assert.ok(fs.existsSync(userFile(file)), `${file} installed`);
    }
    assert.deepStrictEqual(fs.readdirSync(userProfile), [], 'nothing is written under USERPROFILE');

    const items = await manager.listInstalledBundles('user');
    assert.deepStrictEqual(items.map(({ bundleId, version, scope, recordOrigin }) => ({ bundleId, version, scope, recordOrigin })), [
      { bundleId: BUNDLE_ID, version: '1.4.2', scope: 'user', recordOrigin: 'install-record' }
    ]);

    await manager.uninstallBundle(BUNDLE_ID, 'user');

    for (const file of USER_INSTALLED_FILES) {
      assert.ok(!isOnDisk(userFile(file)), `${file} removed`);
    }
    assert.deepStrictEqual(await manager.listInstalledBundles('user'), []);
  });

  test('extension → CLI: the CLI lists the bundle the extension installed at user scope with tool vscode and uninstalls it with its files', async () => {
    await manager.getBundleInstaller().installFromBuffer(fixtureBundle(bundleDir), bundleZip(), { scope: 'user' }, 'local');
    for (const file of USER_INSTALLED_FILES) {
      assert.ok(fs.existsSync(userFile(file)), `${file} installed`);
    }
    assert.deepStrictEqual(fs.readdirSync(userProfile), [], 'nothing is written under USERPROFILE');

    await runCli(['target', 'add', 'user-vscode', '--type', 'vscode', '-o', 'json']);
    const status = JSON.parse((await runCli(['status', '-o', 'json'])).stdout).data;
    assert.strictEqual(status.level, 'user');
    assert.deepStrictEqual(status.entries.map(({ bundleId, tool, version }: Record<string, string>) => ({ bundleId, tool, version })), [
      { bundleId: BUNDLE_ID, tool: 'vscode', version: '1.4.2' }
    ]);

    await runCli(['uninstall', '--bundle', BUNDLE_ID, '--target', 'user-vscode', '-o', 'json']);

    for (const file of USER_INSTALLED_FILES) {
      assert.ok(!isOnDisk(userFile(file)), `${file} removed`);
    }
    const after = JSON.parse((await runCli(['status', '-o', 'json'])).stdout).data;
    assert.deepStrictEqual(after.entries, []);
  });

  test('a file in the way at user scope is shown to the user; a kept file stays as it is and is recorded as declined (#764, #765)', async () => {
    const own = userFile('.copilot/prompts/hello.prompt.md');
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, '# Mine\n');
    // The manager setup stubs warnings already: answer through that stub.
    const ask = vscode.window.showWarningMessage as unknown as sinon.SinonStub;
    ask.resetHistory();
    ask.resolves('Keep Existing' as any);

    await manager.getBundleInstaller().installFromBuffer(fixtureBundle(bundleDir), bundleZip(), { scope: 'user' }, 'local');

    assert.ok(ask.calledOnce, 'the user is asked once');
    assert.strictEqual(fs.readFileSync(own, 'utf8'), '# Mine\n');
    assert.ok(fs.existsSync(userFile('.copilot/instructions/style.instructions.md')), 'the other file is installed');
    const entry = readRecordView(manager.getStorage().getPaths().userRecord).bundles[BUNDLE_ID].tools.vscode;
    assert.deepStrictEqual(entry.declined, [{ path: '.copilot/prompts/hello.prompt.md' }]);
  });

  test('two skills in folders of one name fail a user-scope install before anything is written (#779)', async () => {
    const files = {
      'deployment-manifest.yml': `id: ${BUNDLE_ID}\nversion: 1.4.2\nname: Cross Delivery Bundle\nprompts:\n`
        + '  - { id: review, file: skills/one/review/SKILL.md, type: skill }\n'
        + '  - { id: review-two, file: skills/two/review/SKILL.md, type: skill }\n',
      'skills/one/review/SKILL.md': '---\nname: review\n---\n# One\n',
      'skills/two/review/SKILL.md': '---\nname: review\n---\n# Two\n'
    };

    await assert.rejects(
      manager.getBundleInstaller().installFromBuffer(fixtureBundle(bundleDir), bundleZip(files), { scope: 'user' }, 'local'),
      (error: Error) => error.message.includes('items "skills/one/review/SKILL.md" and "skills/two/review/SKILL.md" would both be installed as')
    );
    assert.strictEqual(fs.existsSync(manager.getStorage().getPaths().userRecord), false, 'no user record is written');
  });

  test('a listed skill whose folder is missing does not block a skill of the same name (#779)', async () => {
    // eslint-disable-next-line @typescript-eslint/naming-convention -- matches library export name
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    zip.addFile('deployment-manifest.yml', Buffer.from(`id: ${BUNDLE_ID}\nversion: 1.4.2\nname: Cross Delivery Bundle\nprompts:\n`
      + '  - { id: review, file: skills/one/review/SKILL.md, type: skill }\n'
      + '  - { id: review-two, file: skills/two/review/SKILL.md, type: skill }\n'));
    zip.addFile('skills/two/review/SKILL.md', Buffer.from('---\nname: review\n---\n# Two\n'));

    await manager.getBundleInstaller().installFromBuffer(fixtureBundle(bundleDir), zip.toBuffer(), { scope: 'user' }, 'local');

    assert.strictEqual(fs.readFileSync(userFile('.copilot/skills/review/SKILL.md'), 'utf8'), '---\nname: review\n---\n# Two\n');
  });

  test('Merge… at user scope keeps the file, records it as declined, and opens it next to the bundle\'s version (#761)', async () => {
    const own = userFile('.copilot/prompts/hello.prompt.md');
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, '# Mine\n');
    (vscode.window.showWarningMessage as unknown as sinon.SinonStub).resolves('Merge…' as any);
    const execute = sandbox.stub(vscode.commands, 'executeCommand').resolves(undefined);

    await manager.getBundleInstaller().installFromBuffer(fixtureBundle(bundleDir), bundleZip(), { scope: 'user' }, 'local');

    assert.strictEqual(fs.readFileSync(own, 'utf8'), '# Mine\n');
    const entry = readRecordView(manager.getStorage().getPaths().userRecord).bundles[BUNDLE_ID].tools.vscode;
    assert.deepStrictEqual(entry.declined, [{ path: '.copilot/prompts/hello.prompt.md' }]);
    const diff = execute.getCalls().find((call) => call.args[0] === 'vscode.diff');
    assert.ok(diff, 'a diff is opened');
    assert.strictEqual(fs.readFileSync((diff.args[1] as vscode.Uri).fsPath, 'utf8'), BUNDLE_FILES['prompts/hello.prompt.md']);
    assert.strictEqual(path.resolve((diff.args[2] as vscode.Uri).fsPath), path.resolve(own));
  });

  test('a file in the way at user scope is replaced when the user replaces it', async () => {
    const own = userFile('.copilot/prompts/hello.prompt.md');
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, '# Mine\n');
    (vscode.window.showWarningMessage as unknown as sinon.SinonStub).resolves('Replace All' as any);

    await manager.getBundleInstaller().installFromBuffer(fixtureBundle(bundleDir), bundleZip(), { scope: 'user' }, 'local');

    assert.notStrictEqual(fs.readFileSync(own, 'utf8'), '# Mine\n');
    const entry = readRecordView(manager.getStorage().getPaths().userRecord).bundles[BUNDLE_ID].tools.vscode;
    assert.ok(entry.files.some((file: { path: string }) => file.path === '.copilot/prompts/hello.prompt.md'));
  });

  /** The CLI installs `other-bundle`, which ships the same prompt file, at user scope. */
  const installOtherBundleWithCli = async (): Promise<void> => {
    const otherDir = path.join(tempRoot, 'other-bundle');
    fs.mkdirSync(path.join(otherDir, 'prompts'), { recursive: true });
    fs.writeFileSync(
      path.join(otherDir, 'deployment-manifest.yml'),
      'id: other-bundle\nversion: 1.0.0\nname: Other\nprompts:\n  - id: hello\n    file: prompts/hello.prompt.md\n    type: prompt\n'
    );
    fs.writeFileSync(path.join(otherDir, 'prompts', 'hello.prompt.md'), '# Other hello\n');
    await runCli(['target', 'add', 'user-vscode', '--type', 'vscode', '-o', 'json']);
    const installed = await runCli(['install', 'other-bundle', '--from', otherDir, '--target', 'user-vscode', '-o', 'json']);
    assert.strictEqual(installed.exitCode, 0, installed.stdout);
  };
  const otherBundleFiles = (): string[] => (readRecordView(manager.getStorage().getPaths().userRecord).bundles['other-bundle']?.tools.vscode.files ?? [])
    .map((file: { path: string }) => file.path);

  test('a file another bundle records at user scope is asked about even when it is missing', async () => {
    await installOtherBundleWithCli();
    fs.rmSync(userFile('.copilot/prompts/hello.prompt.md'));
    const ask = vscode.window.showWarningMessage as unknown as sinon.SinonStub;
    ask.resetHistory();
    ask.resolves('Replace All' as any);

    await manager.getBundleInstaller().installFromBuffer(fixtureBundle(bundleDir), bundleZip(), { scope: 'user' }, 'local');

    assert.ok(ask.calledOnce, 'the user is asked about the file the other bundle records');
    assert.deepStrictEqual(otherBundleFiles(), []);
  });

  test('a file another bundle records stays that bundle\'s when replacing it fails', async function () {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      this.skip();
    }
    await installOtherBundleWithCli();
    (vscode.window.showWarningMessage as unknown as sinon.SinonStub).resolves('Replace All' as any);
    const prompts = path.dirname(userFile('.copilot/prompts/hello.prompt.md'));
    // The file cannot be removed or written: the replacement fails.
    fs.chmodSync(prompts, 0o555);
    try {
      await manager.getBundleInstaller().installFromBuffer(fixtureBundle(bundleDir), bundleZip(), { scope: 'user' }, 'local');
    } finally {
      fs.chmodSync(prompts, 0o755);
    }

    assert.strictEqual(fs.readFileSync(userFile('.copilot/prompts/hello.prompt.md'), 'utf8'), '# Other hello\n');
    assert.deepStrictEqual(otherBundleFiles(), ['.copilot/prompts/hello.prompt.md']);
  });

  test('a user update cancelled at the files-in-the-way question leaves the installed files serving the old version', async () => {
    const ask = vscode.window.showWarningMessage as unknown as sinon.SinonStub;
    await manager.getBundleInstaller().installFromBuffer(fixtureBundle(bundleDir), bundleZip(), { scope: 'user' }, 'local');
    const [installed] = await manager.listInstalledBundles('user');
    // The update changes the prompt and adds one whose destination holds the user's own file.
    // eslint-disable-next-line @typescript-eslint/naming-convention -- matches library export name
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    const manifest = BUNDLE_FILES['deployment-manifest.yml'].replace('version: 1.4.2', 'version: 1.5.0');
    zip.addFile('deployment-manifest.yml', Buffer.from(`${manifest}  - id: extra\n    file: prompts/extra.prompt.md\n    type: prompt\n`));
    zip.addFile('prompts/hello.prompt.md', Buffer.from('# Hello Prompt v2\n'));
    zip.addFile('prompts/extra.prompt.md', Buffer.from('# Extra\n'));
    zip.addFile('instructions/style.instructions.md', Buffer.from(BUNDLE_FILES['instructions/style.instructions.md']));
    fs.writeFileSync(userFile('.copilot/prompts/extra.prompt.md'), '# Mine\n');
    ask.resetHistory();
    ask.resolves(undefined);

    await assert.rejects(
      manager.getBundleInstaller().update(installed, { ...fixtureBundle(bundleDir), version: '1.5.0' }, zip.toBuffer(), 'local'),
      /Installation cancelled/
    );

    assert.ok(ask.calledOnce, 'the user is asked');
    assert.strictEqual(fs.readFileSync(userFile('.copilot/prompts/hello.prompt.md'), 'utf8'), '# Hello Prompt\n');
  });

  test('two prompts that would be one file at user scope fail the install before anything is written (#779)', async () => {
    const files = {
      'deployment-manifest.yml': `id: ${BUNDLE_ID}\nversion: 1.4.2\nname: Cross Delivery Bundle\nprompts:\n`
        + '  - { id: hello, file: prompts/first.md, type: prompt }\n'
        + '  - { id: hello.prompt, file: prompts/second.md, type: prompt }\n',
      'prompts/first.md': '# First\n',
      'prompts/second.md': '# Second\n'
    };

    await assert.rejects(
      manager.getBundleInstaller().installFromBuffer(fixtureBundle(bundleDir), bundleZip(files), { scope: 'user' }, 'local'),
      (error: Error) => error.message.includes('items "prompts/first.md" and "prompts/second.md" would both be installed as')
        && error.message.includes('hello.prompt.md')
    );
    assert.strictEqual(fs.existsSync(userFile('.copilot/prompts/hello.prompt.md')), false);
    assert.strictEqual(fs.existsSync(manager.getStorage().getPaths().userRecord), false, 'no user record is written');
  });

  test('two prompts of one file that would be one file at user scope fail the install too, as the shared writer refuses them (#779)', async () => {
    const files = {
      'deployment-manifest.yml': `id: ${BUNDLE_ID}\nversion: 1.4.2\nname: Cross Delivery Bundle\nprompts:\n`
        + '  - { id: hello, file: prompts/shared.md, type: prompt }\n'
        + '  - { id: hello.prompt, file: prompts/shared.md, type: prompt }\n',
      'prompts/shared.md': '# Shared\n'
    };

    await assert.rejects(
      manager.getBundleInstaller().installFromBuffer(fixtureBundle(bundleDir), bundleZip(files), { scope: 'user' }, 'local'),
      (error: Error) => error.message.includes('would both be installed as') && error.message.includes('hello.prompt.md')
    );
    assert.strictEqual(fs.existsSync(userFile('.copilot/prompts/hello.prompt.md')), false);
  });

  /** A bundle this profile installed at user scope before the shared user record. */
  const PROFILE_ID = 'profile-bundle';
  /** The home-relative file this profile synced for {@link PROFILE_ID}. */
  const PROFILE_FILE = '.copilot/prompts/profile-hello.prompt.md';
  const readUserRecord = (): any => readRecordView(manager.getStorage().getPaths().userRecord);
  const oldUserLockfile = (): string => resolveUserConfigPaths(process.env).userLockfile;

  /** This profile's 0.9.0 install of {@link PROFILE_ID}: its bundle cache, its synced file and the RegistryStorage entry. */
  const installForProfile = (): Promise<void> => recordProfileInstall(manager.getStorage(), path.join(tempRoot, 'User', 'globalStorage', 'acme.extension', 'bundles', PROFILE_ID), {
    bundleId: PROFILE_ID, version: '0.9.0', sourceId: `local-${path.basename(bundleDir)}`,
    cache: {
      'deployment-manifest.yml': `id: ${PROFILE_ID}\nversion: 0.9.0\nname: Profile\nprompts:\n  - id: profile-hello\n    file: prompts/profile-hello.prompt.md\n    type: prompt\n`,
      'prompts/profile-hello.prompt.md': '# Profile hello\n'
    },
    syncedFile: 'prompts/profile-hello.prompt.md',
    userFile: userFile(PROFILE_FILE),
    // A copy matching the bundle's content (the symlink fallback), so the file is inside home.
    copy: true
  });

  /**
   * An archive of {@link PROFILE_ID} at 1.0.0 with the given files.
   * @param files
   */
  const profileZip = (files: Record<string, string>): Buffer => {
    // eslint-disable-next-line @typescript-eslint/naming-convention -- matches library export name
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    for (const [relative, content] of Object.entries(files)) {
      zip.addFile(relative, Buffer.from(content));
    }
    return zip.toBuffer();
  };
  const profileBundle = (id = PROFILE_ID): ReturnType<typeof testBundle> => testBundle({
    id, name: 'Profile', version: '1.0.0', sourceId: `local-${path.basename(bundleDir)}`,
    manifestUrl: pathToFileURL(path.join(bundleDir, 'deployment-manifest.yml')).href, downloadUrl: pathToFileURL(bundleDir).href
  });

  test('an update the user record does not hold refuses two items on one file and leaves the installed version as it was', async () => {
    // Installed before the shared user record: the update removes it and installs the new version, as on WSL.
    await installForProfile();
    const installed = (await manager.getStorage().getInstalledBundles('user')).find((entry) => entry.bundleId === PROFILE_ID);
    assert.ok(installed, 'the profile install is stored');
    const files = {
      'deployment-manifest.yml': `id: ${PROFILE_ID}\nversion: 1.0.0\nname: Profile\nprompts:\n`
        + '  - { id: hello, file: prompts/shared.md, type: prompt }\n'
        + '  - { id: hello.prompt, file: prompts/shared.md, type: prompt }\n',
      'prompts/shared.md': '# Shared\n'
    };

    await assert.rejects(
      manager.getBundleInstaller().update(installed, profileBundle(), profileZip(files), 'local'),
      (error: Error) => error.message.includes('would both be installed as')
    );

    assert.strictEqual(fs.readFileSync(userFile(PROFILE_FILE), 'utf8'), '# Profile hello\n');
    const stored = (await manager.getStorage().getInstalledBundles('user')).find((entry) => entry.bundleId === PROFILE_ID);
    assert.strictEqual(stored?.version, '0.9.0');
  });

  test('a prompt without a type is a prompt whatever the bundle is called, as in the CLI', async () => {
    const files = {
      'deployment-manifest.yml': 'id: agents\nversion: 1.0.0\nname: Agents\nprompts:\n  - { id: notes, file: prompts/notes.md }\n',
      'prompts/notes.md': '# Notes\n'
    };

    await manager.getBundleInstaller().installFromBuffer(profileBundle('agents'), profileZip(files), { scope: 'user' }, 'local');

    assert.ok(isOnDisk(userFile('.copilot/prompts/notes.prompt.md')), 'installed as a prompt');
  });

  test('a file kept when the shared record first installs a profile\'s bundle is not deleted with the profile\'s copy', async () => {
    await installForProfile();
    (vscode.window.showWarningMessage as unknown as sinon.SinonStub).resolves('Keep Existing' as any);
    const files = {
      'deployment-manifest.yml': `id: ${PROFILE_ID}\nversion: 1.0.0\nname: Profile\nprompts:\n  - id: profile-hello\n    file: prompts/profile-hello.prompt.md\n    type: prompt\n`,
      'prompts/profile-hello.prompt.md': '# Profile hello\n'
    };
    const bundle = testBundle({
      id: PROFILE_ID, name: 'Profile', version: '1.0.0', sourceId: `local-${path.basename(bundleDir)}`,
      manifestUrl: pathToFileURL(path.join(bundleDir, 'deployment-manifest.yml')).href, downloadUrl: pathToFileURL(bundleDir).href
    });

    // eslint-disable-next-line @typescript-eslint/naming-convention -- matches library export name
    const AdmZip = require('adm-zip');
    const zip = new AdmZip();
    for (const [relative, content] of Object.entries(files)) {
      zip.addFile(relative, Buffer.from(content));
    }

    await manager.getBundleInstaller().installFromBuffer(bundle, zip.toBuffer(), { scope: 'user' }, 'local');

    const asked = (vscode.window.showWarningMessage as unknown as sinon.SinonStub).getCalls().some((call) => String(call.args[0]).includes('already in place'));
    assert.ok(asked, 'the user is asked about the profile\'s copy');
    assert.ok(isOnDisk(userFile(PROFILE_FILE)), `${PROFILE_FILE} kept`);
    assert.deepStrictEqual(readUserRecord().bundles[PROFILE_ID].tools.vscode.declined, [{ path: PROFILE_FILE }]);
  });

  test('CLI first: the CLI imports the old user lockfile; the extension lists its entries, replaces the unknown entry with this profile\'s entry and uninstalls it', async () => {
    await writeOldLockfile(oldUserLockfile(), { [PROFILE_ID]: { version: '1.0.0' }, 'cli-only': { version: '1.0.0' } });
    await installForProfile();
    await runCli(['target', 'add', 'user-vscode', '--type', 'vscode', '-o', 'json']);
    await runCli(['install', BUNDLE_ID, '--from', bundleDir, '--target', 'user-vscode', '-o', 'json']);
    assert.deepStrictEqual(Object.keys(readUserRecord().bundles[PROFILE_ID].tools), ['unknown'], 'imported by the CLI');

    const listed = (await manager.listInstalledBundles('user')).map((item) => item.bundleId);
    for (const bundleId of [BUNDLE_ID, PROFILE_ID, 'cli-only']) {
      assert.ok(listed.includes(bundleId), listed.join(', '));
    }

    // The extension's first user write migrates this profile's entry over the unknown one.
    await manager.uninstallBundle('cli-only', 'user');

    const { installedAt: _installedAt, ...profileEntry } = readUserRecord().bundles[PROFILE_ID].tools.vscode;
    assert.deepStrictEqual(Object.keys(readUserRecord().bundles[PROFILE_ID].tools), ['vscode']);
    assert.deepStrictEqual(profileEntry.files.map((file: { path: string }) => file.path), [PROFILE_FILE]);
    assert.strictEqual(profileEntry.version, '0.9.0');
    assert.strictEqual(await manager.getStorage().getInstalledBundle(PROFILE_ID, 'user'), undefined, 'removed from RegistryStorage');
    assert.strictEqual(readUserRecord().bundles['cli-only'], undefined);

    await manager.uninstallBundle(PROFILE_ID, 'user');

    assert.strictEqual(readUserRecord().bundles[PROFILE_ID], undefined);
    assert.ok(!isOnDisk(userFile(PROFILE_FILE)), `${PROFILE_FILE} removed`);
  });

  test('extension first: the extension imports the old user lockfile; a later CLI user install imports nothing and a CLI plain uninstall of the unknown entry keeps its files', async () => {
    const oldFile = '.copilot/prompts/old.prompt.md';
    fs.mkdirSync(path.dirname(userFile(oldFile)), { recursive: true });
    fs.writeFileSync(userFile(oldFile), '# Old\n');
    await writeOldLockfile(oldUserLockfile(), { 'old-cli': { version: '1.0.0', files: [oldFile] } });
    await manager.getStorage().cacheSourceBundles(`local-${path.basename(bundleDir)}`, [fixtureBundle(bundleDir)]);

    await manager.installBundle(BUNDLE_ID, { scope: 'user' });

    assert.ok(readUserRecord().importedUserLockfileAt, 'the import marker is set');
    assert.deepStrictEqual(Object.keys(readUserRecord().bundles['old-cli'].tools), ['unknown']);

    // A later CLI workspace-scope install adds a bundle to the old user lockfile.
    await writeOldLockfile(oldUserLockfile(), { 'old-cli': { version: '1.0.0', files: [oldFile] }, 'later-workspace': { version: '1.0.0', files: [oldFile] } });
    const oldBytes = fs.readFileSync(oldUserLockfile());
    await runCli(['target', 'add', 'user-vscode', '--type', 'vscode', '-o', 'json']);
    await runCli(['install', BUNDLE_ID, '--from', bundleDir, '--target', 'user-vscode', '-o', 'json']);
    assert.strictEqual(readUserRecord().bundles['later-workspace'], undefined, 'nothing is imported after the marker');

    await runCli(['uninstall', '--bundle', 'old-cli', '-o', 'json']);

    assert.strictEqual(readUserRecord().bundles['old-cli'], undefined);
    assert.strictEqual(fs.readFileSync(userFile(oldFile), 'utf8'), '# Old\n', 'the file the old entry listed is kept');
    assert.deepStrictEqual(fs.readFileSync(oldUserLockfile()), oldBytes, 'the old user lockfile is never changed');
  });
});

suite('Cross-delivery: an old file in a workspace folder below the git root', function () {
  this.timeout(60_000);

  let sandbox: sinon.SinonSandbox;
  let tempRoot: string;
  let root: string;
  let bundleDir: string;
  let workspaceFolder: string;
  let cli: CliModules;
  let manager: RegistryManager;
  let restoreEnv: () => void;

  suiteSetup(() => {
    cli = loadCli();
  });

  setup(async () => {
    sandbox = sinon.createSandbox();
    ({ tempRoot, root, bundleDir } = createFixture());
    const home = path.join(tempRoot, 'home');
    fs.mkdirSync(home, { recursive: true });
    restoreEnv = overrideEnv({ HOME: home, USERPROFILE: home });
    // The workspace folder is a sub-folder of the git root, with an old file of its own.
    workspaceFolder = path.join(root, 'packages', 'app');
    fs.mkdirSync(path.join(workspaceFolder, '.github', 'prompts'), { recursive: true });
    fs.writeFileSync(path.join(workspaceFolder, '.github', 'prompts', 'sub-old.prompt.md'), '# Sub old\n');
    await writeOldLockfile(path.join(workspaceFolder, 'prompt-registry.lock.json'), { 'sub-old': { version: '1.0.0', files: ['.github/prompts/sub-old.prompt.md'] } });

    (RegistryManager as any).instance = undefined;
    manager = RegistryManager.getInstance({
      ...createMockContext(sandbox),
      globalStorageUri: vscode.Uri.file(path.join(tempRoot, 'User', 'globalStorage', 'acme.extension'))
    });
    const storage = manager.getStorage();
    await storage.initialize();
    const sourceId = `local-${path.basename(bundleDir)}`;
    await storage.addSource({ id: sourceId, name: 'Local bundle', type: 'local', url: bundleDir, enabled: true, priority: 0 });
    await storage.cacheSourceBundles(sourceId, [fixtureBundle(bundleDir)]);
    const scopeSelectionUI = require('../../src/utils/scope-selection-ui');
    sandbox.stub(scopeSelectionUI, 'getWorkspaceRoot').returns(workspaceFolder);
    sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: vscode.Uri.file(workspaceFolder), name: 'app', index: 0 }]);
    sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);
    sandbox.stub(vscode.window, 'showErrorMessage').resolves(undefined);
    sandbox.stub(vscode.window, 'showInformationMessage').resolves(undefined);
  });

  teardown(() => {
    sandbox.restore();
    restoreEnv();
    (RegistryManager as any).instance = undefined;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test('it is not listed and stays byte-identical through an extension install and a CLI status and install', async () => {
    const oldFile = path.join(workspaceFolder, 'prompt-registry.lock.json');
    const before = fs.readFileSync(oldFile);

    const listed = await manager.listInstalledBundles('repository');
    await manager.installBundle(BUNDLE_ID, { scope: 'repository', commitMode: 'commit' });
    const runCli = cliIn(cli, workspaceFolder, path.join(tempRoot, 'home'));
    await runCli(['target', 'add', 'repo-kiro', '--type', 'kiro', '--scope', 'repository', '--workspace-root', root, '-o', 'json']);
    const status = JSON.parse((await runCli(['status', '-o', 'json'])).stdout).data;
    await runCli(['install', BUNDLE_ID, '--from', bundleDir, '--target', 'repo-kiro', '-o', 'json']);

    assert.ok(!listed.some((item) => item.bundleId === 'sub-old'), 'not listed by the extension');
    assert.ok(!status.entries.some((entry: { bundleId: string }) => entry.bundleId === 'sub-old'), 'not listed by the CLI');
    assert.deepStrictEqual(fs.readFileSync(oldFile), before);
    const record = readRecordView(path.join(root, RECORD_FILE));
    assert.deepStrictEqual(Object.keys(record.bundles), [BUNDLE_ID]);
    assert.deepStrictEqual(Object.keys(record.bundles[BUNDLE_ID].tools).toSorted(), ['kiro', 'vscode']);
  });
});
