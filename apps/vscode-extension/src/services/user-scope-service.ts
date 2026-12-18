/**
 * User Scope Service
 * Syncs installed prompts to GitHub Copilot's native locations at user level
 *
 * Instead of using a custom chat participant, we create symlinks/copies
 * of prompt files to locations where GitHub Copilot naturally discovers them.
 *
 * This works in:
 * - VSCode stable (no proposed APIs needed!)
 * - VSCode Insiders
 * - Windsurf and other forks
 *
 * Based on: https://github.com/github/awesome-copilot
 *
 * Requirements: 9.1-9.5
 */

import {
  execSync,
} from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  promisify,
} from 'node:util';
import {
  expandPath,
  KIND_TO_ROUTE_KEY,
  resolveLayout,
  resolveUserHome,
  TargetWriteCollisionError,
  TransformerRegistry,
} from '@ai-primitives-hub/app';
import {
  determineFileType,
  getSkillName,
  getTargetFileName,
  normalizePromptId,
  stripTypeSuffix,
} from '@ai-primitives-hub/core';
import type {
  CopilotFileType,
  InstallDestinationConflict,
  InstallDestinationOwner,
  Target,
  TargetType,
  TargetWriteCollision,
} from '@ai-primitives-hub/core';
import * as yaml from 'js-yaml';
import * as vscode from 'vscode';
import {
  DeploymentManifest,
} from '../types/registry';
import {
  detectHostApp,
} from '../utils/host-app';
import {
  Logger,
} from '../utils/logger';
import {
  isPathInside,
  resolveContainedPath,
  resolveExistingPathInside,
} from '../utils/path-safety';
import {
  checkPathExists,
  type PathExistsResult,
} from '../utils/symlink-utils';
import {
  DestinationChoices,
  IScopeService,
  SyncBundleOptions,
} from './scope-service';

const readFile = promisify(fs.readFile);
const readdir = promisify(fs.readdir);
const writeFile = promisify(fs.writeFile);
const unlink = promisify(fs.unlink);
const symlink = promisify(fs.symlink);
const lstat = promisify(fs.lstat);

/** Every primitive kind, in the order {@link UserScopeService.userFolders} lists folders. */
const ALL_COPILOT_FILE_TYPES: readonly CopilotFileType[] = ['prompt', 'instructions', 'chatmode', 'agent', 'skill'];

/** Options of {@link UserScopeService.unsyncBundle}. */
export interface UserUnsyncOptions {
  /** Absolute paths another user record entry still lists; they, and skill folders holding them, stay. */
  keep?: ReadonlySet<string>;
}

export interface CopilotFile {
  bundleId: string;
  type: CopilotFileType;
  name: string;
  sourcePath: string;
  targetPath: string;
  transformedContent?: string;
}

/** One item of a bundle's cached manifest: a skill folder, or a file target with what is at its path now. */
type SyncedTarget =
  | { kind: 'skill'; name: string; dir: string }
  | { kind: 'file'; bundleFile: string; copilotFile: CopilotFile; existing: PathExistsResult };

/**
 * Service to sync bundle prompts to GitHub Copilot's native directories at user level.
 * Implements IScopeService for consistent scope handling.
 */
export class UserScopeService implements IScopeService {
  private readonly logger: Logger;
  private readonly homeDir: string;
  private readonly targetType: TargetType;
  private readonly transformerRegistry = TransformerRegistry.withBuiltIns();
  private windowsHomeInWSL: string | undefined;
  private warnedWslFallback = false;
  private cachedPromptsDir: string | undefined;

  constructor(private readonly context: vscode.ExtensionContext, homeDir = resolveUserHome(process.env), targetType?: TargetType) {
    this.logger = Logger.getInstance();
    this.homeDir = homeDir;
    this.targetType = targetType ?? this.detectTargetType();
  }

  private detectTargetType(): TargetType {
    // Delegate to the single shared host-app detector (utils/host-app.ts) so
    // the user-scope and repository-scope install paths resolve the host app
    // identically. It reads both vscode.env.appName and vscode.env.uriScheme.
    const target = detectHostApp();
    this.logger.debug(`[UserScopeService] detectTargetType: appName=${vscode.env.appName}, uriScheme=${vscode.env.uriScheme} -> ${target}`);
    return target;
  }

  private getTarget(): Target {
    return {
      name: this.targetType,
      type: this.targetType,
      scope: 'user'
    };
  }

  private getTargetBaseDirectory(type: CopilotFileType): string {
    const useWslHome = this.isRunningInWSL() && type === 'skill';
    const wslUserDir = useWslHome ? undefined : this.getWindowsWslUserDir();
    if (this.isRunningInWSL() && !useWslHome && !wslUserDir && !this.warnedWslFallback) {
      this.warnedWslFallback = true;
      this.logger.warn('[UserScopeService] Unable to resolve Windows path from WSL. Generic Copilot primitives may not be visible.');
      void vscode.window.showWarningMessage('AI Primitives Hub: Unable to resolve Windows path from WSL. Generic Copilot primitives may not be visible.');
    }
    const env = { HOME: wslUserDir ?? this.homeDir };
    return expandPath(resolveLayout(this.getTarget()).baseDir, env);
  }

  private getTargetPrimitiveDirectory(type: CopilotFileType): string {
    const routeKey = KIND_TO_ROUTE_KEY[type];
    const route = resolveLayout(this.getTarget()).kindRoutes[routeKey];
    if (route === undefined) {
      throw new Error(`No ${type} route defined for target ${this.targetType}`);
    }
    return path.join(this.getTargetBaseDirectory(type), route);
  }

