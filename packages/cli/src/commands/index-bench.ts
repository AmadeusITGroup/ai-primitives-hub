/**
 * `index bench` — search microbenchmark.
 *
 * Loads a gold-set JSON file (same shape as `index eval`) and runs
 * each query N times through the shared search path (the index's own
 * search profile unless `--profile` is given, query embedding included),
 * reporting per-query
 * median/p95/max plus aggregate QPS.
 * @module commands/index-bench
 */
import * as fs from 'node:fs';
import {
  createIndexSearcher,
  type SearchProfileId,
} from '@ai-primitives-hub/app';
import {
  defaultIndexFile,
} from '@ai-primitives-hub/infra';
import {
  type BenchCase,
  renderBenchReportMarkdown,
  runBenchWith,
} from '@ai-primitives-hub/infra';
import {
  Command,
  type Context,
  failWith,
  formatOutput,
  Option,
  type OutputFormat,
  RegistryError,
} from '../framework';
import {
  validateProfile,
} from './index-eval';

/**
 * Index bench command class.
 * Runs a search microbenchmark over a gold-set against an index.
 */
export class IndexBenchCommand extends Command {
  public static readonly paths = [['index', 'bench']];

  public static readonly usage = Command.Usage({
    description: 'Run a search microbenchmark over a gold-set against an index.',
    category: 'Index & Search',
    details: `
      Usage: ai-primitives-hub index bench --gold <FILE> [options]

      Queries run the way the extension runs them, so the timing includes
      query embedding for semantic profiles.

      Options:
        --gold <FILE>        Gold set with cases[] (required)
        --index <FILE>       Index file (default: the default index)
        --profile <ID>       Search profile, such as bm25-v1 or ternlight-dual-v1
        --iterations <N>     Repetitions per query (default: 50)
        -o, --output         Output format

      Examples:
        ai-primitives-hub index bench --gold golden-queries.json
        ai-primitives-hub index bench --gold golden-queries.json --index /tmp/index.json
        ai-primitives-hub index bench --gold golden-queries.json --iterations 100
    `
  });

  public gold = Option.String('--gold');
  public index = Option.String('--index');
  public profile = Option.String('--profile');
  public iterations = Option.String('--iterations');
  public output = Option.String('-o,--output');
  public commandContext!: { ctx: Context };

  public async execute(): Promise<number> {
    const { ctx } = this.commandContext;

    const fmt = (this.output ?? 'text') as OutputFormat;

    if (!this.gold || this.gold.length === 0) {
      return failWith(ctx, fmt, 'index.bench', new RegistryError({
        code: 'USAGE.MISSING_FLAG',
        message: 'index bench: --gold <FILE> is required'
      }));
    }
    const profileError = validateProfile('index bench', this.profile);
    if (profileError) {
      return failWith(ctx, fmt, 'index.bench', profileError);
    }

    const indexPath = this.index ?? defaultIndexFile(ctx.env);
    const iterations = this.iterations ? Number.parseInt(this.iterations, 10) : 50;

    try {
      const raw = fs.readFileSync(this.gold, 'utf8');
      const parsed = JSON.parse(raw) as { cases: { id: string; query: BenchCase['query'] }[] };
      const cases: BenchCase[] = parsed.cases.map((c) => ({ id: c.id, query: c.query }));
      const search = createIndexSearcher({ indexPath, profile: this.profile as SearchProfileId | undefined });
      const report = await runBenchWith(search, cases, iterations);
      formatOutput({
        ctx, command: 'index.bench', output: fmt, status: 'ok',
        data: report,
        textRenderer: (r) => renderBenchReportMarkdown(r)
      });
      return 0;
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      const err = /ENOENT|no such file/i.test(msg)
        ? new RegistryError({
          code: 'INDEX.NOT_FOUND',
          message: `index bench: missing file (${msg})`,
          hint: 'Run `ai-primitives-hub index build` or `ai-primitives-hub index harvest` first.',
          cause: cause instanceof Error ? cause : undefined
        })
        : new RegistryError({
          code: 'INDEX.BENCH_FAILED',
          message: `index bench failed: ${msg}`,
          cause: cause instanceof Error ? cause : undefined
        });
      return failWith(ctx, fmt, 'index.bench', err);
    }
  }
}
