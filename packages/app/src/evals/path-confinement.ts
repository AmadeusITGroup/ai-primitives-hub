import * as path from 'node:path';
import {
  RegistryError,
} from '@ai-primitives-hub/core';
import type {
  FileSystem,
} from '@ai-primitives-hub/core';

export type EvalPathErrorCode = 'EVALS.INVALID_INPUTS' | 'EVALS.INVALID_WORKSPACE';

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
      code,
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
  const relative = path.relative(directory, filePath);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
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
