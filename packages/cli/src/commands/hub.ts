/**
 * `hub` commands.
 *
 * Subcommands:
 *   hub add <ref>         import a hub from a reference
 *   hub list              list saved hubs
 *   hub use [<id>|--clear]  set/clear the active hub
 *   hub remove <id>       remove a hub
 *   hub sync [<id>]       re-fetch a hub config (default: active)
 *   hub create            scaffold a hub-config.yml skeleton
 *   hub validate          validate a hub-config.yml offline
 *   hub refresh           sync the active hub (shorthand)
 *
 * Our `HubManager` (`@ai-primitives-hub/app`) names two methods the
 * reference branch's manager names differently: `useHub` here is
 * `setActiveHub`, and `removeHub` here is `deleteHub`. There is also no
 * `checkHub(hubId)` convenience — `hub list --check` instead calls
 * `verifyHubAvailability(reference)` per listed hub (boolean only, no
 * failure `reason` string).
 */
import * as path from 'node:path';
import {
  generateSourceConfigMarkdown,
  validateAllSourceConfigs,
  validateHubConfigFile,
} from '@ai-primitives-hub/app';
import type {
  AllSourceConfigsResult,
  DeepHubConfigValidationResult,
  HubConfigFileValidationResult,
  HubValidationProgress,
  SourceAdapterFactoryDeps,
  SourceAuthenticationContext,
} from '@ai-primitives-hub/app';
import type {
  GitHubSourceAuthCategory,
  HttpClient,
  TokenProvider,
} from '@ai-primitives-hub/core';
import {
  createGitHubSourceAuthRuntime,
  createGitHubSourceAuthSession,
  defaultTokenProvider,
  GITHUB_APP_AUTH_KEY_FILE,
  GITHUB_APP_CLIENT_ID,
  GITHUB_APP_ID,
  GITHUB_APP_INSTALLATION_ID,
  isGitHubAppAuthEnabled,
  NodeHttpClient,
  NodeProcessRunner,
  normalizeGitHubHubLocation,
  parseHubConfig,
} from '@ai-primitives-hub/infra';
import type {
  GitHubSourceAuthRuntime,
  GitHubSourceAuthSession,
  GitHubSourcePreflightReport,
} from '@ai-primitives-hub/infra';
import {
  Command,
  createHubManager,
  Option,
} from '../framework';
import {
  type Context,
  formatOutput,
  type OutputFormat,
  RegistryError,
  renderError,
} from '../framework';
import {
  executeHubScopedGovernance,
} from './hub-scoped-governance';
import {
  executeValidationGovernance,
  isGovernanceRequested,
} from './validation-governance';

/**
 * Context passed to hub command execute methods.
 */
interface HubCommandContext {
  ctx: Context;
  http?: HttpClient;
  tokens?: TokenProvider;
}

/**
 * Base class for hub commands with shared context.
 */
abstract class BaseHubCommand extends Command {
  /**
   * Get the CLI context. This needs to be set by the CLI entry point.
   */
  public commandContext!: HubCommandContext;

  public output = Option.String('-o,--output');
}

/**
 * hub list - list saved hubs
 */
export class HubListCommand extends BaseHubCommand {
  public static readonly paths = [['hub', 'list']];
  public static readonly usage = Command.Usage({
    description: 'List imported hubs and optionally check reachability.',
    category: 'Hub & Discovery',
    details: `
      Usage: ai-primitives-hub hub list [options]

      Options:
        --check                 Probe reachability of each hub source
        -o, --output <format>  Output format (text, json, yaml, ndjson)

      Examples:
        ai-primitives-hub hub list
        ai-primitives-hub hub list --check
    `
  });

  public check = Option.Boolean('--check');

  public async execute() {
    const { ctx, http, tokens } = this.commandContext;
    const fmt = (this.output ?? 'text') as OutputFormat;
    const mgr = createHubManager({ ctx, http, tokens });
    const hubs = await mgr.listHubs();
    const active = await mgr.getActiveHub();

    let reachability: Record<string, { status: 'ok' | 'error' }> | undefined;
    if (this.check) {
      reachability = {};
      const results = await Promise.all(hubs.map(async (h) => {
        const ok = await mgr.verifyHubAvailability(h.reference);
        return [h.id, { status: ok ? 'ok' as const : 'error' as const }] as const;
      }));
      for (const [id, r] of results) {
        reachability[id] = r;
      }
    }

    const enriched = reachability === undefined
      ? hubs
      : hubs.map((h) => ({ ...h, check: reachability[h.id] }));

    formatOutput({
      ctx, command: 'hub.list', output: fmt, status: 'ok',
      data: { hubs: enriched, activeId: active?.id ?? null },
      textRenderer: (d) => d.hubs.length === 0
        ? 'No hubs imported. Run `ai-primitives-hub hub add <ref>` to import one.\n'
        : d.hubs.map((h: { id: string; name: string; check?: { status: string } }) => {
          const marker = h.id === d.activeId ? '*' : ' ';
          let probe: string;
          if (h.check === undefined) {
            probe = '';
          } else if (h.check.status === 'ok') {
            probe = '  [reachable]';
          } else {
            probe = '  [unreachable]';
          }
          return `${marker} ${h.id}  ${h.name}${probe}\n`;
        }).join('')
    });
    return 0;
  }
}

