/**
 * A file the user chose to keep in place is listed in the bundle's record
 * entry as `declined`. Install and record replay leave it alone; `--force`
 * replaces it and clears the choice (#765).
 */
import {
  realpathSync,
} from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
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
  HubAddCommand,
} from '../../src/commands/hub';
import {
  InstallCommand,
} from '../../src/commands/install';
import {
  ProfileActivateCommand,
  ProfileInstallCommand,
} from '../../src/commands/profile';
import {
  TargetAddCommand,
} from '../../src/commands/target-add';
import {
  UninstallCommand,
} from '../../src/commands/uninstall';
import {
  addRepositoryTargets,
  initGitRoot,
  makeRun,
  readRecord,
  recordPathIn,
  writeLocalFooBundle,
} from '../helpers/install-record-fixtures';

const PROMPT = '.github/prompts/hello.prompt.md';

interface Envelope {
  status: string;
  data: { declined?: string[] } | null;
  warnings: string[];
}
type Entry = { files: { path: string }[]; declined?: { path: string; heldBy?: string }[] };

describe('declined files', () => {
  let workspace = '';
  let bundleDir = '';
  const run = makeRun(() => workspace, [InstallCommand, TargetAddCommand]);
  const prompt = (): string => path.join(workspace, PROMPT);
  const entry = async (): Promise<Entry> =>
    (await readRecord<{ bundles: Record<string, { tools: Record<string, Entry> }> }>(workspace)).bundles['local-foo'].tools.vscode;

  beforeEach(async () => {
    workspace = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'cli-declined-')));
    await initGitRoot(workspace);
    bundleDir = path.join(workspace, 'bundle');
    await writeLocalFooBundle(bundleDir);
    await addRepositoryTargets(run, workspace, [['repo-vscode', 'vscode']], { bundleDir });
    // The user kept their own version of the prompt: the entry declines it.
    const file = recordPathIn(workspace);
    const record = JSON.parse(await readFile(file, 'utf8')) as { bundles: Record<string, { tools: { vscode: Entry } }> };
    const key = Object.keys(record.bundles)[0];
    record.bundles[key].tools.vscode.files = [];
    record.bundles[key].tools.vscode.declined = [{ path: PROMPT }];
    await writeFile(file, JSON.stringify(record, null, 2));
    await writeFile(prompt(), '# Mine\n');
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('install leaves a declined file in place and keeps the choice', async () => {
    const result = await run(['install', 'local-foo', '--from', bundleDir, '--target', 'repo-vscode', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    const envelope = JSON.parse(result.stdout) as Envelope;
    expect(envelope.data?.declined).toEqual([prompt()]);
    expect(envelope.warnings).toContain(`kept ${prompt()} in place, as chosen earlier; --force replaces it`);
    expect(await readFile(prompt(), 'utf8')).toBe('# Mine\n');
    expect(await entry()).toMatchObject({ files: [], declined: [{ path: PROMPT }] });
  });

  it('install writes the other files of the bundle when one is declined', async () => {
    await writeFile(path.join(bundleDir, 'deployment-manifest.yml'),
      'id: local-foo\nversion: 1.0.0\nname: Local Foo\nitems:\n  - path: prompts/hello.prompt.md\n    kind: prompt\n  - path: prompts/other.prompt.md\n    kind: prompt\n');
    await writeFile(path.join(bundleDir, 'prompts', 'other.prompt.md'), '# Other Prompt\n');

    const result = await run(['install', 'local-foo', '--from', bundleDir, '--target', 'repo-vscode', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(await readFile(prompt(), 'utf8')).toBe('# Mine\n');
    expect(await readFile(path.join(workspace, '.github', 'prompts', 'other.prompt.md'), 'utf8')).toBe('# Other Prompt\n');
    expect(await entry()).toMatchObject({ files: [{ path: '.github/prompts/other.prompt.md' }], declined: [{ path: PROMPT }] });
  });

  it('record replay leaves a declined file in place', async () => {
    const result = await run(['install', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect((JSON.parse(result.stdout) as Envelope).warnings).toContain(`kept ${prompt()} in place, as chosen earlier; --force replaces it`);
    expect(await readFile(prompt(), 'utf8')).toBe('# Mine\n');
    expect((await entry()).declined).toEqual([{ path: PROMPT }]);
  });

  it('install --dry-run leaves a declined file out, as the install does', async () => {
    const result = await run(['install', 'local-foo', '--from', bundleDir, '--target', 'repo-vscode', '--dry-run', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect((JSON.parse(result.stdout) as { data: { files: string[] } }).data.files).not.toContain(prompt());
    expect(await readFile(prompt(), 'utf8')).toBe('# Mine\n');
  });

  it('--force replaces a declined file and clears the choice', async () => {
    const result = await run(['install', 'local-foo', '--from', bundleDir, '--target', 'repo-vscode', '--force', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(await readFile(prompt(), 'utf8')).toBe('# Hello Prompt\n');
    const recorded = await entry();
    expect(recorded.files.map((file) => file.path)).toEqual([PROMPT]);
    expect(recorded.declined).toBeUndefined();
  });
});

describe('declined files in profile install', () => {
  let workspace = '';
  let bundleDir = '';
  const run = makeRun(() => workspace, [HubAddCommand, InstallCommand, ProfileActivateCommand, ProfileInstallCommand, TargetAddCommand]);
  const prompt = (): string => path.join(workspace, PROMPT);

  beforeEach(async () => {
    workspace = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'cli-declined-profile-')));
    await initGitRoot(workspace);
    bundleDir = path.join(workspace, 'bundle');
    await writeLocalFooBundle(bundleDir);
    const hubConfig = path.join(workspace, 'hub-config.yml');
    await writeFile(hubConfig, `version: 1.0.0
metadata:
  name: Local Hub
  description: Hub with a local bundle
  maintainer: test
  updatedAt: '2026-01-01T00:00:00Z'
sources:
  - id: local-src
    name: Local Source
    type: local
    url: ${bundleDir}
    enabled: true
    priority: 0
profiles:
  - id: foo-profile
    name: Foo
    description: Foo
    bundles:
      - id: local-foo
        version: latest
        source: local-src
        required: true
`);
    expect((await run(['hub', 'add', '--type', 'local', '--location', hubConfig, '--id', 'local-hub', '-o', 'json'])).exitCode).toBe(0);
    await addRepositoryTargets(run, workspace, [['repo-vscode', 'vscode']]);
    expect((await run(['profile', 'install', 'foo-profile', '--target', 'repo-vscode', '-o', 'json'])).exitCode).toBe(0);
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('leaves a declined file in place', async () => {
    const file = recordPathIn(workspace);
    const record = JSON.parse(await readFile(file, 'utf8')) as { bundles: Record<string, { tools: { vscode: Entry } }> };
    for (const bundle of Object.values(record.bundles)) {
      bundle.tools.vscode.files = [];
      bundle.tools.vscode.declined = [{ path: PROMPT }];
    }
    await writeFile(file, JSON.stringify(record, null, 2));
    await writeFile(prompt(), '# Mine\n');

    const result = await run(['profile', 'install', 'foo-profile', '--target', 'repo-vscode', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect((JSON.parse(result.stdout) as Envelope).warnings).toContain(`kept ${prompt()} in place, as chosen earlier; --force replaces it`);
    expect(await readFile(prompt(), 'utf8')).toBe('# Mine\n');
  });

  it('profile install --force writes and records a declined file that is missing, at the same version', async () => {
    const file = recordPathIn(workspace);
    const record = JSON.parse(await readFile(file, 'utf8')) as { bundles: Record<string, { tools: { vscode: Entry } }> };
    for (const bundle of Object.values(record.bundles)) {
      bundle.tools.vscode.files = bundle.tools.vscode.files.filter((recorded) => recorded.path !== PROMPT);
      bundle.tools.vscode.declined = [{ path: PROMPT }];
    }
    await writeFile(file, JSON.stringify(record, null, 2));
    await rm(prompt());

    const result = await run(['profile', 'install', 'foo-profile', '--target', 'repo-vscode', '--force', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    const after = JSON.parse(await readFile(file, 'utf8')) as { bundles: Record<string, { tools: { vscode: Entry } }> };
    const [entry] = Object.values(after.bundles).map((bundle) => bundle.tools.vscode);
    expect(entry.files.map((recorded) => recorded.path)).toContain(PROMPT);
    expect(entry.declined).toBeUndefined();
  });

  it('writes a file declined in favour of another bundle when that file is gone at the next activation', async () => {
    expect((await run(['profile', 'activate', 'foo-profile', '--target', 'repo-vscode', '-o', 'json'])).exitCode).toBe(0);
    const file = recordPathIn(workspace);
    const record = JSON.parse(await readFile(file, 'utf8')) as { bundles: Record<string, { tools: { vscode: Entry } }> };
    for (const bundle of Object.values(record.bundles)) {
      bundle.tools.vscode.files = bundle.tools.vscode.files.filter((recorded) => recorded.path !== PROMPT);
      bundle.tools.vscode.declined = [{ path: PROMPT, heldBy: 'other-bundle' }];
    }
    await writeFile(file, JSON.stringify(record, null, 2));
    await rm(prompt());

    const result = await run(['profile', 'activate', 'foo-profile', '--target', 'repo-vscode', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    const after = JSON.parse(await readFile(file, 'utf8')) as { bundles: Record<string, { tools: { vscode: Entry } }> };
    const [entry] = Object.values(after.bundles).map((bundle) => bundle.tools.vscode);
    expect(entry.files.map((recorded) => recorded.path)).toContain(PROMPT);
    expect(entry.declined).toBeUndefined();
  });

  it('leaves a declined file in place when the profile is activated again, and keeps the choice', async () => {
    expect((await run(['profile', 'activate', 'foo-profile', '--target', 'repo-vscode', '-o', 'json'])).exitCode).toBe(0);
    const file = recordPathIn(workspace);
    const record = JSON.parse(await readFile(file, 'utf8')) as { bundles: Record<string, { tools: { vscode: Entry } }> };
    for (const bundle of Object.values(record.bundles)) {
      bundle.tools.vscode.files = bundle.tools.vscode.files.filter((recorded) => recorded.path !== PROMPT);
      bundle.tools.vscode.declined = [{ path: PROMPT }];
    }
    await writeFile(file, JSON.stringify(record, null, 2));
    await writeFile(prompt(), '# Mine\n');

    const result = await run(['profile', 'activate', 'foo-profile', '--target', 'repo-vscode', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(await readFile(prompt(), 'utf8')).toBe('# Mine\n');
    const after = JSON.parse(await readFile(file, 'utf8')) as { bundles: Record<string, { tools: { vscode: Entry } }> };
    expect(Object.values(after.bundles).map((bundle) => bundle.tools.vscode.declined)).toEqual([[{ path: PROMPT }]]);
  });
});

describe('uninstalling a bundle that took a file with --force (#767)', () => {
  let workspace = '';
  let fooDir = '';
  let otherDir = '';
  const run = makeRun(() => workspace, [InstallCommand, TargetAddCommand, UninstallCommand]);
  const prompt = (): string => path.join(workspace, PROMPT);

  beforeEach(async () => {
    workspace = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'cli-declined-uninstall-')));
    await initGitRoot(workspace);
    fooDir = path.join(workspace, 'foo');
    otherDir = path.join(workspace, 'other');
    await writeLocalFooBundle(fooDir);
    await mkdir(path.join(otherDir, 'prompts'), { recursive: true });
    await writeFile(path.join(otherDir, 'deployment-manifest.yml'),
      'id: other\nversion: 1.0.0\nname: Other\nitems:\n  - path: prompts/hello.prompt.md\n    kind: prompt\n');
    await writeFile(path.join(otherDir, 'prompts', 'hello.prompt.md'), '# Other\n');
    await addRepositoryTargets(run, workspace, [['repo-vscode', 'vscode']], { bundleDir: fooDir });
    expect((await run(['install', 'other', '--from', otherDir, '--target', 'repo-vscode', '--force', '-o', 'json'])).exitCode).toBe(0);
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('says the earlier owner ships the removed file, and installing it again restores the file without --force', async () => {
    const uninstall = await run(['uninstall', '--bundle', 'other', '-o', 'json']);

    expect(uninstall.exitCode, uninstall.stdout).toBe(0);
    expect((JSON.parse(uninstall.stdout) as Envelope).warnings)
      .toContain(`Removed ${PROMPT}, which local-foo (vscode) also ships: install local-foo again to restore it.`);
    await expect(readFile(prompt(), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    const reinstall = await run(['install', 'local-foo', '--from', fooDir, '--target', 'repo-vscode', '-o', 'json']);

    expect(reinstall.exitCode, reinstall.stdout).toBe(0);
    expect(await readFile(prompt(), 'utf8')).toBe('# Hello Prompt\n');
  });
});
