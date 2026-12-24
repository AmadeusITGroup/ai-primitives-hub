/**
 * Reading a repository's GitHub releases: every page of the list, and the
 * collection id and version in a `<collection-id>-v<version>` release tag.
 * @module http/github-releases
 */
import type {
  GitHubApi,
} from '@ai-primitives-hub/core';

/**
 * The URL of the next page in a GitHub `Link` response header.
 * @param link - The `Link` header value, if any.
 * @returns The `rel="next"` URL, or `undefined` on the last page.
 */
export const nextPageUrl = (link: string | undefined): string | undefined => {
  for (const part of (link ?? '').split(/,(?=\s*<)/)) {
    const match = /^\s*<([^>]+)>(.*)$/.exec(part);
    const relation = /(?:^|;)\s*rel\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(match?.[2] ?? '');
    if (match && (relation?.[1] ?? relation?.[2])?.toLowerCase().split(/\s+/).includes('next')) {
      return match[1];
    }
  }
  return undefined;
};

/**
 * Every release of a repository, newest first, following the `Link` header
 * of each page. GitHub returns 30 releases per page, so reading only the
 * first page misses the older releases of a repository that publishes many
 * collections. The first request is the plain `/releases` path, as before.
 * @param api - GitHub API client.
 * @param owner - Repository owner.
 * @param repo - Repository name.
 * @returns All releases, in GitHub's order.
 * @throws {Error} When a page fails, or when the pages link back to one already read.
 */
export const listAllGitHubReleases = async <T>(api: GitHubApi, owner: string, repo: string): Promise<T[]> => {
  const releases: T[] = [];
  const visited = new Set<string>();
  let pageUrl: string | undefined = `/repos/${owner}/${repo}/releases`;
  while (pageUrl !== undefined) {
    if (visited.has(pageUrl)) {
      throw new Error(`GitHub releases pagination repeated ${pageUrl}`);
    }
    visited.add(pageUrl);
    const page: { value: T[]; headers: Record<string, string> } = await api.getJsonWithHeaders<T[]>(pageUrl);
    releases.push(...page.value);
    pageUrl = nextPageUrl(page.headers.link);
  }
  return releases;
};

/** A `<collection-id>-v<version>` release tag, as the collection release tooling writes it. */
const COLLECTION_TAG = /^([a-zA-Z0-9._-]+)-v(\d+\.\d+\.\d+(?:-[a-zA-Z0-9._-]+)?)$/;

/**
 * The collection id and version in a collection release tag.
 * @param tag - Release tag.
 * @returns Both parts, or `null` for any other tag, such as a plain `v1.2.3`.
 */
export const parseCollectionTag = (tag: string): { collectionId: string; version: string } | null => {
  const match = COLLECTION_TAG.exec(tag);
  return match === null ? null : { collectionId: match[1], version: match[2] };
};
