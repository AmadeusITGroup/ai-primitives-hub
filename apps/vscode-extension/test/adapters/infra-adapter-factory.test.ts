/**
 * InfraAdapterFactory Tests
 */

import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  GhCliTokenProvider,
  XdgAppStorage,
} from '@ai-primitives-hub/infra';
import nock from 'nock';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
  createRegistryAdapter,
  SourceVaultCredentialProvider,
} from '../../src/adapters/infra-adapter-factory';
import {
  SourceTokenVault,
} from '../../src/services/source-token-vault';
import {
  RegistrySource,
} from '../../src/types/registry';

function makeSource(overrides: Partial<RegistrySource> = {}): RegistrySource {
  return {
    id: 'test-source',
    name: 'Test Source',
    type: 'local',
    url: '/registry',
    enabled: true,
    priority: 0,
    ...overrides
  };
}

suite('createRegistryAdapter', () => {
  let sandbox: sinon.SinonSandbox;
  let getSessionStub: sinon.SinonStub;

  setup(() => {
    sandbox = sinon.createSandbox();
    getSessionStub = sandbox.stub(vscode.authentication, 'getSession').resolves(undefined);
    // The next provider in the chain; the real one starts `gh auth token`.
    sandbox.stub(GhCliTokenProvider.prototype, 'getToken').resolves(undefined);
    // Every GitHub-hosted adapter's first call goes through the token-provider
    // chain (reaching VS Code's auth session) before any HTTP request - but
    // still intercept the network so a real request is never attempted
    // regardless of the response the adapter under test happens to need.
    nock('https://api.github.com').persist().get(/.*/).reply(404);
    nock('https://raw.githubusercontent.com').persist().get(/.*/).reply(404);
  });

  teardown(() => {
    sandbox.restore();
    nock.cleanAll();
  });

  const cases: [RegistrySource['type'], string][] = [
    ['local', '/registry'],
    ['local-apm', '/registry'],
    ['local-awesome-copilot', '/registry'],
    ['local-skills', '/registry'],
    ['github', 'https://github.com/owner/repo'],
    ['skills', 'https://github.com/owner/repo'],
    ['awesome-copilot', 'https://github.com/owner/repo'],
    ['apm', 'https://github.com/owner/repo'],
    ['artifactory', 'https://artifactory.example/repository/']
  ];

  for (const [type, url] of cases) {
    test(`builds a ${type} adapter with the matching .type`, () => {
      const adapter = createRegistryAdapter(makeSource({ type, url }));
      assert.strictEqual(adapter.type, type);
    });
  }

  test('uses source-scoped Bearer credentials for Artifactory only within the source root', async () => {
    const secrets = new Map<string, string>([[SourceTokenVault.key('test-source'), 'artifactory-secret']]);
    const vault = new SourceTokenVault({
      get: async (key: string) => secrets.get(key),
      store: async (key: string, value: string) => {
        secrets.set(key, value);
      },
      delete: async (key: string) => {
        secrets.delete(key);
      }
    } as any);
    const source = makeSource({ type: 'artifactory', url: 'https://artifactory.example/repository' });
    const provider = new SourceVaultCredentialProvider(vault, source);
    const context = { sourceId: 'https://artifactory.example/repository/', trustedOrigin: 'https://artifactory.example', trustedPathPrefix: '/repository/' };

    assert.deepStrictEqual(await provider.headersFor(`${source.url}/index.json`, context), { Authorization: 'Bearer artifactory-secret' });
    await assert.rejects(provider.headersFor('https://artifactory.example/other/index.json', context));
  });

  test('throws a descriptive error for an unknown source type', () => {
    assert.throws(
      () => createRegistryAdapter(makeSource({ type: 'nonexistent' as never })),
      /No adapter for source type: nonexistent/
    );
  });

  const ghToken = (): sinon.SinonStub => (GhCliTokenProvider.prototype as unknown as { getToken: sinon.SinonStub }).getToken;
  const signInOptions = (): unknown[] => getSessionStub.getCalls().map((call) => call.args[2]);

  const assertSilentLookup = async (type: RegistrySource['type']): Promise<void> => {
    await createRegistryAdapter(makeSource({ type, url: 'https://github.com/owner/repo' })).validate();

    assert.ok(getSessionStub.called);
    assert.ok(signInOptions().every((options) => (options as { silent?: boolean }).silent === true));
  };

  for (const type of ['github', 'awesome-copilot'] as const) {
    test(`only looks a session up silently for a ${type} source`, () => assertSilentLookup(type));
  }

  test('an interactive adapter asks once after every other credential, however many requests it makes', async () => {
    getSessionStub.withArgs('github', ['repo'], { createIfNone: true }).rejects(new Error('User did not consent to login.'));
    const adapter = createRegistryAdapter(makeSource({ type: 'github', url: 'https://github.com/owner/repo' }), undefined, { interactive: true });

    await adapter.validate();
    await adapter.validate();

    assert.strictEqual(signInOptions().filter((options) => (options as { createIfNone?: boolean }).createIfNone).length, 1);
    assert.ok(ghToken().firstCall.calledBefore(getSessionStub.getCalls().find((call) => call.args[2].createIfNone)!));
  });

  test('an interactive adapter does not ask when gh is signed in', async () => {
    ghToken().resolves('gho_from_gh');
    const adapter = createRegistryAdapter(makeSource({ type: 'github', url: 'https://github.com/owner/repo' }), undefined, { interactive: true });

    await adapter.validate();

    assert.ok(signInOptions().every((options) => (options as { silent?: boolean }).silent === true));
  });

  // test/unit.setup.js points the cache folder at a run-wide temp folder and
  // empties it before each test, so the release-asset cache starts empty and
  // never touches the real ~/.cache.
  test('a GitHub adapter built later reads a manifest kept on disk instead of requesting it again', async () => {
    const manifestPath = '/repos/cache-owner/cache-repo/releases/assets/101';
    const manifestText = 'id: demo\nname: Name from manifest\nversion: 1.0.0';
    const release = {
      tag_name: 'demo-v1.0.0', name: 'Release name', body: '', published_at: '2024-01-01T00:00:00Z',
      assets: [
        { name: 'deployment-manifest.yml', browser_download_url: '', url: `https://api.github.com${manifestPath}`, size: Buffer.byteLength(manifestText) },
        { name: 'bundle.zip', browser_download_url: '', url: 'https://api.github.com/repos/cache-owner/cache-repo/releases/assets/102', size: 1 }
      ]
    };
    nock.cleanAll();
    nock('https://api.github.com').persist().get('/repos/cache-owner/cache-repo/releases').reply(200, [release]);
    const manifest = nock('https://api.github.com').get(manifestPath).once().reply(200, manifestText);
    nock('https://api.github.com').persist().get(manifestPath).reply(500);
    const source = makeSource({ type: 'github', url: 'https://github.com/cache-owner/cache-repo' });

    await createRegistryAdapter(source).fetchBundles();
    const bundles = await createRegistryAdapter(source).fetchBundles();

    assert.ok(manifest.isDone());
    assert.strictEqual(bundles[0].name, 'Name from manifest');
    assert.strictEqual(fs.readdirSync(path.join(new XdgAppStorage().getPaths().cache, 'github-release-assets')).length, 1);
  });

  test('uses a silent GitHub session lookup for a skills source', async () => {
    const adapter = createRegistryAdapter(makeSource({ type: 'skills', url: 'https://github.com/owner/repo' }));

    await adapter.fetchBundles().catch(() => undefined);

    assert.ok(getSessionStub.calledWith('github', ['repo'], { silent: true }));
  });

  test('does not request GitHub authentication for an Artifactory source', async () => {
    const source = makeSource({ type: 'artifactory', url: 'https://artifactory.example/repository' });
    const scope = nock('https://artifactory.example').get('/repository/index-v1.json').reply(401);

    const validation = await createRegistryAdapter(source).validate();

    assert.strictEqual(validation.valid, false);
    assert.strictEqual(getSessionStub.called, false);
    assert.ok(scope.isDone());
  });
});
