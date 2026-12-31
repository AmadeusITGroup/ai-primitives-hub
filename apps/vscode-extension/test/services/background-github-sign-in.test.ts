/**
 * GitHub sign-in during background work
 *
 * The update check syncs every GitHub source, one after another, and the
 * primitive index reads them too, without the user asking for it. These tests
 * run the real RegistryManager and adapters; only VS Code, the `gh` CLI and
 * HTTP are faked.
 */

import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  GhCliTokenProvider,
  NodeProcessRunner,
} from '@ai-primitives-hub/infra';
import nock from 'nock';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
  VsCodeSessionTokenProvider,
} from '../../src/adapters/vscode-session-token-provider';
import {
  UpdateChecker,
} from '../../src/services/update-checker';
import type {
  RegistrySource,
} from '../../src/types/registry';
import {
  initializeGitHubSignInPreference,
} from '../../src/utils/github-sign-in-preference';
import {
  createMemoryMemento,
} from '../helpers/github-sign-in-test-helpers';
import {
  setupUserRecordManager,
  UserRecordManager,
} from '../helpers/install-record-test-helpers';

const SOURCE_COUNT = 12;

suite('GitHub sign-in during background work', () => {
  let sandbox: sinon.SinonSandbox;
  let tempDir: string;
  let getSessionStub: sinon.SinonStub;
  let ghTokenStub: sinon.SinonStub;
  let records: UserRecordManager;
  let checker: UpdateChecker;
  let globalState: vscode.Memento;
  let authorizationHeaders: (string | undefined)[];

  /**
   * Answer the sign-in notification, or leave it open when no choice is given.
   * @param choice
   */
  const signInOffer = (choice?: string): sinon.SinonStub =>
    (vscode.window.showInformationMessage as unknown as sinon.SinonStub).withArgs(sinon.match('not signed in to GitHub')).resolves(choice);
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const dialogs = (): number => getSessionStub.getCalls().filter((call) => !call.args[2]?.silent).length;

  setup(async () => {
    sandbox = sinon.createSandbox();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-checker-'));
    VsCodeSessionTokenProvider.clearCache();
    // The shared mock sets promptregistry.githubToken; without it the sign-in chain is reached.
    sandbox.stub(vscode.workspace, 'getConfiguration').returns({ get: (_key: string, fallback?: unknown) => fallback } as any);
    // Signed out, and every sign-in dialog is cancelled.
    getSessionStub = sandbox.stub(vscode.authentication, 'getSession').callsFake((async (_id: string, _scopes: string[], options: vscode.AuthenticationGetSessionOptions) => {
      if (options.silent) {
        return undefined;
      }
      throw new Error('User did not consent to login.');
    }) as any);
    ghTokenStub = sandbox.stub(GhCliTokenProvider.prototype, 'getToken').resolves(undefined);
    authorizationHeaders = [];
    nock.cleanAll();
    nock('https://api.github.com').persist().get(/^\/repos\/owner\/repo-\d+\/releases/).reply(function () {
      const header = this.req.headers.authorization as string | string[] | undefined;
      authorizationHeaders.push(Array.isArray(header) ? header[0] : header);
      return [200, []];
    });
    nock('https://api.github.com').persist().get(/.*/).reply(404);

    const source = (index: number): RegistrySource => ({
      id: `source-${index}`, name: `Source ${index}`, type: 'github', url: `https://github.com/owner/repo-${index}`, enabled: true, priority: index
    });
    records = await setupUserRecordManager(sandbox, { tempRoot: tempDir, env: {}, source: source(0) });
    for (let index = 1; index < SOURCE_COUNT; index++) {
      await records.storage.addSource(source(index));
    }
    globalState = createMemoryMemento();
    initializeGitHubSignInPreference(globalState);
    checker = new UpdateChecker(records.manager, records.storage, createMemoryMemento());
  });

  teardown(() => {
    VsCodeSessionTokenProvider.clearCache();
    initializeGitHubSignInPreference(undefined);
    nock.cleanAll();
    records.dispose();
  });

  test('opens no sign-in dialog while it syncs many sources without a session', async () => {
    await checker.checkForUpdates(true);

    assert.strictEqual(authorizationHeaders.length, SOURCE_COUNT, 'every source is still synced');
    assert.ok(authorizationHeaders.every((header) => header === undefined));
    assert.strictEqual(dialogs(), 0);
  });

  test('syncs with the gh CLI token, and no dialog, when only gh is signed in', async () => {
    ghTokenStub.resolves('gho_from_gh');

    await checker.checkForUpdates(true);

    assert.strictEqual(authorizationHeaders.length, SOURCE_COUNT);
    assert.ok(authorizationHeaders.every((header) => header?.endsWith('gho_from_gh')));
    assert.strictEqual(dialogs(), 0);
  });

  test('offers sign-in once for all sources, and does not wait for the answer', async () => {
    const offer = signInOffer();
    offer.returns(new Promise(() => {}));

    await checker.checkForUpdates(true);
    await checker.checkForUpdates(true);

    assert.strictEqual(authorizationHeaders.length, SOURCE_COUNT * 2);
    assert.strictEqual(offer.callCount, 1);
    assert.deepStrictEqual(offer.firstCall.args.slice(1), ['Sign in', 'Not now']);
  });

  test('opens no sign-in dialog while it resolves and reads the sources for the primitive index', async () => {
    await records.manager.getPrimitiveIndexKey('ternlight-dual-v1');
    const provider = await records.manager.createPrimitiveBundleProvider();
    // Reading the list requests every source.
    const bundles: unknown[] = [];
    for await (const bundle of provider.listBundles()) {
      bundles.push(bundle);
    }

    assert.ok(getSessionStub.callCount >= SOURCE_COUNT, 'the sign-in chain is reached for every source');
    assert.strictEqual(dialogs(), 0);
  });

  test('still opens the dialog, once, for a source the user is adding', async () => {
    initializeGitHubSignInPreference(globalState);
    signInOffer('Not now');
    await checker.checkForUpdates(true);
    await settle();

    await records.manager.validateSource({
      id: 'new', name: 'New', type: 'github', url: 'https://github.com/owner/repo-99', enabled: true, priority: 0
    });

    assert.strictEqual(dialogs(), 1);
  });

  test('a manual sync after signing in reloads an APM source that failed without credentials', async () => {
    sandbox.stub(NodeProcessRunner.prototype, 'exec').resolves({ stdout: '1.0.0', stderr: '' });
    nock.cleanAll();
    nock('https://api.github.com').persist().get('/repos/owner/private-apm/git/trees/main?recursive=1').reply(function () {
      return this.req.headers.authorization ? [200, { tree: [{ path: 'apm.yml', type: 'blob' }] }] : [404];
    });
    nock('https://raw.githubusercontent.com').persist().get('/owner/private-apm/main/apm.yml').reply(200, 'name: private-package\nversion: 1.0.0\n');
    await records.storage.addSource({ id: 'apm', name: 'APM', type: 'apm', url: 'https://github.com/owner/private-apm', enabled: true, priority: 0 });
    const syncManually = async (): Promise<number> => {
      records.manager.clearAdapterCache('apm');
      await records.manager.syncSource('apm');
      return (await records.storage.getCachedSourceBundles('apm')).length;
    };
    assert.strictEqual(await syncManually(), 0);

    ghTokenStub.resolves('gho_signed_in');

    assert.strictEqual(await syncManually(), 1);
  });

  test('does not offer sign-in when gh is signed in', async () => {
    ghTokenStub.resolves('gho_from_gh');
    const offer = signInOffer();

    await checker.checkForUpdates(true);

    assert.strictEqual(offer.callCount, 0);
  });

  /**
   * Answer the offer, then run the check again in a window that starts with the same `globalState`.
   * @param choice - The button pressed, or undefined when the notification is closed.
   * @returns How often the reloaded window offered sign-in.
   */
  const offersAfterReload = async (choice: string | undefined): Promise<number> => {
    const offer = signInOffer(choice);
    await checker.checkForUpdates(true);
    await settle();
    assert.strictEqual(offer.callCount, 1);
    const dialogsBefore = dialogs();
    offer.resetHistory();

    initializeGitHubSignInPreference(globalState);
    await checker.checkForUpdates(true);

    assert.strictEqual(dialogs(), dialogsBefore, 'the reloaded window opens no dialog');
    return offer.callCount;
  };

  test('after "Not now", a reloaded window does not ask again', async () => {
    assert.strictEqual(await offersAfterReload('Not now'), 0);
    assert.strictEqual(dialogs(), 0);
  });

  test('after "Sign in" and cancelling the dialog, a reloaded window does not ask again', async () => {
    assert.strictEqual(await offersAfterReload('Sign in'), 0);
    assert.strictEqual(dialogs(), 1);
  });

  test('after closing the notification, a reloaded window may ask once more', async () => {
    assert.strictEqual(await offersAfterReload(undefined), 1);
    assert.strictEqual(dialogs(), 0);
  });
});
