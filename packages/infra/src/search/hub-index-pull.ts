/**
 * Install a search index published by a Hub instead of harvesting it locally.
 *
 * A Hub publication is a `manifest.json` plus the index file it describes, and
 * optionally an equivalent SQLite `searchDb` that clients with `node:sqlite`
 * download instead and query in place. The manifest is read first; the index
 * is downloaded only when its digest differs
 * from the installed one and its generation is newer. The download is checked
 * against the manifest (size, SHA-256, identity, profile, embedding model)
 * before it is written atomically into the shared index cache, where
 * `index search` and the extension find it. A pull pins the profile so the
 * published index wins over locally harvested ones until it is unpinned.
 * @module search/hub-index-pull
 */
import {
  createHash,
  randomUUID,
} from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  setTimeout as delay,
} from 'node:timers/promises';
import type {
  ProcessExecutor,
} from '@ai-primitives-hub/core';
import type {
  AppStoragePrimitiveIndexStore,
  PublishedIndexEntry,
} from '../storage/primitive-index-store';
import {
  isSqliteAvailable,
  isSqliteFile,
} from '../stores/sqlite-index-store';
import {
  TernlightEmbeddingProvider,
} from './embedding/ternlight-embedding-provider';
import {
  PrimitiveIndex,
} from './primitive-index';
import {
  openSqliteIndex,
  type SqliteSearchIndex,
} from './sqlite-search-index';

export const HUB_INDEX_KIND = 'ai-primitives-hub/hub-index';
export const HUB_INDEX_SCHEMA = 1;
/** Tag prefix of GitHub releases that carry a Hub index publication. */
export const HUB_INDEX_RELEASE_PREFIX = 'hub-index-';
const KNOWN_PROFILES = new Set(['bm25-v1', 'ternlight-single-v1', 'ternlight-dual-v1']);
const MAX_INDEX_BYTES = 256 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 120_000;
const MANIFEST_FILE = 'manifest.json';

/** A published index file. */
export interface HubIndexArtifact { name: string; size: number; sha256: string }

/** Publication manifest written next to a published index. */
export interface HubIndexManifest {
  kind: string;
  schemaVersion: number;
  hubId: string;
  scope?: string;
  generation: string;
  snapshotDigest?: string;
  indexDigest: string;
  sourceRevision: string;
  searchProfileId: string;
  embeddings?: { provider?: string; dim?: number; model?: string | { package: string; version: string } } | null;
  totals?: { primitives: number; bundles: number };
  file: HubIndexArtifact;
  /** The same index as a SQLite file, preferred by clients that can query it in place. */
  searchDb?: HubIndexArtifact;
  harvester?: { repository?: string; commit?: string };
}

export class HubIndexPullError extends Error {
  public constructor(
    public readonly code:
      | 'INVALID_SOURCE'
      | 'FETCH_FAILED'
      | 'INVALID_MANIFEST'
      | 'ATTESTATION_FAILED'
      | 'MODEL_MISMATCH'
      | 'ROLLBACK_REFUSED'
      | 'INTEGRITY_FAILED',
    message: string
  ) {
    super(message);
    this.name = 'HubIndexPullError';
  }
}

export interface HubIndexPullOptions {
  /** Local directory, https base URL, or `github:OWNER/REPO[@TAG]`. */
  from: string;
  /** Canonical hub namespace to install under; defaults to the manifest hubId. */
  hubId?: string;
  store: AppStoragePrimitiveIndexStore;
  /** Credential for downloading from the requested artifact source only. */
  token?: string;
  /** GitHub credential for attestation verification only. */
  attestationToken?: string;
  /** Embedding model the local client embeds queries with, e.g. `@ternlight/mini@0.1.1`. */
  localModel?: string;
  /** Verify the manifest's build provenance with `gh attestation verify --repo <repo>`. */
  verifyAttestationRepo?: string;
  processExecutor?: ProcessExecutor;
  allowRollback?: boolean;
  /** Pin the profile so the published index wins over harvested ones (default true). */
  pin?: boolean;
  fetchImpl?: typeof fetch;
  /** GitHub REST API base for `github:` sources. */
  githubApiUrl?: string;
  now?: () => Date;
}

export interface HubIndexPullResult {
  status: 'installed' | 'up-to-date';
  hubId: string;
  path: string;
  manifest: HubIndexManifest;
  /** Resolved location (for `github:` sources, includes the release tag). */
  from: string;
  attestationVerified: boolean;
  pinned: boolean;
  warnings: string[];
}

interface Location {
  label: string;
  read(name: string, maxBytes: number): Promise<Buffer>;
}

