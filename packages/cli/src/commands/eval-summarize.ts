/**
 * `eval summarize` command.
 *
 * Converts a skill-eval workspace into a framework-neutral summary JSON file.
 * @module commands/eval-summarize
 */
import * as path from 'node:path';
import {
  summarizeEvalWorkspace,
} from '@ai-primitives-hub/app';
import {
  RegistryError,
} from '@ai-primitives-hub/core';
import {
  Command,
  type Context,
  formatOutput,
  Option,
  type OutputFormat,
} from '../framework';

const EXIT_USAGE = 64;
const EXIT_BAD_INPUT = 65;
const EXIT_IO = 74;

/**
 * Convert a local skill-eval workspace into a summary file.
 */
export class EvalSummarizeCommand extends Command {
  public static readonly paths = [['eval', 'summarize']];

  public static readonly usage = Command.Usage({
    description: 'Convert a skill-eval workspace into an eval summary file.',
    category: 'Build & Author',
    details: `
      Usage: ai-primitives-hub eval summarize --workspace <dir> --evals-file <file> --item-id <id> --harness <text> --framework-version <text> --out-file <file> [options]

      This standalone command remains available for local evaluation workflows.
      bundle build --eval-inputs can also convert a workspace during release packaging.

      Options:
        --workspace <dir>              Workspace directory (repeatable for multiple trials)
        --evals-file <file>            Skill eval cases file
        --item-id <id>                 Collection item id
        --harness <text>               Harness identifier
        --framework-version <text>     Skill-eval framework version
        --report-url <https-url>       HTTPS evaluation report URL
        --up-to-iteration <N>          Include iterations up to N
        --activation <file>            Optional trigger activation data
        --out-file <file>              Summary output path
        --overwrite                    Replace an existing output file
        -o, --output <format>          Output format (text, json, yaml, ndjson)
    `
  });

  public workspace = Option.Array('--workspace', { required: true });
  public evalsFile = Option.String('--evals-file', { required: true });
  public itemId = Option.String('--item-id', { required: true });
  public harness = Option.String('--harness', { required: true });
  public frameworkVersion = Option.String('--framework-version', { required: true });
  public reportUrl = Option.String('--report-url');
  public upToIteration = Option.String('--up-to-iteration');
  public activation = Option.String('--activation');
  public outFile = Option.String('--out-file', { required: true });
  public overwrite = Option.Boolean('--overwrite', false);
  public output = Option.String('-o,--output', 'text');
  public commandContext!: { ctx: Context };

  public async execute(): Promise<number> {
    const { ctx } = this.commandContext;
    const output = this.output ?? 'text';
    const validOutputs: readonly OutputFormat[] = ['text', 'json', 'yaml', 'ndjson'];
    if (!validOutputs.includes(output as OutputFormat)) {
      ctx.stderr.write(`Invalid --output value: ${String(output)}\n`);
      return EXIT_USAGE;
    }

    if (this.reportUrl !== undefined && !isHttpsUrl(this.reportUrl)) {
      ctx.stderr.write('--report-url must be an https URL\n');
      return EXIT_USAGE;
    }

    let upToIteration: number | undefined;
    if (this.upToIteration !== undefined) {
      upToIteration = Number(this.upToIteration);
      if (!Number.isSafeInteger(upToIteration) || upToIteration < 1) {
        ctx.stderr.write('--up-to-iteration must be a positive integer\n');
        return EXIT_USAGE;
      }
    }

    const cwd = ctx.cwd();
    const evalsFile = path.resolve(cwd, this.evalsFile);
    const outputPath = path.resolve(cwd, this.outFile);
    if (!this.overwrite && await ctx.fs.exists(outputPath)) {
      ctx.stderr.write(`${this.outFile} already exists; pass --overwrite to replace it\n`);
      return EXIT_IO;
    }

    try {
      const { summary, warning } = await summarizeEvalWorkspace({
        fs: ctx.fs,
        workspaceDirs: this.workspace.map((directory) => path.resolve(cwd, directory)),
        evalsFile,
        itemId: this.itemId,
        kind: 'skill',
        harness: this.harness,
        frameworkVersion: this.frameworkVersion,
        sourcePath: path.relative(cwd, evalsFile).replaceAll('\\', '/'),
        reportUrl: this.reportUrl,
        upToIteration,
        activationFile: this.activation ? path.resolve(cwd, this.activation) : undefined
      });

      await ctx.fs.mkdir(path.dirname(outputPath), { recursive: true });
      await ctx.fs.writeFile(outputPath, `${JSON.stringify(summary, null, 2)}\n`);
      formatOutput({
        ctx,
        command: 'eval.summarize',
        output: output as OutputFormat,
        status: warning ? 'warning' : 'ok',
        data: { summary },
        warnings: warning ? [warning] : [],
        textRenderer: () => `Eval summary written to ${this.outFile}\n`
      });
      return 0;
    } catch (error) {
      if (error instanceof RegistryError && error.code.startsWith('EVALS.')) {
        ctx.stderr.write(`${error.message}\n`);
        return EXIT_BAD_INPUT;
      }
      if (error instanceof Error && (error.message.includes('JSON') || error.message.includes('parse'))) {
        ctx.stderr.write(`Failed to summarize eval workspace: ${error.message}\n`);
        return EXIT_BAD_INPUT;
      }
      ctx.stderr.write(`Failed to summarize eval workspace: ${error instanceof Error ? error.message : String(error)}\n`);
      return EXIT_IO;
    }
  }
}

const isHttpsUrl = (value: string): boolean => {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};
