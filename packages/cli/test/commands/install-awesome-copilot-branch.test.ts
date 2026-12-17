/**
 * Installing from an `awesome-copilot` source reads the collection and its
 * items from the source's `config.branch`, as catalog discovery and
 * `hub validate --check-sources` do (#728). GitHub is the external
 * boundary, so the HTTP client serves the collection on one branch only.
 */
import {
  mkdir,
  mkdtemp,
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
} from '../helpers/install-record-fixtures';

const BRANCH = 'feat/branch-collections';
const RAW = 'https://raw.githubusercontent.com/acme-org/prompt-collections';

const COLLECTION = `id: branch-only
name: Branch Only
description: Collection that exists only on the feature branch
version: 1.0.0
items:
  - path: prompts/branch-only.prompt.md
    kind: prompt
`;

describe('install from an awesome-copilot source with config.branch (#728)', () => {
  let workspace: string;
  let repoRoot: string;
  let requested: string[];

  const http: HttpClient = {
    fetch: (request: HttpRequest): Promise<HttpResponse> => {
      requested.push(request.url);
      const ok = (text: string): Promise<HttpResponse> => Promise.resolve({
        statusCode: 200, body: new TextEncoder().encode(text), finalUrl: request.url, headers: {}
      });
      if (request.url === `${RAW}/${BRANCH}/collections/branch-only.collection.yml`) {
        return ok(COLLECTION);
      }
      if (request.url === `${RAW}/${BRANCH}/prompts/branch-only.prompt.md`) {
        return ok('---\ndescription: Branch prompt\n---\nFrom the feature branch\n');
      }
      return Promise.resolve({
        statusCode: 404, body: new TextEncoder().encode('404: Not Found'), finalUrl: request.url, headers: {}
      });
    }
  };

  const run = async (argv: string[]): Promise<{ exitCode: number; stdout: string }> => {
    const ctx = createTestContext({
      cwd: workspace,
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
      commandClasses: [TargetAddCommand, HubAddCommand, HubUseCommand, ProfileInstallCommand],
      commands: [],
      name: 'test',
      version: 'test'
    });
    return { exitCode, stdout: ctx.stdout.captured() };
  };

  beforeEach(async () => {
    requested = [];
    workspace = await mkdtemp(path.join(os.tmpdir(), 'cli-awesome-copilot-branch-test-'));
    repoRoot = path.join(workspace, 'repo');
    await mkdir(repoRoot, { recursive: true });
    await initGitRoot(repoRoot);
    const hubConfigFile = path.join(workspace, 'hub-config.yml');
    await writeFile(hubConfigFile, `version: 1.0.0
metadata:
  name: Branch Hub
  description: Hub with an awesome-copilot source on a feature branch
  maintainer: test
  updatedAt: '2026-01-01T00:00:00Z'
sources:
  - id: branch-collections
    name: Branch Collections
    type: awesome-copilot
    url: https://github.com/acme-org/prompt-collections
    enabled: true
    priority: 0
    hubId: branch-hub
    config:
      branch: ${BRANCH}
      collectionsPath: collections
profiles:
  - id: branch-profile
    name: Branch Profile
    description: A collection that exists only on the configured branch
    bundles:
      - id: branch-only
        version: latest
        source: branch-collections
        required: true
`);
    expect((await run(['target', 'add', 'ws', '--type', 'vscode', '--scope', 'repository', '--workspace-root', repoRoot, '-o', 'json'])).exitCode).toBe(0);
    expect((await run(['hub', 'add', '--type', 'local', '--location', hubConfigFile, '--id', 'branch-hub', '-o', 'json'])).exitCode).toBe(0);
    expect((await run(['hub', 'use', 'branch-hub', '-o', 'json'])).exitCode).toBe(0);
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('fetches the collection and its items from the configured branch', async () => {
    requested = [];

    const result = await run(['profile', 'install', 'branch-profile', '--target', 'ws', '-o', 'json']);

    expect(result.exitCode, result.stdout).toBe(0);
    expect(requested.filter((url) => url.startsWith(RAW))).toEqual([
      `${RAW}/${BRANCH}/collections/branch-only.collection.yml`,
      `${RAW}/${BRANCH}/prompts/branch-only.prompt.md`
    ]);
  });
});
