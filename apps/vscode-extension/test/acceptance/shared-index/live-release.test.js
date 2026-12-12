/* global require, suite, test, Response -- isolated live-release boundary tests */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { prepareLiveRelease, hubRepository, sha256 } = require('./live-release');

function fixtures() {
  const config = Buffer.from(JSON.stringify({ metadata: { name: 'Test' }, sources: [], profiles: [] }));
  const catalog = Buffer.from(JSON.stringify({
    hubId: 'test-hub', sourceRevision: 'revision', bundles: [{ bundleId: 'one', bundleVersion: '1.0.0' }]
  }));
  const descriptor = (name, bytes) => ({ name, size: bytes.length, sha256: sha256(bytes) });
  const manifest = {
    kind: 'ai-primitives-hub/hub-index', schemaVersion: 1, hubId: 'test-hub',
    generation: '2026-12-12T00:00:00Z', indexDigest: `sha256:${'1'.repeat(64)}`,
    sourceRevision: 'revision', searchProfileId: 'bm25-v1', totals: { primitives: 1, bundles: 1 },
    file: { name: 'primitive-index.v2.json', size: 1, sha256: '1'.repeat(64) },
    hubConfig: descriptor('hub-config.yml', config), catalog: descriptor('catalog.json', catalog)
  };
  const release = {
    tag_name: 'hub-index-fixture', draft: false, prerelease: false,
    assets: ['manifest.json', 'hub-config.yml', 'catalog.json', 'primitive-index.v2.json']
      .map((name, i) => ({ id: i + 1, name }))
  };
  const responses = new Map([
    ['/repos/example/hub/releases/latest', JSON.stringify(release)],
    ['/repos/example/hub/releases/assets/1', JSON.stringify(manifest)],
    ['/repos/example/hub/releases/assets/2', config],
    ['/repos/example/hub/releases/assets/3', catalog]
  ]);
  const fetchImpl = async (url) => {
    const response = responses.get(new URL(url).pathname);
    assert.notEqual(response, undefined, `Unexpected GitHub request: ${url}`);
    return new Response(response);
  };
  return { responses, fetchImpl };
}

suite('Live acceptance release discovery', () => {
  test('downloads the latest stable release and verifies its bound configuration and catalog', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aph-release-test-'));
    try {
      const fixture = fixtures();
      const live = await prepareLiveRelease('https://github.com/example/hub', undefined, root, fixture.fetchImpl);
      assert.equal(live.from, 'github:example/hub@hub-index-fixture');
      assert.equal(live.hubId, 'test-hub');
      assert.equal(JSON.parse(await fs.readFile(live.catalogFile, 'utf8')).bundles[0].bundleVersion, '1.0.0');
      assert.equal(JSON.parse(await fs.readFile(live.configFile, 'utf8')).telemetry, undefined);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('rejects a changed catalog without saving a usable release', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aph-release-test-'));
    try {
      const fixture = fixtures();
      fixture.responses.set('/repos/example/hub/releases/assets/3', Buffer.from('{}'));
      await assert.rejects(prepareLiveRelease('https://github.com/example/hub', undefined, root, fixture.fetchImpl),
        /integrity verification/);
      await assert.rejects(fs.access(path.join(root, 'live-release', 'hub-config.yml')), { code: 'ENOENT' });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('rejects credential-bearing or non-repository Hub URLs before fetching', () => {
    for (const url of ['https://secret@github.com/example/hub', 'https://github.com/example/hub/tree/main',
      'https://example.com/example/hub', 'https://github.com/example/hub?token=secret']) {
      assert.throws(() => hubRepository(url), /credential-free/);
    }
  });
});
