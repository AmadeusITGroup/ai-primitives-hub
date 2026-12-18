import type {
  Clock,
  HttpClient,
  ProcessRunner,
} from '@ai-primitives-hub/core';
import {
  describe,
  expect,
  it,
} from 'vitest';
import type {
  SourceAdapterFactoryDeps,
} from '../../src/registry/create-source-adapter';
import {
  validateHubConfigFile,
} from '../../src/registry/validate-hub-config-file';
import type {
  DeepHubConfigValidationResult,
  HubValidationProgress,
} from '../../src/registry/validate-hub-config-file';
import {
  InMemoryFileSystem,
} from '../helpers/in-memory-filesystem';

const clock: Clock = {
  now: () => 0,
  nowIso: () => '1970-01-01T00:00:00.000Z'
};

const httpClient: HttpClient = {
  fetch: async () => {
    throw new Error('HTTP should not be called for a local source');
  }
};

const processRunner: ProcessRunner = {
  exec: async () => {
    throw new Error('Process execution should not be called for a local source');
  }
};

function makeDeepDeps(fs: InMemoryFileSystem): SourceAdapterFactoryDeps {
  return {
    fs,
    clock,
    httpClient,
    processRunner,
    fallbackTokenProviders: []
  };
}

function makeLocalHubYaml(bundleId: string, version: string, required = true): string {
  return `version: 1.0.0
metadata:
  name: Test Hub
  description: Test hub
  maintainer: test
  updatedAt: '2026-01-01T00:00:00Z'
sources:
  - id: local-source
    name: Local Source
    type: local
    url: /registry
    enabled: true
    priority: 1
profiles:
  - id: test-profile
    name: Test Profile
    description: Test profile
    bundles:
      - id: ${bundleId}
        version: ${version}
        source: local-source
        required: ${required}
`;
}

