import {
  type FileSystem,
  RegistryError,
} from '@ai-primitives-hub/core';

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
      code: error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
        ? 'FS.NOT_FOUND'
        : 'FS.READ_FAILED',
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