// eslint-disable-next-line @typescript-eslint/naming-convention -- GitHub REST field
interface GithubRelease { tag_name: string; draft: boolean; published_at?: string | null; assets: { id: number; name: string; size: number }[] }

const MAX_RELEASE_PAGES = 10;

const sha256 = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex');

/**
 * Normalize a manifest model (string or `{package, version}`) to `package@version`.
 * @param model Manifest embeddings model.
 */
export function manifestModelName(model: unknown): string | undefined {
  if (typeof model === 'string' && model.length > 0) {
    return model;
  }
  if (model && typeof model === 'object') {
    const { package: pkg, version } = model as { package?: unknown; version?: unknown };
    if (typeof pkg === 'string' && typeof version === 'string') {
      return `${pkg}@${version}`;
    }
  }
  return undefined;
}

function checkArtifact(label: string, file: Partial<HubIndexArtifact> | undefined, problems: string[]): void {
  if (!file || typeof file.name !== 'string' || !/^[\w.-]+$/u.test(file.name)
    || ['.', '..', MANIFEST_FILE].includes(file.name)) {
    problems.push(`${label} name is not a plain file name`);
  }
  if (!Number.isInteger(file?.size) || (file?.size ?? 0) <= 0 || (file?.size ?? 0) > MAX_INDEX_BYTES) {
    problems.push(`${label} size is invalid`);
  }
  if (!/^[0-9a-f]{64}$/u.test(file?.sha256 ?? '')) {
    problems.push(`${label} sha256 is invalid`);
  }
}

/**
 * Validate a publication manifest; throws listing every problem.
 * @param manifest Parsed `manifest.json`.
 */
export function validateHubIndexManifest(manifest: unknown): asserts manifest is HubIndexManifest {
  const m = manifest as Partial<HubIndexManifest> | null;
  const problems: string[] = [];
  if (m?.kind !== HUB_INDEX_KIND) {
    problems.push(`kind is not ${HUB_INDEX_KIND}`);
  }
  if (m?.schemaVersion !== HUB_INDEX_SCHEMA) {
    problems.push(`unsupported schemaVersion ${String(m?.schemaVersion)}`);
  }
  if (typeof m?.hubId !== 'string' || m.hubId.length === 0) {
    problems.push('hubId is missing');
  }
  if (typeof m?.generation !== 'string' || Number.isNaN(Date.parse(m.generation))) {
    problems.push('generation is not a timestamp');
  }
  if (!/^sha256:[0-9a-f]{64}$/u.test(m?.indexDigest ?? '')) {
    problems.push('indexDigest is invalid');
  }
  if (typeof m?.sourceRevision !== 'string' || m.sourceRevision.length === 0) {
    problems.push('sourceRevision is missing');
  }
  if (!KNOWN_PROFILES.has(m?.searchProfileId ?? '')) {
    problems.push(`unknown search profile ${String(m?.searchProfileId)}`);
  }
  checkArtifact('file', m?.file, problems);
  if (m?.searchDb !== undefined) {
    checkArtifact('searchDb', m.searchDb, problems);
  }
  if (problems.length > 0) {
    throw new HubIndexPullError('INVALID_MANIFEST', `Invalid Hub index manifest: ${problems.join('; ')}`);
  }
}

async function readBody(response: Response, label: string, maxBytes: number): Promise<Buffer> {
  if (!response.ok) {
    await response.body?.cancel();
    throw new HubIndexPullError('FETCH_FAILED', `GET ${label} failed: HTTP ${String(response.status)}`);
  }
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > maxBytes) {
    await response.body?.cancel();
    throw new HubIndexPullError('FETCH_FAILED', `${label} is larger than ${String(maxBytes)} bytes`);
  }
  const reader = response.body?.getReader();
  if (!reader) {
    return Buffer.alloc(0);
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      const value: unknown = chunk.value;
      if (!(value instanceof Uint8Array)) {
        throw new HubIndexPullError('FETCH_FAILED', `GET ${label} did not return binary data`);
      }
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw new HubIndexPullError('FETCH_FAILED', `${label} is larger than ${String(maxBytes)} bytes`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, length);
  } finally {
    reader.releaseLock();
  }
}

