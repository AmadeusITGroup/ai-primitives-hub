/**
 * AppStorage-backed primitive-index location resolver.
 * @module storage/primitive-index-store
 */
import {
  createHash,
} from 'node:crypto';
import {
  createReadStream,
  type Dirent,
} from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {
  AppStorage,
  PrimitiveIndexKey,
  PrimitiveIndexStore,
} from '@ai-primitives-hub/core';

const INDEX_FILENAME = 'primitive-index.v2.json';
const PUBLISHED_STATE_FILENAME = 'published-index.json';

/** One search profile of an index installed from a Hub publication (`index pull`). */
export interface PublishedIndexEntry {
  /** Content digest from the publication manifest (`sha256:<hex>`). */
  indexDigest: string;
  /** Publication timestamp (ISO 8601); used to refuse rollbacks. */
  generation: string;
  /** Revision directory the index was installed under. */
  sourceRevision: string;
  /** Artifact checksum; older entries must be pulled again before they can be used. */
  fileSha256?: string;
  /** When true, `findLatestIndexPath` returns this index before any locally harvested one. */
  pinned: boolean;
  installedAt: string;
  /** Where the index was pulled from (directory, URL or `github:OWNER/REPO@TAG`). */
  from: string;
}

/** Per-hub record of indexes installed from Hub publications, keyed by search profile. */
export interface PublishedIndexState {
  profiles: Record<string, PublishedIndexEntry>;
}

/**
 * Convert an external identity into one safe, deterministic path segment.
 * @param value
 */
function safeSegment(value: string): string {
  const segment = value.trim()
    .replaceAll(/[^a-zA-Z0-9._-]/gu, '_')
    .replaceAll(/\.{2,}/gu, '_');
  return segment.length > 0 ? segment : '_';
}

function indexHubNamespaces(hubId: string, entries: Dirent[]): string[] {
  const normalized = hubId.trim();
  const base = normalized.replace(/-\d{6}$/u, '');
  const prefix = `${safeSegment(base)}-`;
  return entries
    .filter((entry) => entry.isDirectory() && (
      entry.name === safeSegment(base)
      || (entry.name.startsWith(prefix) && /^\d{6}$/u.test(entry.name.slice(prefix.length)))
    ))
    .map((entry) => entry.name);
}

/**
 * Resolves shared semantic index paths below an injected application cache.
 */
export class AppStoragePrimitiveIndexStore implements PrimitiveIndexStore {
  private readonly cacheRoot: string;
  private verifiedPublication?: { file: string; fingerprint: string };

  public constructor(storage: Pick<AppStorage, 'getPaths'>) {
    this.cacheRoot = storage.getPaths().cache;
  }

