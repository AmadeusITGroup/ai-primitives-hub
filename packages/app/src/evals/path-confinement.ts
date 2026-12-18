import {
  RegistryError,
} from '@ai-primitives-hub/core';
import type {
  FileSystem,
} from '@ai-primitives-hub/core';
import {
  inside,
} from '../governance/primitive-path-safety';

export type EvalPathErrorCode = 'EVAL.INVALID_INPUTS' | 'EVAL.INVALID_WORKSPACE';

export const resolveRealPath = async (
  fileSystem: FileSystem,
  filePath: string,
  label: string,
  code: EvalPathErrorCode
): Promise<string> => {
  if (!fileSystem.realpath) {
    throw new RegistryError({
      code,
      message: `Cannot securely validate ${label}: filesystem does not support realpath`
    });
  }
  try {
    return await fileSystem.realpath(filePath);
  } catch (error) {
    throw new RegistryError({
      code: error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
        ? 'FS.NOT_FOUND'
        : 'FS.READ_FAILED',
      message: `Cannot resolve ${label} at "${filePath}": ${errorMessage(error)}`,
      cause: error
    });
  }
};

export const ensurePathWithinDirectory = (
  directory: string,
  filePath: string,
  label: string,
  code: EvalPathErrorCode
): void => {
  if (!inside(directory, filePath)) {
    throw new RegistryError({
      code,
      message: `${label} path escapes its allowed directory`
    });
  }
};

export const resolveConfinedRealPath = async (
  fileSystem: FileSystem,
  directory: string,
  filePath: string,
  label: string,
  code: EvalPathErrorCode
): Promise<string> => {
  const resolved = await resolveRealPath(fileSystem, filePath, label, code);
  ensurePathWithinDirectory(directory, resolved, label, code);
  return resolved;
};

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);