async function githubLocation(spec: string, opts: HubIndexPullOptions, fetchImpl: typeof fetch): Promise<Location> {
  const match = /^github:([\w.-]+)\/([\w.-]+)(?:@([\w.-]+))?$/u.exec(spec);
  if (!match) {
    throw new HubIndexPullError('INVALID_SOURCE', `Invalid GitHub source "${spec}"; expected github:OWNER/REPO[@TAG]`);
  }
  const [, owner, repo, tag] = match;
  const api = (opts.githubApiUrl ?? 'https://api.github.com').replace(/\/+$/u, '');
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {})
  };
  let release: GithubRelease | undefined;
  const readJson = async (route: string, label: string): Promise<unknown> =>
    JSON.parse((await readBody(await fetchImpl(`${api}/repos/${owner}/${repo}${route}`, { headers }), label, 16 * 1024 * 1024)).toString('utf8'));
  const isIndexRelease = (r: unknown): r is GithubRelease => {
    const candidate = r as Partial<GithubRelease> | null;
    return typeof candidate?.tag_name === 'string' && candidate.draft !== true
      && candidate.tag_name.startsWith(HUB_INDEX_RELEASE_PREFIX)
      && Array.isArray(candidate.assets) && candidate.assets.some((a) => a.name === MANIFEST_FILE);
  };
  if (tag) {
    release = await readJson(`/releases/tags/${tag}`, `release ${tag}`) as GithubRelease;
  } else {
    // Hub repositories usually mark the newest index release as latest; otherwise scan by publication
    // time, because the release list is ordered by creation (target commit) time.
    const latest = await readJson('/releases/latest', `latest release of ${owner}/${repo}`).catch(() => undefined);
    if (isIndexRelease(latest)) {
      release = latest;
    }
    for (let page = 1; !release && page <= MAX_RELEASE_PAGES; page++) {
      const releases = await readJson(`/releases?per_page=100&page=${String(page)}`, `releases of ${owner}/${repo}`);
      if (!Array.isArray(releases)) {
        break;
      }
      const candidates = releases.filter((r) => isIndexRelease(r));
      if (candidates.length > 0 || releases.length < 100) {
        release = candidates.reduce<GithubRelease | undefined>(
          (best, r) => (best && (best.published_at ?? '') >= (r.published_at ?? '') ? best : r), undefined);
        break;
      }
    }
  }
  if (!release) {
    throw new HubIndexPullError('FETCH_FAILED', `No ${HUB_INDEX_RELEASE_PREFIX}* release with a ${MANIFEST_FILE} asset in ${owner}/${repo}`);
  }
  const found = release;
  return {
    label: `github:${owner}/${repo}@${found.tag_name}`,
    read: async (name, maxBytes) => {
      const asset = found.assets.find((a) => a.name === name);
      if (!asset) {
        throw new HubIndexPullError('FETCH_FAILED', `Release ${found.tag_name} has no asset ${name}`);
      }
      const response = await fetchImpl(`${api}/repos/${owner}/${repo}/releases/assets/${String(asset.id)}`, {
        headers: { ...headers, accept: 'application/octet-stream' },
        redirect: 'follow'
      });
      return readBody(response, name, maxBytes);
    }
  };
}

