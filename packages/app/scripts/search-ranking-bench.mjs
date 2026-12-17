#!/usr/bin/env node
/**
 * Measure primitive search ranking against the gold set in search-ranking-gold.json.
 *
 * Fetches github/awesome-copilot at the pinned commit, builds an index per search
 * profile with `buildIndex`, runs every query through `searchIndex` (the path the
 * extension uses, relevance floors included) and reports nDCG@10, MRR@10, R@5 and P@1.
 *
 * Usage: pnpm -C packages/app run bench:search-ranking [-- options]
 *   --profile <ids>   Comma-separated profiles (default: bm25-v1,ternlight-dual-v1)
 *   --corpus <dir>    Use an existing checkout of the corpus at the pinned commit
 *   --cache <dir>     Where the corpus and indexes are kept (default: OS temp dir)
 *   --misses          List the queries whose top result is not relevant
 *   --json            Print the results as JSON
 * Requires a prior `pnpm -C packages -r build`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const require = createRequire(import.meta.url);
const { buildIndex, searchIndex } = require('../dist/index.js');
const { LocalFolderBundleProvider } = require('@ai-primitives-hub/infra');

const here = path.dirname(fileURLToPath(import.meta.url));
const gold = JSON.parse(fs.readFileSync(path.join(here, 'search-ranking-gold.json'), 'utf8'));
// `pnpm run <script> -- <options>` passes the `--` through.
const argv = process.argv.slice(2);
const { values: args } = parseArgs({
  args: argv[0] === '--' ? argv.slice(1) : argv,
  options: {
    profile: { type: 'string', default: 'bm25-v1,ternlight-dual-v1' },
    corpus: { type: 'string' },
    cache: { type: 'string', default: path.join(os.tmpdir(), 'ai-primitives-hub-search-bench') },
    misses: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false }
  }
});

const KIND_OF_FOLDER = { agents: 'agent', instructions: 'instruction', skills: 'skill' };
const SUFFIX_OF_FOLDER = { agents: /\.agent\.md$/, instructions: /\.instructions\.md$/, skills: /\/SKILL\.md$/ };

const log = (message) => {
  process.stderr.write(`[search-bench] ${message}\n`);
};

/**
 * Check out the corpus at the pinned commit, once per cache directory.
 * @returns {string} Corpus root.
 */
