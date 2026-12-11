/**
 * Install record format 3.0.0: shared types and constants.
 *
 * One record file holds every bundle installed at one level, keyed by bundle id
 * and then by tool, so the CLI and the extension share it. The JSON Schema ships
 * as `public/schemas/install-record.schema.json`. Unknown fields are kept.
 * @module domain/install/record-types
 */
import * as path from 'node:path';
import type {
  TargetType,
} from './target';
import type {
  RepositoryCommitMode,
} from './types';

/** Record format version written by this release. */
export const RECORD_FORMAT_VERSION = '3.0.0';

/** Major version this release reads and writes. */
export const RECORD_FORMAT_MAJOR = 3;

/** `$schema` URL written into every record. */
export const RECORD_SCHEMA_URL = 'https://github.com/AmadeusITGroup/ai-primitives-hub/schemas/lockfile.schema.json';

/** Committed repository record, at the git root. */
export const RECORD_FILE_NAME = 'ai-primitives-hub.lock.json';

/** Local-only repository record, at the git root and listed in `.git/info/exclude`. */
export const LOCAL_RECORD_FILE_NAME = 'ai-primitives-hub.local.lock.json';

/** Both repository record file names, committed first. */
export const RECORD_FILE_NAMES = [RECORD_FILE_NAME, LOCAL_RECORD_FILE_NAME] as const;

/** The one user-level install record per machine, in the user config folder. */
export const USER_RECORD_FILE_NAME = 'ai-primitives-hub.user.lock.json';

/** Largest record file accepted, in bytes. */
export const RECORD_MAX_BYTES = 10 * 1024 * 1024;

/** Keys refused at any depth because they could change an object's prototype. */
export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** Pattern every tool key and `sourceType` must match to be read. */
export const RECORD_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

/** Tool key for migrated entries whose tool could not be identified. */
export const UNKNOWN_TOOL_NAME = 'unknown';

/** User-record field holding when the old user lockfile was imported; once set, it is not imported again. */
export const IMPORTED_USER_LOCKFILE_FIELD = 'importedUserLockfileAt';

/** Level a record belongs to. */
export type RecordLevel = 'repository' | 'user';

/**
 * Tool key of a {@link ToolEntry}. Readers keep any key matching
 * {@link RECORD_NAME_PATTERN}, so other values can appear on read.
 */
export type RecordToolName = TargetType | typeof UNKNOWN_TOOL_NAME;

/** One file a tool entry wrote. */
export interface RecordedFile {
  /** Path relative to the entry's `root` (default: the level root), with forward slashes. */
  path: string;
  /** `sha256:` plus 64 lowercase hex digits of the bytes on disk. */
  checksum: string;
  /** Path of the file inside the bundle. */
  sourcePath?: string;
  /** File mode such as `0755`, only when not the default. */
  mode?: string;
  [key: string]: unknown;
}

/** One Agent Plugin (a `plugin.json` folder) a tool entry installed; its files are also in `files`. */
export interface RecordedPlugin {
  name: string;
  version?: string;
  /** `sha256:` of the plugin manifest. */
  manifestDigest?: string;
  /** Plugin folder, relative like `files[].path`. */
  root: string;
  /** Skill folders the plugin projects. */
  skills?: string[];
  /** Names of the MCP servers the plugin projects, as in `mcpServers[].name`. */
  mcpServers?: string[];
  [key: string]: unknown;
}

/**
 * One MCP server a tool entry owns. The definition stays in the tool's own MCP
 * file; `${env:VAR}` stays unresolved and no secret is recorded.
 */
export interface RecordedMcpServer {
  /** The tool's MCP file, such as `.vscode/mcp.json`. */
  config: string;
  /** Server name in that file. */
  name: string;
  /** Bundle item the server came from. */
  item?: string;
  /** `sha256:` of the server definition as written. */
  checksum?: string;
  [key: string]: unknown;
}

/**
 * A file a bundle ships but does not install, because the user chose to keep
 * the file in place: their own, or another bundle's. Install, update and
 * replay leave it alone until the user replaces it (`--force`).
 */
export interface DeclinedFile {
  /** Path relative to the entry's root, as in `files`. */
  path: string;
  /** Bundle whose file is in place; absent for a file no bundle installed. */
  heldBy?: string;
  [key: string]: unknown;
}

/**
 * A bundle item the user chose to leave out because the tool cannot hold it
 * (`--skip-unsupported`). Replay and update leave out the same items without
 * the flag, and fail on an item the tool cannot hold that is not listed.
 */
export interface SkippedItem {
  /** Bundle-relative path of the item, as the install reported it. */
  path: string;
  /** Why it was left out, such as `BUNDLE.UNSUPPORTED_CONTENT`. */
  code: string;
  [key: string]: unknown;
}

