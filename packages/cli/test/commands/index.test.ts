/**
 * `index *` command tests (build/stats/search/shortlist/export/eval/
 * bench/report/harvest).
 *
 * Uses a real `NodeFileSystem` against a real temp directory (not
 * `createTestContext`'s default in-memory `fs` stub, which rejects
 * every call) since these commands read/write real index/shortlist/
 * profile/report files. Fixture mirrors `doctor/diagnostics.ts`'s
 * already-proven bundle fixture.
 */
import {
  execFileSync,
} from 'node:child_process';
import {
  createHash,
} from 'node:crypto';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  resolveUserConfigPaths,
} from '@ai-primitives-hub/app';
import {
  ActiveHubStore,
  AppStoragePrimitiveIndexStore,
  buildZip,
  clearIndexCache,
  HubStore,
  NodeFileSystem,
  NodeHttpClient,
  XdgAppStorage,
} from '@ai-primitives-hub/infra';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  IndexBenchCommand,
} from '../../src/commands/index-bench';
import {
  IndexBuildCommand,
} from '../../src/commands/index-build';
import {
  IndexEvalCommand,
} from '../../src/commands/index-eval';
import {
  IndexExportCommand,
} from '../../src/commands/index-export';
import {
  IndexHarvestCommand,
} from '../../src/commands/index-harvest';
import {
  IndexPullCommand,
} from '../../src/commands/index-pull';
import {
  IndexReportCommand,
} from '../../src/commands/index-report';
import {
  IndexSearchCommand,
} from '../../src/commands/index-search';
import {
  IndexShortlistAddCommand,
  IndexShortlistListCommand,
  IndexShortlistNewCommand,
  IndexShortlistRemoveCommand,
} from '../../src/commands/index-shortlist';
import {
  IndexStatsCommand,
} from '../../src/commands/index-stats';
import {
  TargetAddCommand,
} from '../../src/commands/target-add';
import {
  runCommand,
} from '../../src/framework';

const COMMAND_CLASSES = [
  IndexBuildCommand,
  IndexStatsCommand,
  IndexSearchCommand,
  IndexShortlistNewCommand,
  IndexShortlistAddCommand,
  IndexShortlistListCommand,
  IndexShortlistRemoveCommand,
  IndexExportCommand,
  IndexEvalCommand,
  IndexBenchCommand,
  IndexReportCommand,
  IndexHarvestCommand,
  IndexPullCommand,
  TargetAddCommand
];

interface JsonEnvelope<T> {
  status: string;
  data: T;
}

