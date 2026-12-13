/* global require, module, fetch, AbortSignal -- live GitHub release acceptance boundary */
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const yaml = require('js-yaml');
const { validateHubIndexManifest } = require('@ai-primitives-hub/infra');

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function hubRepository(hubUrl) {
  const url = new URL(hubUrl);
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password
    || url.search || url.hash || !/^\/[\w.-]+\/[\w.-]+\/?$/.test(url.pathname)) {
    throw new Error('--hub-url must be a credential-free https://github.com/OWNER/REPOSITORY URL.');
  }
  return url.pathname.slice(1).replace(/\/$/, '');
}

async function readGitHub(endpoint, token, limit, fetchImpl = fetch, binary = false) {
  const response = await fetchImpl(`https://api.github.com${endpoint}`, {
    headers: { Accept: binary ? 'application/octet-stream' : 'application/vnd.github+json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(120000)
  });
  if (!response.ok) {
    const hint = response.status === 404 ? ' (private/internal repositories return 404 without read access)' : '';
    throw new Error(`GitHub ${endpoint}: HTTP ${response.status}${hint}`);
  }
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body.cancel();
    throw new Error(`GitHub ${endpoint} exceeds ${limit} bytes.`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) {
      throw new Error(`GitHub ${endpoint} exceeds ${limit} bytes.`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readAsset(repository, assetId, token, limit = 100 * 1024 * 1024, fetchImpl) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !Number.isSafeInteger(assetId) || assetId <= 0) {
    throw new Error('Invalid GitHub release asset coordinates.');
  }
  return readGitHub(`/repos/${repository}/releases/assets/${assetId}`, token, limit, fetchImpl, true);
}

async function prepareLiveRelease(hubUrl, token, root, fetchImpl) {
  const repository = hubRepository(hubUrl);
  const release = JSON.parse(await readGitHub(`/repos/${repository}/releases/latest`, token, 1024 * 1024, fetchImpl));
  if (release.draft || release.prerelease || !release.tag_name?.startsWith('hub-index-')) {
    throw new Error('The latest stable release must be a hub-index-* publication.');
  }
  const asset = (name) => {
    const matches = release.assets.filter((entry) => entry.name === name);
    if (matches.length !== 1) {
      throw new Error(`Latest release ${release.tag_name} requires exactly one ${name} asset.`);
    }
    return matches[0];
  };
  const manifest = JSON.parse(await readAsset(repository, asset('manifest.json').id, token, 1024 * 1024, fetchImpl));
  validateHubIndexManifest(manifest);
  const readBoundFile = async (field, name) => {
    const descriptor = manifest[field];
    if (descriptor?.name !== name || !/^[0-9a-f]{64}$/.test(descriptor.sha256)
      || !Number.isSafeInteger(descriptor.size) || descriptor.size <= 0 || descriptor.size > 32 * 1024 * 1024) {
      throw new Error(`Manifest must bind the ${name} asset by size and SHA-256.`);
    }
    const bytes = await readAsset(repository, asset(name).id, token, descriptor.size, fetchImpl);
    if (bytes.length !== descriptor.size || sha256(bytes) !== descriptor.sha256) {
      throw new Error(`Release ${name} failed manifest integrity verification.`);
    }
    return bytes;
  };
  asset(manifest.file.name);
  const configBytes = await readBoundFile('hubConfig', 'hub-config.yml');
  const catalogBytes = await readBoundFile('catalog', 'catalog.json');
  const config = yaml.load(configBytes.toString('utf8'));
  const catalog = JSON.parse(catalogBytes);
  if (config.telemetry !== undefined) {
    throw new Error('Live acceptance requires a release Hub configuration with telemetry omitted.');
  }
  if (catalog.hubId !== manifest.hubId || catalog.sourceRevision !== manifest.sourceRevision
    || !Array.isArray(catalog.bundles) || catalog.bundles.length !== manifest.totals?.bundles) {
    throw new Error('Released catalog does not match the index generation.');
  }
  const directory = path.join(root, 'live-release');
  await fs.mkdir(directory);
  const configFile = path.join(directory, 'hub-config.yml');
  const catalogFile = path.join(directory, 'catalog.json');
  await fs.writeFile(configFile, configBytes);
  await fs.writeFile(catalogFile, catalogBytes);
  await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return {
    hubUrl, repository, tag: release.tag_name, hubId: manifest.hubId, configFile, catalogFile,
    from: `github:${repository}@${release.tag_name}`, manifest,
    releaseUrl: release.html_url
  };
}

module.exports = { hubRepository, prepareLiveRelease, readAsset, sha256 };
