/**
 * Install record error codes and helpers. Record failures are plain
 * `RegistryError`s in the `RECORD` namespace; the file and detail travel in
 * `context`. Messages never include file contents.
 * @module domain/install/record-errors
 */
import {
  RegistryError,
} from '../registry-error';

/** Stable `RECORD.*` codes. New codes may be added; none are renamed or removed. */
export const RECORD_ERROR_CODES = [
  'RECORD.MALFORMED',
  'RECORD.NEWER_FORMAT',
  'RECORD.PATH_OUTSIDE_ROOT',
  'RECORD.LEGACY_UNMIGRATED',
  'RECORD.UNKNOWN_TOOL',
  'RECORD.WRITE_FAILED',
  'RECORD.LOCK_FAILED',
  'RECORD.CLI_MANAGED',
  'RECORD.ENTRY_NOT_FOUND',
  'RECORD.HUB_CONFLICT',
  'RECORD.MCP_CONFLICT',
  'RECORD.MCP_CONFIG_UNREADABLE'
] as const;

/** One of the {@link RECORD_ERROR_CODES}. */
export type RecordErrorCode = typeof RECORD_ERROR_CODES[number];

/** Details attached to a record error. */
export interface RecordErrorDetails {
  /** Record or installed file the error is about, relative to the root where possible. */
  file?: string;
  /** Short reason, e.g. `forbidden key __proto__`; never file contents. */
  detail?: string;
  /** What the user can do next; defaults to a per-code hint. */
  hint?: string;
  /** Overrides the default per-code message. */
  message?: string;
  /** Underlying error, kept for logs (not serialized). */
  cause?: unknown;
  /** Extra context fields, merged after `file` and `detail`. */
  context?: Record<string, unknown>;
}

const DEFAULT_MESSAGES: Readonly<Record<RecordErrorCode, string>> = {
  'RECORD.MALFORMED': 'The install record is malformed and was left unchanged.',
  'RECORD.NEWER_FORMAT': 'The install record was written by a newer release and was left unchanged.',
  'RECORD.PATH_OUTSIDE_ROOT': 'The install record lists a path outside the repository; nothing was written or deleted.',
  'RECORD.LEGACY_UNMIGRATED': 'The install record uses an older format that this release cannot migrate yet.',
  'RECORD.UNKNOWN_TOOL': 'The tool is not a known install target.',
  'RECORD.WRITE_FAILED': 'The install record could not be written; the previous file was left intact.',
  'RECORD.LOCK_FAILED': 'The install lifecycle lock could not be acquired; no files were changed.',
  'RECORD.CLI_MANAGED': 'This bundle was installed with the ai-primitives-hub CLI.',
  'RECORD.ENTRY_NOT_FOUND': 'The install record has no entry for this bundle and tool; nothing was removed.',
  'RECORD.HUB_CONFLICT': 'The source is already recorded from another hub; nothing was recorded.',
  'RECORD.MCP_CONFLICT': 'The MCP file already has a server of this name that no install recorded; it was left unchanged.',
  'RECORD.MCP_CONFIG_UNREADABLE': 'The MCP file is not plain JSON, so its servers were left unchanged.'
};

const DEFAULT_HINTS: Readonly<Record<RecordErrorCode, string>> = {
  'RECORD.MALFORMED': 'Fix or remove the file, then run the command again.',
  'RECORD.NEWER_FORMAT': 'Upgrade ai-primitives-hub to a release that reads this record format.',
  'RECORD.PATH_OUTSIDE_ROOT': 'Remove the offending entry from the record, then run the command again.',
  'RECORD.LEGACY_UNMIGRATED': 'Upgrade ai-primitives-hub to a release that migrates older records.',
  'RECORD.UNKNOWN_TOOL': 'Use one of the supported target types.',
  'RECORD.WRITE_FAILED': 'Check that the folder is writable and has free space, then run the command again.',
  'RECORD.LOCK_FAILED': 'Check that the record folder is writable and no other install is holding the lock, then retry.',
  'RECORD.CLI_MANAGED': 'Manage this bundle with the ai-primitives-hub CLI for now.',
  'RECORD.ENTRY_NOT_FOUND': 'Check the bundle id and target with `ai-primitives-hub list`, then run the command again.',
  'RECORD.HUB_CONFLICT': 'A source belongs to one hub. Uninstall its bundles, or install them through the hub already recorded.',
  'RECORD.MCP_CONFLICT': 'Rename or remove that server in the MCP file, then run the command again.',
  'RECORD.MCP_CONFIG_UNREADABLE': 'Remove comments and trailing commas from the MCP file, or fix it, then run the command again.'
};

/**
 * Build a `RegistryError` for a record failure.
 * @param code - `RECORD.*` code.
 * @param details - File, detail, hint and overrides.
 */
export const recordError = (code: RecordErrorCode, details: RecordErrorDetails = {}): RegistryError => {
  const context: Record<string, unknown> = {};
  if (details.file !== undefined) {
    context.file = details.file;
  }
  if (details.detail !== undefined) {
    context.detail = details.detail;
  }
  for (const [key, value] of Object.entries(details.context ?? {})) {
    context[key] = value;
  }
  return new RegistryError({
    code,
    message: details.message ?? DEFAULT_MESSAGES[code],
    hint: details.hint ?? DEFAULT_HINTS[code],
    cause: details.cause,
    context: Object.keys(context).length > 0 ? context : undefined
  });
};

/**
 * Whether a value is a record error.
 * @param value - Anything thrown.
 * @param code - Code to match; any `RECORD.*` code when omitted.
 */
export const isRecordError = (value: unknown, code?: RecordErrorCode): value is RegistryError =>
  value instanceof RegistryError
  && (code === undefined ? (RECORD_ERROR_CODES as readonly string[]).includes(value.code) : value.code === code);

/**
 * The `file` and `detail` a record error carries in its context.
 * @param error - A record error.
 */
export const recordErrorDetails = (error: RegistryError): { file?: string; detail?: string } => ({
  ...(typeof error.context?.file === 'string' ? { file: error.context.file } : {}),
  ...(typeof error.context?.detail === 'string' ? { detail: error.context.detail } : {})
});

/**
 * User text for a record error: the message plus ` File: <file>.` and ` Reason: <detail>.` when known.
 * @param error - A record error.
 * @param fileLabel - File to name instead of the one in the error's context.
 */
export const describeRecordError = (error: RegistryError, fileLabel?: string): string => {
  const { file, detail } = recordErrorDetails(error);
  const named = fileLabel ?? file;
  return `${error.message}${named === undefined ? '' : ` File: ${named}.`}${detail === undefined ? '' : ` Reason: ${detail}.`}`;
};
