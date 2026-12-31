/**
 * Whether background work may still offer a GitHub sign-in.
 *
 * The user is asked once per window, and not again once they have declined,
 * until a GitHub session is found or they sign in themselves. The answer is
 * kept in `globalState`, so it survives a window reload.
 */
import type * as vscode from 'vscode';
import {
  Logger,
} from './logger';

const DECLINED_KEY = 'promptregistry.githubSignInDeclined';

let state: vscode.Memento | undefined;
let offered = false;

const saveDeclined = (declined: true | undefined): void => {
  if (!state || state.get<boolean>(DECLINED_KEY) === declined) {
    return;
  }
  void Promise.resolve(state.update(DECLINED_KEY, declined)).catch(() =>
    Logger.getInstance().warn('[GitHubAuth] Could not save the GitHub sign-in choice'));
};

/**
 * Set where the choice is stored. Until then nothing is offered, because the answer could not be kept.
 * @param globalState - The extension's `globalState`.
 */
export const initializeGitHubSignInPreference = (globalState: vscode.Memento | undefined): void => {
  state = globalState;
  offered = false;
};

/** Remember that the user does not want to sign in. */
export const rememberGitHubSignInDeclined = (): void => saveDeclined(true);

/** Forget an earlier refusal, because the user has a GitHub session. */
export const forgetGitHubSignInDeclined = (): void => saveDeclined(undefined);

/**
 * Claim the one sign-in offer of this window.
 * @returns Whether the caller may show it.
 */
export const claimGitHubSignInOffer = (): boolean => {
  if (!state || offered || state.get<boolean>(DECLINED_KEY)) {
    return false;
  }
  offered = true;
  return true;
};
