import * as path from 'node:path';
import type {
  RecordLocation,
  ToolEntry,
} from '@ai-primitives-hub/core';
import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  declinedDestinationsOf,
  destinationOwnersOf,
  type LocatedToolEntry,
} from '../../src/records';

const root = path.resolve('/repo');
const location = { path: path.join(root, 'ai-primitives-hub.lock.json'), root, level: 'repository' } as RecordLocation;
const located = (bundleId: string, tool: string, entry: Partial<ToolEntry>): LocatedToolEntry => ({
  location,
  bundleId,
  tool,
  entry: { version: '1.0.0', sourceId: 'src', sourceType: 'local', installedAt: '2026-01-01T00:00:00Z', files: [], ...entry }
});

describe('destinationOwnersOf', () => {
  it('lists every recorded file as an absolute path with its bundle', () => {
    const owners = destinationOwnersOf([located('team-a', 'vscode', { files: [{ path: '.github/prompts/a.prompt.md', checksum: 'sha256:abc' }] })]);

    expect(owners).toEqual([{
      path: path.join(root, '.github', 'prompts', 'a.prompt.md'), bundleId: 'team-a', identity: expect.any(String), checksum: 'sha256:abc'
    }]);
  });
});

describe('declinedDestinationsOf', () => {
  it('returns the declined files of the bundle\'s entries for the tool only', () => {
    const entries = [
      located('team-a', 'vscode', { declined: [{ path: '.github/prompts/a.prompt.md', heldBy: 'team-b' }] }),
      located('team-a', 'kiro', { declined: [{ path: '.kiro/steering/a.md' }] }),
      located('team-c', 'vscode', { declined: [{ path: '.github/prompts/c.prompt.md' }] })
    ];

    expect(declinedDestinationsOf(entries, 'team-a', '1.0.0', 'vscode')).toEqual([
      { path: path.join(root, '.github', 'prompts', 'a.prompt.md'), heldBy: 'team-b' }
    ]);
  });
});
