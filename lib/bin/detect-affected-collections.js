#!/usr/bin/env node
const path = require('path');

const { listCollectionFiles, readCollection, resolveCollectionItemPaths, resolveCollectionReadmePath, normalizeRepoRelativePath } = require('../dist');

function parseArgs(argv) {
  const out = { changedPaths: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--changed-path' && argv[i + 1]) {
      out.changedPaths.push(argv[i + 1]);
      i++;
    }
  }
  return out;
}

function normalizePath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\//, '').trim();
}

const repoRoot = process.cwd();
const args = parseArgs(process.argv.slice(2));

const changedPaths = args.changedPaths.map(normalizePath).filter(Boolean);
const changedSet = new Set(changedPaths);

// Git reports a submodule update as the gitlink path, not its child files.
function overlapsChanged(file) {
  if (changedSet.has(file)) {
    return true;
  }
  for (let slash = file.lastIndexOf('/'); slash > 0; slash = file.lastIndexOf('/', slash - 1)) {
    if (changedSet.has(file.slice(0, slash))) {
      return true;
    }
  }
  return false;
}

const collectionFiles = listCollectionFiles(repoRoot);
const affected = [];

for (const file of collectionFiles) {
  const collection = readCollection(repoRoot, file);
  const itemPaths = resolveCollectionItemPaths(repoRoot, collection);
  const itemPathsSet = new Set(itemPaths.map(normalizePath));
  const evalPaths = [];
  for (const item of Array.isArray(collection.items) ? collection.items : []) {
    const evalPath = typeof item?.evals === 'string' ? item.evals : item?.evals?.path;
    if (typeof evalPath === 'string') {
      try {
        evalPaths.push(normalizeRepoRelativePath(evalPath.trim()));
      } catch {
        // Invalid declarations are handled by collection validation.
      }
    }
  }
  const readmePath = resolveCollectionReadmePath(collection);

  // Check if collection file itself changed
  const normalizedFile = normalizePath(file);
  if (changedSet.has(normalizedFile)) {
    affected.push({ id: collection.id, file });
    continue;
  }

  // Check if any item path changed
  if (changedPaths.some(cp => itemPathsSet.has(cp)) || evalPaths.some(overlapsChanged)) {
    affected.push({ id: collection.id, file });
    continue;
  }

  // Check if readme changed
  if (readmePath) {
    const normalizedReadme = normalizePath(readmePath);
    if (changedSet.has(normalizedReadme)) {
      affected.push({ id: collection.id, file });
    }
  }
}

process.stdout.write(JSON.stringify({ affected }, null, 2) + '\n');