  private transformContent(filePath: string, content: string): string {
    return this.transformerRegistry.getTransformer(this.targetType).transform({
      target: this.getTarget(),
      filePath,
      content
    }).content;
  }

  /**
   * Function to detect if the extension is running in a WSL remote context
   * We need this to determine if we should sync to Windows filesystem instead of WSL filesystem
   * @returns True if running in WSL, false otherwise
   */
  private isRunningInWSL(): boolean {
    return vscode.env.remoteName === 'wsl';
  }

  /**
   * When running on wsl, get the Windows home directory
   * @returns The Windows home directory path in WSL as mnt/c/Users/<User>
   */
  private getWindowsHomeDirectoryInWSL(): string | undefined {
    if (this.windowsHomeInWSL) {
      return this.windowsHomeInWSL;
    }
    try {
      const wslWindowsHome = execSync(`wslpath -u "$(cmd.exe /c echo %USERPROFILE% 2>/dev/null)"`, { encoding: 'utf8', timeout: 5000 }).trim();
      this.logger.info(`[UserScopeService] Detected Windows home directory in WSL: ${wslWindowsHome}`);
      this.windowsHomeInWSL = wslWindowsHome;
      return wslWindowsHome;
    } catch (error) {
      this.logger.error('Failed to get Windows home directory in WSL', error as Error);
      return undefined;
    }
  }

  /**
   * Get the Windows home directory when running in WSL.
   * Generic Copilot primitives are stored under the user's home, independently
   * of whether the connected editor is VS Code stable or Insiders.
   * @returns The Windows home directory path in WSL, or undefined if detection fails.
   */
  private getWindowsWslUserDir(): string | undefined {
    if (!this.isRunningInWSL()) {
      return undefined;
    }
    return this.getWindowsHomeDirectoryInWSL();
  }

  /**
   * Get the Copilot prompts directory for current VSCode flavor
   * Uses the extension's globalStorageUri to dynamically determine the IDE's data directory
   *
   * Supports both standard and profile-based paths:
   * - Standard: ~/Library/Application Support/<IDE>/User/globalStorage/<publisher>.<extension>
   * - Profile:  ~/Library/Application Support/<IDE>/User/profiles/<profile-id>/globalStorage/<publisher>.<extension>
   *
   * WORKAROUND: If extension is installed globally but user is in a profile,
   * we detect the active profile using combined detection methods
   *
   * WSL Support: When running in WSL remote context, GitHub Copilot runs in the Windows UI,
   * so we need to sync prompts to the Windows filesystem, not the WSL filesystem.
   */
  private getCopilotPromptsDirectory(): string {
    if (this.cachedPromptsDir) {
      return this.cachedPromptsDir;
    }

    const resolved = this.getTargetPrimitiveDirectory('prompt');
    this.logger.debug(`[UserScopeService] Resolved ${this.targetType} user primitive directory: ${resolved}`);
    this.cachedPromptsDir = resolved;
    return resolved;
  }

  /**
   * Detect active profile using combined workarounds
   *
   * Uses two complementary methods:
   * 1. storage.json parsing (most reliable when available)
   * 2. Filesystem heuristic (fallback based on recent activity)
   *
   * Returns profile ID and human-readable name, or null if no profile detected
   * @param userDir
   */
  private detectActiveProfile(userDir: string): { id: string; name: string } | null {
    try {
      const storageJsonPath = path.join(userDir, 'globalStorage', 'storage.json');
      const profilesDir = path.join(userDir, 'profiles');

      // Check if profiles directory exists
      if (!fs.existsSync(profilesDir)) {
        return null;
      }

      let profileId: string | null = null;
      let profileName: string | null = null;

      // WORKAROUND #1: Try storage.json first (most reliable)
      if (fs.existsSync(storageJsonPath)) {
        const storageData = JSON.parse(fs.readFileSync(storageJsonPath, 'utf8'));
        const items = storageData?.lastKnownMenubarData?.menus?.Preferences?.items;

        if (Array.isArray(items)) {
          const profilesMenu = items.find((i: any) => i?.id === 'submenuitem.Profiles');

          if (profilesMenu) {
            // Extract human-readable name from parent label
            // Format: "Profile (MyProfile)" or just "Profile"
            const parentLabel: string | undefined = profilesMenu.label;
            if (parentLabel) {
              const match = parentLabel.match(/\((.+)\)$/);
              if (match && match[1] && match[1] !== 'Default') {
                profileName = match[1];
              }
            }

            // Find corresponding profile ID from submenu items
            const submenuItems = profilesMenu.submenu?.items;
            if (Array.isArray(submenuItems)) {
              for (const item of submenuItems) {
                if (item?.command?.startsWith('workbench.profiles.actions.profileEntry.')) {
                  const candidateId = item.command.replace('workbench.profiles.actions.profileEntry.', '');
                  const profileDir = path.join(profilesDir, candidateId);
                  if (fs.existsSync(profileDir)) {
                    profileId = candidateId;
                    break;
                  }
                }
              }
            }
          }
        }

        if (profileId) {
          this.logger.debug(`[UserScopeService] Profile detected from storage.json: ${profileId}`);
          return { id: profileId, name: profileName || profileId };
        }
      }

      // WORKAROUND #2: Fallback to filesystem heuristic
      // Check profiles directory for recent activity
      const profiles = fs.readdirSync(profilesDir);

      for (const candidateId of profiles) {
        const profileGlobalStorage = path.join(profilesDir, candidateId, 'globalStorage');

        if (fs.existsSync(profileGlobalStorage)) {
          const stats = fs.statSync(profileGlobalStorage);
          const ageMinutes = (Date.now() - stats.mtimeMs) / 1000 / 60;

          // If modified in last 5 minutes, likely the active profile
          if (ageMinutes < 5) {
            this.logger.debug(`[UserScopeService] Profile detected from filesystem heuristic: ${candidateId}`);
            return { id: candidateId, name: candidateId };
          }
        }
      }

      return null;
    } catch {
      // Silent failure - this is a best-effort workaround
      return null;
    }
  }

