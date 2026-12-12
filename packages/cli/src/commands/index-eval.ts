/**
 * `index eval` — pattern-based relevance eval.
 *
 * Loads a gold-set JSON file with `cases[]: PatternCase` and runs
 * every query through the shared search path (the index's own search
 * profile unless `--profile` is given, embeddings and relevance floors
 * included), reporting must-match satisfaction
 * per case + aggregated pass-rate. Exits non-zero when any case fails
 * so CI can gate ranking quality.
 * @module commands/index-eval
 */
import * as fs from 'node:fs';
import {
  createIndexSearcher,
  SEARCH_PROFILES,
  type SearchProfileId,
} from '@ai-primitives-hub/app';
import {
  defaultIndexFile,
} from '@ai-primitives-hub/infra';
import {
  type PatternCase,
  type PatternReport,
  renderPatternReportMarkdown,
  runPatternEvalWith,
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

/**
 * Index eval command class.
 * Runs pattern-based relevance eval against an index.
 */
export class IndexEvalCommand extends Command {
  public static readonly paths = [['index', 'eval']];

  public static readonly usage = Command.Usage({
    description: 'Run pattern-based relevance eval against an index.',
    category: 'Index & Search',
    details: `
      Usage: ai-primitives-hub index eval --gold <FILE> [options]

      Queries run the way the extension runs them: with the search profile
      the index was built with, including query embeddings and relevance
      floors. --profile picks another profile the index supports.

      Options:
        --gold <FILE>      Gold set with cases[] (required)
        --index <FILE>     Index file (default: the default index)
        --profile <ID>     Search profile, such as bm25-v1 or ternlight-dual-v1
        -o, --output       Output format

      Examples:
        ai-primitives-hub index eval --gold golden-queries.json
        ai-primitives-hub index eval --gold golden-queries.json --index /tmp/index.json
        ai-primitives-hub index eval --gold golden-queries.json --profile bm25-v1
    `
  });

  public gold = Option.String('--gold');
  public index = Option.String('--index');
  public profile = Option.String('--profile');
  public output = Option.String('-o,--output');
  public commandContext!: { ctx: Context };

  public async execute(): Promise<number> {
    const { ctx } = this.commandContext;

    const fmt = (this.output ?? 'text') as OutputFormat;

    if (!this.gold || this.gold.length === 0) {
      return failWith(ctx, fmt, 'index.eval', new RegistryError({
        code: 'USAGE.MISSING_FLAG',
        message: 'index eval: --gold <FILE> is required'
      }));
    }
    const profileError = validateProfile('index eval', this.profile);
    if (profileError) {
      return failWith(ctx, fmt, 'index.eval', profileError);
    }

    const indexPath = this.index ?? defaultIndexFile(ctx.env);

    let report: PatternReport;
    try {
      const raw = fs.readFileSync(this.gold, 'utf8');
      const parsed = JSON.parse(raw) as { cases: PatternCase[] };
      const search = createIndexSearcher({ indexPath, profile: this.profile as SearchProfileId | undefined });
      report = await runPatternEvalWith(search, parsed.cases);
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      const err = /ENOENT|no such file/i.test(msg)
        ? new RegistryError({
          code: 'INDEX.NOT_FOUND',
          message: `index eval: missing file (${msg})`,
          hint: 'Run `ai-primitives-hub index build` or `ai-primitives-hub index harvest` first.',
          cause: cause instanceof Error ? cause : undefined
        })
        : new RegistryError({
          code: 'INDEX.EVAL_FAILED',
          message: `index eval failed: ${msg}`,
          cause: cause instanceof Error ? cause : undefined
        });
      return failWith(ctx, fmt, 'index.eval', err);
    }

    formatOutput({
      ctx, command: 'index.eval', output: fmt, status: 'ok',
      data: report,
      textRenderer: (r) => renderPatternReportMarkdown(r)
    });

    // Non-zero exit when any case failed so CI treats it as a fail.
    return report.aggregate.failed > 0 ? 1 : 0;
  }
}

/**
 * Check a `--profile` value against the shared profiles.
 * @param command Command name for the message.
 * @param profile Value of `--profile`, if given.
 * @returns A usage error, or undefined when the value is valid or absent.
 */
export function validateProfile(command: string, profile: string | undefined): RegistryError | undefined {
  if (profile === undefined || Object.prototype.hasOwnProperty.call(SEARCH_PROFILES, profile)) {
    return undefined;
  }
  return new RegistryError({
    code: 'USAGE.INVALID_FLAG',
    message: `${command}: unknown --profile ${profile}`,
    hint: `Use one of: ${Object.keys(SEARCH_PROFILES).join(', ')}`
  });
}