/**
 * hub add - import a hub from a reference
 */
export class HubAddCommand extends BaseHubCommand {
  public static readonly paths = [['hub', 'add']];
  public static readonly usage = Command.Usage({
    description: 'Import a hub from a reference (GitHub repo, local path, or URL).',
    category: 'Hub & Discovery',
    details: `
      Usage: ai-primitives-hub hub add --location <ref> [options]

      Options:
        --type <type>            Reference type: github (default), local, url, artifactory
        --location <ref>         GitHub owner/repo (or full repo/blob URL), local path, URL, or Artifactory hub root
                                  Example: http://127.0.0.1:8081/artifactory/<repository-key>/<hub-prefix>
                                  Use the repository API root; omit /ui/native and hub-config.yml.
        --ref <branch>           Git branch, tag, or commit (GitHub only)
        --config-file <path>     Artifactory config path (default: hub-config.yml)
        --auth <mode>            Artifactory auth: anonymous or bearer
        --credential-ref <name>  Environment variable name for Artifactory Bearer auth (CLI only)
        --id <id>                Custom hub ID (defaults to repo name)
        --no-sync                Skip syncing after import
        --no-use                 Skip setting as active hub
        -o, --output <format>     Output format (text, json, yaml, ndjson)

      Examples:
        ai-primitives-hub hub add --location amadeus/copilot-hub
        ai-primitives-hub hub add --location https://github.com/amadeus/copilot-hub
        ai-primitives-hub hub add --type local --location ./my-hub --id local-hub
    `
  });

  public refType = Option.String('--type');
  public refLocation = Option.String('--location');
  public refRef = Option.String('--ref');
  public configFile = Option.String('--config-file');
  public authMode = Option.String('--auth');
  public credentialRef = Option.String('--credential-ref');
  public hubId = Option.String('--id');
  public noSync = Option.Boolean('--no-sync');
  public noUse = Option.Boolean('--no-use');

  public async execute() {
    const { ctx, http, tokens } = this.commandContext;
    const fmt = (this.output ?? 'text') as OutputFormat;
    const mgr = createHubManager({ ctx, http, tokens });

    if (!this.refLocation) {
      renderError(new RegistryError({
        code: 'USAGE.MISSING_FLAG',
        message: 'hub add: --location <ref> is required',
        hint: 'Examples: hub add --type github --location owner/repo --ref main'
      }), ctx);
      return 1;
    }

    const refType = (this.refType ?? 'github') as 'github' | 'local' | 'url' | 'artifactory';
    if (!['github', 'local', 'url', 'artifactory'].includes(refType)) {
      renderError(new RegistryError({ code: 'USAGE.INVALID_FLAG', message: `hub add: unsupported type '${refType}'` }), ctx);
      return 1;
    }
    if (refType !== 'artifactory' && (this.configFile || this.authMode || this.credentialRef)) {
      renderError(new RegistryError({ code: 'USAGE.INVALID_FLAG', message: 'Artifactory options require --type artifactory' }), ctx);
      return 1;
    }
    if (this.authMode !== undefined && this.authMode !== 'anonymous' && this.authMode !== 'bearer') {
      renderError(new RegistryError({ code: 'USAGE.INVALID_FLAG', message: '--auth must be anonymous or bearer' }), ctx);
      return 1;
    }
    if (refType === 'artifactory' && this.authMode === 'bearer' && !this.credentialRef) {
      renderError(new RegistryError({ code: 'USAGE.INVALID_FLAG', message: '--credential-ref is required with --auth bearer' }), ctx);
      return 1;
    }
    if (this.credentialRef !== undefined && !/^[A-Z_][A-Z0-9_]*$/.test(this.credentialRef)) {
      renderError(new RegistryError({ code: 'USAGE.INVALID_FLAG', message: '--credential-ref must be an environment variable name' }), ctx);
      return 1;
    }
    let location = this.refLocation;
    let refRef = this.refRef;
    if (refType === 'local' && !path.isAbsolute(location)) {
      location = path.resolve(ctx.cwd(), location);
    } else if (refType === 'github') {
      // Fall back to owner/repo when a full repo/blob URL was passed instead.
      const normalized = normalizeGitHubHubLocation(location, refRef);
      location = normalized.location;
      refRef = normalized.ref;
    }

    const id = await mgr.importHub({
      type: refType,
      location,
      ref: refRef,
      configFile: refType === 'artifactory' ? (this.configFile ?? 'hub-config.yml') : undefined,
      authMode: refType === 'artifactory'
        ? ((this.authMode ?? 'anonymous'))
        : undefined,
      credentialRef: refType === 'artifactory' ? this.credentialRef : undefined
    }, this.hubId);

    // F-05: auto-use and auto-sync after import (unless flags disable)
    if (!this.noUse) {
      await mgr.setActiveHub(id);
    }

    if (!this.noSync) {
      await mgr.syncHub(id);
    }

    formatOutput({
      ctx, command: 'hub.add', output: fmt, status: 'ok',
      data: { id, location, type: refType, used: !this.noUse, synced: !this.noSync },
      textRenderer: (d) => {
        const actions: string[] = [`Imported hub "${d.id}" from ${d.type}:${d.location}`];
        if (d.used) {
          actions.push('marked as active');
        }
        if (d.synced) {
          actions.push('synced');
        }
        const suffix = d.used ? '' : `\nRun \`ai-primitives-hub hub use ${d.id}\` to activate it.`;
        return `${actions.join(', ')}.${suffix}\n`;
      }
    });
    return 0;
  }
}

