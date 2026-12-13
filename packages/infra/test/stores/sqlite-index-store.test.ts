import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DatabaseSync,
} from 'node:sqlite';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import {
  harvest,
} from '../../src/harvest/harvester';
import {
  TernlightEmbeddingProvider,
} from '../../src/search/embedding/ternlight-embedding-provider';
import {
  PrimitiveIndex,
} from '../../src/search/primitive-index';
import {
  SqliteSearchIndex,
} from '../../src/search/sqlite-search-index';
import {
  clearIndexCache,
  loadIndex,
  openSearchIndex,
  saveIndex,
  searchIndexFiles,
} from '../../src/stores/json-index-store';
import {
  isSqliteFile,
  loadIndexSqlite,
  saveIndexSqlite,
} from '../../src/stores/sqlite-index-store';
import {
  createFixtureBundles,
  FakeBundleProvider,
} from '../fixtures/primitive-index';

describe('sqlite index store', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'primitive-index-sqlite-'));
    file = path.join(dir, 'primitive-index.v2.sqlite');
  });

  afterEach(() => {
    // Cached SQLite handles would block removing the directory on Windows.
    clearIndexCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('loads an i8 dual-embedding index exactly as the JSON store does', async () => {
    const prims = await harvest(new FakeBundleProvider(createFixtureBundles()));
    const idx = await PrimitiveIndex.buildFromPrimitives(prims, {
      embeddings: new TernlightEmbeddingProvider(), embeddingStrategy: 'dual', vectorEncoding: 'i8',
      hubId: 'hub-a', sourceRevision: 'rev-1', sourceRevisions: { 'source-a': 'sha-a' }
    });
    const prim = idx.all()[0];
    const shortlist = idx.createShortlist('persisted');
    idx.addToShortlist(shortlist.id, prim.id);

    const jsonFile = path.join(dir, 'primitive-index.v2.json');
    saveIndex(idx, jsonFile);
    saveIndexSqlite(idx, file);
    const loaded = loadIndexSqlite(file);

    expect(JSON.stringify(loaded.toJSON())).toBe(JSON.stringify(loadIndex(jsonFile).toJSON()));
    expect(loaded.search({ q: 'rust', limit: 5 }).hits.map((h) => h.primitive.id))
      .toStrictEqual(idx.search({ q: 'rust', limit: 5 }).hits.map((h) => h.primitive.id));
  });

  it('round-trips a schema-1 index without embeddings', async () => {
    const prims = await harvest(new FakeBundleProvider(createFixtureBundles()));
    const idx = PrimitiveIndex.fromPrimitives(prims);

    saveIndexSqlite(idx, file);

    expect(loadIndexSqlite(file).toJSON()).toEqual(idx.toJSON());
  });

  it('stores content shared by several bundle versions once', async () => {
    const prims = await harvest(new FakeBundleProvider(createFixtureBundles()));
    const nextVersion = prims.map((p) => ({ ...p, id: `${p.id}@next`, bundle: { ...p.bundle, bundleVersion: '9.0.0' } }));
    const idx = await PrimitiveIndex.buildFromPrimitives([...prims, ...nextVersion], {
      embeddings: new TernlightEmbeddingProvider(), embeddingStrategy: 'dual', vectorEncoding: 'i8'
    });

    saveIndexSqlite(idx, file);
    const db = new DatabaseSync(file, { readOnly: true });
    const contents = db.prepare('SELECT count(*) AS n FROM contents').get() as { n: number };
    db.close();

    expect(contents.n).toBe(prims.length);
    expect(JSON.stringify(loadIndexSqlite(file).toJSON())).toBe(JSON.stringify(idx.toJSON()));
  });

  it('replaces an existing file atomically without leaving temporary files', async () => {
    const idx = PrimitiveIndex.fromPrimitives(await harvest(new FakeBundleProvider(createFixtureBundles())));

    saveIndexSqlite(idx, file);
    saveIndexSqlite(idx, file);

    expect(loadIndexSqlite(file).stats().primitives).toBe(idx.stats().primitives);
    expect(fs.readdirSync(dir)).toStrictEqual([path.basename(file)]);
  });

  it('rejects a database that is not a primitive index', () => {
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE unrelated (x INTEGER)');
    db.close();

    expect(() => loadIndexSqlite(file)).toThrow(/not a primitive-index SQLite file/);
  });

  it('opens either format by content, querying SQLite in place', async () => {
    const idx = PrimitiveIndex.fromPrimitives(await harvest(new FakeBundleProvider(createFixtureBundles())));
    const jsonFile = path.join(dir, 'primitive-index.v2.json');
    // Published files keep the JSON name whatever their format.
    const sqliteFile = path.join(dir, 'published', 'primitive-index.v2.json');
    saveIndex(idx, jsonFile);
    saveIndexSqlite(idx, sqliteFile);

    const fromSqlite = openSearchIndex(sqliteFile);
    const fromJson = openSearchIndex(jsonFile);

    expect(fromSqlite).toBeInstanceOf(SqliteSearchIndex);
    expect(fromJson).toBeInstanceOf(PrimitiveIndex);
    expect(openSearchIndex(sqliteFile)).toBe(fromSqlite);
    const ranked = (index: typeof fromJson): unknown => index.search({ q: 'rust' }).hits.map((h) => [h.primitive.id, h.score]);
    expect(ranked(fromSqlite)).toStrictEqual(ranked(fromJson));
    expect(loadIndex(sqliteFile).toJSON()).toEqual(idx.toJSON());
    clearIndexCache();
    expect(() => fromSqlite.get('any')).toThrow();
  });

  it.each(['json', 'sqlite'])('searches a %s base and a SQLite overlay as one index', async (baseFormat) => {
    const prims = await harvest(new FakeBundleProvider(createFixtureBundles()));
    const opts = { embeddings: new TernlightEmbeddingProvider(), embeddingStrategy: 'dual' as const, vectorEncoding: 'i8' as const };
    const build = (keep: (sourceId: string) => boolean): Promise<PrimitiveIndex> =>
      PrimitiveIndex.buildFromPrimitives(prims.filter((p) => keep(p.bundle.sourceId)), opts);
    const baseFile = path.join(dir, `base.${baseFormat}`);
    const overlayFile = path.join(dir, 'overlay.sqlite');
    saveIndex(await build((id) => id !== 'github-def'), baseFile);
    saveIndex(await build((id) => id === 'github-def'), overlayFile);
    // Saved vectors are quantized, so compare with the union as saved.
    saveIndex(await build(() => true), file);
    const union = openSearchIndex(file);
    const [vector] = await opts.embeddings.embed(['rust']);
    const query = { q: 'rust', ranking: 'multi' as const, queryEmbeddings: { metadata: vector, body: vector }, limit: 50 };
    const ranked = (hits: { primitive: { id: string }; score: number }[]): unknown =>
      hits.map((h) => [h.primitive.id, h.score]).toSorted();

    const result = searchIndexFiles([baseFile, overlayFile], query);

    expect(isSqliteFile(overlayFile)).toBe(true);
    expect(result.total).toBe(union.search(query).total);
    expect(ranked(result.hits)).toStrictEqual(ranked(union.search(query).hits));
    expect(result.facets).toStrictEqual(union.search(query).facets);
  });
});
