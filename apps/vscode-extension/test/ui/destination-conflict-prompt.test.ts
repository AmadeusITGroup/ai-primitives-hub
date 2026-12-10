import * as assert from 'node:assert';
import * as path from 'node:path';
import type {
  InstallDestinationConflict,
} from '@ai-primitives-hub/core';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
  chooseDestinationConflicts,
} from '../../src/ui/destination-conflict-prompt';

suite('chooseDestinationConflicts', () => {
  let sandbox: sinon.SinonSandbox;
  const root = path.resolve('/repo');
  const conflicts: InstallDestinationConflict[] = [
    { path: path.join(root, '.github', 'prompts', 'a.prompt.md'), reason: 'owned-by-another-bundle', ownerBundleId: 'team-a' },
    { path: path.join(root, '.github', 'prompts', 'b.prompt.md'), reason: 'unrecorded-file' }
  ];

  setup(() => {
    sandbox = sinon.createSandbox();
  });

  teardown(() => {
    sandbox.restore();
  });

  test('lists each file with why it is in the way', async () => {
    const ask = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);

    await chooseDestinationConflicts('Team B', conflicts, root);

    const detail = (ask.firstCall.args[1] as { detail: string }).detail;
    assert.ok(detail.includes('.github/prompts/a.prompt.md (installed by team-a)'));
    assert.ok(detail.includes('.github/prompts/b.prompt.md (not installed by a bundle)'));
  });

  test('Choose… replaces the picked files and keeps the others', async () => {
    sandbox.stub(vscode.window, 'showWarningMessage').resolves('Choose…' as any);
    sandbox.stub(vscode.window, 'showQuickPick').callsFake((items: any) => Promise.resolve([items[1]]) as any);

    const choice = await chooseDestinationConflicts('Team B', conflicts, root);

    assert.deepStrictEqual(choice, { replace: [conflicts[1]], keep: [conflicts[0]] });
  });

  test('closing the pick list cancels', async () => {
    sandbox.stub(vscode.window, 'showWarningMessage').resolves('Choose…' as any);
    sandbox.stub(vscode.window, 'showQuickPick').resolves(undefined);

    assert.strictEqual(await chooseDestinationConflicts('Team B', conflicts, root), undefined);
  });
});
