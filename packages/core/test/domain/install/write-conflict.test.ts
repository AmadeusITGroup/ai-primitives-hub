import {
  describe,
  expect,
  it,
} from 'vitest';
import {
  assessInstallDestinations,
  classifyInstallDestination,
} from '../../../src/domain/install/write-conflict';

const destination = '/target/prompts/example.md';

describe('classifyInstallDestination', () => {
  it('allows a free path', () => {
    expect(classifyInstallDestination({
      path: destination,
      bundleId: 'current',
      exists: false,
      owners: []
    })).toBeUndefined();
  });

  it('requires force to replace an unrecorded file', () => {
    const input = {
      path: destination,
      bundleId: 'current',
      exists: true,
      owners: []
    };

    expect(classifyInstallDestination(input)).toMatchObject({ reason: 'unrecorded-file' });
    expect(classifyInstallDestination({ ...input, force: true })).toBeUndefined();
  });

  it('requires force and takeOverOwned to take a path owned by another bundle', () => {
    const input = {
      path: destination,
      bundleId: 'current',
      exists: true,
      owners: [{ path: destination, bundleId: 'other', checksum: 'abc' }]
    };

    expect(classifyInstallDestination(input)).toMatchObject({ reason: 'owned-by-another-bundle', ownerBundleId: 'other' });
    expect(classifyInstallDestination({ ...input, force: true })).toMatchObject({ reason: 'owned-by-another-bundle' });
    expect(classifyInstallDestination({ ...input, force: true, takeOverOwned: true })).toBeUndefined();
  });

  it('allows replacing an unchanged file owned by the same bundle', () => {
    expect(classifyInstallDestination({
      path: destination,
      bundleId: 'current',
      exists: true,
      observedChecksum: 'abc',
      owners: [{ path: destination, bundleId: 'current', checksum: 'sha256:abc' }]
    })).toBeUndefined();
  });

  it('requires force to overwrite a locally modified managed file', () => {
    const input = {
      path: destination,
      bundleId: 'current',
      exists: true,
      observedChecksum: 'changed',
      owners: [{ path: destination, bundleId: 'current', checksum: 'abc' }]
    };

    expect(classifyInstallDestination(input)).toMatchObject({ reason: 'modified-managed-file' });
    expect(classifyInstallDestination({ ...input, force: true })).toBeUndefined();
  });

  it('allows an unchanged file relinquished earlier in the same update run', () => {
    expect(classifyInstallDestination({
      path: destination,
      bundleId: 'current',
      exists: true,
      observedChecksum: 'abc',
      owners: [],
      releasedOwners: [{ path: destination, bundleId: 'previous', checksum: 'sha256:abc' }]
    })).toBeUndefined();
  });

  it('protects a modified file relinquished earlier in the same update run', () => {
    expect(classifyInstallDestination({
      path: destination,
      bundleId: 'current',
      exists: true,
      observedChecksum: 'changed',
      owners: [],
      releasedOwners: [{ path: destination, bundleId: 'previous', checksum: 'abc' }]
    })).toMatchObject({ reason: 'modified-managed-file', ownerBundleId: 'previous' });
  });
});

describe('forcePaths (the user chose to replace one file)', () => {
  it('replaces a listed path for every reason, and only that path', () => {
    const owned = { path: destination, bundleId: 'current', exists: true, owners: [{ path: destination, bundleId: 'other', checksum: 'abc' }] };
    const policy = { forcePaths: [destination] };

    expect(classifyInstallDestination({ ...owned, ...policy })).toBeUndefined();
    expect(classifyInstallDestination({ path: destination, bundleId: 'current', exists: true, owners: [], ...policy })).toBeUndefined();
    expect(classifyInstallDestination({ ...owned, path: '/target/prompts/other.md', owners: [{ ...owned.owners[0], path: '/target/prompts/other.md' }], ...policy }))
      .toMatchObject({ reason: 'owned-by-another-bundle' });
  });

  it('reports a listed path as overwritten', () => {
    const conflicts = [{ path: destination, reason: 'owned-by-another-bundle' as const, ownerBundleId: 'other' }];

    expect(assessInstallDestinations(conflicts, { forcePaths: [destination] })).toEqual({ conflicts: [], overwritten: conflicts });
  });
});

describe('assessInstallDestinations', () => {
  const conflicts = [
    { path: '/target/a.md', reason: 'unrecorded-file' as const },
    { path: '/target/b.md', reason: 'owned-by-another-bundle' as const, ownerBundleId: 'other' },
    { path: '/target/c.md', reason: 'modified-managed-file' as const, ownerBundleId: 'current' }
  ];

  it('keeps every conflict without force', () => {
    expect(assessInstallDestinations(conflicts, { takeOverOwned: true })).toEqual({ conflicts, overwritten: [] });
  });

  it('overwrites every conflict reason with force when the install takes over owned files', () => {
    expect(assessInstallDestinations(conflicts, { force: true, takeOverOwned: true })).toEqual({ conflicts: [], overwritten: conflicts });
  });

  it('keeps files another bundle owns when the install cannot take them over', () => {
    expect(assessInstallDestinations(conflicts, { force: true })).toEqual({
      conflicts: [conflicts[1]],
      overwritten: [conflicts[0], conflicts[2]]
    });
  });
});
