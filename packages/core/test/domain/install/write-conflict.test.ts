import {
  describe,
  expect,
  it,
} from 'vitest';
import {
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

  it('never allows force to take a path owned by another bundle', () => {
    expect(classifyInstallDestination({
      path: destination,
      bundleId: 'current',
      force: true,
      exists: true,
      owners: [{ path: destination, bundleId: 'other', checksum: 'abc' }]
    })).toMatchObject({ reason: 'owned-by-another-bundle', ownerBundleId: 'other' });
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

  it('does not let force overwrite a locally modified managed file', () => {
    expect(classifyInstallDestination({
      path: destination,
      bundleId: 'current',
      force: true,
      exists: true,
      observedChecksum: 'changed',
      owners: [{ path: destination, bundleId: 'current', checksum: 'abc' }]
    })).toMatchObject({ reason: 'modified-managed-file' });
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
