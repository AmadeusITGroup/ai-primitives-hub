/**
 * Extension-side wiring for `@ai-primitives-hub/app`'s `createSourceAdapter`.
 *
 * Supplies the delivery-context-specific pieces the shared factory needs -
 * Node port implementations (`FileSystem`/`Clock`/`HttpClient`/`ProcessRunner`)
 * plus the extension's own GitHub auth fallback chain (VS Code session, then
 * the `gh` CLI) - so `RegistryManager` can build `infra`'s `SourceAdapter`s
 * instead of maintaining eight parallel `src/adapters/*` implementations.
 *
 * Adapters look the VS Code session up silently, because most of their work
 * (startup sync, update checks) runs without the user asking for it. When
 * GitHub release, Awesome Copilot and APM sources find no credentials at all,
 * a notification offers sign-in once. Only an adapter built with
 * `interactive` opens the sign-in dialog itself.
 * @module adapters/infra-adapter-factory
 */
import * as path from 'node:path';
import {
  createSourceAdapter,
} from '@ai-primitives-hub/app';
import type {
  SourceAdapterFactoryDeps,
} from '@ai-primitives-hub/app';
import type {
  HttpCredentialProvider,
  SourceAdapter,
  SourceRequestContext,
  TokenProvider,
} from '@ai-primitives-hub/core';
import {
  FileReplicationCache,
  GhCliTokenProvider,
  isGitHubHost,
  NodeFileSystem,
  NodeHttpClient,
  NodeProcessRunner,
  normalizeSourceRoot,
  SystemClock,
  XdgAppStorage,
} from '@ai-primitives-hub/infra';
import {
  HubTokenVault,
  SourceTokenVault,
} from '../services/source-token-vault';
import type {
  RegistrySource,
} from '../types/registry';
import {
  offerGitHubSignInForSources,
} from '../utils/github-account-prompt';
import {
  IRepositoryAdapter,
} from './repository-adapter';
import {
  VsCodeSessionTokenProvider,
} from './vscode-session-token-provider';

class VaultTokenProvider implements TokenProvider {
  public constructor(private readonly vault: SourceTokenVault, private readonly sourceId: string) {}
  public async getToken(_host: string): Promise<string | undefined> {
    return await this.vault.get(this.sourceId);
  }
}

/** Last in the chain: reached only when no other provider has a token. */
class SignInOfferTokenProvider implements TokenProvider {
  public getToken(host: string): Promise<undefined> {
    if (isGitHubHost(host)) {
      offerGitHubSignInForSources();
    }
    return Promise.resolve(undefined);
  }
}

/** Opens the sign-in dialog at most once, however many requests one user action makes. */
class AskOnceTokenProvider implements TokenProvider {
  private answer: Promise<string | undefined> | undefined;
  public getToken(host: string): Promise<string | undefined> {
    if (!isGitHubHost(host)) {
      return Promise.resolve(undefined);
    }
    this.answer ??= new VsCodeSessionTokenProvider(true).getToken(host);
    return this.answer;
  }
}

/** SecretStorage-backed Artifactory credentials scoped to one source root. */
export class HubVaultCredentialProvider implements HttpCredentialProvider {
  public constructor(private readonly vault: HubTokenVault, private readonly credentialRef: string, private readonly sourceRoot: string) {}
  public async headersFor(url: string, context: SourceRequestContext): Promise<Readonly<Record<string, string>>> {
    const root = normalizeSourceRoot(this.sourceRoot);
    const target = new URL(url);
    if (root.origin !== target.origin || !target.pathname.startsWith(root.pathname)
      || context.sourceId !== root.href || context.trustedOrigin !== root.origin
      || context.trustedPathPrefix !== root.pathname) {
      throw new Error('Credential request is outside the configured hub root.');
    }
    const token = await this.vault.get(this.credentialRef);
    return token ? { Authorization: `Bearer ${token}` } : {};
  }
}

export class SourceVaultCredentialProvider implements HttpCredentialProvider {
  public constructor(private readonly vault: SourceTokenVault, private readonly source: RegistrySource) {}

  public async headersFor(url: string, context: SourceRequestContext): Promise<Readonly<Record<string, string>>> {
    const root = normalizeSourceRoot(this.source.url);
    const target = new URL(url);
    const rootPath = root.pathname;
    if (root.origin !== target.origin || !target.pathname.startsWith(rootPath)
      || context.sourceId !== root.href || context.trustedOrigin !== root.origin
      || context.trustedPathPrefix !== rootPath) {
      throw new Error('Credential request is outside the configured source root.');
    }
    const token = await this.vault.get(this.source.id);
    return token ? { Authorization: `Bearer ${token}` } : {};
  }
}

const fs = new NodeFileSystem();
const clock = new SystemClock();
const httpClient = new NodeHttpClient();
const processRunner = new NodeProcessRunner();
const ghCliTokenProvider = new GhCliTokenProvider();
// GitHub release manifests, kept in the user cache folder across sessions so a
// new window does not request them from the API again.
const releaseAssetCache = new FileReplicationCache(path.join(new XdgAppStorage().getPaths().cache, 'github-release-assets'));

const silentDeps: SourceAdapterFactoryDeps = {
  fs,
  clock,
  httpClient,
  processRunner,
  releaseAssetCache,
  fallbackTokenProviders: [new VsCodeSessionTokenProvider(false), ghCliTokenProvider]
};
const githubSignInSourceTypes = new Set<RegistrySource['type']>(['github', 'awesome-copilot', 'apm']);

export interface RegistryAdapterOptions {
  /** The user asked for this work and is waiting for it, so a missing GitHub session may open the sign-in dialog. */
  interactive?: boolean;
}

/**
 * Build the `infra`-backed adapter for a `RegistrySource`, matching the
 * shape of the extension's own `IRepositoryAdapter`.
 * @param source - The source to build an adapter for.
 * @param vault
 * @param options - How the adapter may authenticate.
 */
export function createRegistryAdapter(source: RegistrySource, vault?: SourceTokenVault, options?: RegistryAdapterOptions): IRepositoryAdapter {
  return createCoreRegistryAdapter(source, vault, options) as IRepositoryAdapter;
}

/**
 * Build the shared core adapter for services that consume the app/infra
 * ports directly, such as primitive indexing.
 * @param source - The source to build an adapter for.
 * @param vault
 * @param options - How the adapter may authenticate.
 */
export function createCoreRegistryAdapter(source: RegistrySource, vault?: SourceTokenVault, options: RegistryAdapterOptions = {}): SourceAdapter {
  const baseDeps = githubSignInSourceTypes.has(source.type)
    ? {
      ...silentDeps,
      fallbackTokenProviders: [
        ...silentDeps.fallbackTokenProviders,
        options.interactive ? new AskOnceTokenProvider() : new SignInOfferTokenProvider()
      ]
    }
    : silentDeps;
  const deps: SourceAdapterFactoryDeps = vault === undefined
    ? baseDeps
    : {
      ...baseDeps,
      fallbackTokenProviders: [new VaultTokenProvider(vault, source.id), ...baseDeps.fallbackTokenProviders],
      artifactoryCredentialFactory: (currentSource) => new SourceVaultCredentialProvider(vault, currentSource)
    };
  return createSourceAdapter(source, deps);
}
