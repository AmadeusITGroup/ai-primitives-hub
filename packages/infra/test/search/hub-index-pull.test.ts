import {
  createHash,
} from 'node:crypto';
import * as fs from 'node:fs/promises';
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
  pullHubIndex,
  unpinHubIndex,
} from '../../src/search/hub-index-pull';
import {
  PrimitiveIndex,
} from '../../src/search/primitive-index';
import {
  SqliteSearchIndex,
} from '../../src/search/sqlite-search-index';
import {
  encodeVector,
} from '../../src/search/vector-codec';
import {
  AppStoragePrimitiveIndexStore,
  XdgAppStorage,
} from '../../src/storage';
import {
  clearIndexCache,
  openSearchIndex,
  saveIndexSqlite,
} from '../../src/stores';

const MODEL = '@ternlight/mini@0.1.1';
const sha = (v: Buffer | string): string => createHash('sha256').update(v).digest('hex');
const isManifestRequest = (input: Parameters<typeof fetch>[0]): boolean =>
  (typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url)).endsWith('/manifest.json');

async function publish(dir: string, generation: string, title = 'Hello', model = MODEL, changes: Record<string, unknown> = {}): Promise<{ manifest: Record<string, unknown>; bytes: Buffer }> {
  const digest = `sha256:${sha(`${title}|${model}`)}`;
  const sourceRevision = `hub-index-${digest}`;
  const vector = encodeVector(new Float32Array(384).fill(0.1), 'i8-base64');
  const index = {
    schemaVersion: 2,
    vectorEncoding: 'i8-base64',
    hubId: 'Owner/hub',
    sourceRevision,
    sourceRevisions: { s: sourceRevision },
    searchProfileId: 'ternlight-dual-v1',
    embeddingsMeta: { provider: 'ternlight', dim: 384, model, embeddingStrategy: 'dual' },
    primitives: [{
      id: 'p1', title, kind: 'prompt', description: '', tags: [], bodyPreview: '', path: 'hello.prompt.md',
      contentHash: sha(title),
      bundle: { sourceId: 's', sourceType: 'github', bundleId: 'hello', bundleVersion: '1.0.0', installed: false },
      embeddings: { metadata: vector, body: vector }
    }],
    ...changes
  };
  const bytes = Buffer.from(JSON.stringify(index));
  const manifest = {
    kind: 'ai-primitives-hub/hub-index',
    schemaVersion: 1,
    hubId: 'Owner/hub',
    generation,
    indexDigest: digest,
    sourceRevision: index.sourceRevision,
    searchProfileId: 'ternlight-dual-v1',
    embeddings: { provider: 'ternlight', dim: 384, model },
    totals: { primitives: 1, bundles: 1 },
    file: { name: 'hub-index.json', size: bytes.length, sha256: sha(bytes) }
  };
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'hub-index.json'), bytes);
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  return { manifest, bytes };
}

async function publishSearchDb(dir: string, generation: string, title = 'Hello'): Promise<Record<string, unknown>> {
  const { manifest, bytes } = await publish(dir, generation, title);
  const file = path.join(dir, 'hub-index.sqlite');
  saveIndexSqlite(PrimitiveIndex.fromJSON(JSON.parse(bytes.toString('utf8'))), file);
  const db = await fs.readFile(file);
  const withDb = { ...manifest, searchDb: { name: 'hub-index.sqlite', size: db.length, sha256: sha(db) } };
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(withDb));
  return withDb;
}

