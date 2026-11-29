/**
 * Installing from an `awesome-copilot` source places the collection's
 * items in the target, as the extension does (#729). GitHub is the
 * external boundary, so the HTTP client serves one collection.
 */
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  HttpClient,
  HttpRequest,
  HttpResponse,
} from '@ai-primitives-hub/core';
import {
  NodeFileSystem,
} from '@ai-primitives-hub/infra';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import {
  HubAddCommand,
  HubUseCommand,
} from '../../src/commands/hub';
import {
  InstallCommand,
} from '../../src/commands/install';
import {
  ProfileInstallCommand,
} from '../../src/commands/profile';
import {
  TargetAddCommand,
} from '../../src/commands/target-add';
import {
  createTestContext,
  runCli,
} from '../../src/framework';
import {
  initGitRoot,
  readRecord,
} from '../helpers/install-record-fixtures';

const RAW = 'https://raw.githubusercontent.com/acme-org/prompt-collections/main';

const COLLECTION = `id: review-kit
name: Review Kit
description: Prompt and instructions for code review
version: 1.0.0
items:
  - path: prompts/review.prompt.md
    kind: prompt
  - path: instructions/style.instructions.md
    kind: instruction
`;

const SERVED: Record<string, string> = {
  [`${RAW}/collections/review-kit.collection.yml`]: COLLECTION,
  [`${RAW}/prompts/review.prompt.md`]: '---\ndescription: Review\n---\nReview the change\n',
  [`${RAW}/instructions/style.instructions.md`]: '---\napplyTo: "**"\n---\nFollow the style guide\n',
  [`${RAW}/collections/clash.collection.yml`]: 'id: clash\nname: Clash\nitems:\n  - path: prompts/review.prompt.md\n    kind: prompt\n  - path: legacy/review.prompt.md\n    kind: prompt\n',
  [`${RAW}/legacy/review.prompt.md`]: 'Old review prompt\n'
};

describe('install from an awesome-copilot source (#729)', () => {
  let workspace: string;
  let repoRoot: string;

  const http: HttpClient = {
    fetch: (request: HttpRequest): Promise<HttpResponse> => {
      const text = SERVED[request.url];
      return Promise.resolve(text === undefined
        ? { statusCode: 404, body: new TextEncoder().encode('404: Not Found'), finalUrl: request.url, headers: {} }
        : { statusCode: 200, body: new TextEncoder().encode(text), finalUrl: request.url, headers: {} });
    }
  };

  const run = async (argv: string[]): Promise<{ exitCode: number; stdout: string }> => {
    const ctx = createTestContext({
      cwd: repoRoot,
      fs: new NodeFileSystem(),
      env: {
        HOME: workspace,
        USERPROFILE: workspace,
        XDG_CONFIG_HOME: path.join(workspace, 'xdg-config'),
        XDG_CACHE_HOME: path.join(workspace, 'xdg-cache')
      }
    });
    const exitCode = await runCli(argv, {
      ctx,
      http,
      tokens: { getToken: () => Promise.resolve(undefined) },
      commandClasses: [TargetAddCommand, HubAddCommand, HubUseCommand, InstallCommand, ProfileInstallCommand],
      commands: [],
      name: 'test',
      version: 'test'
    });
    return { exitCode, stdout: ctx.stdout.captured() };
  };

  const recordedFiles = async (): Promise<string[]> => {
    const record = await readRecord<{ bundles: Record<string, { tools: Record<string, { files: { path: string }[] }> }> }>(repoRoot);
    return Object.values(record.bundles['review-kit'].tools).flatMap((entry) => entry.files.map((file) => file.path)).toSorted();
  };

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'cli-awesome-copilot-test-'));
    repoRoot = path.join(workspace, 'repo');
    await mkdir(repoRoot, { recursive: true });
    await initGitRoot(repoRoot);
    const hubConfigFile = path.join(workspace, 'hub-config.yml');
    await writeFile(hubConfigFile, `version: 1.0.0
metadata:
  name: Collections Hub
  description: Hub with an awesome-copilot source
  maintainer: test
  updatedAt: '2026-01-01T00:00:00Z'
sources:
  - id: collections
    name: Collections
    type: awesome-copilot
    url: https://github.com/acme-org/prompt-collections
    enabled: true
    priority: 0
    hubId: collections-hub
    config:
      collectionsPath: collections
profiles:
  - id: review
    name: Review
    description: Code review collection
    bundles:
      - id: review-kit
        version: latest
        source: collections
        required: true
`);
    expect((await run(['hub', 'add', '--type', 'local', '--location', hubConfigFile, '--id', 'collections-hub', '-o', 'json'])).exitCode).toBe(0);
    expect((await run(['hub', 'use', 'collections-hub', '-o', 'json'])).exitCode).toBe(0);
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('profile install writes every item into a VS Code repository target', async () => {
    expect((await run(['target', 'add', 'ws', '--type', 'vscode', '--scope', 'repository', '--workspace-root', repoRoot, '-o', 'json'])).exitCode).toBe(0);

    const result = await run(['profile', 'install', 'review', '--target', 'ws', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(await readFile(path.join(repoRoot, '.github', 'prompts', 'review.prompt.md'), 'utf8')).toContain('Review the change');
    expect(await readFile(path.join(repoRoot, '.github', 'instructions', 'style.instructions.md'), 'utf8')).toContain('Follow the style guide');
    expect(await recordedFiles()).toEqual(['.github/instructions/style.instructions.md', '.github/prompts/review.prompt.md']);
  });

  it('fails without writing when two items share a file name', async () => {
    expect((await run(['target', 'add', 'ws', '--type', 'vscode', '--scope', 'repository', '--workspace-root', repoRoot, '-o', 'json'])).exitCode).toBe(0);

    const result = await run(['install', 'clash', '--source', 'collections', '--target', 'ws', '-o', 'json']);

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ errors: [{ code: 'BUNDLE.MANIFEST_INVALID' }] });
    await expect(readFile(path.join(repoRoot, '.github', 'prompts', 'review.prompt.md'), 'utf8')).rejects.toThrow('ENOENT');
  });

  it('install <bundle-id> --source writes the items into a Claude Code target', async () => {
    expect((await run(['target', 'add', 'claude', '--type', 'claude-code', '--scope', 'repository', '--workspace-root', repoRoot, '-o', 'json'])).exitCode).toBe(0);

    const result = await run(['install', 'review-kit', '--source', 'collections', '--target', 'claude', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(await readFile(path.join(repoRoot, '.claude', 'commands', 'review.prompt.md'), 'utf8')).toContain('Review the change');
    expect(await recordedFiles()).toEqual(['.claude/commands/review.prompt.md', '.claude/instructions/style.instructions.md']);
  });
});
