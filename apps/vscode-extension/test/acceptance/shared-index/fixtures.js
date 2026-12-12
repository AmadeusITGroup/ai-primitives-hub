/* global require, module, process -- Node fixture generator */
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { PrimitiveIndex, TernlightEmbeddingProvider } = require('@ai-primitives-hub/infra');

const HUB_ID = 'shared-index-acceptance';
const PROFILE = 'ternlight-dual-v1';
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

function primitive(version) {
  const title = `Aurora orchard ${version}`;
  return {
    id: `acceptance-orchard@${version}`,
    bundle: {
      sourceId: 'acceptance-source',
      sourceType: 'github',
      bundleId: 'acceptance-orchard',
      bundleVersion: version,
      installed: false
    },
    kind: 'prompt',
    path: 'prompts/orchard.prompt.md',
    title,
    description: 'A synthetic prompt about an aurora orchard.',
    bodyPreview: 'Explore a synthetic aurora orchard.',
    tags: ['acceptance'],
    contentHash: sha256(title)
  };
}

async function createFixtures(root) {
  for (const [generation, versions] of [['1', ['1.0.0']], ['2', ['1.0.0', '2.0.0']]]) {
    await createPublication(path.join(root, `generation-${generation}`), generation, versions.map(primitive));
  }
}

async function createPublication(dir, generation, primitives) {
  const model = new TernlightEmbeddingProvider();
  const sourceRevision = `acceptance-${generation}`;
  const index = await PrimitiveIndex.buildFromPrimitives(primitives, {
    hubId: HUB_ID,
    sourceRevision,
    sourceRevisions: Object.fromEntries(primitives.map((entry) => [entry.bundle.sourceId, sourceRevision])),
    searchProfileId: PROFILE,
    embeddings: model,
    embeddingStrategy: 'dual',
    vectorEncoding: 'i8'
  });
  const bytes = Buffer.from(JSON.stringify(index.toJSON()));
  const digest = sha256(bytes);
  const manifest = {
    kind: 'ai-primitives-hub/hub-index',
    schemaVersion: 1,
    hubId: HUB_ID,
    generation: `2026-01-0${generation}T00:00:00.000Z`,
    indexDigest: `sha256:${digest}`,
    sourceRevision,
    searchProfileId: PROFILE,
    embeddings: { provider: model.name, dim: model.dim, model: model.model },
    totals: { primitives: primitives.length, bundles: primitives.length },
    file: { name: 'primitive-index.v2.json', size: bytes.length, sha256: digest }
  };
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, manifest.file.name), bytes);
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
}

if (require.main === module) {
  if (!process.argv[2]) {
    throw new Error('Provide an output directory for the synthetic index fixtures.');
  }
  createFixtures(process.argv[2]).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = { createFixtures, createPublication, HUB_ID, primitive };
