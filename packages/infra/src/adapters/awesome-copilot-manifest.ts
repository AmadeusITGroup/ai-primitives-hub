/**
 * The `deployment-manifest.yml` built for an awesome-copilot collection.
 *
 * Shared by the remote and local awesome-copilot adapters (the extension's
 * download path) and the awesome-copilot bundle resolvers (the CLI's), so
 * both deliveries install the same bundle: the manifest lists every item
 * under `prompts:`, and the archive holds each non-skill item at
 * `prompts/<file name>` and each skill under its own directory.
 * @module adapters/awesome-copilot-manifest
 */
import {
  getSkillName,
  RegistryError,
} from '@ai-primitives-hub/core';

/** Item kinds a collection lists. */
export type AwesomeCopilotItemKind = 'prompt' | 'instruction' | 'chat-mode' | 'agent' | 'skill';

type ManifestPromptType = 'prompt' | 'instructions' | 'chatmode' | 'agent' | 'skill';

/** The parts of a `*.collection.yml` the manifest is built from. */
export interface AwesomeCopilotManifestCollection {
  id: string;
  name: string;
  description?: string;
  version?: string;
  author?: string;
  tags?: string[];
  /** An item without `kind` gets its type detected from its file name at install. */
  items: { path: string; kind?: AwesomeCopilotItemKind }[];
  mcpServers?: Record<string, unknown>;
  mcp?: {
    items?: Record<string, unknown>;
  };
}

const KIND_TO_MANIFEST_TYPE: Record<AwesomeCopilotItemKind, ManifestPromptType> = {
  prompt: 'prompt',
  instruction: 'instructions',
  'chat-mode': 'chatmode',
  agent: 'agent',
  skill: 'skill'
};

function titleCase(value: string): string {
  return value
    .split(' ')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

/**
 * Where a collection item goes in the bundle archive: a skill keeps its
 * repository path, any other item goes to `prompts/<file name>`.
 * @param item - Collection item.
 * @param item.path - Repository-relative item path.
 * @param item.kind - Item kind.
 * @returns Archive path the manifest lists for the item.
 */
export const awesomeCopilotArchivePath = (item: { path: string; kind?: string }): string =>
  item.kind === 'skill' ? item.path : `prompts/${item.path.split('/').pop() ?? 'unknown'}`;

/**
 * Fail when two items would go to the same archive path, such as
 * `prompts/review.md` and `instructions/review.md`: the bundle would keep
 * only one file for both. An item listed twice is not a conflict.
 * @param items - Collection items.
 * @throws {RegistryError} `BUNDLE.MANIFEST_INVALID`, naming both items.
 */
export const assertDistinctArchivePaths = (items: readonly { path: string; kind?: string }[]): void => {
  const claimed = new Map<string, string>();
  for (const item of items) {
    const archivePath = awesomeCopilotArchivePath(item);
    const other = claimed.get(archivePath);
    if (other !== undefined && other !== item.path) {
      throw new RegistryError({
        code: 'BUNDLE.MANIFEST_INVALID',
        message: `Collection items "${other}" and "${item.path}" would both be installed from "${archivePath}".`,
        hint: 'Rename one of the files so that every non-skill item has its own file name.',
        context: { archivePath, items: [other, item.path] }
      });
    }
    claimed.set(archivePath, item.path);
  }
};

/**
 * Build the deployment manifest for a collection.
 * @param collection - Parsed collection.
 * @param origin - Values the collection does not carry.
 * @param origin.author - Author when the collection names none.
 * @param origin.repository - Source URL.
 * @returns Manifest object, ready for `yaml.dump`.
 */
export function createAwesomeCopilotManifest(
  collection: AwesomeCopilotManifestCollection,
  origin: { author: string; repository: string }
): Record<string, unknown> {
  const prompts = collection.items.map((item) => {
    if (item.kind === 'skill') {
      const skillName = getSkillName(item.path) ?? 'unknown-skill';
      return {
        id: skillName,
        name: titleCase(skillName.replace(/-/g, ' ')),
        description: `Skill from ${collection.name}`,
        file: awesomeCopilotArchivePath(item),
        type: 'skill' as const,
        tags: collection.tags ?? []
      };
    }

    const filename = item.path.split('/').pop() ?? 'unknown';
    const id = filename.replace(/\.(prompt|instructions|chatmode|agent)\.md$/, '').replace(/\.md$/, '');
    return {
      id,
      name: titleCase(id.replace(/-/g, ' ')),
      description: `From ${collection.name}`,
      file: awesomeCopilotArchivePath(item),
      type: item.kind === undefined ? undefined : KIND_TO_MANIFEST_TYPE[item.kind],
      tags: collection.tags ?? []
    };
  });

  const mcpServers = collection.mcpServers ?? collection.mcp?.items;
  return {
    id: collection.id,
    name: collection.name,
    version: collection.version ?? '1.0.0',
    description: collection.description,
    author: collection.author ?? origin.author,
    repository: origin.repository,
    license: 'MIT',
    tags: collection.tags ?? [],
    prompts,
    ...(mcpServers && Object.keys(mcpServers).length > 0 ? { mcpServers } : {})
  };
}
