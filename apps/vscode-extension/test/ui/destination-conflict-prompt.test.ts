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
    assert.ok(detail.includes('Replace them with the bundle\'s version, or keep them as they are.'));
  });

  test('speaks of one file as one file', async () => {
    const ask = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);

    await chooseDestinationConflicts('Team B', [conflicts[1]], root);

    assert.ok(String(ask.firstCall.args[0]).startsWith('A file that "Team B" installs is already in place.'));
    assert.ok((ask.firstCall.args[1] as { detail: string }).detail.includes('Replace it with the bundle\'s version, or keep it as it is.'));
  });

  test('Choose… replaces the picked files and keeps the others', async () => {
    sandbox.stub(vscode.window, 'showWarningMessage').resolves('Choose…' as any);
    const pick = sandbox.stub(vscode.window, 'showQuickPick').callsFake((items: any) => Promise.resolve([items[1]]) as any);

    const choice = await chooseDestinationConflicts('Team B', conflicts, root);

    assert.deepStrictEqual(choice, { replace: [conflicts[1]], keep: [conflicts[0]] });
    assert.strictEqual((pick.firstCall.args[1] as vscode.QuickPickOptions).ignoreFocusOut, true, 'switching away does not cancel');
  });

  test('Merge… keeps every file and asks to open each next to the bundle\'s version (#761)', async () => {
    const ask = sandbox.stub(vscode.window, 'showWarningMessage').resolves('Merge…' as any);

    const choice = await chooseDestinationConflicts('Team B', conflicts, root);

    assert.deepStrictEqual(choice, { replace: [], keep: [...conflicts], merge: [...conflicts] });
    assert.deepStrictEqual(ask.firstCall.args.slice(2), ['Replace All', 'Keep Existing', 'Merge…', 'Choose…']);
    assert.ok((ask.firstCall.args[1] as { detail: string }).detail.includes('Merge keeps yours and opens it next to the bundle\'s version'));
  });

  test('closing the pick list cancels', async () => {
    sandbox.stub(vscode.window, 'showWarningMessage').resolves('Choose…' as any);
    sandbox.stub(vscode.window, 'showQuickPick').resolves(undefined);

    assert.strictEqual(await chooseDestinationConflicts('Team B', conflicts, root), undefined);
  });
});
