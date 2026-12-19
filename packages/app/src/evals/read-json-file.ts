import {
  type FileSystem,
  RegistryError,
} from '@ai-primitives-hub/core';
import {
  filesystemErrorCode,
} from './filesystem-error';

export const readJsonFile = async (
  fs: FileSystem,
  file: string,
  code: 'EVAL.INVALID_INPUTS' | 'EVAL.INVALID_WORKSPACE',
  label = 'JSON'
): Promise<unknown> => {
  let contents: string;
  try {
    contents = await fs.readFile(file);
  } catch (error) {
    throw new RegistryError({
      code: filesystemErrorCode(error),
      message: `Cannot read ${label} at "${file}": ${error instanceof Error ? error.message : String(error)}`,
      cause: error
    });
  }
  try {
    return JSON.parse(contents) as unknown;
  } catch (error) {
    throw new RegistryError({
      code,
      message: `${label} at "${file}" is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      cause: error
    });
  }
};