  /**
   * Get the active profile display name from storage.json
   * Returns the human-readable profile name (e.g., "Work", "Personal")
   * Used for paths that already have a profile ID embedded
   * @param userDir
   */
  private getActiveProfileName(userDir: string): string | null {
    try {
      const storageJsonPath = path.join(userDir, 'globalStorage', 'storage.json');

      if (!fs.existsSync(storageJsonPath)) {
        return null;
      }

      const storageData = JSON.parse(fs.readFileSync(storageJsonPath, 'utf8'));
      const items = storageData?.lastKnownMenubarData?.menus?.Preferences?.items;

      if (!Array.isArray(items)) {
        return null;
      }

      const profilesMenu = items.find((i: any) => i?.id === 'submenuitem.Profiles');

      // Extract profile name from parent label
      // Format: "Profile (MyProfile)" or just "Profile"
      const parentLabel: string | undefined = profilesMenu?.label;
      if (parentLabel) {
        const match = parentLabel.match(/\((.+)\)$/);
        if (match && match[1] && match[1] !== 'Default') {
          return match[1];
        }
      }

      return null;
    } catch {
      return null;
    }
  }

  /**
   * The Copilot file a manifest entry syncs to; `undefined`, with a warning,
   * when its file is missing, outside the bundle, or has an invalid id.
   * @param bundleId - Bundle being synced.
   * @param bundlePath - Extracted bundle folder.
   * @param promptDef - Manifest entry.
   */
  private async copilotFileOf(bundleId: string, bundlePath: string, promptDef: any): Promise<CopilotFile | undefined> {
    const sourcePath = await resolveExistingPathInside(bundlePath, promptDef.file);
    if (!sourcePath || !(await fs.promises.stat(sourcePath)).isFile()) {
      this.logger.warn(`Prompt file not found or outside bundle: ${promptDef.file}`);
      return undefined;
    }
    let copilotFile: CopilotFile;
    try {
      copilotFile = this.determineCopilotFileType(promptDef, sourcePath, bundleId);
    } catch (error) {
      this.logger.warn(`Skipping prompt with invalid target ID: ${promptDef.id} (${error})`);
      return undefined;
    }
    const sourceContent = await readFile(sourcePath, 'utf8');
    const transformedContent = this.transformContent(promptDef.file, sourceContent);
    if (transformedContent !== sourceContent) {
      copilotFile.transformedContent = transformedContent;
    }
    return copilotFile;
  }

  /**
   * Sync a skill from a bundle
   * Skills are directories containing SKILL.md and optional subdirectories
   * @param bundleId
   * @param bundlePath
   * @param promptDef
   * @returns Absolute files written; empty when nothing was synced.
   */
  private async syncSkillFromBundle(bundleId: string, bundlePath: string, promptDef: any): Promise<string[]> {
    try {
      // Extract skill name and source directory from the manifest file path
      const skillPath = promptDef.file;
      const skillName = getSkillName(skillPath);

      if (!skillName) {
        this.logger.warn(`Invalid skill path: ${skillPath}`);
        return [];
      }

      const skillSourceDir = await resolveExistingPathInside(bundlePath, path.dirname(skillPath));
      if (!skillSourceDir || !(await fs.promises.stat(skillSourceDir)).isDirectory()) {
        this.logger.warn(`Skill directory not found or outside bundle: ${skillPath}`);
        return [];
      }

      // Sync skill to ~/.copilot/skills
      const written = await this.syncSkill(skillName, skillSourceDir, 'user');

      this.logger.info(`✅ Synced skill: ${skillName}`);
      return written;
    } catch (error) {
      this.logger.error(`Failed to sync skill from bundle ${bundleId}`, error as Error);
      return [];
    }
  }

  /**
   * Get the generic Copilot directory for a primitive type.
   * @param type - Copilot file type.
   * @returns Absolute primitive directory.
   */
  private getCopilotPrimitiveDirectory(type: CopilotFileType): string {
    return this.getTargetPrimitiveDirectory(type);
  }

  private determineCopilotFileType(
    promptDef: any,
    sourcePath: string,
    bundleId: string
  ): CopilotFile {
    // Check if tags or filename indicate type
    const tags = promptDef.tags || [];

    // Use manifest type if provided, otherwise detect from file
    // Detected from the path inside the bundle, as the CLI does: the cache folder, named after the bundle, must not count.
    const type: CopilotFileType = promptDef.type
      ? promptDef.type as CopilotFileType
      : determineFileType(typeof promptDef.file === 'string' ? promptDef.file : sourcePath, tags);

    // Create target path: promptId.type.md directly in the generic Copilot directory.
    // An id built from a file name keeps its type marker (`x.agent`); drop it so the name is not `x-agent.agent.md`.
    const targetFileName = getTargetFileName(normalizePromptId(stripTypeSuffix(String(promptDef.id), type)), type);
    const targetDir = this.getCopilotPrimitiveDirectory(type);
    const targetPath = resolveContainedPath(targetDir, targetFileName, 'Copilot target path');

    return {
      bundleId,
      type,
      name: promptDef.name,
      sourcePath,
      targetPath
    };
  }