/**
 * hub use - set/clear the active hub
 */
export class HubUseCommand extends BaseHubCommand {
  public static readonly paths = [['hub', 'use']];
  public static readonly usage = Command.Usage({
    description: 'Set or clear the active hub.',
    category: 'Hub & Discovery',
    details: `
      Usage: ai-primitives-hub hub use <hub-id>
      Usage: ai-primitives-hub hub use --clear

      Options:
        --clear                  Clear the active hub
        -o, --output <format>     Output format (text, json, yaml, ndjson)

      Examples:
        ai-primitives-hub hub use amadeus-copilot-hub
        ai-primitives-hub hub use --clear
    `
  });

  public clear = Option.Boolean('--clear');
  public hubId = Option.String({ required: false });

  public async execute() {
    const { ctx, http, tokens } = this.commandContext;
    const fmt = (this.output ?? 'text') as OutputFormat;
    const mgr = createHubManager({ ctx, http, tokens });

    if (this.clear) {
      await mgr.setActiveHub(null);
      formatOutput({
        ctx, command: 'hub.use', output: fmt, status: 'ok',
        data: { activeId: null },
        textRenderer: () => 'Active hub cleared.\n'
      });
      return 0;
    }

    if (!this.hubId) {
      renderError(new RegistryError({
        code: 'USAGE.MISSING_FLAG',
        message: 'hub use: provide a hub id or --clear',
        hint: 'Run `ai-primitives-hub hub list` to see available hubs.'
      }), ctx);
      return 1;
    }

    await mgr.setActiveHub(this.hubId);
    formatOutput({
      ctx, command: 'hub.use', output: fmt, status: 'ok',
      data: { activeId: this.hubId },
      textRenderer: (d) => `Active hub: ${d.activeId}.\n`
    });
    return 0;
  }
}

/**
 * hub remove - remove a hub
 */
export class HubRemoveCommand extends BaseHubCommand {
  public static readonly paths = [['hub', 'remove']];
  public static readonly usage = Command.Usage({
    description: 'Remove an imported hub.',
    category: 'Hub & Discovery',
    details: `
      Usage: ai-primitives-hub hub remove <hub-id>

      Options:
        -o, --output <format>  Output format (text, json, yaml, ndjson)

      Examples:
        ai-primitives-hub hub remove old-hub
    `
  });

  public hubId = Option.String({ required: false });

  public async execute() {
    const { ctx, http, tokens } = this.commandContext;
    const fmt = (this.output ?? 'text') as OutputFormat;
    const mgr = createHubManager({ ctx, http, tokens });

    if (!this.hubId) {
      renderError(new RegistryError({
        code: 'USAGE.MISSING_FLAG',
        message: 'hub remove: <hubId> is required',
        hint: 'Run `ai-primitives-hub hub list` to see available hub IDs.'
      }), ctx);
      return 1;
    }

    await mgr.deleteHub(this.hubId);
    formatOutput({
      ctx, command: 'hub.remove', output: fmt, status: 'ok',
      data: { id: this.hubId },
      textRenderer: (d) => `Removed hub "${d.id}".\n`
    });
    return 0;
  }
}

/**
 * hub create - scaffold a hub-config.yml skeleton
 */
export class HubCreateCommand extends BaseHubCommand {
  public static readonly paths = [['hub', 'create']];
  public static readonly usage = Command.Usage({
    description: 'Scaffold a hub-config.yml skeleton.',
    category: 'Hub & Discovery',
    details: `
      Usage: ai-primitives-hub hub create --name <name> [--out <dir>] [--add-source <path>]

      Options:
        --name <name>        Hub display name.
        --out <dir>          Output directory (default: cwd).
        --add-source <path>  Pre-populate a local source in the config.

      Examples:
        $ ai-primitives-hub hub create --name "My Hub"
        $ ai-primitives-hub hub create --name "Dev Hub" --out ./hubs/dev
    `
  });