describe('validateHubConfigFile deep validation', () => {
  it('fails when a profile references a bundle absent from the source catalog', async () => {
    const fs = new InMemoryFileSystem();
    fs.seed('/registry/existing/deployment-manifest.yml', `id: existing
name: Existing
version: 1.0.0
description: Existing bundle
author: Test
`);
    fs.seed('/hub-config.yml', `version: 1.0.0
metadata:
  name: Test Hub
  description: Test hub
  maintainer: test
  updatedAt: '2026-01-01T00:00:00Z'
sources:
  - id: local-source
    name: Local Source
    type: local
    url: /registry
    enabled: true
    priority: 1
profiles:
  - id: test-profile
    name: Test Profile
    description: Test profile
    bundles:
      - id: missing
        version: latest
        source: local-source
        required: true
`);

    const result = await validateHubConfigFile(fs, '/hub-config.yml', {
      deep: true,
      sourceAdapterDeps: makeDeepDeps(fs)
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "Profile 'test-profile' references bundle 'missing' from source 'local-source', but no matching bundle was discovered."
    );
  });

  it('warns instead of failing for an absent optional bundle', async () => {
    const fs = new InMemoryFileSystem();
    fs.seed('/registry/existing/deployment-manifest.yml', `id: existing
name: Existing
version: 1.0.0
description: Existing bundle
author: Test
`);
    fs.seed('/hub-config.yml', makeLocalHubYaml('missing', 'latest', false));

    const result = await validateHubConfigFile(fs, '/hub-config.yml', {
      deep: true,
      sourceAdapterDeps: makeDeepDeps(fs)
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toContain(
      "Profile 'test-profile' references bundle 'missing' from source 'local-source', but no matching bundle was discovered."
    );
  });

  it('requires an exact version for a pinned profile reference', async () => {
    const fs = new InMemoryFileSystem();
    fs.seed('/registry/existing/deployment-manifest.yml', `id: existing
name: Existing
version: 2.0.0
description: Existing bundle
author: Test
`);
    fs.seed('/hub-config.yml', makeLocalHubYaml('existing', '1.0.0'));

    const result = await validateHubConfigFile(fs, '/hub-config.yml', {
      deep: true,
      sourceAdapterDeps: makeDeepDeps(fs)
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "Profile 'test-profile' requires bundle 'existing' at version '1.0.0' from source 'local-source', but available versions are: 2.0.0."
    );
  });

  it('skips disabled sources and reports referenced bundles as unavailable', async () => {
    const fs = new InMemoryFileSystem();
    fs.seed('/hub-config.yml', makeLocalHubYaml('existing', 'latest'));
    const disabledYaml = (await fs.readFile('/hub-config.yml')).replace('enabled: true', 'enabled: false');
    await fs.writeFile('/hub-config.yml', disabledYaml);

    const result = await validateHubConfigFile(fs, '/hub-config.yml', {
      deep: true,
      sourceAdapterDeps: makeDeepDeps(fs)
    });

    expect(result.valid).toBe(false);
    expect(result.sources[0]).toMatchObject({ sourceId: 'local-source', skipped: true, bundlesFound: 0 });
    expect(result.errors).toContain("Profile 'test-profile' references disabled source 'local-source'.");
  });

  it('reports deterministic progress for source and profile resolution', async () => {
    const fs = new InMemoryFileSystem();
    fs.seed('/registry/existing/deployment-manifest.yml', `id: existing
name: Existing
version: 1.0.0
description: Existing bundle
author: Test
`);
    fs.seed('/hub-config.yml', makeLocalHubYaml('existing', 'latest'));
    const events: HubValidationProgress[] = [];

    const result = await validateHubConfigFile(fs, '/hub-config.yml', {
      deep: true,
      onProgress: (event) => events.push(event),
      sourceAdapterDeps: makeDeepDeps(fs)
    });

    expect(result.valid).toBe(true);
    expect(events).toEqual([
      { phase: 'started', sourcesTotal: 1, profilesTotal: 1 },
      {
        phase: 'source',
        status: 'started',
        current: 1,
        total: 1,
        sourceId: 'local-source',
        sourceType: 'local',
        enabled: true
      },
      {
        phase: 'catalog',
        status: 'started',
        current: 1,
        total: 1,
        sourceId: 'local-source',
        sourceType: 'local'
      },
      {
        phase: 'catalog',
        status: 'completed',
        current: 1,
        total: 1,
        sourceId: 'local-source',
        sourceType: 'local',
        bundlesFound: 1
      },
      {
        phase: 'source',
        status: 'completed',
        current: 1,
        total: 1,
        sourceId: 'local-source',
        sourceType: 'local',
        enabled: true,
        valid: true,
        bundlesFound: 1
      },
      {
        phase: 'profile',
        status: 'started',
        current: 1,
        total: 1,
        profileId: 'test-profile',
        bundlesTotal: 1
      },
      {
        phase: 'profile',
        status: 'completed',
        current: 1,
        total: 1,
        profileId: 'test-profile',
        bundlesTotal: 1,
        valid: true,
        errors: 0,
        warnings: 0
      },
      {
        phase: 'completed',
        sourcesTotal: 1,
        profilesTotal: 1,
        bundlesFound: 1,
        valid: true
      }
    ]);
  });
});

describe('validateHubConfigFile: files two bundles of one profile both install (#760)', () => {
  const hub = (bundles: string[]): string => `version: 1.0.0
metadata:
  name: Test Hub
  description: Test hub
  maintainer: test
  updatedAt: '2026-01-01T00:00:00Z'
sources:
  - id: local-source
    name: Local Source
    type: local
    url: /registry
    enabled: true
    priority: 1
profiles:
  - id: team
    name: Team
    description: Team profile
    bundles:
${bundles.map((id) => `      - id: ${id}\n        version: latest\n        source: local-source\n        required: true`).join('\n')}
`;
  const seedBundle = (fs: InMemoryFileSystem, id: string, prompts: Record<string, string>): void => {
    fs.seed(`/registry/${id}/deployment-manifest.yml`, `id: ${id}
name: ${id}
version: 1.0.0
description: Bundle ${id}
author: Test
prompts:
${Object.keys(prompts).map((name) => `  - id: ${name}\n    name: ${name}\n    file: prompts/${name}.prompt.md\n    type: prompt`).join('\n')}
`);
    for (const [name, content] of Object.entries(prompts)) {
      fs.seed(`/registry/${id}/prompts/${name}.prompt.md`, content);
    }
  };

  it('warns, naming the profile, both bundles and the file, and stays valid', async () => {
    const fs = new InMemoryFileSystem();
    seedBundle(fs, 'team-a', { review: '# A', own: '# A only' });
    seedBundle(fs, 'team-b', { review: '# B' });
    fs.seed('/hub-config.yml', hub(['team-a', 'team-b']));

    const result = await validateHubConfigFile(fs, '/hub-config.yml', { deep: true, sourceAdapterDeps: makeDeepDeps(fs) });

    expect(result.valid).toBe(true);
    const profile = (result as DeepHubConfigValidationResult).profiles[0];
    expect(profile.valid).toBe(true);
    expect(profile.sharedDestinations).toContainEqual({
      path: '.copilot/prompts/review.prompt.md', targetTypes: ['copilot-cli', 'vscode', 'vscode-insiders'], bundles: ['team-a', 'team-b']
    });
    expect(profile.sharedDestinations.every((shared) => shared.path.endsWith('/review.prompt.md'))).toBe(true);
    expect(profile.warnings).toEqual([
      "Profile 'team': bundles 'team-a' and 'team-b' both install review.prompt.md on "
      + `${[...new Set(profile.sharedDestinations.flatMap((shared) => shared.targetTypes))].toSorted().join(', ')} targets; `
      + 'installing the profile stops on the second one unless it is forced. Change the bundles so each file comes from one of them.'
    ]);
    expect(result.warnings).toEqual(profile.warnings);
  });

  it('says nothing when the bundles of a profile install different files', async () => {
    const fs = new InMemoryFileSystem();
    seedBundle(fs, 'team-a', { review: '# A' });
    seedBundle(fs, 'team-b', { lint: '# B' });
    fs.seed('/hub-config.yml', hub(['team-a', 'team-b']));

    const result = await validateHubConfigFile(fs, '/hub-config.yml', { deep: true, sourceAdapterDeps: makeDeepDeps(fs) });

    const profile = (result as DeepHubConfigValidationResult).profiles[0];
    expect(profile.sharedDestinations).toEqual([]);
    expect(profile.warnings).toEqual([]);
  });
});