  /**
   * Create symlink (or copy if symlink fails) to Copilot directory
   *
   * Always removes and recreates symlinks to ensure they point to the correct target.
   * Uses lstat() to detect symlinks (including broken ones) since fs.existsSync()
   * returns false for broken symlinks.
   * @param file
   * @param owned - Paths the replaced record entry owns; an existing regular file there is rewritten.
   * @param destinations
   * @returns Whether the target was written (symlink or copy).
   */
  private async createCopilotFile(file: CopilotFile, owned?: ReadonlySet<string>, destinations?: DestinationChoices): Promise<boolean> {
    let replaced: Buffer | undefined;
    try {
      const target = path.resolve(file.targetPath);
      if (destinations?.declinedPaths.some((declined) => path.resolve(declined) === target) === true) {
        this.logger.debug(`Kept ${file.targetPath} in place, as the user chose`);
        return false;
      }
      const forced = destinations?.forcePaths.some((forcePath) => path.resolve(forcePath) === target) === true;
      // Check if target already exists using lstat() to detect broken symlinks
      // fs.existsSync() returns false for broken symlinks, but lstat() can still read them
      const existingEntry = await checkPathExists(file.targetPath);

      if (existingEntry.exists) {
        if (forced) {
          // Kept until the replacement is written, so a failed write puts the user's file back.
          replaced = existingEntry.isSymbolicLink ? undefined : await readFile(file.targetPath);
          await unlink(file.targetPath);
          this.logger.debug(`Replaced ${file.targetPath}, as the user chose`);
        } else if (existingEntry.isSymbolicLink) {
          // Always remove existing symlink and recreate - simpler and more robust
          await unlink(file.targetPath);
          this.logger.debug(`Removed existing symlink: ${file.targetPath}`);
        } else if (this.isRunningInWSL() || owned?.has(path.resolve(file.targetPath)) === true) {
          // WSL copies, and a copy the replaced record entry wrote, are ours — overwrite
          await unlink(file.targetPath);
          this.logger.debug(`Removed existing copy for re-sync: ${file.targetPath}`);
        } else {
          // It's a regular file on non-WSL - might be user's custom file, skip
          this.logger.warn(`File already exists (not managed): ${file.targetPath}`);
          return false;
        }
      }

      // Ensure parent directory exists before creating symlink/file
      const targetDir = path.dirname(file.targetPath);
      await this.ensureDirectory(targetDir);

      // WSL: symlinks from Windows → WSL paths are broken from Windows' perspective,
      // so always copy when running in WSL. On non-WSL, prefer symlinks.
      if (file.transformedContent !== undefined) {
        await writeFile(file.targetPath, file.transformedContent, 'utf8');
        this.logger.debug(`Copied file (transformed): ${path.basename(file.targetPath)}`);
      } else if (this.isRunningInWSL()) {
        // Binary-safe copy (issue #357): a utf8 string round-trip corrupts
        // any non-UTF-8 payload (e.g. PPTX/zip assets), so copy raw bytes.
        await writeFile(file.targetPath, await readFile(file.sourcePath));
        this.logger.debug(`Copied file (WSL): ${path.basename(file.targetPath)}`);
      } else {
        try {
          await symlink(file.sourcePath, file.targetPath, 'file');
          this.logger.debug(`Created symlink: ${path.basename(file.targetPath)}`);
        } catch {
          // Symlink failed (maybe Windows or permissions), fall back to a
          // byte-for-byte copy (issue #357: no lossy utf8 round-trip).
          this.logger.debug('Symlink failed, copying file instead');
          await writeFile(file.targetPath, await readFile(file.sourcePath));
          this.logger.debug(`Copied file: ${path.basename(file.targetPath)}`);
        }
      }

      this.logger.info(`✅ Synced ${file.type}: ${file.name} → ${path.basename(file.targetPath)}`);
      return true;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const errorStack = error instanceof Error ? error.stack : undefined;
      this.logger.error(`Failed to create Copilot file: ${file.targetPath}`, {
        message: errorMessage,
        stack: errorStack,
        bundleId: file.bundleId,
        fileType: file.type
      } as any);
      if (replaced !== undefined && !(await checkPathExists(file.targetPath)).exists) {
        await writeFile(file.targetPath, replaced).catch((restoreError: unknown) => {
          this.logger.error(`Failed to restore ${file.targetPath} after the failed replacement`, restoreError as Error);
        });
      }
      return false;
    }
  }