/** What one tool has installed for one bundle. */
export interface ToolEntry {
  version: string;
  /** Key of the entry's source in {@link InstallRecord.sources}. */
  sourceId: string;
  sourceType: string;
  /** ISO 8601 UTC time the entry was written. */
  installedAt: string;
  /** `sha256:` of the downloaded bundle content: each bundle path with its file's sha256, sorted. */
  integrity?: string;
  /** Folder the tool writes to when it is not the level root, `~`-relative; `files[].path` is relative to it. */
  root?: string;
  /** Present, and `true`, only under the `'unknown'` tool key. */
  needsReinstall?: true;
  /** Files this entry owns, sorted by `path`. */
  files: RecordedFile[];
  /** Files the bundle ships that the user chose not to install, keeping the file in place; sorted by `path`. */
  declined?: DeclinedFile[];
  /** Bundle items the user chose to leave out, because the tool cannot hold them; sorted by `path`. */
  skipped?: SkippedItem[];
  plugins?: RecordedPlugin[];
  mcpServers?: RecordedMcpServer[];
  [key: string]: unknown;
}

/** All tool entries for one bundle at one level; never empty. */
export interface BundleRecord {
  /** Collection, manifest or index id of the bundle, without a version. */
  name?: string;
  tools: Record<string, ToolEntry>;
  [key: string]: unknown;
}

/** Where bundles came from. Same shape as format 2.0.0. */
export interface SourceRecord {
  type: string;
  /** Source URL with credentials removed. */
  url: string;
  branch?: string;
  collectionsPath?: string;
  indexFile?: string;
  authMode?: string;
  /** A reference to a credential, never a secret value. */
  credentialRef?: string;
  /** Key of the shared hub the source came from, in {@link InstallRecord.hubs}. */
  hubId?: string;
  [key: string]: unknown;
}

/** A shared hub's import reference: what `hub add` needs, never a credential. */
export interface RecordHub {
  name: string;
  type: string;
  /** Hub location with credentials removed; never a local path. */
  location: string;
  /** Git ref of a GitHub hub. */
  ref?: string;
  /** Relative config path of an Artifactory hub. */
  configFile?: string;
  [key: string]: unknown;
}

/** One install record file (format 3.0.0). */
export interface InstallRecord {
  $schema: string;
  version: string;
  level: RecordLevel;
  generatedAt: string;
  /** `ai-primitives-hub-cli@<version>` or `ai-primitives-hub-extension@<version>`. */
  generatedBy: string;
  bundles: Record<string, BundleRecord>;
  sources: Record<string, SourceRecord>;
  /** Hubs named by a source's `hubId`; entries carried over by migration may have another shape. */
  hubs?: Record<string, unknown>;
  profiles?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Where a record file lives. Not stored in the file. */
export interface RecordLocation {
  level: RecordLevel;
  /** Absolute level root; the git root at repository level. */
  root: string;
  /** Absolute path of the record file. */
  path: string;
  /** Repository level only: which of the two files this is. */
  commitMode?: RepositoryCommitMode;
}

/**
 * Both repository record locations at a root, committed first.
 * @param root - Absolute git root.
 */
export const repositoryLocations = (root: string): [RecordLocation, RecordLocation] => [
  { level: 'repository', root, path: path.join(root, RECORD_FILE_NAME), commitMode: 'commit' },
  { level: 'repository', root, path: path.join(root, LOCAL_RECORD_FILE_NAME), commitMode: 'local-only' }
];

/**
 * The other repository record file at the same root.
 * @param location - A record location.
 * @returns `undefined` when the location is not a repository file.
 */
export const otherRepositoryLocation = (location: RecordLocation): RecordLocation | undefined => {
  if (location.level !== 'repository') {
    return undefined;
  }
  const [committed, localOnly] = repositoryLocations(location.root);
  return location.commitMode === 'local-only' ? committed : localOnly;
};

/** Identifies one tool entry of one bundle. */
export interface RecordEntryKey {
  bundleId: string;
  tool: string;
}

/** Outcome of a record update. */
export interface RecordChange {
  /** Entries added, replaced or moved. */
  changedEntries: RecordEntryKey[];
  /** Root-relative paths the caller deletes after the save. */
  deletedFiles: string[];
  /** Root-relative paths kept because another entry still lists them. */
  keptSharedFiles: string[];
  /** MCP servers the caller removes from their files after the save; no other entry lists them. */
  removedMcpServers?: RecordedMcpServer[];
  /** The file the change was recorded in. */
  location: RecordLocation;
}
