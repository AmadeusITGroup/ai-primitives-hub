/* global Buffer, require, process, suite, test -- real VS Code and real GitHub release acceptance */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { fromRecordFile } = require('@ai-primitives-hub/app');
const { SqliteSearchIndex } = require('@ai-primitives-hub/infra');
const AdmZip = require('adm-zip');
const yaml = require('js-yaml');
const { chromium } = require('playwright');
const vscode = require('vscode');
const pkg = require('../../../package.json');
const { runCli } = require('./cli');
const { readAsset, sha256 } = require('./live-release');
const { observe, observeMs, marketplaceFrame, assertAbsent } = require('./ui');

async function records(file) {
  try {
    const record = fromRecordFile(JSON.parse(await fs.readFile(file, 'utf8')));
    return Object.values(record.bundles).flatMap((bundle) => bundle.tools?.vscode ? [bundle.tools.vscode] : []);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

async function archiveContent(primitive) {
  const provenance = primitive.bundle.provenance;
  const bytes = await readAsset(provenance.repository, provenance.archive.assetId, process.env.GITHUB_TOKEN);
  assert.equal(sha256(bytes), provenance.archive.sha256, 'Archive must match the indexed release digest');
  const zip = new AdmZip(bytes);
  const entries = zip.getEntries();
  assert.ok(entries.length <= 10000 && entries.reduce((size, entry) => size + entry.header.size, 0) <= 200 * 1024 * 1024,
    'Release archive must remain within the harvester entry and unpacked-size limits');
  const manifests = entries.filter((entry) => /(^|\/)deployment-manifest\.ya?ml$/.test(entry.entryName));
  assert.equal(manifests.length, 1, 'Expected one deployment manifest');
  const manifest = yaml.load(manifests[0].getData().toString('utf8'));
  assert.equal(manifest.version, primitive.bundle.bundleVersion);
  if (manifest.hooks || manifest.mcpServers?.length || manifest.plugins?.length
    || entries.some((entry) => !entry.isDirectory && /\.(?:js|cjs|mjs|sh|ps1|exe)$/.test(entry.entryName))) {
    return undefined;
  }
  const files = entries.filter((entry) =>
    entry.entryName === primitive.path || entry.entryName.endsWith(`/${primitive.path}`));
  assert.equal(files.length, 1, `Expected indexed file ${primitive.path} in release archive`);
  const content = files[0].getData();
  assert.equal(sha256(content), primitive.contentHash, 'Indexed primitive must describe the exact archived file');
  return { content, name: manifest.name };
}

async function importReleasedHub(live) {
  const original = {
    pick: vscode.window.showQuickPick, input: vscode.window.showInputBox,
    dialog: vscode.window.showOpenDialog, error: vscode.window.showErrorMessage
  };
  const errors = [];
  vscode.window.showQuickPick = async (items) => (await items).find((item) => item.value === 'local');
  vscode.window.showInputBox = async () => live.hubId;
  vscode.window.showOpenDialog = async () => [vscode.Uri.file(live.configFile)];
  vscode.window.showErrorMessage = async (message) => { errors.push(String(message)); };
  try {
    assert.equal(await vscode.commands.executeCommand('promptregistry.importHub'), live.hubId, errors.join('\n'));
  } finally {
    vscode.window.showQuickPick = original.pick;
    vscode.window.showInputBox = original.input;
    vscode.window.showOpenDialog = original.dialog;
    vscode.window.showErrorMessage = original.error;
  }
  assert.deepEqual(errors, []);
}

async function search(frame, query, profile) {
  await frame.evaluate(() => {
    window.__liveIndexResults = [];
    if (!window.__liveIndexListener) {
      window.__liveIndexListener = true;
      window.addEventListener('message', (event) => {
        if (event.data.type === 'primitiveSearchResults') {
          window.__liveIndexResults.push(event.data);
        }
      });
    }
  });
  const box = frame.locator('#searchBox');
  if (observeMs > 0) {
    await box.fill('');
    await box.pressSequentially(query, { delay: 50 });
  } else {
    await box.fill(query);
  }
  await frame.waitForFunction((value) => window.__liveIndexResults.some((result) =>
    result.query === value), query, { timeout: 120000 });
  const result = await frame.evaluate((value) =>
    window.__liveIndexResults.find((entry) => entry.query === value), query);
  assert.equal(result.diagnostics?.error, undefined, result.diagnostics?.error);
  assert.equal(result.diagnostics?.embeddings, true, 'No metadata-only search fallback');
  assert.equal(result.diagnostics?.profile, profile);
  assert.ok(result.diagnostics.bundleHits > 0, 'Expected published search hits in Marketplace');
  return result;
}

async function installAndUninstall(page, frame, card, primitive, expected, scope) {
  const workspace = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const root = scope === 'repository' ? workspace : process.env.HOME;
  const repoRecord = path.join(workspace, 'ai-primitives-hub.lock.json');
  const userRecord = path.join(process.env.XDG_CONFIG_HOME, 'ai-primitives-hub', 'ai-primitives-hub.user.lock.json');
  const recordFile = scope === 'repository' ? repoRecord : userRecord;
  const otherRecord = scope === 'repository' ? userRecord : repoRecord;
  const unrelated = path.join(root, scope === 'repository' ? '.github' : '.copilot', 'prompts', 'unrelated.prompt.md');
  await fs.mkdir(path.dirname(unrelated), { recursive: true });
  await fs.writeFile(unrelated, 'Unrelated acceptance content.\n');
  assert.deepEqual(await records(recordFile), []);
  await observe(`Installing ${expected.name} v${primitive.bundle.bundleVersion} at ${scope} scope.`);
  await card.locator('[data-action="installBundle"][data-version]').click();
  const option = page.locator('.quick-input-list .monaco-list-row').filter({
    hasText: scope === 'repository' ? 'Repository - Commit to Git' : 'User Profile'
  });
  await option.waitFor({ state: 'visible', timeout: 30000 });
  await option.click();
  await card.locator('[data-action="uninstallBundle"], [data-action="updateBundle"]').first()
    .waitFor({ state: 'visible', timeout: 120000 });
  const installed = await records(recordFile);
  assert.equal(installed.length, 1, 'Expected exactly one scope-specific installation');
  const entry = installed[0];
  assert.equal(entry.version, primitive.bundle.bundleVersion, 'Install must preserve the indexed version');
  assert.equal(entry.sourceType, 'github');
  const checksum = `sha256:${sha256(expected.content)}`;
  const file = entry.files.find((item) => item.checksum === checksum);
  assert.ok(file, `Installed record must include exact archive content for ${primitive.path}`);
  const target = path.resolve(root, file.path);
  assert.ok(target.startsWith(`${root}${path.sep}`), 'Installed content must remain in its selected scope');
  assert.deepEqual(await fs.readFile(target), expected.content);
  assert.deepEqual(await records(otherRecord), [], 'Installation must not leak to the other scope');
  await frame.locator('[data-tab="installed"]').click();
  await card.waitFor({ state: 'visible', timeout: 30000 });
  const document = await vscode.workspace.openTextDocument(target);
  await vscode.window.showTextDocument(document, { preview: true });
  await observe(`${scope}: release bytes, version, checksum and Installed card verified.`, observeMs);
  const uninstall = card.locator('[data-action="uninstallBundle"]');
  if (!await uninstall.first().isVisible()) {
    await card.locator('[data-action="toggleVersionDropdown"]').click();
  }
  await uninstall.first().click();
  await frame.getByText('No installed bundles', { exact: true }).waitFor({ state: 'visible', timeout: 120000 });
  for (const item of entry.files) {
    await assertAbsent(path.resolve(root, item.path));
  }
  assert.deepEqual(await records(recordFile), []);
  assert.deepEqual(await records(otherRecord), []);
  assert.equal(await fs.readFile(unrelated, 'utf8'), 'Unrelated acceptance content.\n');
  await observe(`${scope}: uninstall removed installed files and record, preserving unrelated content.`, observeMs);
  await frame.locator('[data-tab="for-you"]').click();
  await card.locator('[data-action="installBundle"][data-version]').waitFor({ state: 'visible', timeout: 30000 });
}

suite('Latest released Hub end-user acceptance', () => {
  test('imports the versioned Hub, searches its embedded index, and installs and uninstalls real content in both scopes', async () => {
    const live = JSON.parse(process.env.APH_SHARED_INDEX_LIVE);
    const indexFile = process.env.APH_SHARED_INDEX_INDEX_FILE;
    const indexBytes = await fs.readFile(indexFile);
    const isSqlite = indexBytes.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'));
    const descriptor = isSqlite ? live.manifest.searchDb : live.manifest.file;
    assert.ok(descriptor, 'The installed index format must be declared in the manifest');
    assert.equal(sha256(indexBytes), descriptor.sha256);
    let indexedPrimitives;
    if (isSqlite) {
      const index = SqliteSearchIndex.open(indexFile);
      try {
        assert.equal(index.stats().primitives, live.manifest.totals.primitives);
        indexedPrimitives = index.search({ q: '', kinds: ['prompt'], limit: 100 }).hits.map((hit) => hit.primitive);
      } finally {
        index.close();
      }
    } else {
      indexedPrimitives = JSON.parse(indexBytes).primitives;
    }
    const catalog = JSON.parse(await fs.readFile(live.catalogFile, 'utf8'));
    assert.ok(indexedPrimitives.every((primitive) => catalog.bundles.some((bundle) =>
      bundle.sourceId === primitive.bundle.sourceId && bundle.bundleId === primitive.bundle.bundleId
      && bundle.bundleVersion === primitive.bundle.bundleVersion)), 'Index and versioned catalog must agree');
    const candidates = indexedPrimitives.filter((primitive) => primitive.kind === 'prompt'
      && primitive.bundle.provenance?.kind === 'github-release' && primitive.title?.length >= 8);
    let candidate;
    const tried = new Set();
    for (const primitive of candidates) {
      const key = `${primitive.bundle.sourceId}/${primitive.bundle.bundleId}`;
      if (tried.has(key)) {
        continue;
      }
      tried.add(key);
      if (await archiveContent(primitive)) {
        candidate = primitive;
        break;
      }
      if (tried.size >= 10) {
        break;
      }
    }
    assert.ok(candidate, 'Release needs an installable prompt collection without executable hooks/scripts/MCP');
    const extension = vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`);
    assert.ok(extension);
    await extension.activate();
    await observe(`Importing ${live.tag}: ${live.manifest.totals.primitives} primitives from the latest GitHub release.`);
    await importReleasedHub(live);
    await vscode.commands.executeCommand('promptregistry.marketplace.focus');
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${process.env.APH_SHARED_INDEX_CDP_PORT}`);
    try {
      const page = browser.contexts()[0].pages().find((item) => item.url().includes('workbench'));
      assert.ok(page);
      const frame = await marketplaceFrame(page);
      await frame.locator(`.bundle-card[data-bundle-id^=${JSON.stringify(candidate.bundle.bundleId)}]`)
        .first().waitFor({ state: 'visible', timeout: 180000 });
      await observe(`Searching the Marketplace input for "${candidate.title}".`);
      const query = candidate.title.slice(0, 160);
      const result = await search(frame, query, live.manifest.searchProfileId);
      const match = result.releaseVersions.find(([key]) => key.split('\0')[1].startsWith(candidate.bundle.bundleId));
      assert.ok(match, 'The searched collection must expose its indexed release version');
      const [sourceId, bundleId] = match[0].split('\0');
      const card = frame.locator(`.bundle-card[data-bundle-id=${JSON.stringify(bundleId)}]`);
      assert.equal(await card.count(), 1, 'Expected one Marketplace card for the released collection');
      assert.equal(await card.locator('[data-action="installBundle"]').getAttribute('data-source-id'), sourceId);
      const primitive = indexedPrimitives.find((item) =>
        item.bundle.sourceId === candidate.bundle.sourceId && item.bundle.bundleId === candidate.bundle.bundleId
        && item.bundle.bundleVersion === match[1] && item.path === candidate.path);
      assert.ok(primitive, 'Marketplace install version must exist in the published index');
      const expected = await archiveContent(primitive);
      assert.ok(expected, 'Selected release must be a safe file-only installation fixture');
      assert.equal(await card.locator('[data-action="installBundle"]').getAttribute('data-version'), match[1]);
      for (const scope of ['repository', 'user']) {
        await installAndUninstall(page, frame, card, primitive, expected, scope);
      }
      assert.equal(runCli(['index', 'pull', '--from', live.from]).status, 'up-to-date');
      await observe('Refreshing the same release reuses the publication; Marketplace search remains embedded.');
      await search(frame, query, live.manifest.searchProfileId);
      assert.equal(sha256(await fs.readFile(indexFile)), descriptor.sha256, 'Published index bytes must remain unchanged');
      await fs.writeFile(path.join(process.env.APH_SHARED_INDEX_ROOT, 'live-acceptance-result.json'), JSON.stringify({
        release: live.releaseUrl, tag: live.tag, generation: live.manifest.generation,
        indexDigest: live.manifest.indexDigest, query,
        bundleId: primitive.bundle.bundleId, version: primitive.bundle.bundleVersion,
        archiveDigest: primitive.bundle.provenance.archive.sha256, scopes: ['repository', 'user']
      }, null, 2));
    } finally {
      await browser.close();
    }
  });
});