  public name = Option.String('--name');
  public out = Option.String('--out');
  public addSource = Option.String('--add-source');

  public async execute() {
    const { ctx } = this.commandContext;
    const fmt = (this.output ?? 'text') as OutputFormat;

    if (!this.name) {
      renderError(new RegistryError({
        code: 'USAGE.MISSING_FLAG',
        message: 'hub create: --name <name> is required',
        hint: 'Example: hub create --name "My Hub" --out ./my-hub'
      }), ctx);
      return 1;
    }

    const outDir = this.out ? path.resolve(ctx.cwd(), this.out) : ctx.cwd();
    const configPath = path.join(outDir, 'hub-config.yml');
    const now = new Date().toISOString();
    const sourcesBlock = this.addSource
      ? `  - id: local-source\n    type: local\n    url: ${path.resolve(ctx.cwd(), this.addSource)}\n`
      : '  # - id: my-source\n  #   type: github\n  #   url: owner/repo\n';

    const content = [
      '# hub-config.yml — created by ai-primitives-hub hub create',
      'version: "1.0.0"',
      'metadata:',
      `  name: "${this.name}"`,
      '  description: ""',
      '  maintainer: ""',
      `  updatedAt: "${now}"`,
      'sources:',
      sourcesBlock,
      'profiles: []'
    ].join('\n') + '\n';

    await ctx.fs.mkdir(outDir, { recursive: true });
    await ctx.fs.writeFile(configPath, content);

    formatOutput({
      ctx, command: 'hub.create', output: fmt, status: 'ok',
      data: { path: configPath, name: this.name, outDir },
      textRenderer: (d) => `Created hub config: ${d.path}\n`
        + `Edit it to add sources and profiles, then run:\n`
        + `  ai-primitives-hub hub add --type local --location ${d.outDir}\n`
    });
    return 0;
  }
}

const renderHubValidationText = (
  result: HubConfigFileValidationResult | DeepHubConfigValidationResult
): string => {
  const lines = [`Validating ${result.file}`];
  if (result.valid) {
    const isDeep = 'deep' in result && result.deep;
    lines.push(
      '',
      isDeep
        ? '[ OK ] YAML syntax, schema, runtime, source policies, source catalogs, and profile references'
        : '[ OK ] YAML syntax, schema, runtime checks, and source policies',
      '',
      isDeep
        ? `Hub configuration valid (${result.sources.length} sources checked, ${result.bundlesFound} bundles discovered)`
        : 'Hub configuration valid'
    );
  } else {
    lines.push('', '[FAIL] Hub configuration invalid');
    for (const error of result.errors) {
      lines.push(`  - ${error}`);
    }
  }
  return `${lines.join('\n')}\n`;
};

const renderHubValidationProgress = (ctx: Context, event: HubValidationProgress): void => {
  switch (event.phase) {
    case 'started': {
      ctx.stderr.write(
        `Deep validation: checking ${event.sourcesTotal} source(s) and ${event.profilesTotal} profile(s)\n`
      );
      return;
    }
    case 'source': {
      const position = `[source ${event.current}/${event.total}]`;
      if (event.status === 'started') {
        ctx.stderr.write(`${position} Checking ${event.sourceId} (${event.sourceType})...\n`);
        return;
      }
      const status = event.skipped ? 'skipped' : (event.valid ? 'ok' : 'failed');
      ctx.stderr.write(
        `${position} ${event.sourceId}: ${status} (${event.bundlesFound ?? 0} bundle(s))\n`
      );
      return;
    }
    case 'catalog': {
      const position = `[source ${event.current}/${event.total}]`;
      if (event.status === 'started') {
        ctx.stderr.write(`${position} Discovering bundles...\n`);
        return;
      }
      ctx.stderr.write(`${position} Discovered ${event.bundlesFound ?? 0} bundle(s)\n`);
      return;
    }
    case 'profile': {
      const position = `[profile ${event.current}/${event.total}]`;
      if (event.status === 'started') {
        ctx.stderr.write(`${position} Resolving ${event.profileId}...\n`);
        return;
      }
      const status = event.valid ? 'ok' : 'failed';
      ctx.stderr.write(
        `${position} ${event.profileId}: ${status} (${event.bundlesTotal} reference(s))\n`
      );
      return;
    }
    case 'completed': {
      ctx.stderr.write(
        `Deep validation complete: ${event.valid ? 'valid' : 'invalid'} `
        + `(${event.bundlesFound} bundle(s) discovered)\n`
      );
      return;
    }
  }
};

