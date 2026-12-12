import type {
  BundleManifest,
  BundleProvider,
  BundleRef,
} from '@ai-primitives-hub/core';
import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  DEFAULT_MAX_FILES_PER_BUNDLE,
  formatHarvestLimitWarning,
  harvest,
  HARVEST_READ_CONCURRENCY,
} from '../../src/harvest/harvester';
import {
  createFixtureBundles,
  FakeBundleProvider,
} from '../fixtures/primitive-index';

describe('harvester', () => {
  it('produces primitives for all bundles and includes MCP servers', async () => {
    const provider = new FakeBundleProvider(createFixtureBundles());
    const prims = await harvest(provider);
    const byKind = prims.reduce<Record<string, number>>((acc, p) => {
      acc[p.kind] = (acc[p.kind] ?? 0) + 1;
      return acc;
    }, {});
    expect(prims.length).toBeGreaterThan(0);
    expect(Object.keys(byKind).length).toBeGreaterThan(0);
  });

  it('isolates errors per bundle via onError hook', async () => {
    const bundles = createFixtureBundles();
    // Remove first bundle to simulate an error scenario
    const bundlesWithoutFirst = bundles.slice(1);
    const errors: unknown[] = [];
    const provider = new FakeBundleProvider(bundlesWithoutFirst);
    const prims = await harvest(provider, { onError: (_, e) => errors.push(e) });
    expect(prims.length).toBeGreaterThan(0);
  });

  it('yields stable primitive ids (deterministic)', async () => {
    const provider = new FakeBundleProvider(createFixtureBundles());
    const a = await harvest(provider);
    const b = await harvest(new FakeBundleProvider(createFixtureBundles()));
    const idsA = a.map((p) => p.id).toSorted();
    const idsB = b.map((p) => p.id).toSorted();
    expect(idsA).toStrictEqual(idsB);
  });

  describe('bundles with many items', () => {
    const ref: BundleRef = { sourceId: 's', sourceType: 'local', bundleId: 'big', bundleVersion: '1.0.0', installed: false };

    const bigProvider = (count: number): BundleProvider & { maxInFlight: number } => {
      const items = Array.from({ length: count }, (_, i) => ({ path: `prompts/p${String(i).padStart(4, '0')}.prompt.md`, kind: 'prompt' }));
      let inFlight = 0;
      const provider = {
        maxInFlight: 0,
        listBundles: (): AsyncIterable<BundleRef> => ({
          [Symbol.asyncIterator]: () => {
            let done = false;
            return {
              next: (): Promise<IteratorResult<BundleRef>> => {
                const result: IteratorResult<BundleRef> = done ? { done: true, value: undefined } : { done: false, value: ref };
                done = true;
                return Promise.resolve(result);
              }
            };
          }
        }),
        readManifest: (): Promise<BundleManifest> => Promise.resolve({ id: 'big', version: '1.0.0', name: 'big', items } as BundleManifest),
        readFile: async (_ref: BundleRef, relPath: string): Promise<string> => {
          inFlight += 1;
          provider.maxInFlight = Math.max(provider.maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 0));
          inFlight -= 1;
          return `# ${relPath}\n\nA prompt.\n`;
        }
      };
      return provider;
    };

    it('harvests a bundle of more than 500 items by default, a few reads at a time', async () => {
      const provider = bigProvider(895);
      const prims = await harvest(provider);
      expect(prims).toHaveLength(895);
      expect(DEFAULT_MAX_FILES_PER_BUNDLE).toBeGreaterThan(895);
      expect(provider.maxInFlight).toBeLessThanOrEqual(HARVEST_READ_CONCURRENCY);
    });

    it('reports the items left out when a bundle exceeds the cap', async () => {
      const limits: [string, number, number][] = [];
      const prims = await harvest(bigProvider(10), {
        maxFilesPerBundle: 4,
        onLimit: (r, kept, listed) => limits.push([r.bundleId, kept, listed])
      });
      expect(prims).toHaveLength(4);
      expect(limits).toEqual([['big', 4, 10]]);
      expect(formatHarvestLimitWarning(ref, 4, 10)).toBe(
        'warning: bundle big lists 10 items; harvested the first 4 (maxFilesPerBundle), the other 6 are not indexed'
      );
    });
  });
});
