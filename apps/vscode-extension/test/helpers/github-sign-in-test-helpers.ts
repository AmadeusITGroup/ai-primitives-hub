import type * as vscode from 'vscode';

/** A `Memento` that keeps its values, so a test can read back what was saved, or reuse it as a reloaded window's. */
export const createMemoryMemento = (): vscode.Memento => {
  const values = new Map<string, unknown>();
  return {
    get: (key: string, fallback?: unknown) => values.get(key) ?? fallback,
    update: (key: string, value: unknown) => {
      if (value === undefined) {
        values.delete(key);
      } else {
        values.set(key, value);
      }
      return Promise.resolve();
    },
    keys: () => [...values.keys()]
  } as vscode.Memento;
};