interface HubSourceAuthenticationPreparation {
  sourceAuthentication?: ReadonlyMap<string, SourceAuthenticationContext>;
  report?: GitHubSourcePreflightReport;
  errors: string[];
}

async function prepareHubSourceAuthentication(
  ctx: Context,
  configPath: string,
  verbose: boolean,
  runtime: GitHubSourceAuthRuntime
): Promise<HubSourceAuthenticationPreparation> {
  try {
    const specs = parseHubConfig(await ctx.fs.readFile(configPath), { strict: true });
    const report = await runtime.preflight(specs, {
      onLog: verbose ? (message) => ctx.stderr.write(`[github preflight] ${message}\n`) : undefined
    });
    if (!report.valid) {
      return {
        report,
        errors: report.results
          .filter((result) => result.category === 'unresolved')
          .map((result) => {
            const operation = result.operations.at(-1);
            return `GitHub source preflight failed for ${result.sourceId}: ${result.errorCode ?? 'GH_SOURCE_PREFLIGHT_UNRESOLVED'}`
              + (operation === undefined ? '' : ` (operation: ${operation})`);
          })
      };
    }
    return {
      report,
      sourceAuthentication: new Map(
        report.results.map((result) => [result.sourceId, {
          category: result.category,
          target: result.target!,
          tokenProvider: result.category === 'public-anonymous'
            ? undefined
            : runtime.tokenProviderFor(result.category as Exclude<GitHubSourceAuthCategory, 'unresolved'>)
        }])
      ),
      errors: []
    };
  } catch (error) {
    const code = typeof (error as { code?: unknown } | undefined)?.code === 'string'
      ? (error as { code: string }).code
      : undefined;
    return {
      errors: [`GitHub source preflight could not run: ${code === undefined ? '' : `${code}: `}${error instanceof Error ? error.message : String(error)}`]
    };
  }
}

/**
 * hub validate - validate a repository hub-config YAML file offline.
 */
export class HubValidateCommand extends BaseHubCommand {
  public static readonly paths = [['hub', 'validate']];
  public static readonly usage = Command.Usage({
    description: 'Validate hub-config.yml against the schema and hub policies.',
    category: 'Hub & Discovery',
    details: `
      Usage: ai-primitives-hub hub validate [options]

      By default, validates YAML syntax, required fields, source/profile references,
      source-type configuration, and GitHub bundle ID prefixes without network calls.
      Use --check-sources to validate source accessibility, discover catalogs,
      and resolve profile bundle references and versions.

      Options:
        --config <path>          Hub configuration file (default: hub-config.yml)
        --base-ref <commit>      Scope governance to merge-base/head semantic changes
        --head-ref <commit>      Explicit PR head (exact 40/64-hex commit IDs)
        --scope-file <path>      JSON v1 sourceIds/profileIds selectors (instead of refs)
        --governance            Enable offline governance verdict
        --policy <path>         Apply committed governance policy (enables governance)
        --report-path <path>    Write provider Markdown report (enables governance)
        --check-sources          Contact/scan enabled sources and resolve profiles
        --github-app-id <id>     App ID for automatic source-aware setup
        --github-app-key-file <path>
                                 PEM path for automatic source-aware setup
        -v, --verbose            Print deep-validation progress to stderr
        -o, --output <format>    Output format (text, json, yaml, ndjson)

      Examples:
        ai-primitives-hub hub validate
        ai-primitives-hub hub validate --config configs/hub-config.yml -o json
        ai-primitives-hub hub validate --check-sources
        ai-primitives-hub hub validate --check-sources --verbose -o json
    `
  });

  public config = Option.String('--config');
  public governance = Option.Boolean('--governance', false);
  public policy = Option.String('--policy');
  public reportPath = Option.String('--report-path');
  public baseRef = Option.String('--base-ref');
  public headRef = Option.String('--head-ref');
  public scopeFile = Option.String('--scope-file');
  public checkSources = Option.Boolean('--check-sources', false);
  public githubAppId = Option.String('--github-app-id');
  public githubAppClientId = Option.String('--github-app-client-id');
  public githubAppKeyFile = Option.String('--github-app-key-file');
  public githubAppInstallationId = Option.String('--github-app-installation-id');
  public githubAppSetupTimeoutMs = Option.String('--github-app-setup-timeout-ms');
  public verbose = Option.Boolean('-v,--verbose', false);

