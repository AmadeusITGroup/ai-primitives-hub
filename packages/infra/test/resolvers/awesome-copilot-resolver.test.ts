import * as yaml from 'js-yaml';
import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  AwesomeCopilotAdapter,
} from '../../src/adapters/awesome-copilot-adapter';
import {
  ZipBundleExtractor,
} from '../../src/extractors/zip-bundle-extractor';
import {
  AwesomeCopilotBundleResolver,
} from '../../src/resolvers/awesome-copilot-resolver';
import {
  FakeGitHubApi,
} from '../helpers/fake-github-api';
import {
  FixedClock,
} from '../helpers/fixed-clock';

const COLLECTION_URL = 'https://raw.githubusercontent.com/test/repo/main/collections/test.collection.yml';
const PROMPT_URL = 'https://raw.githubusercontent.com/test/repo/main/prompts/test.md';

describe('AwesomeCopilotBundleResolver', () => {
  it('returns null when collection file not found', async () => {
    // Nothing seeded -> FakeGitHubApi.getText throws a 404-shaped error.
    const resolver = new AwesomeCopilotBundleResolver({ repoSlug: 'test/repo', githubApi: new FakeGitHubApi() });

    const result = await resolver.resolve({ bundleId: 'test', bundleVersion: 'latest' });
    expect(result).toBeNull();
  });

  it('returns null when collection has no items', async () => {
    const githubApi = new FakeGitHubApi().seedText(COLLECTION_URL, 'id: test\nname: Test\nitems: []');
    const resolver = new AwesomeCopilotBundleResolver({ repoSlug: 'test/repo', githubApi });

    const result = await resolver.resolve({ bundleId: 'test', bundleVersion: 'latest' });
    expect(result).toBeNull();
  });

  it('returns null when collection YAML is invalid', async () => {
    const githubApi = new FakeGitHubApi().seedText(COLLECTION_URL, 'invalid: yaml: [unclosed');
    const resolver = new AwesomeCopilotBundleResolver({ repoSlug: 'test/repo', githubApi });

    const result = await resolver.resolve({ bundleId: 'test', bundleVersion: 'latest' });
    expect(result).toBeNull();
  });

  it('builds zip bundle with collection items', async () => {
    const githubApi = new FakeGitHubApi()
      .seedText(COLLECTION_URL, 'id: test\nname: Test\nitems:\n  - path: prompts/test.md\n    kind: prompt')
      .seedText(PROMPT_URL, '# Test Prompt');
    const resolver = new AwesomeCopilotBundleResolver({ repoSlug: 'test/repo', githubApi });

    const result = await resolver.resolve({ bundleId: 'test', bundleVersion: 'latest' });
    expect(result).not.toBeNull();
    expect(result?.inlineBytes).toBeDefined();
    if (result?.inlineBytes) {
      expect(result.inlineBytes.length).toBeGreaterThan(0);
    }
    expect(result?.ref.bundleId).toBe('test');
    expect(result?.ref.sourceType).toBe('awesome-copilot');
  });

  it('skips missing items', async () => {
    const githubApi = new FakeGitHubApi()
      .seedText(COLLECTION_URL, 'id: test\nname: Test\nitems:\n  - path: prompts/test.md\n    kind: prompt\n  - path: prompts/missing.md\n    kind: prompt')
      .seedText(PROMPT_URL, '# Test Prompt');
    // prompts/missing.md intentionally not seeded -> treated as 404 -> skipped.
    const resolver = new AwesomeCopilotBundleResolver({ repoSlug: 'test/repo', githubApi });

    const result = await resolver.resolve({ bundleId: 'test', bundleVersion: 'latest' });
    expect(result).not.toBeNull();
    expect(result?.inlineBytes).toBeDefined();
    if (result?.inlineBytes) {
      expect(result.inlineBytes.length).toBeGreaterThan(0);
    }
  });

  it('uses custom branch', async () => {
    const githubApi = new FakeGitHubApi()
      .seedText('https://raw.githubusercontent.com/test/repo/develop/collections/test.collection.yml', 'id: test\nname: Test\nitems:\n  - path: prompts/test.md\n    kind: prompt')
      .seedText('https://raw.githubusercontent.com/test/repo/develop/prompts/test.md', '# Test Prompt');
    const resolver = new AwesomeCopilotBundleResolver({ repoSlug: 'test/repo', branch: 'develop', githubApi });

    const result = await resolver.resolve({ bundleId: 'test', bundleVersion: 'latest' });
    expect(result).not.toBeNull();
  });

  it('uses custom collections path', async () => {
    const githubApi = new FakeGitHubApi()
      .seedText('https://raw.githubusercontent.com/test/repo/main/custom-collections/test.collection.yml', 'id: test\nname: Test\nitems:\n  - path: prompts/test.md\n    kind: prompt')
      .seedText(PROMPT_URL, '# Test Prompt');
    const resolver = new AwesomeCopilotBundleResolver({ repoSlug: 'test/repo', collectionsPath: 'custom-collections', githubApi });

    const result = await resolver.resolve({ bundleId: 'test', bundleVersion: 'latest' });
    expect(result).not.toBeNull();
  });

  it('quotes manifest name with special characters', async () => {
    const githubApi = new FakeGitHubApi()
      .seedText(COLLECTION_URL, 'id: test\nname: Test\'s Collection\nitems:\n  - path: prompts/test.md\n    kind: prompt')
      .seedText(PROMPT_URL, '# Test Prompt');
    const resolver = new AwesomeCopilotBundleResolver({ repoSlug: 'test/repo', githubApi });

    const result = await resolver.resolve({ bundleId: 'test', bundleVersion: 'latest' });
    expect(result).not.toBeNull();
  });

  it('uses collection id when present', async () => {
    const githubApi = new FakeGitHubApi()
      .seedText(COLLECTION_URL, 'id: custom-id\nname: Test\nitems:\n  - path: prompts/test.md\n    kind: prompt')
      .seedText(PROMPT_URL, '# Test Prompt');
    const resolver = new AwesomeCopilotBundleResolver({ repoSlug: 'test/repo', githubApi });

    const result = await resolver.resolve({ bundleId: 'test', bundleVersion: 'latest' });
    expect(result).not.toBeNull();
    expect(result?.ref.bundleId).toBe('test'); // bundleId from spec
  });

  it('builds the same manifest and layout as the source adapter (#729)', async () => {
    const collection = [
      'id: test',
      'name: Test',
      'description: Test collection',
      'version: 2.0.0',
      'tags: [review]',
      'items:',
      '  - path: prompts/test.md',
      '    kind: prompt',
      '  - path: instructions/style.instructions.md',
      '    kind: instruction',
      '  - path: skills/my-skill/SKILL.md',
      '    kind: skill'
    ].join('\n');
    const githubApi = new FakeGitHubApi()
      .seedText(COLLECTION_URL, collection)
      .seedText(PROMPT_URL, '# Test Prompt')
      .seedText('https://raw.githubusercontent.com/test/repo/main/instructions/style.instructions.md', '# Style')
      .seedText('https://raw.githubusercontent.com/test/repo/main/skills/my-skill/SKILL.md', '# Skill')
      .seedBytes(PROMPT_URL, new TextEncoder().encode('# Test Prompt'))
      .seedBytes('https://raw.githubusercontent.com/test/repo/main/instructions/style.instructions.md', new TextEncoder().encode('# Style'))
      .seedBytes('https://raw.githubusercontent.com/test/repo/main/skills/my-skill/SKILL.md', new TextEncoder().encode('# Skill'))
      .seedJson('/repos/test/repo/contents/skills/my-skill?ref=main', [
        { name: 'SKILL.md', path: 'skills/my-skill/SKILL.md', type: 'file' }
      ]);
    const resolver = new AwesomeCopilotBundleResolver({ repoSlug: 'test/repo', githubApi });

    const result = await resolver.resolve({ bundleId: 'test', bundleVersion: 'latest' });
    const files = await new ZipBundleExtractor().extract(result?.inlineBytes ?? new Uint8Array());
    const manifest = yaml.load(new TextDecoder().decode(files.get('deployment-manifest.yml')));

    expect([...files.keys()].toSorted()).toEqual([
      'deployment-manifest.yml',
      'prompts/style.instructions.md',
      'prompts/test.md',
      'skills/my-skill/SKILL.md'
    ]);
    expect(manifest).toMatchObject({
      id: 'test',
      version: '2.0.0',
      prompts: [
        { id: 'test', file: 'prompts/test.md', type: 'prompt' },
        { id: 'style', file: 'prompts/style.instructions.md', type: 'instructions' },
        { id: 'my-skill', file: 'skills/my-skill/SKILL.md', type: 'skill' }
      ]
    });
    expect(result?.ref.bundleVersion).toBe('2.0.0');

    const adapter = new AwesomeCopilotAdapter({
      id: 'test-source', name: 'Test', type: 'awesome-copilot', url: 'https://github.com/test/repo', enabled: true, priority: 0
    }, githubApi, new FixedClock(0));
    const adapterFiles = await new ZipBundleExtractor().extract(await adapter.downloadBundle({ downloadUrl: COLLECTION_URL } as never));
    expect([...files.keys()].toSorted()).toEqual([...adapterFiles.keys()].toSorted());
    expect(manifest).toEqual(yaml.load(new TextDecoder().decode(adapterFiles.get('deployment-manifest.yml'))));
  });

  it('lists only the fetched items in the manifest', async () => {
    const githubApi = new FakeGitHubApi()
      .seedText(COLLECTION_URL, 'id: test\nname: Test\nitems:\n  - path: prompts/test.md\n    kind: prompt\n  - path: prompts/missing.md\n    kind: prompt')
      .seedText(PROMPT_URL, '# Test Prompt');
    const resolver = new AwesomeCopilotBundleResolver({ repoSlug: 'test/repo', githubApi });

    const result = await resolver.resolve({ bundleId: 'test', bundleVersion: '1.2.3' });
    const files = await new ZipBundleExtractor().extract(result?.inlineBytes ?? new Uint8Array());
    const manifest = yaml.load(new TextDecoder().decode(files.get('deployment-manifest.yml'))) as { version: string; prompts: { file: string }[] };

    expect(manifest.prompts.map((prompt) => prompt.file)).toEqual(['prompts/test.md']);
    expect(manifest.version).toBe('1.2.3');
  });

  it('rejects two items that would share one bundle path', async () => {
    const githubApi = new FakeGitHubApi()
      .seedText(COLLECTION_URL, 'id: test\nname: Test\nitems:\n  - path: prompts/review.md\n    kind: prompt\n  - path: instructions/review.md\n    kind: instruction')
      .seedText('https://raw.githubusercontent.com/test/repo/main/prompts/review.md', '# Prompt')
      .seedText('https://raw.githubusercontent.com/test/repo/main/instructions/review.md', '# Instruction');
    const resolver = new AwesomeCopilotBundleResolver({ repoSlug: 'test/repo', githubApi });

    await expect(resolver.resolve({ bundleId: 'test', bundleVersion: 'latest' })).rejects.toMatchObject({
      code: 'BUNDLE.MANIFEST_INVALID',
      message: expect.stringContaining('"prompts/review.md" and "instructions/review.md"')
    });
  });

  it('throws on HTTP errors other than 404', async () => {
    const githubApi = {
      getText: async (): Promise<never> => {
        throw new Error('GitHub API error: 500 (url)');
      }
    };
    const resolver = new AwesomeCopilotBundleResolver({ repoSlug: 'test/repo', githubApi: githubApi as never });

    await expect(resolver.resolve({ bundleId: 'test', bundleVersion: 'latest' }))
      .rejects.toThrow('GitHub API error: 500');
  });
});