function fetchCorpus() {
  const dir = path.join(args.cache, `corpus-${gold.corpus.commit}`);
  // Written only after the checkout, so a fetch that failed is not taken for a corpus.
  const ready = path.join(dir, '.corpus-ready');
  if (fs.existsSync(ready)) {
    return dir;
  }
  log(`fetching ${gold.corpus.repository} at ${gold.corpus.commit}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const git = (...gitArgs) => execFileSync('git', gitArgs, { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] });
  git('init', '--quiet');
  git('fetch', '--quiet', '--depth', '1', gold.corpus.repository, gold.corpus.commit);
  git('checkout', '--quiet', 'FETCH_HEAD');
  fs.writeFileSync(ready, '');
  return dir;
}

/**
 * List the primitive files of a corpus folder, as corpus-relative paths.
 * @param {string} corpus - Corpus root.
 * @param {string} folder - agents, instructions or skills.
 * @returns {string[]} Sorted paths.
 */
function primitiveFiles(corpus, folder) {
  return fs.readdirSync(path.join(corpus, folder), { recursive: true })
    .map((file) => `${folder}/${String(file).split(path.sep).join('/')}`)
    .filter((file) => SUFFIX_OF_FOLDER[folder].test(file) && (folder !== 'skills' || file.split('/').length === 3))
    .toSorted();
}

/**
 * Lay out one local bundle per corpus folder (agents, instructions, skills).
 * @param {string} corpus - Corpus root.
 * @returns {string} Bundles root.
 */
function writeBundles(corpus) {
  const root = path.join(args.cache, `bundles-${gold.corpus.commit}`);
  fs.rmSync(root, { recursive: true, force: true });
  for (const folder of gold.corpus.folders) {
    const files = primitiveFiles(corpus, folder);
    const bundle = path.join(root, folder);
    fs.mkdirSync(bundle, { recursive: true });
    fs.cpSync(path.join(corpus, folder), path.join(bundle, folder), { recursive: true });
    const items = files.map((file) => `  - { path: ${JSON.stringify(file)}, kind: ${KIND_OF_FOLDER[folder]} }`);
    fs.writeFileSync(path.join(bundle, 'deployment-manifest.yml'), [
      `id: ${folder}`, 'version: 1.0.0', `name: ${folder}`, 'items:', ...items, ''
    ].join('\n'));
  }
  return root;
}

const idOf = (primitivePath) => primitivePath
  .replace(/\.agent\.md$/, '')
  .replace(/\.instructions\.md$/, '')
  .replace(/\/SKILL\.md$/, '');

/**
 * Expand the relevant ids of a query, `*` included, against the corpus ids.
 * @param {string[]} patterns - Relevant ids or patterns.
 * @param {string[]} ids - Every corpus id.
 * @returns {Set<string>} Relevant corpus ids.
 */
function relevantIds(patterns, ids) {
  const relevant = new Set();
  for (const pattern of patterns) {
    const escaped = pattern.split('*').map((part) => part.replaceAll(/[.+?^${}()|[\]\\]/g, String.raw`\$&`));
    const matcher = new RegExp(`^${escaped.join('.*')}$`);
    const matched = ids.filter((id) => matcher.test(id));
    if (matched.length === 0) {
      log(`warning: no corpus primitive matches ${pattern}`);
    }
    for (const id of matched) {
      relevant.add(id);
    }
  }
  return relevant;
}

const dcg = (gains) => gains.reduce((sum, gain, rank) => sum + gain / Math.log2(rank + 2), 0);
const mean = (rows, metric) => rows.reduce((sum, row) => sum + row[metric], 0) / rows.length;

/**
 * Build the index for a profile and score every gold query against it.
 * @param {string} bundles - Bundles root.
 * @param {string} profile - Search profile id.
 * @param {string[]} ids - Every corpus id.
 * @returns {Promise<object>} Aggregate metrics and per-query rows.
 */
async function runProfile(bundles, profile, ids) {
  const indexPath = path.join(args.cache, `index-${gold.corpus.commit}-${profile}.json`);
  const started = Date.now();
  const built = await buildIndex({
    provider: new LocalFolderBundleProvider({ root: bundles, sourceId: 'awesome-copilot' }),
    outFile: indexPath,
    profile,
    force: true
  });
  log(`${profile}: indexed ${built.primitives} primitives in ${((Date.now() - started) / 1000).toFixed(1)} s`);

  const rows = [];
  const times = [];
  for (const entry of gold.queries) {
    const relevant = relevantIds(entry.relevant, ids);
    const before = process.hrtime.bigint();
    const result = await searchIndex({ indexPath, profile, query: { q: entry.query, limit: 10 } });
    times.push(Number(process.hrtime.bigint() - before) / 1e6);
    const top = result.hits.map((hit) => idOf(hit.primitive.path));
    const gains = top.map((id) => (relevant.has(id) ? 1 : 0));
    const ideal = Array.from({ length: Math.min(relevant.size, 10) }, () => 1);
    const first = gains.indexOf(1);
    rows.push({
      id: entry.id,
      type: entry.type,
      query: entry.query,
      top: top.slice(0, 3),
      ndcg: ideal.length === 0 ? 0 : dcg(gains) / dcg(ideal),
      mrr: first === -1 ? 0 : 1 / (first + 1),
      r5: relevant.size === 0 ? 0 : gains.slice(0, 5).reduce((sum, gain) => sum + gain, 0) / Math.min(relevant.size, 5),
      p1: gains[0] === 1 ? 1 : 0
    });
  }
  const keyword = rows.filter((row) => row.type === 'K');
  const natural = rows.filter((row) => row.type === 'N');
  const sorted = times.toSorted((a, b) => a - b);
  return {
    profile,
    primitives: built.primitives,
    nDCG10: mean(rows, 'ndcg'),
    MRR10: mean(rows, 'mrr'),
    R5: mean(rows, 'r5'),
    P1: mean(rows, 'p1'),
    nDCGKeyword: mean(keyword, 'ndcg'),
    nDCGNatural: mean(natural, 'ndcg'),
    medianQueryMs: sorted[Math.floor(sorted.length / 2)],
    misses: rows.filter((row) => row.p1 === 0).map(({ id, type, query, top }) => ({ id, type, query, top }))
  };
}

const corpus = args.corpus ? path.resolve(args.corpus) : fetchCorpus();
const bundles = writeBundles(corpus);
const ids = gold.corpus.folders.flatMap((folder) => primitiveFiles(corpus, folder)).map(idOf);
const results = [];
for (const profile of args.profile.split(',').map((id) => id.trim()).filter(Boolean)) {
  results.push(await runProfile(bundles, profile, ids));
}

if (args.json) {
  process.stdout.write(`${JSON.stringify({ corpus: gold.corpus, results }, null, 2)}\n`);
} else {
  const f = (value) => value.toFixed(3);
  process.stdout.write([
    `Corpus ${gold.corpus.repository} at ${gold.corpus.commit.slice(0, 7)}, ${ids.length} primitives, ${gold.queries.length} queries`,
    '',
    '| Profile | nDCG@10 | MRR@10 | R@5 | P@1 | nDCG keyword | nDCG natural | Median query |',
    '|---|---|---|---|---|---|---|---|',
    ...results.map((r) => `| \`${r.profile}\` | ${f(r.nDCG10)} | ${f(r.MRR10)} | ${f(r.R5)} | ${f(r.P1)} | ${f(r.nDCGKeyword)} | ${f(r.nDCGNatural)} | ${r.medianQueryMs.toFixed(1)} ms |`),
    ''
  ].join('\n'));
  if (args.misses) {
    for (const r of results) {
      process.stdout.write(`\nTop result not relevant, ${r.profile}:\n`);
      for (const miss of r.misses) {
        process.stdout.write(`  ${miss.id} ${miss.type} "${miss.query}": ${miss.top.join(', ') || '(no results)'}\n`);
      }
    }
  }
}