  public async execute(): Promise<number> {
    const { ctx, http, tokens } = this.commandContext;
    const fmt = (this.output ?? 'text') as OutputFormat;
    if (this.baseRef !== undefined || this.headRef !== undefined || this.scopeFile !== undefined) {
      if (!this.governance) {
        ctx.stderr.write('Scoped hub validation requires --governance.\n');
        return 1;
      }
      if (this.githubAppId !== undefined || this.githubAppClientId !== undefined || this.githubAppKeyFile !== undefined
        || this.githubAppInstallationId !== undefined || this.githubAppSetupTimeoutMs !== undefined || (this.checkSources && isGitHubAppAuthEnabled(ctx.env))) {
        ctx.stderr.write('Scoped validation does not support automatic GitHub App setup; use an injected token provider.\n');
        return 1;
      }
      return executeHubScopedGovernance(ctx, this, fmt, {
        fs: ctx.fs, clock: ctx.clock, httpClient: http ?? new NodeHttpClient(), processRunner: new NodeProcessRunner(),
        fallbackTokenProviders: tokens === undefined ? [defaultTokenProvider(ctx.env)] : [tokens],
        onGitHubEvent: this.verbose
          ? (sourceId, event) => {
          // Whitelist diagnostics: URLs, headers and raw error reasons may contain credentials.
            ctx.stderr.write(`[governance request] ${JSON.stringify({ sourceId, kind: event.kind,
              attempt: event.attempt, status: event.status, sleepMs: event.sleepMs })}\n`);
          }
          : undefined
      });
    }
    if (isGovernanceRequested(this) && !this.checkSources) {
      return executeValidationGovernance(ctx, { subject: 'hub', config: this.config }, this, fmt);
    }
    const configuredPath = this.config ?? 'hub-config.yml';
    const configPath = path.isAbsolute(configuredPath)
      ? configuredPath
      : path.join(ctx.cwd(), configuredPath);
    if (this.verbose && !this.checkSources) {
      ctx.stderr.write('--verbose has no effect without --check-sources; validation remains offline.\n');
    }
    const appBootstrapRequested = this.githubAppId !== undefined
      || this.githubAppClientId !== undefined
      || this.githubAppKeyFile !== undefined
      || ctx.env[GITHUB_APP_AUTH_KEY_FILE] !== undefined;
    let appSession: GitHubSourceAuthSession | undefined;
    try {
      let sourceAuthentication: ReadonlyMap<string, SourceAuthenticationContext> | undefined;
      let sourcePreflight: GitHubSourcePreflightReport | undefined;
      if (this.checkSources && (isGitHubAppAuthEnabled(ctx.env) || appBootstrapRequested)) {
        const staticResult = await validateHubConfigFile(ctx.fs, configPath);
        if (!staticResult.valid) {
          if (isGovernanceRequested(this)) {
            return executeValidationGovernance(ctx, { subject: 'hub', config: this.config, checkSources: true }, this, fmt);
          }
          formatOutput({
            ctx,
            command: 'hub.validate',
            output: fmt,
            status: 'error',
            data: staticResult,
            warnings: staticResult.warnings,
            textRenderer: renderHubValidationText
          });
          return 1;
        }
        let runtime: GitHubSourceAuthRuntime;
        if (appBootstrapRequested) {
          appSession = await createGitHubSourceAuthSession({
            env: ctx.env,
            http: http ?? new NodeHttpClient(),
            appId: this.githubAppId ?? ctx.env[GITHUB_APP_ID],
            clientId: this.githubAppClientId ?? ctx.env[GITHUB_APP_CLIENT_ID],
            keyFile: this.githubAppKeyFile ?? ctx.env[GITHUB_APP_AUTH_KEY_FILE] ?? '',
            installationId: this.githubAppInstallationId ?? ctx.env[GITHUB_APP_INSTALLATION_ID],
            setupTimeoutMs: this.githubAppSetupTimeoutMs === undefined
              ? undefined
              : Number.parseInt(this.githubAppSetupTimeoutMs, 10)
          });
          runtime = appSession;
        } else {
          runtime = createGitHubSourceAuthRuntime({
            env: ctx.env,
            http: http ?? new NodeHttpClient()
          });
        }
        const prepared = await prepareHubSourceAuthentication(
          ctx,
          configPath,
          this.verbose,
          runtime
        );
        sourcePreflight = prepared.report;
        if (prepared.errors.length > 0) {
          if (isGovernanceRequested(this)) {
            return executeValidationGovernance(ctx, {
              subject: 'hub', config: this.config, checkSources: true,
              hubSourceErrors: prepared.errors
            }, this, fmt);
          }
          const preflightResult: HubConfigFileValidationResult = {
            file: configPath,
            valid: false,
            errors: prepared.errors,
            warnings: []
          };
          formatOutput({
            ctx,
            command: 'hub.validate',
            output: fmt,
            status: 'error',
            data: {
              ...preflightResult,
              sourcePreflight
            },
            warnings: preflightResult.warnings,
            textRenderer: renderHubValidationText
          });
          return 1;
        }
        sourceAuthentication = prepared.sourceAuthentication;
      }
      if (isGovernanceRequested(this)) {
        const sourceAdapterDeps = {
          fs: ctx.fs, clock: ctx.clock, httpClient: http ?? new NodeHttpClient(), processRunner: new NodeProcessRunner(),
          fallbackTokenProviders: tokens === undefined ? [defaultTokenProvider(ctx.env)] : [tokens], sourceAuthentication,
          onGitHubEvent: this.verbose
            ? (sourceId, event) => {
            // Never print raw URLs (signed queries), credentials or response bodies.
              const url = new URL(event.url);
              const resource = url.pathname.includes('/releases/assets/')
                ? 'release-asset'
                : (url.pathname.endsWith('/releases') ? 'releases' : 'catalog');
              const diagnostic = { at: new Date().toISOString(), sourceId, host: url.hostname, resource,
                kind: event.kind, attempt: event.attempt, status: event.status, sleepMs: event.sleepMs,
                transportFailure: event.reason === 'transport error' ? event.reason : undefined };
              ctx.stderr.write(`[governance request] ${JSON.stringify(diagnostic)}\n`);
            }
            : undefined
        } satisfies SourceAdapterFactoryDeps;
        return executeValidationGovernance(ctx, { subject: 'hub', config: this.config, checkSources: true, sourceAdapterDeps }, this, fmt);
      }
      const result = await validateHubConfigFile(ctx.fs, configPath, this.checkSources
        ? {
          deep: true,
          onProgress: this.verbose
            ? (event) => renderHubValidationProgress(ctx, event)
            : undefined,
          sourceAdapterDeps: {
            fs: ctx.fs,
            clock: ctx.clock,
            httpClient: http ?? new NodeHttpClient(),
            processRunner: new NodeProcessRunner(),
            fallbackTokenProviders: tokens === undefined
              ? [defaultTokenProvider(ctx.env)]
              : [tokens],
            sourceAuthentication
          }
        }
        : undefined);
      const validationData = sourcePreflight === undefined
        ? result
        : { ...result, sourcePreflight };

      formatOutput({
        ctx,
        command: 'hub.validate',
        output: fmt,
        status: result.valid ? (result.warnings?.length ? 'warning' : 'ok') : 'error',
        data: validationData,
        warnings: result.warnings,
        textRenderer: renderHubValidationText
      });
      return result.valid ? 0 : 1;
    } finally {
      await appSession?.cleanup();
    }
  }
}

