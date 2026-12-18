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
  renderError,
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

      This standalone command supports local evaluation workflows.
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
    const emitError = (error: RegistryError): void => {
      if (output === 'json') {
        formatOutput({ ctx, command: 'eval.summarize', output, status: 'error', data: null, errors: [error.toJSON()] });
      } else {
        renderError(error, ctx);
      }
    };
    const validOutputs: readonly OutputFormat[] = ['text', 'json', 'yaml', 'ndjson'];
    if (!validOutputs.includes(output as OutputFormat)) {
      emitError(new RegistryError({ code: 'USAGE.INVALID_ARGUMENT', message: `Invalid --output value: ${String(output)}` }));
      return EXIT_USAGE;
    }

    if (this.reportUrl !== undefined && !isHttpsUrl(this.reportUrl)) {
      emitError(new RegistryError({ code: 'USAGE.INVALID_ARGUMENT', message: '--report-url must be an https URL' }));
      return EXIT_USAGE;
    }

    let upToIteration: number | undefined;
    if (this.upToIteration !== undefined) {
      upToIteration = Number(this.upToIteration);
      if (!Number.isSafeInteger(upToIteration) || upToIteration < 1) {
        emitError(new RegistryError({ code: 'USAGE.INVALID_ARGUMENT', message: '--up-to-iteration must be a positive integer' }));
        return EXIT_USAGE;
      }
    }

    const cwd = ctx.cwd();
    const evalsFile = path.resolve(cwd, this.evalsFile);
    const relativeCases = path.relative(cwd, evalsFile);
    const sourcePath = relativeCases !== '..' && !relativeCases.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relativeCases)
      ? relativeCases.replaceAll('\\', '/')
      : undefined;
    const outputPath = path.resolve(cwd, this.outFile);
    try {
      if (!this.overwrite && await ctx.fs.exists(outputPath)) {
        emitError(new RegistryError({ code: 'FS.WRITE_FAILED', message: `${this.outFile} already exists; pass --overwrite to replace it` }));
        return EXIT_IO;
      }
    } catch (error) {
      emitError(new RegistryError({
        code: 'FS.WRITE_FAILED',
        message: `Cannot check output path "${this.outFile}": ${error instanceof Error ? error.message : String(error)}`,
        cause: error
      }));
      return EXIT_IO;
    }

    let summary: Awaited<ReturnType<typeof summarizeEvalWorkspace>>['summary'];
    try {
      ({ summary } = await summarizeEvalWorkspace({
        fs: ctx.fs,
        workspaceDirs: this.workspace.map((directory) => path.resolve(cwd, directory)),
        evalsFile,
        itemId: this.itemId,
        kind: 'skill',
        harness: this.harness,
        frameworkVersion: this.frameworkVersion,
        sourcePath,
        reportUrl: this.reportUrl,
        upToIteration,
        activationFile: this.activation ? path.resolve(cwd, this.activation) : undefined
      }));
    } catch (error) {
      if (error instanceof RegistryError && (error.code.startsWith('EVAL.') || error.code === 'BUNDLE.INVALID_EVAL_CASES')) {
        emitError(error);
        return EXIT_BAD_INPUT;
      }
      if (error instanceof RegistryError && (error.code === 'FS.NOT_FOUND' || error.code === 'FS.READ_FAILED')) {
        emitError(error);
        return 1;
      }
      emitError(new RegistryError({
        code: error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
          ? 'FS.NOT_FOUND'
          : 'FS.READ_FAILED',
        message: `Failed to read eval inputs or workspace: ${error instanceof Error ? error.message : String(error)}`,
        cause: error
      }));
      return 1;
    }

    try {
      await ctx.fs.mkdir(path.dirname(outputPath), { recursive: true });
      await ctx.fs.writeFile(outputPath, `${JSON.stringify(summary, null, 2)}\n`);
      formatOutput({
        ctx,
        command: 'eval.summarize',
        output: output as OutputFormat,
        status: 'ok',
        data: { summary },
        warnings: [],
        textRenderer: () => `Eval summary written to ${this.outFile}\n`
      });
      return 0;
    } catch (error) {
      emitError(new RegistryError({
        code: 'FS.WRITE_FAILED',
        message: `Failed to write eval summary: ${error instanceof Error ? error.message : String(error)}`,
        cause: error
      }));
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