  /**
   * Ensure directory exists
   * @param dir
   */
  private async ensureDirectory(dir: string): Promise<void> {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      this.logger.debug(`Created directory: ${dir}`);
    }
  }

  /**
   * Copy skill directory recursively
   * @param sourceDir
   * @param targetDir
   * @param written - Collects the absolute files copied.
   */
  private async copySkillDirectory(sourceDir: string, targetDir: string, written: string[] = []): Promise<void> {
    await this.ensureDirectory(targetDir);

    const entries = await readdir(sourceDir);

    for (const entry of entries) {
      const sourcePath = path.join(sourceDir, entry);
      const targetPath = path.join(targetDir, entry);

      const stats = await lstat(sourcePath);

      if (stats.isSymbolicLink()) {
        this.logger.warn(`Skipping symlink in skill directory: ${sourcePath}`);
        continue;
      }

      if (stats.isDirectory()) {
        await this.copySkillDirectory(sourcePath, targetPath, written);
      } else {
        const fileContent = await readFile(sourcePath);
        await writeFile(targetPath, fileContent);
        written.push(targetPath);
      }
    }
  }

  /**
   * Remove skill directory recursively
   * @param dir
   */
  private async removeSkillDirectory(dir: string): Promise<void> {
    if (!fs.existsSync(dir)) {
      return;
    }

    const entries = await readdir(dir);

    for (const entry of entries) {
      const entryPath = path.join(dir, entry);
      const stats = await lstat(entryPath);

      if (stats.isSymbolicLink()) {
        await unlink(entryPath);
      } else if (stats.isDirectory()) {
        await this.removeSkillDirectory(entryPath);
      } else {
        await unlink(entryPath);
      }
    }

    fs.rmdirSync(dir);
  }

  // Symlinks are listed, not followed.
  private async listFiles(dir: string): Promise<string[]> {
    const files: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      files.push(...(entry.isDirectory() ? await this.listFiles(absolute) : [absolute]));
    }
    return files;
  }

  // Whether a copied target still holds the bundle's content, line endings aside.
  private async isUnchangedCopy(bundleFile: string, copilotFile: CopilotFile): Promise<boolean> {
    try {
      if (!fs.existsSync(copilotFile.sourcePath)) {
        return false;
      }
      const target = await readFile(copilotFile.targetPath, 'utf8');
      const source = this.transformContent(bundleFile, await readFile(copilotFile.sourcePath, 'utf8'));
      return target.replace(/\r\n/g, '\n') === source.replace(/\r\n/g, '\n');
    } catch (error) {
      this.logger.warn(`Could not compare ${path.basename(copilotFile.targetPath)} with the bundle: ${String(error)}`);
      return false;
    }
  }

  // The cached manifest's items as syncBundle wrote them, confined to the bundle cache; bad items are logged and skipped.
  private async syncedTargets(bundleId: string): Promise<SyncedTarget[] | undefined> {
    const bundlesPath = path.join(this.context.globalStorageUri.fsPath, 'bundles');
    const bundlePath = await resolveExistingPathInside(bundlesPath, bundleId);
    if (!bundlePath || !(await fs.promises.stat(bundlePath)).isDirectory()) {
      this.logger.warn(`No installed bundle found for bundle: ${bundleId}`);
      return undefined;
    }
    const manifestPath = await resolveExistingPathInside(bundlePath, 'deployment-manifest.yml');
    if (!manifestPath) {
      this.logger.warn(`No manifest found for bundle: ${bundleId}, cannot determine its synced files`);
      return undefined;
    }
    let manifest: DeploymentManifest | undefined;
    try {
      manifest = yaml.load(await readFile(manifestPath, 'utf8')) as DeploymentManifest | undefined;
    } catch (error) {
      this.logger.warn(`Could not read the manifest of bundle ${bundleId}: ${String(error)}`);
      return undefined;
    }
    const targets: SyncedTarget[] = [];
    const legacy: { bundleFile: string; copilotFile: CopilotFile }[] = [];
    const listed = new Set<string>();
    for (const promptDef of manifest?.prompts ?? []) {
      if (promptDef.type === 'skill') {
        const skillName = getSkillName(promptDef.file);
        if (skillName) {
          targets.push({ kind: 'skill', name: skillName, dir: path.join(this.getCopilotSkillsDirectory('user'), skillName) });
        }
        continue;
      }
      const sourcePath = await resolveExistingPathInside(bundlePath, promptDef.file);
      if (!sourcePath || !(await fs.promises.stat(sourcePath)).isFile()) {
        this.logger.warn(`Skipping invalid prompt source of bundle ${bundleId}: ${promptDef.file}`);
        continue;
      }
      let copilotFile: CopilotFile;
      try {
        copilotFile = this.determineCopilotFileType(promptDef, sourcePath, bundleId);
      } catch (error) {
        this.logger.warn(`Skipping prompt with invalid target ID of bundle ${bundleId}: ${promptDef.id} (${String(error)})`);
        continue;
      }
      // Two ids can give one name (`review` and `review.agent`); list each path once.
      if (!listed.has(copilotFile.targetPath)) {
        listed.add(copilotFile.targetPath);
        // checkPathExists sees broken symlinks too (fs.existsSync does not).
        targets.push({ kind: 'file', bundleFile: promptDef.file, copilotFile, existing: await checkPathExists(copilotFile.targetPath) });
      }
      // @migration-cleanup(type-suffix-file-names): earlier releases kept the id's type marker in the name (`x-agent.agent.md`).
      const legacyPath = path.join(path.dirname(copilotFile.targetPath), getTargetFileName(normalizePromptId(promptDef.id), copilotFile.type));
      if (legacyPath !== copilotFile.targetPath) {
        legacy.push({ bundleFile: promptDef.file, copilotFile: { ...copilotFile, targetPath: legacyPath } });
      }
    }
    // An earlier name can be another item's current name (`foo.prompt` and `foo-prompt.prompt`).
    for (const { bundleFile, copilotFile } of legacy) {
      if (!listed.has(copilotFile.targetPath)) {
        listed.add(copilotFile.targetPath);
        targets.push({ kind: 'file', bundleFile, copilotFile, existing: await checkPathExists(copilotFile.targetPath) });
      }
    }
    return targets;
  }

  /**
   * The user-level folders this service writes into, for the record's pre-write home check.
   * @param kinds - Primitive kinds; every routed kind by default.
   * @throws {Error} When an explicitly given kind has no route for the target.
   */
  public userFolders(kinds?: readonly CopilotFileType[]): string[] {
    const routes = resolveLayout(this.getTarget()).kindRoutes;
    const selected = kinds ?? ALL_COPILOT_FILE_TYPES.filter((kind) => routes[KIND_TO_ROUTE_KEY[kind]] !== undefined);
    return [...new Set(selected.map((kind) => this.getTargetPrimitiveDirectory(kind)))];
  }

  /**
   * Sync a single bundle to Copilot directory
   * Implements IScopeService.syncBundle
   * @param bundleId - The unique identifier of the bundle
   * @param bundlePath - The path to the installed bundle directory
   * @param options - `owned`: paths the replaced user record entry wrote; `commitMode` is ignored for user scope.
   * @returns Absolute paths written; after a logged failure, those written so far.
   */
  /**
   * The files already in the way of a bundle's prompt files, before anything
   * is written: a regular file no bundle recorded, or any file another bundle
   * recorded. Files the replaced entry owns, and destinations already
   * decided, are left out. Skills keep their own overwrite prompt.
   * @param bundleId - Bundle being installed.
   * @param bundlePath - Extracted bundle folder.
   * @param owners - Files other bundles recorded at the user level.
   * @param choices - Destinations already decided, and the replaced entry's files.
   * @param choices.forcePaths - To replace.
   * @param choices.declinedPaths - To leave as they are.
   * @param choices.owned - The replaced entry's unchanged files.
   * @returns The conflicts, one per destination.
   * @throws {TargetWriteCollisionError} When two prompt files of the bundle would be one file, as the CLI refuses them (#779).
   */
  public async planConflicts(
    bundleId: string,
    bundlePath: string,
    owners: readonly InstallDestinationOwner[],
    choices: { forcePaths: readonly string[]; declinedPaths: readonly string[]; owned?: ReadonlySet<string> }
  ): Promise<(InstallDestinationConflict & { source?: string })[]> {
    const manifestPath = await resolveExistingPathInside(bundlePath, 'deployment-manifest.yml');
    if (!manifestPath) {
      return [];
    }
    const manifest = yaml.load(await readFile(manifestPath, 'utf8')) as DeploymentManifest;
    const decided = new Set([...choices.forcePaths, ...choices.declinedPaths, ...(choices.owned ?? [])].map((decidedPath) => path.resolve(decidedPath)));
    await this.assertNoCollisions(bundleId, bundlePath, manifest);
    const conflicts = new Map<string, InstallDestinationConflict & { source?: string }>();
    for (const promptDef of manifest.prompts ?? []) {
      if (promptDef.type === 'skill') {
        continue;
      }
      const copilotFile = await this.copilotFileOf(bundleId, bundlePath, promptDef);
      const target = copilotFile === undefined ? undefined : path.resolve(copilotFile.targetPath);
      if (target === undefined || decided.has(target) || conflicts.has(target)) {
        continue;
      }
      const existing = await checkPathExists(target);
      const owner = owners.find((candidate) => path.resolve(candidate.path) === target);
      // The bundle's own file goes with each conflict, so the user can compare the two (#761).
      const source = copilotFile?.sourcePath;
      // As the shared write policy does: a file another bundle records is asked about, even when it is missing.
      if (owner !== undefined) {
        conflicts.set(target, { path: target, reason: 'owned-by-another-bundle', ownerBundleId: owner.bundleId, source });
      } else if (existing.exists && !existing.isSymbolicLink) {
        conflicts.set(target, { path: target, reason: 'unrecorded-file', source });
      }
    }
    return [...conflicts.values()];
  }

  /**
   * Refuse a bundle two of whose items would be written to one place at user
   * scope (#779): two prompt files named alike, such as ids `hello` and
   * `hello.prompt`, or two skills in folders of one name. The later one would
   * silently replace the earlier one. Runs before anything is written.
   * @param bundleId - Bundle being installed.
   * @param bundlePath - Extracted bundle folder.
   * @param manifest - Its manifest, when already read.
   * @throws {TargetWriteCollisionError} Naming both items and the destination, as the CLI does.
   */
  public async assertNoCollisions(bundleId: string, bundlePath: string, manifest?: DeploymentManifest): Promise<void> {
    let items = manifest?.prompts;
    if (items === undefined) {
      const manifestPath = await resolveExistingPathInside(bundlePath, 'deployment-manifest.yml');
      items = manifestPath ? (yaml.load(await readFile(manifestPath, 'utf8')) as DeploymentManifest).prompts : undefined;
    }
    const claimed = new Map<string, string>();
    const collisions: TargetWriteCollision[] = [];
    for (const promptDef of items ?? []) {
      let target: string | undefined;
      if (promptDef.type === 'skill') {
        // A skill whose folder is missing is skipped by the sync, so it claims nothing.
        const skillName = getSkillName(promptDef.file);
        const skillDir = skillName ? await resolveExistingPathInside(bundlePath, path.dirname(promptDef.file), true) : undefined;
        const isDir = skillDir ? (await fs.promises.stat(skillDir)).isDirectory() : false;
        target = skillName && isDir ? path.join(this.getCopilotSkillsDirectory('user'), skillName) : undefined;
      } else {
        const copilotFile = await this.copilotFileOf(bundleId, bundlePath, promptDef);
        target = copilotFile === undefined ? undefined : path.resolve(copilotFile.targetPath);
      }
      if (target === undefined) {
        continue;
      }
      const earlier = claimed.get(target);
      // Any two items on one destination, of one source file or two, as the shared writer refuses them.
      if (earlier === undefined) {
        claimed.set(target, promptDef.file);
      } else {
        collisions.push({ file: promptDef.file, withFile: earlier, destination: target });
      }
    }
    if (collisions.length > 0) {
      throw new TargetWriteCollisionError(collisions);
    }
  }

  public async syncBundle(bundleId: string, bundlePath: string, options?: SyncBundleOptions): Promise<string[]> {
    const written: string[] = [];
    try {
      this.logger.debug(`Syncing bundle: ${bundleId}`);

      // Get prompts directory
      const promptsDir = this.getCopilotPromptsDirectory();

      // Ensure base Copilot prompts directory exists
      await this.ensureDirectory(promptsDir);

      // Read deployment manifest
      const manifestPath = await resolveExistingPathInside(bundlePath, 'deployment-manifest.yml');
      if (!manifestPath) {
        this.logger.warn(`No manifest found for bundle: ${bundleId}`);
        return written;
      }

      const manifestContent = await readFile(manifestPath, 'utf8');
      const manifest = yaml.load(manifestContent) as DeploymentManifest;

      if (!manifest.prompts || manifest.prompts.length === 0) {
        this.logger.debug(`Bundle ${bundleId} has no prompts to sync`);
        return written;
      }

      // Sync each prompt/skill
      for (const promptDef of manifest.prompts) {
        // Handle skills differently - they are directories
        if (promptDef.type === 'skill') {
          written.push(...await this.syncSkillFromBundle(bundleId, bundlePath, promptDef));
          continue;
        }

        const copilotFile = await this.copilotFileOf(bundleId, bundlePath, promptDef);
        if (copilotFile === undefined) {
          continue;
        }

        // Create symlink or copy
        if (await this.createCopilotFile(copilotFile, options?.owned, options?.destinations)) {
          written.push(copilotFile.targetPath);
        }
      }
    } catch (error) {
      this.logger.error(`Failed to sync bundle ${bundleId}`, error as Error);
    }
    return written;
  }

  /**
   * The user-level files this profile synced for a bundle: the paths
   * {@link unsyncBundle} would remove; files the user changed are left out.
   * @param bundleId - Bundle id.
   * @returns Absolute paths; empty when the bundle has no cached manifest.
   */
  public async syncedTargetPaths(bundleId: string): Promise<string[]> {
    const paths: string[] = [];
    for (const target of await this.syncedTargets(bundleId) ?? []) {
      if (target.kind === 'skill') {
        if (fs.existsSync(target.dir)) {
          paths.push(...await this.listFiles(target.dir));
        }
      } else if (target.existing.exists && (target.existing.isSymbolicLink || await this.isUnchangedCopy(target.bundleFile, target.copilotFile))) {
        paths.push(target.copilotFile.targetPath);
      }
    }
    return paths;
  }

  /**
   * Remove synced files for a bundle
   * Implements IScopeService.unsyncBundle
   * Since we use a flat structure, we need to read the bundle's manifest to know which files to remove
   * @param bundleId
   * @param options - Paths to keep.
   */
  public async unsyncBundle(bundleId: string, options?: UserUnsyncOptions): Promise<void> {
    const keep = new Set([...(options?.keep ?? [])].map((kept) => path.resolve(kept)));
    const isKept = (target: string): boolean => {
      const resolved = path.resolve(target);
      return [...keep].some((kept) => isPathInside(resolved, kept, true));
    };
    try {
      this.logger.debug(`Removing Copilot files for bundle: ${bundleId}`);

      const promptsDir = this.getCopilotPromptsDirectory();
      if (!fs.existsSync(promptsDir)) {
        return;
      }

      // The bundle's cached manifest tells which files were synced.
      const targets = await this.syncedTargets(bundleId);
      if (targets === undefined) {
        return;
      }
      if (targets.length === 0) {
        this.logger.debug(`Bundle ${bundleId} has no prompts to unsync`);
        return;
      }

      // Remove each synced file/skill
      let removedCount = 0;
      for (const target of targets) {
        // Skills are directories
        if (target.kind === 'skill') {
          if (isKept(target.dir)) {
            this.logger.debug(`Keeping skill listed by another record entry: ${target.name}`);
          } else {
            await this.unsyncSkill(target.name, 'user');
            removedCount++;
          }
          continue;
        }

        const { copilotFile, existing } = target;
        const name = path.basename(copilotFile.targetPath);
        if (isKept(copilotFile.targetPath)) {
          this.logger.debug(`Keeping file listed by another record entry: ${name}`);
          continue;
        }
        if (!existing.exists) {
          continue;
        }
        // Only a symlink, or a copy still holding the bundle's content, is removed (never the user's own file).
        if (existing.isSymbolicLink) {
          await unlink(copilotFile.targetPath);
          this.logger.debug(existing.isBroken ? `Removed broken symlink: ${name}` : `Removed: ${name}`);
          removedCount++;
        } else if (await this.isUnchangedCopy(target.bundleFile, copilotFile)) {
          // In some environments (like WSL -> Windows), symlinks fail and fall back to a copy.
          try {
            await unlink(copilotFile.targetPath);
            this.logger.debug(`Removed copied file: ${name}`);
            removedCount++;
          } catch (err) {
            this.logger.warn(`Failed to remove file ${name}: ${String(err)}`);
          }
        } else {
          this.logger.warn(`Skipping modified or unreadable file: ${name}`);
        }
      }

      this.logger.info(`✅ Removed ${removedCount} Copilot file(s) for bundle: ${bundleId}`);
    } catch (error) {
      this.logger.error(`Failed to unsync bundle ${bundleId}`, error as Error);
    }
  }

  /**
   * Get the Copilot skills directory
   * Skills are stored in ~/.copilot/skills (user-level) following the Agent Skills specification
   * https://code.visualstudio.com/docs/copilot/customization/agent-skills
   * @param scope - Installation scope ('user' or 'workspace')
   * @returns Path to the skills directory
   */
  public getCopilotSkillsDirectory(scope: 'user' | 'workspace' = 'user'): string {
    if (scope === 'workspace') {
      const workspaceFolders = vscode.workspace.workspaceFolders;
      if (!workspaceFolders || workspaceFolders.length === 0) {
        throw new Error('No workspace folder open. Skills require an open workspace for workspace scope.');
      }
      return path.join(workspaceFolders[0].uri.fsPath, '.copilot', 'skills');
    }

    return this.getTargetPrimitiveDirectory('skill');
  }

  /**
   * Get the Claude skills directory (alternative location)
   * Some users may prefer ~/.claude/skills
   * @param scope - Installation scope ('user' or 'workspace')
   * @returns Path to the Claude skills directory
   */
  public getClaudeSkillsDirectory(scope: 'user' | 'workspace' = 'user'): string {
    if (scope === 'workspace') {
      const workspaceFolders = vscode.workspace.workspaceFolders;
      if (!workspaceFolders || workspaceFolders.length === 0) {
        throw new Error('No workspace folder open. Skills require an open workspace for workspace scope.');
      }
      return path.join(workspaceFolders[0].uri.fsPath, '.claude', 'skills');
    }

    // User-level skills go to ~/.claude/skills
    return path.join(os.homedir(), '.claude', 'skills');
  }

  /**
   * Sync a skill directory to the Copilot skills location
   * Skills are directories containing SKILL.md and optional scripts/, references/, assets/ subdirectories
   * @param skillName - Name of the skill (directory name)
   * @param sourceDir - Source directory containing the skill files
   * @param scope - Installation scope ('user' or 'workspace')
   * @param syncToClaude - Also sync to ~/.claude/skills
   * @returns Absolute files copied.
   */
  public async syncSkill(skillName: string, sourceDir: string, scope: 'user' | 'workspace' = 'user', syncToClaude = false): Promise<string[]> {
    const written: string[] = [];
    try {
      this.logger.info(`Syncing skill: ${skillName} (scope: ${scope})`);

      // Get target skills directory
      const skillsDir = this.getCopilotSkillsDirectory(scope);
      await this.ensureDirectory(skillsDir);

      const targetDir = resolveContainedPath(skillsDir, skillName, 'skill target path');

      // Remove existing skill if present
      if (fs.existsSync(targetDir)) {
        await this.removeSkillDirectory(targetDir);
      }

      // Copy skill directory recursively
      await this.copySkillDirectory(sourceDir, targetDir, written);

      this.logger.info(`✅ Synced skill to: ${targetDir}`);

      // Optionally sync to Claude location too
      if (syncToClaude) {
        const claudeSkillsDir = this.getClaudeSkillsDirectory(scope);
        await this.ensureDirectory(claudeSkillsDir);
        const claudeTargetDir = resolveContainedPath(claudeSkillsDir, skillName, 'Claude skill target path');

        if (fs.existsSync(claudeTargetDir)) {
          await this.removeSkillDirectory(claudeTargetDir);
        }

        await this.copySkillDirectory(sourceDir, claudeTargetDir, written);
        this.logger.info(`✅ Also synced skill to Claude: ${claudeTargetDir}`);
      }
      return written;
    } catch (error) {
      this.logger.error(`Failed to sync skill ${skillName}`, error as Error);
      throw error;
    }
  }

  /**
   * Remove a synced skill
   * @param skillName - Name of the skill to remove
   * @param scope - Installation scope
   * @param removeFromClaude - Also remove from ~/.claude/skills
   */
  public async unsyncSkill(skillName: string, scope: 'user' | 'workspace' = 'user', removeFromClaude = false): Promise<void> {
    try {
      this.logger.info(`Removing skill: ${skillName}`);

      const skillsDir = this.getCopilotSkillsDirectory(scope);
      const targetDir = resolveContainedPath(skillsDir, skillName, 'skill target path');

      if (fs.existsSync(targetDir)) {
        await this.removeSkillDirectory(targetDir);
        this.logger.info(`✅ Removed skill from: ${targetDir}`);
      }

      if (removeFromClaude) {
        const claudeSkillsDir = this.getClaudeSkillsDirectory(scope);
        const claudeTargetDir = resolveContainedPath(claudeSkillsDir, skillName, 'Claude skill target path');

        if (fs.existsSync(claudeTargetDir)) {
          await this.removeSkillDirectory(claudeTargetDir);
          this.logger.info(`✅ Also removed skill from Claude: ${claudeTargetDir}`);
        }
      }
    } catch (error) {
      this.logger.error(`Failed to remove skill ${skillName}`, error as Error);
    }
  }
}

// Re-export CopilotFileType for convenience
export type { CopilotFileType } from '@ai-primitives-hub/core';
