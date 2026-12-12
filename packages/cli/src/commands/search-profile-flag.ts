/**
 * Shared `--profile` flag handling for the index commands.
 * @module commands/search-profile-flag
 */
import {
  SEARCH_PROFILES,
  type SearchProfileId,
} from '@ai-primitives-hub/app';
import {
  RegistryError,
} from '../framework';

/**
 * Check a `--profile` value against the shared profiles.
 * @param command Command name for the message.
 * @param profile Value of `--profile`, if given.
 * @returns A usage error, or undefined when the value is valid or absent.
 */
export function validateProfile(command: string, profile: string | undefined): RegistryError | undefined {
  if (profile === undefined || Object.prototype.hasOwnProperty.call(SEARCH_PROFILES, profile)) {
    return undefined;
  }
  return new RegistryError({
    code: 'USAGE.INVALID_FLAG',
    message: `${command}: unknown --profile ${profile}`,
    hint: `Use one of: ${Object.keys(SEARCH_PROFILES).join(', ')}`
  });
}

/**
 * Narrow a validated `--profile` value.
 * @param profile Value already checked by {@link validateProfile}.
 * @returns The profile id, or undefined.
 */
export function profileId(profile: string | undefined): SearchProfileId | undefined {
  return profile as SearchProfileId | undefined;
}