describe('pullHubIndex', () => {
  let tmp: string;
  let store: AppStoragePrimitiveIndexStore;
  let pub: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-index-pull-'));
    store = new AppStoragePrimitiveIndexStore(new XdgAppStorage({ AI_PRIMITIVES_HUB_CACHE: path.join(tmp, 'cache') }));
    pub = path.join(tmp, 'pub');
  });

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('installs and pins a publication, then reports it up to date', async () => {
    await publish(pub, '2026-01-01T00:00:00Z');
    const first = await pullHubIndex({ from: pub, hubId: 'hub', store, localModel: MODEL });
    expect(first).toMatchObject({ status: 'installed', pinned: true, attestationVerified: false });
    expect(JSON.parse(await fs.readFile(first.path, 'utf8')).primitives[0].title).toBe('Hello');
    expect(await store.findLatestIndexPath('hub', 'ternlight-dual-v1')).toBe(first.path);

    const second = await pullHubIndex({ from: pub, hubId: 'hub', store, localModel: MODEL });
    expect(second.status).toBe('up-to-date');
  });

  it('installs only the search database when the publication lists one', async () => {
    await publishSearchDb(pub, '2026-01-01T00:00:00Z');
    await fs.rm(path.join(pub, 'hub-index.json'));

    const first = await pullHubIndex({ from: pub, hubId: 'hub', store, localModel: MODEL });
    try {
      const index = openSearchIndex(first.path);
      expect(index).toBeInstanceOf(SqliteSearchIndex);
      expect(index.search({ q: 'hello' }).hits[0].primitive.title).toBe('Hello');
      expect(await store.findLatestIndexPath('hub', 'ternlight-dual-v1')).toBe(first.path);
      expect((await pullHubIndex({ from: pub, hubId: 'hub', store, localModel: MODEL })).status).toBe('up-to-date');
    } finally {
      clearIndexCache(first.path);
    }
  });

  it('refuses a search database that belongs to another publication', async () => {
    const other = await publishSearchDb(path.join(tmp, 'other'), '2026-01-01T00:00:00Z', 'Other');
    const manifest = await publishSearchDb(pub, '2026-01-01T00:00:00Z');
    await fs.copyFile(path.join(tmp, 'other', 'hub-index.sqlite'), path.join(pub, 'hub-index.sqlite'));
    await fs.writeFile(path.join(pub, 'manifest.json'), JSON.stringify({ ...manifest, searchDb: other.searchDb }));

    await expect(pullHubIndex({ from: pub, hubId: 'hub', store, localModel: MODEL })).rejects.toMatchObject({ code: 'INTEGRITY_FAILED' });
    expect(await store.findLatestIndexPath('hub', 'ternlight-dual-v1')).toBeUndefined();
  });

  it('repairs a corrupted cached index even when the publication has not changed', async () => {
    await publish(pub, '2026-01-01T00:00:00Z');
    const first = await pullHubIndex({ from: pub, hubId: 'hub', store, localModel: MODEL });
    await fs.writeFile(first.path, 'corrupted');

    const repaired = await pullHubIndex({ from: pub, hubId: 'hub', store, localModel: MODEL });
    expect(repaired.status).toBe('installed');
    expect(JSON.parse(await fs.readFile(repaired.path, 'utf8')).primitives[0].title).toBe('Hello');
  });

  it('rejects corrupted publication state instead of silently forgetting rollback protection', async () => {
    await publish(pub, '2026-01-01T00:00:00Z');
    await pullHubIndex({ from: pub, hubId: 'hub', store, localModel: MODEL });
    await fs.writeFile(store.getPublishedStatePath('hub'), '{');

    await expect(pullHubIndex({ from: pub, hubId: 'hub', store, localModel: MODEL })).rejects.toThrow();
  });

  it('prefers an older harvested index after unpinning the publication', async () => {
    const { path: pinned } = await pullHubIndex({ from: (await publish(pub, '2026-01-01T00:00:00Z'), pub), hubId: 'hub', store, localModel: MODEL });
    const harvested = store.getIndexPath({ hubId: 'hub', sourceRevision: 'local', searchProfileId: 'ternlight-dual-v1' });
    await fs.mkdir(path.dirname(harvested), { recursive: true });
    await fs.writeFile(harvested, JSON.stringify({ primitives: [{ bundle: { sourceId: 's' } }], sourceRevisions: { s: 'x' } }));
    await fs.utimes(harvested, new Date(0), new Date(0));
    expect(await store.findLatestIndexPath('hub', 'ternlight-dual-v1')).toBe(pinned);

    expect(await unpinHubIndex(store, 'hub')).toEqual(['ternlight-dual-v1']);
    expect(await store.findLatestIndexPath('hub', 'ternlight-dual-v1')).toBe(harvested);
  });

  it('preserves the previous bytes when a generation reuses its source revision', async () => {
    const first = await publish(pub, '2026-01-01T00:00:00Z');
    const installed = await pullHubIndex({ from: pub, store });
    await publish(pub, '2026-02-01T00:00:00Z', 'New', MODEL, { sourceRevision: first.manifest.sourceRevision });
    const next = await pullHubIndex({ from: pub, store });
    expect(await fs.readFile(installed.path)).toEqual(first.bytes);
    expect(await store.findPinnedIndexPath(next.hubId, next.manifest.searchProfileId)).toBe(next.path);
    await fs.writeFile(next.path, 'corrupted');
    expect(await store.findPinnedIndexPath(next.hubId, next.manifest.searchProfileId)).toBeUndefined();
  });

  it('rechecks the generation after a slow download', async () => {
    const older = await publish(pub, '2026-01-01T00:00:00Z');
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const fetchImpl: typeof fetch = async (url) => {
      if (isManifestRequest(url)) {
        return Response.json(older.manifest);
      }
      started.resolve();
      await finish.promise;
      return new Response(older.bytes);
    };
    const pending = pullHubIndex({ from: 'https://artifacts.example/index', fetchImpl, store });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'ROLLBACK_REFUSED' });
    await started.promise;
    await publish(pub, '2026-02-01T00:00:00Z', 'New');
    const newest = await pullHubIndex({ from: pub, store });
    finish.resolve();
    await rejected;
    expect(await store.findPinnedIndexPath(newest.hubId, newest.manifest.searchProfileId)).toBe(newest.path);
  });

  it('refuses a tampered index and leaves nothing installed', async () => {
    await publish(pub, '2026-01-01T00:00:00Z');
    const file = path.join(pub, 'hub-index.json');
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('Hello', 'Hellp'));
    await expect(pullHubIndex({ from: pub, hubId: 'hub', store, localModel: MODEL })).rejects.toMatchObject({ code: 'INTEGRITY_FAILED' });
    expect(await store.findLatestIndexPath('hub', 'ternlight-dual-v1')).toBeUndefined();
  });

  it.each([
    { vectorEncoding: 'unknown' },
    { embeddingsMeta: { provider: 'ternlight', dim: 1, model: MODEL, embeddingStrategy: 'dual' } }
  ])('retains the healthy pin on a checksum-valid but unusable publication: %j', async (changes) => {
    await publish(pub, '2026-01-01T00:00:00Z');
    const healthy = await pullHubIndex({ from: pub, store, localModel: MODEL });
    await publish(pub, '2026-02-01T00:00:00Z', 'Broken', MODEL, changes);
    await expect(pullHubIndex({ from: pub, store, localModel: MODEL })).rejects.toMatchObject({ code: 'INTEGRITY_FAILED' });
    expect(await store.findPinnedIndexPath(healthy.hubId, healthy.manifest.searchProfileId)).toBe(healthy.path);
  });

  it('refuses a rollback unless allowed', async () => {
    await publish(pub, '2026-02-01T00:00:00Z');
    await pullHubIndex({ from: pub, hubId: 'hub', store, localModel: MODEL });
    await publish(pub, '2026-01-01T00:00:00Z', 'Older');
    await expect(pullHubIndex({ from: pub, hubId: 'hub', store, localModel: MODEL })).rejects.toMatchObject({ code: 'ROLLBACK_REFUSED' });
    expect((await pullHubIndex({ from: pub, hubId: 'hub', store, localModel: MODEL, allowRollback: true })).status).toBe('installed');
  });

  it('still refuses a rollback when the cached index has been removed', async () => {
    await publish(pub, '2026-02-01T00:00:00Z');
    const installed = await pullHubIndex({ from: pub, hubId: 'hub', store, localModel: MODEL });
    await fs.unlink(installed.path);
    await publish(pub, '2026-01-01T00:00:00Z', 'Older');

    await expect(pullHubIndex({ from: pub, hubId: 'hub', store, localModel: MODEL })).rejects.toMatchObject({ code: 'ROLLBACK_REFUSED' });
  });

  it('refuses an index embedded with another model', async () => {
    await publish(pub, '2026-01-01T00:00:00Z', 'Hello', '@ternlight/mini@9.9.9');
    await expect(pullHubIndex({ from: pub, hubId: 'hub', store, localModel: MODEL })).rejects.toMatchObject({ code: 'MODEL_MISMATCH' });
  });

  it('refuses a manifest that names a path instead of a file', async () => {
    const { manifest } = await publish(pub, '2026-01-01T00:00:00Z');
    await fs.writeFile(path.join(pub, 'manifest.json'), JSON.stringify({ ...manifest, file: { ...(manifest.file as object), name: '../x.json' } }));
    await expect(pullHubIndex({ from: pub, hubId: 'hub', store })).rejects.toMatchObject({ code: 'INVALID_MANIFEST' });
  });

  it('pulls the newest hub-index release from GitHub and fails when attestation fails', async () => {
    const { manifest, bytes } = await publish(pub, '2026-01-01T00:00:00Z');
    const requests: string[] = [];
    const respond = (url: string | URL): Response => {
      requests.push(String(url));
      const u = String(url);
      if (u.endsWith('/releases?per_page=100&page=1')) {
        return Response.json([
          { tag_name: 'v1.0.0', draft: false, assets: [] },
          { tag_name: 'hub-index-new', draft: true, assets: [{ id: 9, name: 'manifest.json', size: 1 }] },
          { tag_name: 'hub-index-abc', draft: false, assets: [{ id: 1, name: 'manifest.json', size: 1 }, { id: 2, name: 'hub-index.json', size: 1 }] }
        ]);
      }
      if (u.endsWith('/assets/1')) {
        return Response.json(manifest);
      }
      if (u.endsWith('/assets/2')) {
        return new Response(bytes);
      }
      return new Response('not found', { status: 404 });
    };
    const fetchImpl = ((url: string | URL) => Promise.resolve(respond(url))) as typeof fetch;
    const result = await pullHubIndex({ from: 'github:Owner/hub', hubId: 'hub', store, localModel: MODEL, fetchImpl, token: 't' });
    expect(result).toMatchObject({ status: 'installed', from: 'github:Owner/hub@hub-index-abc' });

    const failing = { execFile: () => Promise.reject(Object.assign(new Error('exit 1'), { stderr: 'no attestations found' })) };
    await expect(pullHubIndex({
      from: 'github:Owner/hub', hubId: 'hub2', store, fetchImpl, verifyAttestationRepo: 'Owner/hub', processExecutor: failing
    })).rejects.toMatchObject({ code: 'ATTESTATION_FAILED' });
    expect(await store.findLatestIndexPath('hub2', 'ternlight-dual-v1')).toBeUndefined();
  });

  it.each([
    { latest: 'hub-index-new', pages: [] as Record<string, unknown>[][] },
    {
      latest: 'v2.0.0',
      pages: [
        Array.from({ length: 100 }, (_, i) => ({ tag_name: `v1.${i}`, draft: false, assets: [] })),
        [
          { tag_name: 'hub-index-old', draft: false, published_at: '2026-01-01T00:00:00Z', assets: [{ id: 3, name: 'manifest.json' }] },
          { tag_name: 'hub-index-new', draft: false, published_at: '2026-02-01T00:00:00Z', assets: [{ id: 1, name: 'manifest.json' }, { id: 2, name: 'hub-index.json' }] },
          { tag_name: 'hub-index-draft', draft: true, published_at: null, assets: [{ id: 4, name: 'manifest.json' }] },
          { tag_name: 'hub-index-malformed', draft: false, published_at: 'later', assets: 'none' }
        ]
      ]
    }
  ])('discovers the most recently published hub-index release when latest is $latest', async ({ latest, pages }) => {
    const { manifest, bytes } = await publish(pub, '2026-02-01T00:00:00Z');
    const fetchImpl = ((url: string | URL) => {
      const u = String(url);
      const page = /\/releases\?per_page=100&page=(\d+)$/.exec(u);
      if (u.endsWith('/releases/latest')) {
        return Promise.resolve(Response.json({
          tag_name: latest, draft: false, assets: [{ id: 1, name: 'manifest.json' }, { id: 2, name: 'hub-index.json' }]
        }));
      }
      if (page) {
        return Promise.resolve(Response.json(pages[Number(page[1]) - 1] ?? []));
      }
      if (u.endsWith('/assets/1')) {
        return Promise.resolve(Response.json(manifest));
      }
      return Promise.resolve(u.endsWith('/assets/2') ? new Response(bytes) : new Response('not found', { status: 404 }));
    }) as typeof fetch;

    await expect(pullHubIndex({ from: 'github:Owner/hub', store, fetchImpl })).resolves.toMatchObject({
      from: 'github:Owner/hub@hub-index-new'
    });
  });

  it('reports a GitHub repository without hub-index releases', async () => {
    const fetchImpl = ((url: string | URL) => Promise.resolve(String(url).endsWith('/releases/latest')
      ? new Response('not found', { status: 404 })
      : Response.json([]))) as typeof fetch;
    await expect(pullHubIndex({ from: 'github:Owner/hub', store, fetchImpl })).rejects.toMatchObject({ code: 'FETCH_FAILED' });
  });

  it('uses separate credentials for HTTPS downloads and GitHub attestation', async () => {
    const { manifest, bytes } = await publish(pub, '2026-01-01T00:00:00Z');
    const fetchImpl: typeof fetch = async (url, init) => {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer artifact');
      return isManifestRequest(url) ? Response.json(manifest) : new Response(bytes);
    };
    const result = await pullHubIndex({
      from: 'https://artifacts.example/index', store, fetchImpl, token: 'artifact',
      verifyAttestationRepo: 'Owner/hub', attestationToken: 'github',
      processExecutor: {
        execFile: async (_file, _args, options) => {
          expect(options?.env?.GH_TOKEN).toBe('github');
          return { stdout: '', stderr: '' };
        }
      }
    });
    expect(result.attestationVerified).toBe(true);
  });

  it('cancels a response that exceeds the manifest limit without a content length', async () => {
    let cancelled = false;
    const fetchImpl: typeof fetch = async () => new Response(new ReadableStream({
      start: (controller) => {
        controller.enqueue(new Uint8Array(1024 * 1024 + 1));
      },
      cancel: () => {
        cancelled = true;
      }
    }));
    await expect(pullHubIndex({
      from: 'https://artifacts.example/index', store, fetchImpl
    })).rejects.toMatchObject({ code: 'FETCH_FAILED' });
    expect(cancelled).toBe(true);
  }, 1000);
});
