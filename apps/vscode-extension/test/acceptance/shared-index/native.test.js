/* global require, process, setTimeout, suite, test -- real VS Code extension host */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { fromRecordFile } = require('@ai-primitives-hub/app');
const { buildZip } = require('@ai-primitives-hub/infra');
const nock = require('nock');
const { chromium } = require('playwright');
const vscode = require('vscode');
const { runCli } = require('./cli');
const { createPublication, HUB_ID, primitive } = require('./fixtures');
const pkg = require('../../../package.json');

const observeMs = Number(process.env.APH_SHARED_INDEX_OBSERVE_MS || '0');
const output = observeMs > 0 ? vscode.window.createOutputChannel('Shared index acceptance') : undefined;
async function observe(message, delay = 0) {
  if (!output) {
    return;
  }
  process.stdout.write(`ACCEPTANCE: ${message}\n`);
  output.appendLine(message);
  vscode.window.setStatusBarMessage(message, observeMs + delay);
  void vscode.window.showInformationMessage(message);
  if (delay) {
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

async function addFixtureSource(github = false) {
  const originalInput = vscode.window.showInputBox;
  const originalPick = vscode.window.showQuickPick;
  const originalDialog = vscode.window.showOpenDialog;
  const originalError = vscode.window.showErrorMessage;
  const errors = [];
  vscode.window.showInputBox = async (options) => {
    if (/source name/i.test(options.prompt || '')) {
      return github ? 'Released Source' : 'Acceptance Source';
    }
    if (github && /GitHub repository URL/i.test(options.prompt || '')) {
      return 'https://github.com/acceptance-fixture/archive';
    }
    if (/priority/i.test(options.prompt || '')) {
      return '1';
    }
    throw new Error(`Unexpected source input: ${options.prompt}`);
  };
  vscode.window.showQuickPick = async (items, options) => (await items).find((item) =>
    item.value === (options?.title === 'Source Access' ? false : github ? 'github' : 'local'));
  vscode.window.showOpenDialog = async () => [vscode.Uri.file(process.env.APH_SHARED_INDEX_SOURCE_DIR)];
  vscode.window.showErrorMessage = async (message) => { errors.push(String(message)); };
  try {
    await vscode.commands.executeCommand('promptRegistry.addSource');
    await vscode.commands.executeCommand('promptRegistry.syncAllSources');
  } finally {
    vscode.window.showInputBox = originalInput;
    vscode.window.showQuickPick = originalPick;
    vscode.window.showOpenDialog = originalDialog;
    vscode.window.showErrorMessage = originalError;
  }
  assert.deepEqual(errors, [], errors.join('\n'));
}

async function marketplaceFrame(page) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      if (await frame.locator('#searchBox').isVisible().catch(() => false)) {
        return frame;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Marketplace search box did not become visible');
}

async function rebuildLocalIndex() {
  const originalInfo = vscode.window.showInformationMessage;
  const originalError = vscode.window.showErrorMessage;
  const messages = [];
  const errors = [];
  vscode.window.showInformationMessage = async (message) => { messages.push(String(message)); };
  vscode.window.showErrorMessage = async (message) => { errors.push(String(message)); };
  try {
    await vscode.commands.executeCommand('promptRegistry.rebuildPrimitiveIndex');
  } finally {
    vscode.window.showInformationMessage = originalInfo;
    vscode.window.showErrorMessage = originalError;
  }
  assert.deepEqual(errors, [], errors.join('\n'));
  assert.ok(messages.some((message) => /Primitive index rebuilt: 1 primitives/.test(message)), messages.join('\n'));
}

async function search(frame, primitiveHits, message) {
  await observe(message);
  await frame.evaluate(() => {
    window.__sharedIndexResults = [];
    if (!window.__sharedIndexListener) {
      window.__sharedIndexListener = true;
      window.addEventListener('message', (event) => {
        if (event.data.type === 'primitiveSearchResults') {
          window.__sharedIndexResults.push(event.data);
        }
      });
    }
  });
  const box = frame.locator('#searchBox');
  await box.fill('');
  await box.pressSequentially('aurora orchard', { delay: observeMs ? 80 : 0 });
  await frame.waitForFunction(() => window.__sharedIndexResults.some((result) =>
    result.query === 'aurora orchard'), undefined, { timeout: 30000 });
  const result = await frame.evaluate(() => window.__sharedIndexResults.find((entry) =>
    entry.query === 'aurora orchard'));
  assert.equal(result.diagnostics?.error, undefined, result.diagnostics?.error);
  assert.equal(result.diagnostics?.embeddings, true, 'Marketplace must use the embedded index');
  assert.equal(result.diagnostics?.primitiveHits, primitiveHits);
  assert.equal(result.diagnostics?.bundleHits, 1);
  const card = frame.locator('.bundle-card[data-bundle-id="acceptance-orchard"]');
  await card.waitFor({ state: 'visible', timeout: 30000 });
  assert.match(await card.innerText(), /Acceptance Fruit Collection/);
  assert.equal(await frame.locator('.bundle-card').count(), 1);
  if (observeMs) {
    await new Promise((resolve) => setTimeout(resolve, observeMs));
  }
}

async function assertAbsent(file) {
  await assert.rejects(fs.lstat(file), (error) => error.code === 'ENOENT', `Expected no file at ${file}`);
}

async function installedEntry(recordPath, id) {
  let contents;
  try {
    contents = await fs.readFile(recordPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  return fromRecordFile(JSON.parse(contents)).bundles[id]?.tools?.vscode;
}

async function installAndUninstall(page, frame, scope, released = false) {
  const workspace = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const repoFile = path.join(workspace, '.github', 'prompts', 'orchard.prompt.md');
  const userFile = path.join(process.env.HOME, '.copilot', 'prompts', 'orchard.prompt.md');
  const targetFile = scope === 'repository' ? repoFile : userFile;
  const otherFile = scope === 'repository' ? userFile : repoFile;
  const recordPath = scope === 'repository'
    ? path.join(workspace, 'ai-primitives-hub.lock.json')
    : path.join(process.env.XDG_CONFIG_HOME, 'ai-primitives-hub', 'ai-primitives-hub.user.lock.json');
  const unrelated = path.join(path.dirname(targetFile), 'unrelated.prompt.md');
  const content = released ? 'Historical pear archive, version 1.0.0.\n' : 'Explore a synthetic aurora orchard.\n';
  const id = released ? 'acceptance-fixture-archive-orchard-1.0.0' : 'acceptance-orchard';
  await fs.mkdir(path.dirname(unrelated), { recursive: true });
  await fs.writeFile(unrelated, 'Unrelated user content.\n');
  const card = released
    ? frame.locator('.bundle-card').filter({ hasText: 'Released Fruit Collection' })
    : frame.locator('.bundle-card[data-bundle-id="acceptance-orchard"]');
  await assertAbsent(targetFile);
  await assertAbsent(otherFile);
  await observe(`Installing the searched collection at ${scope} scope.`);
  const install = card.locator('[data-action="installBundle"]');
  if (released) {
    assert.equal(await install.textContent(), 'Install v1.0.0');
  }
  await install.click();
  const option = page.locator('.quick-input-list .monaco-list-row').filter({
    hasText: scope === 'repository' ? 'Repository - Commit to Git' : 'User Profile'
  });
  await option.waitFor({ state: 'visible', timeout: 30000 });
  if (observeMs) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(2000, observeMs)));
  }
  await option.click();
  if (released) {
    await card.locator('[data-action="updateBundle"]').waitFor({ state: 'visible', timeout: 30000 });
  } else {
    await card.locator('[data-action="uninstallBundle"]').waitFor({ state: 'visible', timeout: 30000 });
  }
  assert.equal(await fs.readFile(targetFile, 'utf8'), content);
  await assertAbsent(otherFile);
  const entry = await installedEntry(recordPath, id);
  assert.ok(entry, `No ${scope} installation record`);
  assert.equal(entry.version, '1.0.0');
  assert.equal(entry.sourceType, released ? 'github' : 'local');
  const file = entry.files.find((item) => item.path === path.relative(scope === 'repository' ? workspace : process.env.HOME, targetFile));
  assert.ok(file, `Missing ${scope} prompt from installation record`);
  assert.equal(file.checksum, `sha256:${crypto.createHash('sha256').update(content).digest('hex')}`);
  await frame.locator('[data-tab="installed"]').click();
  await card.waitFor({ state: 'visible', timeout: 30000 });
  const document = await vscode.workspace.openTextDocument(targetFile);
  await vscode.window.showTextDocument(document, { preview: true });
  await observe(`${scope}: installed content verified; collection appears in Installed.`, observeMs);
  if (released) {
    await card.locator('[data-action="toggleVersionDropdown"]').click();
  }
  await card.locator('[data-action="uninstallBundle"]').click();
  await frame.getByText('No installed bundles', { exact: true }).waitFor({ state: 'visible', timeout: 30000 });
  await assertAbsent(targetFile);
  await assertAbsent(otherFile);
  assert.equal(await installedEntry(recordPath, id), undefined);
  assert.equal(await fs.readFile(unrelated, 'utf8'), 'Unrelated user content.\n');
  await observe(`${scope}: uninstall removed the prompt and the Installed entry.`, observeMs);
  await frame.locator('[data-tab="for-you"]').click();
  await card.locator('[data-action="installBundle"]').waitFor({ state: 'visible', timeout: 30000 });
}

async function checkReleasedInstall(page, frame) {
  const slug = 'acceptance-fixture/archive';
  const base = `/repos/${slug}`;
  const api = nock('https://api.github.com').persist();
  api.get(base).reply(200, {});
  const releases = [];
  const primitives = [];
  for (const [major, topic] of [[2, 'Contemporary cherry'], [1, 'Historical pear']]) {
    const version = `${major}.0.0`;
    const manifestId = major * 10 + 1;
    const archiveId = major * 10 + 2;
    const manifest = JSON.stringify({
      id: 'orchard', name: 'Released Fruit Collection', version, description: 'Synthetic GitHub bundle',
      prompts: [{ id: 'orchard', name: topic, file: 'prompts/orchard.prompt.md', type: 'prompt' }]
    });
    const archive = Buffer.from(buildZip([
      { path: 'deployment-manifest.yml', bytes: Buffer.from(manifest) },
      { path: 'prompts/orchard.prompt.md', bytes: Buffer.from(`${topic} archive, version ${version}.\n`) }
    ]));
    const manifestPath = `${base}/releases/assets/${manifestId}`;
    const archivePath = `${base}/releases/assets/${archiveId}`;
    const tag = `orchard-v${version}`;
    const publishedAt = `2026-01-0${major}T00:00:00Z`;
    api.get(manifestPath).reply(200, manifest);
    api.get(archivePath).reply(200, archive);
    releases.push({
      id: major, tag_name: tag, published_at: publishedAt,
      assets: [
        { id: manifestId, url: `https://api.github.com${manifestPath}`, name: 'deployment-manifest.yml', size: manifest.length },
        { id: archiveId, url: `https://api.github.com${archivePath}`, name: 'orchard.bundle.zip', size: archive.length }
      ]
    });
    const entry = primitive(version);
    primitives.push({
      ...entry, title: topic, description: topic, bodyPreview: topic,
      bundle: {
        ...entry.bundle, sourceId: 'released-source', bundleId: 'acceptance-fixture-archive-orchard',
        provenance: {
          kind: 'github-release', repository: slug, collectionId: 'orchard', tag, releaseId: major,
          publishedAt, prerelease: false, manifestAssetId: manifestId,
          archive: { assetId: archiveId, name: 'orchard.bundle.zip', size: archive.length,
            sha256: crypto.createHash('sha256').update(archive).digest('hex') }
        }
      }
    });
  }
  api.get(`${base}/releases`).query(true).reply(200, releases);
  try {
    await addFixtureSource(true);
    const dir = path.join(process.env.APH_SHARED_INDEX_ROOT, 'released-publication');
    await createPublication(dir, '4', primitives);
    runCli(['index', 'pull', '--from', dir]);
    const box = frame.locator('#searchBox');
    await box.fill('');
    await box.fill('historical pear');
    const card = frame.locator('.bundle-card').filter({ hasText: 'Released Fruit Collection' });
    await card.getByRole('button', { name: 'Install v1.0.0', exact: true }).waitFor({ timeout: 30000 });
    for (const scope of ['repository', 'user']) {
      await installAndUninstall(page, frame, scope, true);
    }
  } finally {
    nock.cleanAll();
  }
}

suite('Shared index consumer acceptance', () => {
  test('searches published indexes and installs and uninstalls in repository and user scopes', async () => {
    const extension = vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`);
    assert.ok(extension);
    await extension.activate();

    const originalPick = vscode.window.showQuickPick;
    const originalInput = vscode.window.showInputBox;
    const originalDialog = vscode.window.showOpenDialog;
    const originalError = vscode.window.showErrorMessage;
    const errors = [];
    vscode.window.showQuickPick = async (items) => (await items).find((item) => item.value === 'local');
    vscode.window.showInputBox = async () => HUB_ID;
    vscode.window.showOpenDialog = async () => [vscode.Uri.file(process.env.APH_SHARED_INDEX_HUB_CONFIG)];
    vscode.window.showErrorMessage = async (message) => { errors.push(String(message)); };
    try {
      const imported = await vscode.commands.executeCommand('promptregistry.importHub');
      assert.equal(imported, HUB_ID, errors.join('\n'));
    } finally {
      vscode.window.showQuickPick = originalPick;
      vscode.window.showInputBox = originalInput;
      vscode.window.showOpenDialog = originalDialog;
      vscode.window.showErrorMessage = originalError;
    }

    await addFixtureSource();
    await vscode.commands.executeCommand('promptregistry.marketplace.focus');
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${process.env.APH_SHARED_INDEX_CDP_PORT}`);
    try {
      const page = browser.contexts()[0].pages().find((candidate) => candidate.url().includes('workbench'));
      assert.ok(page, 'VS Code workbench should be available');
      const frame = await marketplaceFrame(page);
      await frame.locator('.bundle-card[data-bundle-id="acceptance-orchard"]').waitFor({ state: 'visible', timeout: 30000 });
      await search(frame, 1, '1/4: Marketplace search — generation 1 has one indexed primitive.');
      await rebuildLocalIndex();
      const refreshed = runCli(['index', 'pull', '--from', process.env.APH_SHARED_INDEX_FROM_2]);
      assert.equal(refreshed.status, 'installed');
      const cliResult = runCli(['index', 'search', '--query', 'aurora orchard', '--ranking', 'multi']);
      assert.deepEqual(cliResult.hits.map((hit) => hit.primitive.bundle.bundleVersion).sort(), ['1.0.0', '2.0.0']);
      assert.equal(cliResult.embeddingUsed, true);
      await search(frame, 2, '2/4: Generation 2 — both indexed versions map to one Marketplace collection.');

      runCli(['index', 'pull', '--unpin']);
      await search(frame, 1, '3/4: Unpinned — Marketplace uses the local fixture index.');
      assert.equal(runCli(['index', 'pull', '--from', process.env.APH_SHARED_INDEX_FROM_2]).status, 'up-to-date');
      await search(frame, 2, '3/4: Repinned — Marketplace uses the published index again.');

      assert.throws(() => runCli(['index', 'pull', '--from', process.env.APH_SHARED_INDEX_FROM_1]), /ROLLBACK_REFUSED/i);
      const corrupt = path.join(process.env.APH_SHARED_INDEX_ROOT, 'corrupt-publication');
      const original = path.join(process.env.APH_SHARED_INDEX_ROOT, 'generation-2');
      const manifest = JSON.parse(await fs.readFile(path.join(original, 'manifest.json'), 'utf8'));
      manifest.generation = '2026-01-03T00:00:00.000Z';
      manifest.file.sha256 = '0'.repeat(64);
      manifest.indexDigest = `sha256:${manifest.file.sha256}`;
      await fs.mkdir(corrupt);
      await fs.writeFile(path.join(corrupt, 'manifest.json'), JSON.stringify(manifest));
      const bytes = await fs.readFile(path.join(original, manifest.file.name));
      await fs.writeFile(path.join(corrupt, manifest.file.name), bytes);
      assert.throws(() => runCli(['index', 'pull', '--from', corrupt]), /INTEGRITY_FAILED/i);
      await search(frame, 2, '4/4: Rejected publications — Marketplace retains the current index.');
      await installAndUninstall(page, frame, 'repository');
      await installAndUninstall(page, frame, 'user');
      await checkReleasedInstall(page, frame);
    } finally {
      await browser.close();
    }
  });
});