  private async resolvePublishedIndex(hubId: string, searchProfileId: string, entry: PublishedIndexEntry): Promise<string | undefined> {
    if (!entry.fileSha256) {
      return undefined;
    }
    const file = this.getPublishedIndexPath(hubId, searchProfileId, entry.fileSha256);
    const fingerprint = async (): Promise<string> => {
      const { dev, ino, size, mtimeNs, ctimeNs } = await fs.stat(file, { bigint: true });
      return [dev, ino, size, mtimeNs, ctimeNs].map(String).join(':');
    };
    try {
      const before = await fingerprint();
      if (this.verifiedPublication?.file === file && this.verifiedPublication.fingerprint === before) {
        return file;
      }
      const digest = createHash('sha256');
      for await (const chunk of createReadStream(file)) {
        if (!Buffer.isBuffer(chunk)) {
          throw new TypeError('Expected binary index bytes');
        }
        digest.update(chunk);
      }
      if (digest.digest('hex') !== entry.fileSha256 || await fingerprint() !== before) {
        return undefined;
      }
      this.verifiedPublication = { file, fingerprint: before };
      return file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
  }

  public getIndexPath(key: PrimitiveIndexKey): string {
    return path.join(
      this.cacheRoot,
      'indexes',
      safeSegment(key.hubId),
      safeSegment(key.sourceRevision),
      safeSegment(key.searchProfileId),
      INDEX_FILENAME
    );
  }

  /**
   * Path of the per-hub publication state (`published-index.json`).
   * @param hubId Stable (canonical) hub identity.
   */
  public getPublishedStatePath(hubId: string): string {
    return path.join(this.cacheRoot, 'indexes', safeSegment(hubId), PUBLISHED_STATE_FILENAME);
  }

  /**
   * Published bytes live outside the locally harvested revision namespace.
   * @param hubId
   * @param searchProfileId
   * @param sha256
   */
  public getPublishedIndexPath(hubId: string, searchProfileId: string, sha256: string): string {
    return path.join(path.dirname(this.getPublishedStatePath(hubId)), '.published',
      safeSegment(searchProfileId), safeSegment(sha256), INDEX_FILENAME);
  }

  /**
   * Local overlay of a pinned publication, outside the harvested revision namespace.
   * @param hubId Stable (canonical) hub identity.
   * @param searchProfileId Search profile of the publication.
   */
  public getOverlayIndexPath(hubId: string, searchProfileId: string): string {
    return path.join(path.dirname(this.getPublishedStatePath(hubId)), '.local',
      safeSegment(searchProfileId), 'primitive-index.sqlite');
  }

  /**
   * Read the publication state of a hub; an absent file is an empty state.
   * @param hubId Stable (canonical) hub identity.
   */
  public async readPublishedState(hubId: string): Promise<PublishedIndexState> {
    let raw: string;
    try {
      raw = await fs.readFile(this.getPublishedStatePath(hubId), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { profiles: {} };
      }
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !('profiles' in parsed)
      || !parsed.profiles || typeof parsed.profiles !== 'object' || Array.isArray(parsed.profiles)) {
      throw new Error(`Invalid published index state for hub ${hubId}`);
    }
    const profiles = parsed.profiles as Record<string, unknown>;
    for (const value of Object.values(profiles)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`Invalid published index state for hub ${hubId}`);
      }
      const entry = value as Record<string, unknown>;
      if (typeof entry.indexDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(entry.indexDigest)
        || typeof entry.generation !== 'string' || Number.isNaN(Date.parse(entry.generation))
        || typeof entry.sourceRevision !== 'string' || entry.sourceRevision.length === 0
        || (entry.fileSha256 !== undefined && (typeof entry.fileSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(entry.fileSha256)))
        || typeof entry.pinned !== 'boolean'
        || typeof entry.installedAt !== 'string' || typeof entry.from !== 'string') {
        throw new Error(`Invalid published index state for hub ${hubId}`);
      }
    }
    return parsed as PublishedIndexState;
  }

  /**
   * Resolve the pinned published index of a hub/profile pair, when it is still on disk.
   * @param hubId Stable (canonical) hub identity.
   * @param searchProfileId Search profile to load.
   */
  public async findPinnedIndexPath(hubId: string, searchProfileId: string): Promise<string | undefined> {
    const entry = (await this.readPublishedState(hubId)).profiles[searchProfileId];
    return entry?.pinned ? this.resolvePublishedIndex(hubId, searchProfileId, entry) : undefined;
  }

  /**
   * Find the best persisted revision for a hub/profile pair.
   * A pinned published index (see `index pull`) wins over harvested ones.
   * @param hubId Stable hub identity.
   * @param searchProfileId Search profile to load.
   * @param sourceIds Locally known source IDs used to reject incompatible snapshots.
   * @returns The best compatible index path, or undefined when none exists.
   */
  public async findLatestIndexPath(
    hubId: string,
    searchProfileId: string,
    sourceIds?: readonly string[]
  ): Promise<string | undefined> {
    const canonicalHub = hubId.trim().replace(/-\d{6}$/u, '');
    const publication = (await this.readPublishedState(canonicalHub)).profiles[searchProfileId];
    const pinned = publication?.pinned ? await this.resolvePublishedIndex(canonicalHub, searchProfileId, publication) : undefined;
    if (pinned !== undefined) {
      return pinned;
    }
    const indexesRoot = path.join(this.cacheRoot, 'indexes');
    let hubNamespaces: Dirent[];
    try {
      hubNamespaces = await fs.readdir(indexesRoot, { withFileTypes: true });
    } catch {
      return undefined;
    }

    const expectedSourceIds = sourceIds && new Set(sourceIds);
    const candidates: { file: string; mtimeMs: number; sourceOverlap: number; hasSourceRevisions: boolean }[] = [];
    for (const hubNamespace of indexHubNamespaces(hubId, hubNamespaces)) {
      const profileRoot = path.join(indexesRoot, safeSegment(hubNamespace));
      let revisions: Dirent[];
      try {
        revisions = await fs.readdir(profileRoot, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const revision of revisions.filter((entry) => entry.isDirectory())) {
        if (revision.name === '.published'
          || (!publication?.fileSha256 && publication && hubNamespace === safeSegment(canonicalHub)
            && revision.name === safeSegment(publication.sourceRevision))) {
          continue;
        }
        const file = path.join(profileRoot, revision.name, safeSegment(searchProfileId), INDEX_FILENAME);
        try {
          const raw = await fs.readFile(file, 'utf8');
          const index = JSON.parse(raw) as {
            sourceRevisions?: Record<string, unknown> | null;
            primitives?: { bundle?: { sourceId?: unknown } }[];
          };
          if (!Array.isArray(index.primitives) || index.primitives.length === 0) {
            continue;
          }
          const sourceOverlap = computeSnapshotSourceOverlap(index, expectedSourceIds);
          if (sourceOverlap < 0) {
            continue;
          }
          const stat = await fs.stat(file);
          candidates.push({
            file,
            mtimeMs: stat.mtimeMs,
            sourceOverlap,
            hasSourceRevisions: Boolean(index.sourceRevisions && typeof index.sourceRevisions === 'object' && Object.keys(index.sourceRevisions).length > 0)
          });
        } catch {
          // Ignore malformed or concurrently removed snapshots.
        }
      }
    }
    const local = candidates
      .toSorted((a, b) =>
        b.sourceOverlap - a.sourceOverlap
        || Number(b.hasSourceRevisions) - Number(a.hasSourceRevisions)
        || b.mtimeMs - a.mtimeMs
      )[0]?.file;
    return local ?? (publication && !publication.pinned
      ? this.resolvePublishedIndex(canonicalHub, searchProfileId, publication)
      : undefined);
  }
}

function computeSnapshotSourceOverlap(
  index: {
    sourceRevisions?: Record<string, unknown> | null;
    primitives?: { bundle?: { sourceId?: unknown } }[];
  },
  expectedSourceIds: ReadonlySet<string> | undefined
): number {
  if (!expectedSourceIds) {
    return 0;
  }
  const indexedSourceIds = new Set<string>();
  if (index.sourceRevisions && typeof index.sourceRevisions === 'object') {
    for (const sourceId of Object.keys(index.sourceRevisions)) {
      indexedSourceIds.add(sourceId);
    }
  }
  for (const primitive of index.primitives ?? []) {
    if (typeof primitive.bundle?.sourceId === 'string') {
      indexedSourceIds.add(primitive.bundle.sourceId);
    }
  }
  const overlap = [...indexedSourceIds].filter((sourceId) => expectedSourceIds.has(sourceId)).length;
  return overlap === 0 ? -1 : overlap;
}