describe('index commands', () => {
  let workspace: string;
  let bundleDir: string;
  let indexFile: string;
  let embeddedIndexFile: string;

  const run = (argv: string[]): ReturnType<typeof runCommand> => runCommand(argv, {
    commandClasses: COMMAND_CLASSES,
    context: {
      cwd: workspace,
      fs: new NodeFileSystem(),
      env: {
        HOME: workspace,
        USERPROFILE: workspace,
        XDG_CONFIG_HOME: path.join(workspace, 'xdg-config'),
        XDG_CACHE_HOME: path.join(workspace, 'xdg-cache')
      }
    }
  });

  const parseJson = <T>(stdout: string): JsonEnvelope<T> => JSON.parse(stdout) as JsonEnvelope<T>;

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'cli-index-test-'));
    bundleDir = path.join(workspace, 'bundle');
    indexFile = path.join(workspace, 'primitive-index.json');
    embeddedIndexFile = path.join(workspace, 'embedded-index.json');

    const localFooDir = path.join(bundleDir, 'local-foo');
    await mkdir(path.join(localFooDir, 'prompts'), { recursive: true });
    await writeFile(
      path.join(localFooDir, 'deployment-manifest.yml'),
      'id: local-foo\nversion: 1.0.0\nname: Local Foo\nitems:\n  - path: prompts/hello.prompt.md\n    kind: prompt\n'
    );
    await writeFile(path.join(localFooDir, 'prompts', 'hello.prompt.md'), '# Hello Prompt\n\nA diagnostic prompt.\n');

    expect((await run([
      'index', 'build', '--root', bundleDir, '--out', indexFile, '--source-id', 'local-foo-src', '-o', 'json'
    ])).exitCode).toBe(0);

    expect((await run([
      'index', 'build', '--root', bundleDir, '--out', embeddedIndexFile, '--source-id', 'local-foo-src', '--embed', '-o', 'json'
    ])).exitCode).toBe(0);
  });

  const pullPublishedIndex = async (): Promise<void> => {
    const activeHub = new ActiveHubStore(
      path.join(workspace, 'xdg-config', 'ai-primitives-hub', 'active-hub.json'),
      new NodeFileSystem()
    );
    await mkdir(path.join(workspace, 'xdg-config', 'ai-primitives-hub'), { recursive: true });
    await activeHub.set('test-hub');

    const published = path.join(workspace, 'published');
    await mkdir(published);
    const digest = `sha256:${'a'.repeat(64)}`;
    const revision = `hub-index-${digest}`;
    const index = JSON.parse(await readFile(indexFile, 'utf8')) as Record<string, unknown>;
    const bytes = Buffer.from(JSON.stringify({
      ...index, hubId: 'publisher/hub', sourceRevision: revision, searchProfileId: 'bm25-v1'
    }));
    await writeFile(path.join(published, 'index.json'), bytes);
    await writeFile(path.join(published, 'manifest.json'), JSON.stringify({
      kind: 'ai-primitives-hub/hub-index',
      schemaVersion: 1,
      hubId: 'publisher/hub',
      generation: '2026-01-01T00:00:00Z',
      indexDigest: digest,
      sourceRevision: revision,
      searchProfileId: 'bm25-v1',
      file: { name: 'index.json', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
    }));

    const pull = await run(['index', 'pull', '--from', published, '-o', 'json']);
    expect(pull.exitCode, pull.stderr).toBe(0);
  };

  afterEach(async () => {
    // Commands run in-process, so cached SQLite handles would block removal on Windows.
    clearIndexCache();
    await rm(workspace, { recursive: true, force: true });
  });

  describe('index build', () => {
    it('builds an index file with the expected stats', async () => {
      const content = JSON.parse(await readFile(indexFile, 'utf8')) as unknown;
      expect(content).toBeTruthy();
    });

    it('embeds primitive text when --embed is passed', async () => {
      const content = JSON.parse(await readFile(embeddedIndexFile, 'utf8')) as {
        embeddingsMeta?: { provider: string; dim: number } | null;
      };
      expect(content.embeddingsMeta).toBeTruthy();
      expect(content.embeddingsMeta?.dim).toBe(384);
    });

    it('reuses existing embeddings on warm --embed builds unless --force is passed', async () => {
      const warmRun = await run([
        'index', 'build', '--root', bundleDir, '--out', embeddedIndexFile, '--source-id', 'local-foo-src', '--embed', '-o', 'json'
      ]);
      expect(warmRun.exitCode).toBe(0);
      expect(warmRun.stderr).toContain('reused all 1 embeddings');

      const forcedRun = await run([
        'index', 'build', '--root', bundleDir, '--out', embeddedIndexFile, '--source-id', 'local-foo-src', '--embed', '--force', '-o', 'json'
      ]);
      expect(forcedRun.exitCode).toBe(0);
      expect(forcedRun.stderr).toContain('computed 1 embeddings');
    });

    it('uses the current directory as the default --root and writes to the XDG cache', async () => {
      const result = await run(['index', 'build', '-o', 'json']);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ primitives: number; bundles: number; outFile: string }>(result.stdout);
      expect(envelope.data.primitives).toBe(0);
      expect(envelope.data.bundles).toBe(0);
      expect(envelope.data.outFile).toBe(path.join(workspace, 'xdg-cache', 'ai-primitives-hub', 'primitive-index.json'));
    });
  });

  describe('index stats', () => {
    it('reports primitives/bundles counts', async () => {
      const result = await run(['index', 'stats', '--index', indexFile, '-o', 'json']);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ primitives: number; bundles: number }>(result.stdout);
      expect(envelope.data.primitives).toBe(1);
      expect(envelope.data.bundles).toBe(1);
    });

    it('fails with exit 1 for a missing index file', async () => {
      const result = await run(['index', 'stats', '--index', path.join(workspace, 'no-such-index.json'), '-o', 'json']);
      expect(result.exitCode).toBe(1);
    });
  });

  describe('index search', () => {
    it('installs the indexed GitHub asset rather than resolving latest', async () => {
      execFileSync('git', ['init', '-q', workspace]);
      const root = path.join(workspace, 'xdg-config', 'ai-primitives-hub');
      const hubId = 'release-hub';
      const fs = new NodeFileSystem();
      await new HubStore(path.join(root, 'hubs'), fs).save(hubId, {
        version: '1.0.0',
        metadata: { name: 'Release Hub', description: 'Exact releases', maintainer: 'tests', updatedAt: '2026-01-01T00:00:00Z' },
        sources: [{ id: 'release-source', name: 'Release Source', type: 'github', url: 'https://github.com/acme/pack', enabled: true, priority: 1 }],
        profiles: []
      }, { type: 'local', location: root });
      await new ActiveHubStore(path.join(root, 'active-hub.json'), fs).set(hubId);
      expect((await run(['target', 'add', 'repo', '--type', 'vscode', '--scope', 'repository', '--workspace-root', workspace])).exitCode).toBe(0);

      const content = '# Historical hello\n';
      const archive = Buffer.from(buildZip([
        { path: 'deployment-manifest.yml', bytes: Buffer.from('id: hello\nname: Hello\nversion: 1.0.0\nprompts:\n  - file: prompts/hello.prompt.md\n    type: prompt\n') },
        { path: 'prompts/hello.prompt.md', bytes: Buffer.from(content) }
      ]));
      const index = JSON.parse(await readFile(indexFile, 'utf8'));
      index.primitives[0].bundle = {
        sourceId: 'release-source', sourceType: 'github', bundleId: 'acme-pack-hello', bundleVersion: '1.0.0', installed: false,
        provenance: {
          kind: 'github-release', repository: 'acme/pack', collectionId: 'hello', tag: 'older-release', releaseId: 7,
          publishedAt: '2026-01-01T00:00:00Z', prerelease: false, manifestAssetId: 10,
          archive: { assetId: 11, name: 'hello.bundle.zip', sha256: createHash('sha256').update(archive).digest('hex'), size: archive.length }
        }
      };
      await writeFile(indexFile, JSON.stringify(index));
      const download = vi.spyOn(NodeHttpClient.prototype, 'fetch').mockImplementation(async ({ url }) => {
        expect(url).toBe('https://api.github.com/repos/acme/pack/releases/assets/11');
        return { statusCode: 200, headers: {}, body: archive };
      });
      try {
        const result = await run(['index', 'search', '--query', 'hello', '--index', indexFile, '--install']);
        expect(result.exitCode, result.stderr + result.stdout).toBe(0);
        expect(await readFile(path.join(workspace, '.github', 'prompts', 'hello.prompt.md'), 'utf8')).toBe(content);
      } finally {
        download.mockRestore();
      }
    });

    it('pulls a published index and searches it through the active hub', async () => {
      await pullPublishedIndex();
      const search = await run(['index', 'search', '--query', 'hello', '-o', 'json']);
      expect(search.exitCode, search.stderr).toBe(0);
      expect(parseJson<{ hits: unknown[] }>(search.stdout).data.hits.length).toBeGreaterThan(0);
    });

    it('searches the local overlay of a pinned index together with it', async () => {
      await pullPublishedIndex();
      const store = new AppStoragePrimitiveIndexStore(new XdgAppStorage({ XDG_CACHE_HOME: path.join(workspace, 'xdg-cache') }));
      expect((await run([
        'index', 'build', '--root', bundleDir, '--source-id', 'local-extra-src',
        '--out', store.getOverlayIndexPath('test-hub', 'bm25-v1'), '-o', 'json'
      ])).exitCode).toBe(0);

      const search = await run(['index', 'search', '--query', 'hello', '-o', 'json']);

      expect(search.exitCode, search.stderr).toBe(0);
      const hits = parseJson<{ hits: { primitive: { bundle: { sourceId: string } } }[] }>(search.stdout).data.hits;
      expect(hits.map((hit) => hit.primitive.bundle.sourceId).toSorted()).toEqual(['local-extra-src', 'local-foo-src']);
    });

    it('finds the seeded prompt by query text', async () => {
      const result = await run(['index', 'search', '--query', 'hello', '--index', indexFile, '-o', 'json']);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ hits: { primitive: { id: string } }[] }>(result.stdout);
      expect(envelope.data.hits.length).toBeGreaterThan(0);
    });

    it('returns zero hits for a non-matching query', async () => {
      const result = await run(['index', 'search', '--query', 'zzz-no-match-zzz', '--index', indexFile, '-o', 'json']);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ hits: unknown[] }>(result.stdout);
      expect(envelope.data.hits).toEqual([]);
    });

    it('performs hybrid search with --ranking hybrid on an embedded index', async () => {
      const result = await run([
        'index', 'search', '--query', 'diagnostic prompt', '--index', embeddedIndexFile, '--ranking', 'hybrid', '-o', 'json'
      ]);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ hits: { primitive: { id: string } }[] }>(result.stdout);
      expect(envelope.data.hits.length).toBeGreaterThan(0);
    });

    it('reads a stable index namespace for a timestamp-suffixed active hub id', async () => {
      const store = new AppStoragePrimitiveIndexStore({
        getPaths: () => ({
          cache: path.join(workspace, 'xdg-cache', 'ai-primitives-hub'),
          config: path.join(workspace, 'xdg-config', 'ai-primitives-hub'),
          data: path.join(workspace, 'xdg-data', 'ai-primitives-hub'),
          state: path.join(workspace, 'xdg-state', 'ai-primitives-hub')
        })
      });
      const stablePath = store.getIndexPath({
        hubId: 'amadeus-hub',
        sourceRevision: 'contract-revision',
        searchProfileId: 'ternlight-single-v1'
      });
      await mkdir(path.dirname(stablePath), { recursive: true });
      await copyFile(embeddedIndexFile, stablePath);

      const activeHubStore = new ActiveHubStore(
        path.join(workspace, 'xdg-config', 'ai-primitives-hub', 'active-hub.json'),
        new NodeFileSystem()
      );
      await mkdir(path.dirname(path.join(workspace, 'xdg-config', 'ai-primitives-hub', 'active-hub.json')), { recursive: true });
      await activeHubStore.set('amadeus-hub-788228');

      const result = await run(['index', 'search', '--query', 'hello', '-o', 'json']);

      expect(result.exitCode, result.stderr).toBe(0);
      const envelope = parseJson<{ hits: unknown[] }>(result.stdout);
      expect(envelope.data.hits.length).toBeGreaterThan(0);
    });

    it('rejects --ranking hybrid on a non-embedded index', async () => {
      const result = await run([
        'index', 'search', '--query', 'hello', '--index', indexFile, '--ranking', 'hybrid'
      ]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('embedded index');
    });

    it('uses legacy prompt-registry active hub when installing from search results', async () => {
      const userPaths = resolveUserConfigPaths({
        HOME: workspace,
        USERPROFILE: workspace,
        XDG_CONFIG_HOME: path.join(workspace, 'xdg-config'),
        XDG_CACHE_HOME: path.join(workspace, 'xdg-cache')
      });
      const legacyRoot = path.join(path.dirname(userPaths.root), 'prompt-registry');
      const legacyHubsDir = path.join(legacyRoot, 'hubs');
      const legacyActiveHubPath = path.join(legacyRoot, 'active-hub.json');
      const fs = new NodeFileSystem();
      const hubId = 'legacy-hub';

      const hubStore = new HubStore(legacyHubsDir, fs);
      await hubStore.save(hubId, {
        version: '1.0.0',
        metadata: {
          name: 'Legacy Hub',
          description: 'Legacy hub for regression test',
          maintainer: 'tests',
          updatedAt: new Date().toISOString()
        },
        sources: [
          {
            id: 'local-foo-src',
            name: 'Local Foo Source',
            type: 'local',
            url: 'file:///tmp/local-foo',
            enabled: true,
            priority: 0,
            hubId,
            metadata: {
              description: 'Source matching indexed bundle source id'
            },
            config: {
              branch: 'main'
            }
          }
        ],
        profiles: []
      }, {
        type: 'local',
        location: legacyRoot
      });

      const activeHubStore = new ActiveHubStore(legacyActiveHubPath, fs);
      await activeHubStore.set(hubId);

      const result = await run([
        'index', 'search', '--query', 'hello', '--index', indexFile, '--install'
      ]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('No target found. Run `ai-primitives-hub target add` first.');
      expect(result.stderr).not.toContain('No active hub found');
    });
  });

  describe('index shortlist', () => {
    it('supports the full new/add/list/remove lifecycle', async () => {
      const newResult = await run(['index', 'shortlist', 'new', '--name', 'My List', '--index', indexFile, '-o', 'json']);
      expect(newResult.exitCode).toBe(0);
      const newEnvelope = parseJson<{ shortlist: { id: string } }>(newResult.stdout);
      const shortlistId = newEnvelope.data.shortlist.id;

      const searchResult = await run(['index', 'search', '--query', 'hello', '--index', indexFile, '-o', 'json']);
      const searchEnvelope = parseJson<{ hits: { primitive: { id: string } }[] }>(searchResult.stdout);
      const primitiveId = searchEnvelope.data.hits[0].primitive.id;

      const addResult = await run([
        'index', 'shortlist', 'add', '--id', shortlistId, '--primitive', primitiveId, '--index', indexFile, '-o', 'json'
      ]);
      expect(addResult.exitCode).toBe(0);

      const listResult = await run(['index', 'shortlist', 'list', '--index', indexFile, '-o', 'json']);
      expect(listResult.exitCode).toBe(0);
      const listEnvelope = parseJson<{ shortlists: { id: string; primitiveIds: string[] }[] }>(listResult.stdout);
      const sl = listEnvelope.data.shortlists.find((s) => s.id === shortlistId);
      expect(sl?.primitiveIds).toContain(primitiveId);

      const removeResult = await run([
        'index', 'shortlist', 'remove', '--id', shortlistId, '--primitive', primitiveId, '--index', indexFile, '-o', 'json'
      ]);
      expect(removeResult.exitCode).toBe(0);
      const removeEnvelope = parseJson<{ shortlist: { primitiveIds: string[] } }>(removeResult.stdout);
      expect(removeEnvelope.data.shortlist.primitiveIds).not.toContain(primitiveId);
    });

    it('fails with exit 1 for an unknown shortlist id', async () => {
      const result = await run([
        'index', 'shortlist', 'add', '--id', 'does-not-exist', '--primitive', 'foo', '--index', indexFile, '-o', 'json'
      ]);
      expect(result.exitCode).toBe(1);
    });
  });

  describe('index export', () => {
    it('exports a shortlist as a profile YAML', async () => {
      const newResult = await run(['index', 'shortlist', 'new', '--name', 'Export List', '--index', indexFile, '-o', 'json']);
      const newEnvelope = parseJson<{ shortlist: { id: string } }>(newResult.stdout);
      const shortlistId = newEnvelope.data.shortlist.id;

      const exportDir = path.join(workspace, 'exports');
      const result = await run([
        'index', 'export', '--shortlist', shortlistId, '--profile-id', 'exported-profile',
        '--out-dir', exportDir, '--index', indexFile, '-o', 'json'
      ]);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ profileFile: string }>(result.stdout);
      const content = await readFile(envelope.data.profileFile, 'utf8');
      expect(content).toContain('exported-profile');
    });

    it('fails with exit 1 for an unknown shortlist', async () => {
      const result = await run([
        'index', 'export', '--shortlist', 'does-not-exist', '--profile-id', 'x', '--index', indexFile, '-o', 'json'
      ]);
      expect(result.exitCode).toBe(1);
    });
  });

  describe('index eval', () => {
    it('exits 0 when every gold case matches', async () => {
      const goldFile = path.join(workspace, 'gold-pass.json');
      await writeFile(goldFile, JSON.stringify({
        cases: [{ id: 'case-1', query: { q: 'hello' }, mustMatch: [{ bundleId: 'local-foo' }] }]
      }));
      const result = await run(['index', 'eval', '--gold', goldFile, '--index', indexFile, '-o', 'json']);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ aggregate: { failed: number } }>(result.stdout);
      expect(envelope.data.aggregate.failed).toBe(0);
    });

    it('exits 1 when a gold case fails to match', async () => {
      const goldFile = path.join(workspace, 'gold-fail.json');
      await writeFile(goldFile, JSON.stringify({
        cases: [{ id: 'case-1', query: { q: 'hello' }, mustMatch: [{ bundleId: 'does-not-exist' }] }]
      }));
      const result = await run(['index', 'eval', '--gold', goldFile, '--index', indexFile, '-o', 'json']);
      expect(result.exitCode).toBe(1);
      const envelope = parseJson<{ aggregate: { failed: number } }>(result.stdout);
      expect(envelope.data.aggregate.failed).toBeGreaterThan(0);
    });

    it('fails with exit 1 when --gold is missing', async () => {
      const result = await run(['index', 'eval', '--index', indexFile, '-o', 'json']);
      expect(result.exitCode).toBe(1);
    });
  });

  describe('index bench', () => {
    it('reports a benchmark summary', async () => {
      const goldFile = path.join(workspace, 'gold-bench.json');
      await writeFile(goldFile, JSON.stringify({
        cases: [{ id: 'case-1', query: { q: 'hello' } }]
      }));
      const result = await run(['index', 'bench', '--gold', goldFile, '--index', indexFile, '--iterations', '5', '-o', 'json']);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ perCase: unknown[] }>(result.stdout);
      expect(envelope.data.perCase.length).toBe(1);
    });
  });

  describe('index report', () => {
    it('reports an empty summary for a not-yet-created progress file', async () => {
      const progressFile = path.join(workspace, 'progress.jsonl');
      const result = await run(['index', 'report', '--progress-file', progressFile, '--cache-dir', '', '-o', 'json']);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ summary: { done: number; error: number; skip: number } }>(result.stdout);
      expect(envelope.data.summary).toMatchObject({ done: 0, error: 0, skip: 0 });
    });
  });

  describe('index harvest', () => {
    it('harvests only the sources a pinned index lacks into its local overlay', async () => {
      await pullPublishedIndex();
      await new HubStore(resolveUserConfigPaths({ XDG_CONFIG_HOME: path.join(workspace, 'xdg-config') }).hubs, new NodeFileSystem()).save('test-hub', {
        version: '1.0.0',
        metadata: { name: 'Test Hub', description: 'Pinned hub', maintainer: 'tests', updatedAt: new Date().toISOString() },
        sources: [{ id: 'local-foo-src', name: 'Published', type: 'github', url: 'https://github.com/example/foo', enabled: true, priority: 0, config: {} }],
        profiles: []
      }, { type: 'local', location: workspace });
      const request = vi.spyOn(NodeHttpClient.prototype, 'fetch').mockRejectedValue(new Error('published sources must not be harvested'));
      try {
        const result = await run([
          'index', 'harvest',
          '--progress-file', path.join(workspace, 'harvest-progress.jsonl'),
          '--cache-dir', path.join(workspace, 'harvest-cache'),
          '-o', 'json'
        ]);

        expect(result.exitCode, result.stdout).toBe(0);
        const store = new AppStoragePrimitiveIndexStore(new XdgAppStorage({ XDG_CACHE_HOME: path.join(workspace, 'xdg-cache') }));
        expect(parseJson<{ outFile: string }>(result.stdout).data.outFile).toBe(store.getOverlayIndexPath('test-hub', 'bm25-v1'));
      } finally {
        request.mockRestore();
      }
    });

    it('reports an incomplete released harvest as a structured error', async () => {
      const request = vi.spyOn(NodeHttpClient.prototype, 'fetch').mockRejectedValue(new Error('offline'));
      try {
        const result = await run([
          'index', 'harvest', '--no-hub-config', '--content-state', 'released',
          '--extra-source', 'id=fixtures,type=github,url=https://github.com/example/fixtures',
          '--out-file', path.join(workspace, 'harvest-index.json'),
          '--progress-file', path.join(workspace, 'harvest-progress.jsonl'),
          '--cache-dir', path.join(workspace, 'harvest-cache'),
          '-o', 'json'
        ]);
        expect(result.exitCode).toBe(1);
        expect(parseJson(result.stdout)).toMatchObject({
          status: 'error',
          errors: [{ code: 'INDEX.HARVEST_INCOMPLETE' }],
          data: { totals: { error: 1 } }
        });
      } finally {
        request.mockRestore();
      }
    });

    it('requires released content state for all-version harvesting', async () => {
      const result = await run(['index', 'harvest', '--no-hub-config', '--all-versions', '-o', 'json']);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('--all-versions requires --content-state released');
    });

    it('fails with exit 1 when no hub ref is configured', async () => {
      const result = await run(['index', 'harvest', '-o', 'json']);
      expect(result.exitCode).toBe(1);
    });

    it('--no-hub-config with zero sources completes offline with zero totals', async () => {
      const result = await run([
        'index', 'harvest', '--no-hub-config',
        '--out-file', path.join(workspace, 'harvest-index.json'),
        '--progress-file', path.join(workspace, 'harvest-progress.jsonl'),
        '--cache-dir', path.join(workspace, 'harvest-cache'),
        '-o', 'json'
      ]);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ totals: { done: number; error: number } }>(result.stdout);
      expect(envelope.data.totals).toMatchObject({ done: 0, error: 0 });
    });

    it('accepts App bootstrap inputs for an empty offline scope', async () => {
      const result = await run([
        'index', 'harvest', '--no-hub-config',
        '--github-app-id', '123',
        '--github-app-key-file', '/tmp/app-key.pem',
        '--out-file', path.join(workspace, 'app-harvest-index.json'),
        '--progress-file', path.join(workspace, 'app-harvest-progress.jsonl'),
        '--cache-dir', path.join(workspace, 'app-harvest-cache'),
        '-o', 'json'
      ]);
      expect(result.exitCode).toBe(0);
      const envelope = parseJson<{ tokenSource: string }>(result.stdout);
      expect(envelope.data.tokenSource).toBe('source-aware');
    });
  });
});
