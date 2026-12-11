/**
 * Ask the user what to do with files an install found in the way.
 *
 * The Hub cannot know which version of a file the user's tools should load,
 * so it shows each file with the reason it is in the way and lets the user
 * replace it with the bundle's version, keep it as it is, or keep it and merge
 * the bundle's version into it by hand. The installer records the answer, so
 * the same question is not asked again.
 */
import * as path from 'node:path';
import type {
  InstallDestinationConflict,
} from '@ai-primitives-hub/core';
import * as vscode from 'vscode';

/** The user's answer, conflict by conflict. */
export interface DestinationConflictChoice<T extends InstallDestinationConflict = InstallDestinationConflict> {
  /** Files to replace with the bundle's version. */
  replace: T[];
  /** Files to keep as they are. */
  keep: T[];
  /** Kept files to open next to the bundle's version after the install, to merge by hand (#761); each is in `keep` too. */
  merge?: T[];
}

export const REPLACE_ALL = 'Replace All';
export const KEEP_ALL = 'Keep Existing';
export const MERGE = 'Merge…';
export const CHOOSE = 'Choose…';

/**
 * Why a file is in the way, in words.
 * @param conflict - The conflict.
 */
export const conflictReasonText = (conflict: InstallDestinationConflict): string => {
  switch (conflict.reason) {
    case 'owned-by-another-bundle': {
      return `installed by ${conflict.ownerBundleId ?? 'another bundle'}`;
    }
    case 'modified-managed-file': {
      return `edited after ${conflict.ownerBundleId ?? 'the bundle'} installed it`;
    }
    case 'unrecorded-file': {
      return 'not installed by a bundle';
    }
  }
};

/**
 * Ask whether to replace or keep each file in the way.
 * @param bundleName - Name of the bundle being installed.
 * @param conflicts - Files in the way.
 * @param root - Folder the paths are shown relative to.
 * @returns The answer, or `undefined` when the user cancels.
 */
export async function chooseDestinationConflicts<T extends InstallDestinationConflict>(
  bundleName: string,
  conflicts: readonly T[],
  root: string
): Promise<DestinationConflictChoice<T> | undefined> {
  const shown = (conflict: InstallDestinationConflict): string => path.relative(root, conflict.path).split(path.sep).join('/');
  const count = conflicts.length === 1 ? 'A file' : `${conflicts.length} files`;
  const answer = await vscode.window.showWarningMessage(
    `${count} that "${bundleName}" installs ${conflicts.length === 1 ? 'is' : 'are'} already in place.`,
    {
      modal: true,
      detail: conflicts.map((conflict) => `${shown(conflict)} (${conflictReasonText(conflict)})`).join('\n')
        + (conflicts.length === 1
          ? '\n\nReplace it with the bundle\'s version, or keep it as it is.'
          : '\n\nReplace them with the bundle\'s version, or keep them as they are.')
        + ' Merge keeps yours and opens it next to the bundle\'s version, to copy what you want into it.'
        + ' The choice is remembered for this bundle.'
    },
    REPLACE_ALL,
    KEEP_ALL,
    MERGE,
    CHOOSE
  );
  if (answer === REPLACE_ALL) {
    return { replace: [...conflicts], keep: [] };
  }
  if (answer === KEEP_ALL) {
    return { replace: [], keep: [...conflicts] };
  }
  if (answer === MERGE) {
    return { replace: [], keep: [...conflicts], merge: [...conflicts] };
  }
  if (answer !== CHOOSE) {
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    conflicts.map((conflict) => ({ label: shown(conflict), description: conflictReasonText(conflict), conflict })),
    {
      canPickMany: true,
      // Looking elsewhere, for example at the file, must not cancel the install.
      ignoreFocusOut: true,
      title: `Files to replace with the version from "${bundleName}"`,
      placeHolder: 'Select the files to replace; the others are kept as they are'
    }
  );
  if (picked === undefined) {
    return undefined;
  }
  const replaced = new Set(picked.map((item) => item.conflict.path));
  return {
    replace: conflicts.filter((conflict) => replaced.has(conflict.path)),
    keep: conflicts.filter((conflict) => !replaced.has(conflict.path))
  };
}
