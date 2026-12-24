/**
 * `status` and `doctor` report installed files that are missing or edited
 * since the install, compared with the checksums in the install record
 * (#769).
 */
import {
  realpathSync,
} from 'node:fs';
import {
  mkdtemp,
  rm,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import {
  DoctorCommand,
} from '../../src/commands/doctor';
import {
  InstallCommand,
} from '../../src/commands/install';
import {
  StatusCommand,
} from '../../src/commands/status';
import {
  TargetAddCommand,
} from '../../src/commands/target-add';
import {
  addRepositoryTargets,
  initGitRoot,
  makeRun,
  writeLocalFooBundle,
  writeOldLockfile,
} from '../helpers/install-record-fixtures';

const PROMPT = '.github/prompts/hello.prompt.md';

interface StatusEnvelope {
  status: string;
  data: { entries: { bundleId: string; changedFiles?: { path: string; state: string }[] }[] };
  warnings: string[];
}
interface DoctorEnvelope {
  data: { checks: { name: string; status: string; detail: string }[] };
}

describe('installed files in status and doctor', () => {
  let workspace = '';
  // The token keeps doctor from starting `gh auth token`; the other variable skips its `gh` and GitHub API checks.
  const run = makeRun(() => workspace, [DoctorCommand, InstallCommand, StatusCommand, TargetAddCommand], {
    AI_PRIMITIVES_HUB_SKIP_NETWORK: '1',
    GITHUB_TOKEN: 'test-token'
  });
  const installedFilesCheck = async (): Promise<{ status: string; detail: string } | undefined> =>
    (JSON.parse((await run(['doctor', '-o', 'json'])).stdout) as DoctorEnvelope).data.checks.find((check) => check.name === 'installed-files');

  beforeEach(async () => {
    workspace = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'cli-installed-files-')));
    await initGitRoot(workspace);
    const bundleDir = path.join(workspace, 'bundle');
    await writeLocalFooBundle(bundleDir);
    await addRepositoryTargets(run, workspace, [['repo-vscode', 'vscode']], { bundleDir });
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('reports nothing while every installed file is as installed', async () => {
    const status = JSON.parse((await run(['status', '-o', 'json'])).stdout) as StatusEnvelope;

    expect(status.status).toBe('ok');
    expect(status.data.entries[0]).not.toHaveProperty('changedFiles');
    expect(await installedFilesCheck()).toMatchObject({ status: 'ok' });
  });

  it('says in doctor that a bundle listed only in the old lockfile was not checked', async () => {
    await writeOldLockfile(path.join(workspace, 'prompt-registry.lock.json'), { 'old-only': { version: '0.1.0', sourceId: 's' } });

    expect(await installedFilesCheck()).toEqual(expect.objectContaining({
      status: 'ok',
      detail: 'Every file of 1 record entry is as installed. 1 bundle listed only in prompt-registry.lock.json was not checked: old-only.'
    }));
  });

  it.each([
    { state: 'missing', change: (file: string): Promise<void> => rm(file), label: 'missing' },
    { state: 'modified', change: (file: string): Promise<void> => writeFile(file, '# Edited\n'), label: 'edited' }
  ])('lists a $label file in status and warns in doctor', async ({ state, change, label }) => {
    await change(path.join(workspace, PROMPT));

    const json = await run(['status', '-o', 'json']);
    const text = await run(['status']);
    const check = await installedFilesCheck();

    const status = JSON.parse(json.stdout) as StatusEnvelope;
    expect(json.exitCode).toBe(0);
    expect(status.status).toBe('warning');
    expect(status.data.entries[0].changedFiles).toEqual([{ path: PROMPT, state }]);
    expect(status.warnings).toEqual([`local-foo (vscode): 1 installed file is missing or edited`]);
    expect(text.stdout).toContain(`              local-foo@1.0.0 (vscode)\n                ${label}: ${PROMPT}\n`);
    expect(check).toMatchObject({ status: 'warn' });
    expect(check?.detail).toContain(`local-foo (vscode): ${PROMPT} (${label})`);
    expect(check?.detail).toContain('--force');
  });
});