/**
 * hub sync - re-fetch a hub config
 */
export class HubSyncCommand extends BaseHubCommand {
  public static readonly paths = [['hub', 'sync']];
  public static readonly usage = Command.Usage({
    description: 'Re-fetch and sync a hub config.',
    category: 'Hub & Discovery',
    details: `
      Usage: ai-primitives-hub hub sync [<hub-id>]

      Examples:
        $ ai-primitives-hub hub sync          # sync active hub
        $ ai-primitives-hub hub sync my-hub   # sync specific hub
    `
  });

  public hubId = Option.String({ required: false });

  public async execute() {
    const { ctx, http, tokens } = this.commandContext;
    const fmt = (this.output ?? 'text') as OutputFormat;
    const mgr = createHubManager({ ctx, http, tokens });

    let id = this.hubId;
    if (!id) {
      const active = await mgr.getActiveHub();
      if (!active) {
        renderError(new RegistryError({
          code: 'USAGE.MISSING_FLAG',
          message: 'hub sync: no <hubId> given and no active hub',
          hint: 'Run `ai-primitives-hub hub use <id>` or pass the hub id directly.'
        }), ctx);
        return 1;
      }
      id = active.id;
    }

    await mgr.syncHub(id);
    formatOutput({
      ctx, command: 'hub.sync', output: fmt, status: 'ok',
      data: { id },
      textRenderer: (d) => `Synced hub "${d.id}".\n`
    });
    return 0;
  }
}

/**
 * hub refresh - sync the active hub (F-05 shorthand)
 */
export class HubRefreshCommand extends BaseHubCommand {
  public static readonly paths = [['hub', 'refresh']];
  public static readonly usage = Command.Usage({
    description: 'Sync the active hub (shorthand for hub sync).',
    category: 'Hub & Discovery',
    details: `
      Usage: ai-primitives-hub hub refresh

      Examples:
        $ ai-primitives-hub hub refresh   # same as: hub sync (active)
    `
  });

  public async execute() {
    const { ctx, http, tokens } = this.commandContext;
    const fmt = (this.output ?? 'text') as OutputFormat;
    const mgr = createHubManager({ ctx, http, tokens });

    const active = await mgr.getActiveHub();
    if (!active) {
      renderError(new RegistryError({
        code: 'HUB.NOT_FOUND',
        message: 'hub refresh: no active hub',
        hint: 'Run `ai-primitives-hub hub use <id>` first.'
      }), ctx);
      return 1;
    }

    await mgr.syncHub(active.id);
    formatOutput({
      ctx, command: 'hub.refresh', output: fmt, status: 'ok',
      data: { id: active.id },
      textRenderer: (d) => `Refreshed hub "${d.id}".\n`
    });
    return 0;
  }
}