async function resolveLocation(opts: HubIndexPullOptions): Promise<Location> {
  const fetchImpl: typeof fetch = (input, init) => (opts.fetchImpl ?? fetch)(input, {
    ...init,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  const { from } = opts;
  if (from.startsWith('github:')) {
    return githubLocation(from, opts, fetchImpl);
  }
  if (/^https:\/\//u.test(from)) {
    const base = from.endsWith('/') ? from : `${from}/`;
    return {
      label: from,
      read: async (name, maxBytes) => {
        const url = new URL(name, base);
        const response = await fetchImpl(url, {
          headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {},
          redirect: 'follow'
        });
        return readBody(response, url.href, maxBytes);
      }
    };
  }
  if (/^[a-z][\w+.-]*:\/\//iu.test(from)) {
    throw new HubIndexPullError('INVALID_SOURCE', 'Only local directories, https URLs and github:OWNER/REPO[@TAG] are supported');
  }
  const dir = path.resolve(from);
  return {
    label: dir,
    read: async (name, maxBytes) => {
      const file = path.join(dir, name);
      try {
        const stat = await fs.stat(file);
        if (stat.size > maxBytes) {
          throw new HubIndexPullError('FETCH_FAILED', `${file} is larger than ${String(maxBytes)} bytes`);
        }
        return await fs.readFile(file);
      } catch (error) {
        if (error instanceof HubIndexPullError) {
          throw error;
        }
        throw new HubIndexPullError('FETCH_FAILED', `Cannot read ${file}: ${(error as Error).message}`);
      }
    }
  };
}

async function writeAtomic(file: string, content: Buffer | string, verify?: (tmp: string) => Promise<void>): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${String(process.pid)}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(tmp, content);
    await verify?.(tmp);
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

async function withPublicationLock<T>(statePath: string, update: () => Promise<T>): Promise<T> {
  const lock = `${statePath}.lock`;
  await fs.mkdir(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      await fs.mkdir(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Index publication lock is busy: ${lock}. If no pull or unpin is running, remove the empty lock directory and retry.`);
      }
      await delay(25);
    }
  }
  try {
    return await update();
  } finally {
    await fs.rmdir(lock);
  }
}

async function verifyAttestation(bytes: Buffer, repo: string, opts: HubIndexPullOptions): Promise<void> {
  if (!opts.processExecutor) {
    throw new HubIndexPullError('ATTESTATION_FAILED', 'Attestation verification needs a process executor to run gh');
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-index-attest-'));
  const file = path.join(dir, MANIFEST_FILE);
  try {
    await fs.writeFile(file, bytes);
    await opts.processExecutor.execFile('gh', ['attestation', 'verify', file, '--repo', repo], {
      env: opts.attestationToken ? { GH_TOKEN: opts.attestationToken } : {},
      timeoutMs: 120_000
    });
  } catch (error) {
    const detail = (error as { stderr?: string }).stderr?.trim() || (error as Error).message;
    throw new HubIndexPullError('ATTESTATION_FAILED', `The manifest has no valid build provenance from ${repo}: ${detail}`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function checkManifestModel(manifest: HubIndexManifest, localModel: string | undefined, warnings: string[]): void {
  if (!manifest.embeddings) {
    return;
  }
  const model = manifestModelName(manifest.embeddings.model);
  if (!model) {
    warnings.push('the manifest does not name its embedding model; query embeddings may not match');
    return;
  }
  if (localModel && model !== localModel) {
    throw new HubIndexPullError('MODEL_MISMATCH', `Embedding model mismatch: the index uses ${model}, this client ${localModel}`);
  }
}

async function checkIndex(file: string, artifact: HubIndexArtifact, manifest: HubIndexManifest, localModel: string | undefined): Promise<void> {
  const bytes = await fs.readFile(file);
  if (bytes.length !== artifact.size) {
    throw new HubIndexPullError('INTEGRITY_FAILED', `Size mismatch: expected ${String(artifact.size)}, got ${String(bytes.length)}`);
  }
  if (sha256(bytes) !== artifact.sha256) {
    throw new HubIndexPullError('INTEGRITY_FAILED', 'SHA-256 mismatch: the index does not match its manifest');
  }
  let index: PrimitiveIndex | SqliteSearchIndex;
  try {
    index = isSqliteFile(file) ? openSqliteIndex(file) : PrimitiveIndex.fromJSON(JSON.parse(bytes.toString('utf8')));
  } catch (error) {
    throw new HubIndexPullError('INTEGRITY_FAILED', `Cannot load the published primitive index: ${(error as Error).message}`);
  }
  try {
    checkIdentity(index, manifest, localModel);
  } finally {
    if (!(index instanceof PrimitiveIndex)) {
      index.close();
    }
  }
}

function checkIdentity(index: PrimitiveIndex | SqliteSearchIndex, manifest: HubIndexManifest, localModel: string | undefined): void {
  const { hubId, sourceRevision, searchProfileId, embeddingsMeta } = index.getSearchMetadata();
  const profile = searchProfileId ?? 'bm25-v1';
  if (hubId !== manifest.hubId || sourceRevision !== manifest.sourceRevision || profile !== manifest.searchProfileId) {
    throw new HubIndexPullError('INTEGRITY_FAILED', 'The index identity (hubId, sourceRevision, searchProfileId) does not match its manifest');
  }
  if (profile !== 'bm25-v1') {
    const provider = new TernlightEmbeddingProvider();
    const model = localModel ?? provider.model;
    if (embeddingsMeta?.model && embeddingsMeta.model !== model) {
      throw new HubIndexPullError('MODEL_MISMATCH', `Embedding model mismatch: the index uses ${embeddingsMeta.model}, this client ${model}`);
    }
    const strategy = profile === 'ternlight-dual-v1' ? 'dual' : 'single';
    const streams = strategy === 'dual' ? ['metadata', 'body'] : ['combined'];
    const declared = manifest.embeddings;
    if (!embeddingsMeta || !declared || !embeddingsMeta.model
      || embeddingsMeta.model !== manifestModelName(declared.model)
      || embeddingsMeta.provider !== declared.provider
      || embeddingsMeta.dim !== declared.dim || embeddingsMeta.dim !== provider.dim
      || embeddingsMeta.embeddingStrategy !== strategy
      || !index.hasCompleteEmbeddings(streams, provider.dim)) {
      throw new HubIndexPullError('INTEGRITY_FAILED', 'The index embeddings do not match the manifest or search profile');
    }
  }
}

/**
 * Install the published index when it is new, and pin it.
 * @param opts Pull options.
 */
export async function pullHubIndex(opts: HubIndexPullOptions): Promise<HubIndexPullResult> {
  const location = await resolveLocation(opts);
  const manifestBytes = await location.read(MANIFEST_FILE, 1024 * 1024);
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    throw new HubIndexPullError('INVALID_MANIFEST', 'manifest.json is not valid JSON');
  }
  validateHubIndexManifest(manifest);
  const warnings: string[] = [];
  checkManifestModel(manifest, opts.localModel, warnings);

  let attestationVerified = false;
  if (opts.verifyAttestationRepo) {
    await verifyAttestation(manifestBytes, opts.verifyAttestationRepo, opts);
    attestationVerified = true;
  }

  const hubId = opts.hubId ?? manifest.hubId;
  const pin = opts.pin ?? true;
  const { store } = opts;
  const profileId = manifest.searchProfileId;
  const artifact = manifest.searchDb && isSqliteAvailable() ? manifest.searchDb : manifest.file;
  const statePath = store.getPublishedStatePath(hubId);
  const target = store.getPublishedIndexPath(hubId, profileId, artifact.sha256);
  const sameArtifact = (entry: PublishedIndexEntry | undefined): boolean =>
    entry?.fileSha256 === artifact.sha256 && entry.sourceRevision === manifest.sourceRevision;
  const checkRollback = (entry: PublishedIndexEntry | undefined): void => {
    if (entry && !sameArtifact(entry)
      && (entry.fileSha256 !== undefined || entry.indexDigest !== manifest.indexDigest)
      && Date.parse(manifest.generation) <= Date.parse(entry.generation) && opts.allowRollback !== true) {
      throw new HubIndexPullError(
        'ROLLBACK_REFUSED',
        `Refusing to replace generation ${entry.generation} with older or equal ${manifest.generation}; pass --allow-rollback to accept it`
      );
    }
  };
  const previous = (await store.readPublishedState(hubId)).profiles[profileId];
  checkRollback(previous);
  let cached = false;
  try {
    await checkIndex(target, artifact, manifest, opts.localModel);
    cached = true;
  } catch (error) {
    if (!(error instanceof HubIndexPullError && error.code === 'INTEGRITY_FAILED')
      && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }

  if (!cached) {
    const bytes = await location.read(artifact.name, artifact.size);
    await writeAtomic(target, bytes, async (file) => checkIndex(file, artifact, manifest, opts.localModel));
  }
  const status = await withPublicationLock(statePath, async () => {
    const state = await store.readPublishedState(hubId);
    const installed = state.profiles[profileId];
    checkRollback(installed);
    const unchanged = cached && installed !== undefined && sameArtifact(installed);
    if (!unchanged || installed.pinned !== pin || Date.parse(manifest.generation) > Date.parse(installed.generation)) {
      const keepGeneration = installed !== undefined && sameArtifact(installed)
        && Date.parse(installed.generation) > Date.parse(manifest.generation);
      state.profiles[profileId] = {
        indexDigest: manifest.indexDigest,
        fileSha256: artifact.sha256,
        generation: keepGeneration ? installed.generation : manifest.generation,
        sourceRevision: manifest.sourceRevision,
        pinned: pin,
        installedAt: (opts.now ?? (() => new Date()))().toISOString(),
        from: location.label
      };
      await writeAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`);
    }
    return unchanged ? 'up-to-date' : 'installed';
  });
  return { status, hubId, path: target, manifest, from: location.label, attestationVerified, pinned: pin, warnings };
}

/**
 * Unpin published indexes so locally harvested ones are preferred again.
 * @param store Index store.
 * @param hubId Canonical hub identity.
 * @param profileIds Profiles to unpin; all when omitted.
 * @returns The profiles that were unpinned.
 */
export async function unpinHubIndex(
  store: AppStoragePrimitiveIndexStore,
  hubId: string,
  profileIds?: readonly string[]
): Promise<string[]> {
  const statePath = store.getPublishedStatePath(hubId);
  return withPublicationLock(statePath, async () => {
    const state = await store.readPublishedState(hubId);
    const unpinned: string[] = [];
    for (const [profileId, entry] of Object.entries(state.profiles)) {
      if (entry.pinned && (!profileIds || profileIds.includes(profileId))) {
        state.profiles[profileId] = { ...entry, pinned: false };
        unpinned.push(profileId);
      }
    }
    if (unpinned.length > 0) {
      await writeAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`);
    }
    return unpinned;
  });
}