/**
 * Data surfaced by `hub validate-sources`.
 */
interface ValidateSourcesData {
  ok: boolean;
  totalFiles: number;
  fileResults: AllSourceConfigsResult['fileResults'];
  errors: string[];
  warnings: string[];
}

/**
 * Render source-config validation results as text.
 * @param d Validation data.
 * @param verbose Print each ok file when set.
 * @returns Formatted text output.
 */
const renderValidateSourcesText = (d: ValidateSourcesData, verbose: boolean): string => {
  const lines: string[] = [`Found ${d.totalFiles} source config(s)`];
  for (const fileResult of d.fileResults) {
    if (fileResult.errors.length > 0) {
      lines.push(`[FAIL] ${fileResult.file}`);
      for (const e of fileResult.errors) {
        lines.push(`  - ${e}`);
      }
    } else if (verbose) {
      lines.push(`[ OK ] ${fileResult.file}`);
    }
  }
  if (d.warnings.length > 0) {
    lines.push('', 'Warnings:');
    for (const w of d.warnings) {
      lines.push(`  - ${w}`);
    }
  }
  lines.push('', d.ok
    ? `All ${d.totalFiles} source config(s) valid`
    : `Validation failed with ${d.errors.length} error(s)`);
  return `${lines.join('\n')}\n`;
};

/**
 * hub validate-sources - validate the per-source governance configs under
 * `.config/sources/` against the allowlists and hub-config source ids.
 */
export class HubValidateSourcesCommand extends BaseHubCommand {
  public static readonly paths = [['hub', 'validate-sources']];
  public static readonly usage = Command.Usage({
    description: 'Validate `.config/sources/**/*.config.yaml` governance configs.',
    category: 'Hub & Discovery',
    details: `
      Usage: ai-primitives-hub hub validate-sources [options]

      Validates every per-source governance config under .config/sources/
      (org-nested or flat layout): required fields, id/filename match, that the
      id exists in hub-config.yml, semver/date formats, and controlled-vocabulary
      fields against .config/allowlists.yaml. Offline; no network calls.

      Options:
        --sources-dir <path>     Source-config root (default: .config/sources)
        --allowlists <path>      Allowlists file (default: .config/allowlists.yaml)
        --config <path>          Hub config file (default: hub-config.yml)
        --markdown-path <path>   Write a Markdown report to this file
        -v, --verbose            Print each ok file in text mode
        -o, --output <format>    Output format (text, json, yaml, ndjson)

      Examples:
        ai-primitives-hub hub validate-sources
        ai-primitives-hub hub validate-sources --markdown-path report.md
        ai-primitives-hub hub validate-sources -o json
    `
  });

  public sourcesDir = Option.String('--sources-dir');
  public allowlists = Option.String('--allowlists');
  public config = Option.String('--config');
  public markdownPath = Option.String('--markdown-path');
  public verbose = Option.Boolean('-v,--verbose', false);

  public async execute(): Promise<number> {
    const { ctx } = this.commandContext;
    const fmt = (this.output ?? 'text') as OutputFormat;
    const cwd = ctx.cwd();
    const sourcesDir = this.sourcesDir ?? path.join('.config', 'sources');
    const sourcesRoot = path.isAbsolute(sourcesDir) ? sourcesDir : path.join(cwd, sourcesDir);
    if (!(await ctx.fs.exists(sourcesRoot))) {
      const err = new RegistryError({
        code: 'FS.NOT_FOUND',
        message: `source-config directory not found: ${sourcesDir}`,
        hint: 'Run from a hub repo root that contains a `.config/sources/` folder.',
        context: { sourcesRoot }
      });
      if (fmt === 'json' || fmt === 'yaml' || fmt === 'ndjson') {
        formatOutput({
          ctx, command: 'hub.validate-sources', output: fmt,
          status: 'error', data: null, errors: [err.toJSON()]
        });
      } else {
        renderError(err, ctx);
      }
      return 1;
    }

    const result = validateAllSourceConfigs(cwd, {
      sourcesDir,
      allowlistsPath: this.allowlists,
      hubConfigPath: this.config
    });
    const data: ValidateSourcesData = {
      ok: result.ok,
      totalFiles: result.totalFiles,
      fileResults: result.fileResults,
      errors: result.errors,
      warnings: result.warnings
    };

    if (this.markdownPath !== undefined) {
      await ctx.fs.writeFile(this.markdownPath, generateSourceConfigMarkdown(result));
    }

    formatOutput({
      ctx,
      command: 'hub.validate-sources',
      output: fmt,
      status: result.ok ? (result.warnings.length > 0 ? 'warning' : 'ok') : 'error',
      data,
      warnings: result.warnings,
      textRenderer: (d) => renderValidateSourcesText(d, this.verbose)
    });
    return result.ok ? 0 : 1;
  }
}
