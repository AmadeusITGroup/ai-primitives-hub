/**
 * Repository Scope Service
 *
 * Handles repository-level bundle installation by placing files in the
 * host-appropriate directories (VS Code -> .github, Kiro -> .kiro,
 * Windsurf -> .windsurf, Claude Code -> .claude; unknown hosts fall back
 * to VS Code's .github layout).
 * Supports both commit mode (tracked by Git) and local-only mode (excluded via .git/info/exclude).
 *
 * The caller records the files `syncBundle` returns in the shared install
 * record; uninstall and the commit-mode switch read them from the host
 * tool's record entry, or from the old `prompt-registry` lockfile.
 *
 * Requirements: 1.2-1.7, 3.1-3.7, 7.8-7.10, 10.1-10.6
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  promisify,
} from 'node:util';
import {
  assertNoCollisions,
  type DeclinedDestination,
  declinedDestinationsOf,
  destinationOwnersOf,
  FileTreeTargetWriter,
  findModifiedFiles,
  KIND_TO_ROUTE_KEY,
  ManifestPlacementItem,
  recordIdentityOf,
  resolveLayout,
  WriterFs,
} from '@ai-primitives-hub/app';
import {
  type ExtractedFiles,
  type FileStat,
  type InstallDestinationConflict,
  type InstallDestinationWritePolicy,
  isRecordError,
  type Target,
  type TargetType,
  type TargetWriteSnapshot,
} from '@ai-primitives-hub/core';
import {
  NodeFileSystem,
} from '@ai-primitives-hub/infra';
import * as yaml from 'js-yaml';
import {
  RegistryStorage,
} from '../storage/registry-storage';
import {
  DeploymentManifest,
  RepositoryCommitMode,
} from '../types/registry';
import {
  CopilotFileType,
  determineFileType,
  getSkillName,
  getTargetFileName,
  normalizePromptId,
  stripTypeSuffix,
} from '../utils/copilot-file-type-utils';
import {
  ensureDirectory,
} from '../utils/file-integrity-service';
import {
  detectHostApp,
} from '../utils/host-app';
import {
  Logger,
} from '../utils/logger';
import {
  resolveExistingPathInside,
} from '../utils/path-safety';
import {
  ExtensionRecordAdapter,
} from './extension-record-adapter';
import {
  DestinationChoices,
  IScopeService,
  SyncBundleOptions,
} from './scope-service';

const readFile = promisify(fs.readFile);
const writeFile = promisify(fs.writeFile);
const readdir = promisify(fs.readdir);
const rm = promisify(fs.rm);

/**
 * `WriterFs` adapter backed by Node's `fs` module, so
 * `RepositoryScopeService` can drive the shared
 * `FileTreeTargetWriter.writeManifestItems()` placement/naming logic
 * instead of duplicating it.
 */
class NodeWriterFs implements WriterFs {
  private readonly nodeFs = new NodeFileSystem();

  public async writeFile(p: string, contents: string): Promise<void> {
    await writeFile(p, contents, 'utf8');
  }

  public async writeFileBytes(p: string, bytes: Uint8Array): Promise<void> {
    await fs.promises.writeFile(p, bytes);
  }

  public async readFileBytes(p: string): Promise<Uint8Array> {
    const buffer = await fs.promises.readFile(p);
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }

  public async mkdir(p: string, opts?: { recursive?: boolean }): Promise<void> {
    await fs.promises.mkdir(p, opts);
  }

  public async remove(p: string): Promise<void> {
    await rm(p, { recursive: true, force: true });
  }

  public exists(p: string): Promise<boolean> {
    return Promise.resolve(fs.existsSync(p));
  }

  // The mode a rollback puts back on a replaced file.
  public stat(p: string): Promise<FileStat> {
    return this.nodeFs.stat(p);
  }

  public setExecutable(p: string, executable: boolean): Promise<void> {
    return this.nodeFs.setExecutable(p, executable);
  }
}

/**
 * Section header for AI Primitives Hub entries in .git/info/exclude
 */
const GIT_EXCLUDE_SECTION_HEADER = '# Prompt Registry (local)';

/**
 * Primitive kinds AI Primitives Hub manages at repository scope. Their on-disk
 * directories are resolved per host from the layout (e.g. `.github/prompts` on
 * VS Code, `.kiro/steering` on Kiro), so cleanup only ever touches folders this
 * tool created — never the host root (`.github`/`.kiro`) itself.
 */
const MANAGED_KINDS: readonly CopilotFileType[] = ['prompt', 'instructions', 'agent', 'skill'];

/**
 * Tracks installed files during bundle installation for rollback support
 */
interface InstallationTracker {
  relativePaths: string[];
  absolutePaths: string[];
  skillDirs: string[];
  /** Earlier bytes of files the install replaced, restored on rollback. */
  snapshots: TargetWriteSnapshot[];
}

/** One manifest item with the bundle files it places. */
interface ItemPlacement {
  item: ManifestPlacementItem;
  files: ExtractedFiles;
}

/**
 * Service to sync bundle files to the host-appropriate repository directories
 * (`.github/` for VS Code, `.kiro/` for Kiro, `.windsurf/` for Windsurf, …).
 * Implements IScopeService for consistent scope handling.
 */
export class RepositoryScopeService implements IScopeService {
  private readonly logger: Logger;
  private readonly workspaceRoot: string;
  private readonly storage: RegistryStorage;
  private readonly targetType: TargetType;
  private readonly records: ExtensionRecordAdapter;

  /**
   * Create a new RepositoryScopeService
   * @param workspaceRoot - The root directory of the workspace/repository
   * @param storage - RegistryStorage instance for looking up bundle metadata
   * @param targetType - Host editor target type; detected from the running
   *   editor by default, injectable for tests. Determines the host-appropriate
   *   destination layout (VS Code -> .github, Kiro -> .kiro, etc.).
   * @param records - Shared install record adapter; built over `storage`'s sources by default.
   */
  constructor(workspaceRoot: string, storage: RegistryStorage, targetType?: TargetType, records?: ExtensionRecordAdapter) {
    this.workspaceRoot = workspaceRoot;
    this.storage = storage;
    this.logger = Logger.getInstance();
    this.targetType = targetType ?? detectHostApp();
    this.records = records ?? new ExtensionRecordAdapter({ sources: { listSources: () => storage.getSources() }, hostTool: this.targetType });
    this.logger.debug(`[RepositoryScopeService] Detected host app target type: ${this.targetType}`);
  }

  /**
   * Build the repository-scope install Target for the detected host editor.
   * Mirrors `UserScopeService.getTarget()` (which uses `scope: 'user'`), so
   * both scope services resolve destinations the same way.
   */
  private getTarget(): Target {
    return {
      name: this.targetType,
      type: this.targetType,
      scope: 'repository',
      rootPath: this.workspaceRoot
    };
  }

  /**
   * Get the .git/info/exclude file path
   */
  private getGitExcludePath(): string {
    return path.join(this.workspaceRoot, '.git', 'info', 'exclude');
  }

  /**
   * Check if .git directory exists
   */
  private hasGitDirectory(): boolean {
    return fs.existsSync(path.join(this.workspaceRoot, '.git'));
  }

  /**
   * Ensure a directory exists, creating it if necessary.
   * Delegates to shared fileIntegrityService utility.
   * @param dir
   */
  private async ensureDir(dir: string): Promise<void> {
    await ensureDirectory(dir);
    this.logger.debug(`[RepositoryScopeService] Ensured directory exists: ${dir}`);
  }

  /**
   * Get the relative path from workspace root for git exclude
   * @param absolutePath
   */
  private getRelativePath(absolutePath: string): string {
    return path.relative(this.workspaceRoot, absolutePath);
  }

  /**
   * Install files from a bundle to the host-appropriate directories
   * @param bundlePath - Path to bundle directory
   * @param manifest - Deployment manifest
   * @param commitMode - Whether to track in git or exclude
   * @param choices
   * @returns Absolute paths of the files written
   */
  private async installFiles(
    bundlePath: string,
    manifest: DeploymentManifest,
    commitMode: RepositoryCommitMode,
    choices?: DestinationChoices
  ): Promise<string[]> {
    const tracker: InstallationTracker = {
      relativePaths: [],
      absolutePaths: [],
      skillDirs: [],
      snapshots: []
    };

    try {
      // Copy all bundle files to target directories
      await this.copyBundleFiles(bundlePath, manifest, tracker, choices);

      // Handle git exclude for local-only mode
      if (commitMode === 'local-only' && tracker.relativePaths.length > 0) {
        await this.updateGitExcludeForLocalOnly(tracker.relativePaths);
      }

      return tracker.absolutePaths;
    } catch (error) {
      await this.rollbackInstallation(tracker);
      throw error;
    }
  }

  /**
   * Copy all files from a bundle to their target host-appropriate directories,
   * through the shared `FileTreeTargetWriter.writeManifestItems()`, one
   * manifest item at a time so a failure rolls back what was written.
   * @param bundlePath
   * @param manifest
   * @param tracker
   * @param choices - What the user chose for files in the way; without it, files are written as before.
   */
  private async copyBundleFiles(
    bundlePath: string,
    manifest: DeploymentManifest,
    tracker: InstallationTracker,
    choices?: DestinationChoices
  ): Promise<void> {
    const target: Target = this.getTarget();
    const writer = new FileTreeTargetWriter({ fs: new NodeWriterFs(), env: process.env });
    const policy = choices === undefined ? undefined : await this.writePolicy(choices.bundleId, choices.version, choices.forcePaths, choices.replaces);
    const declined = new Set((choices?.declinedPaths ?? []).map((declinedPath) => path.resolve(declinedPath)));

    for (const promptDef of manifest.prompts || []) {
      const placement = await this.placementOf(bundlePath, promptDef);
      if (placement === undefined) {
        continue;
      }
      const files = await this.withoutDeclined(writer, target, placement, declined);
      if (files.size === 0) {
        this.logger.debug(`[RepositoryScopeService] Kept ${placement.item.file} in place, as the user chose`);
        continue;
      }
      const skillDir = placement.item.type === 'skill'
        ? path.join(this.workspaceRoot, this.getTargetDirectory('skill'), placement.item.id)
        : undefined;
      const createdSkillDir = skillDir !== undefined && !fs.existsSync(skillDir);
      const result = await writer.writeManifestItems(target, files, [placement.item], policy);
      tracker.snapshots.push(...(result.rollbackSnapshots ?? []));
      if (result.written.length === 0) {
        this.logger.warn(`[RepositoryScopeService] Failed to place ${placement.item.file}`);
        continue;
      }
      // Rollback removes a skill folder only when this install created it, and only once it is empty.
      if (createdSkillDir) {
        tracker.skillDirs.push(skillDir);
      }
      tracker.relativePaths.push(...result.written.map((p) => this.getRelativePath(p)));
      tracker.absolutePaths.push(...result.written);
      this.logger.debug(`[RepositoryScopeService] Installed ${placement.item.file}: ${result.written.length} files`);
    }
  }

  /**
   * The ownership policy of a write at this level: the files the install
   * record lists, and the destinations the user chose to replace.
   * @param bundleId - Bundle being installed.
   * @param version - Its version.
   * @param forcePaths - Absolute destinations to replace.
   * @param replaces - Ids of the entries the install replaces; their files are handed over, not another bundle's.
   */
  private async writePolicy(
    bundleId: string,
    version: string,
    forcePaths: readonly string[],
    replaces: readonly string[] = []
  ): Promise<InstallDestinationWritePolicy> {
    const owners = destinationOwnersOf(await this.records.listAllEntries(this.workspaceRoot));
    return {
      bundleId,
      bundleIdentity: recordIdentityOf(bundleId, version),
      owners: owners.filter((owner) => !replaces.includes(owner.bundleId)),
      // The replaced entry hands its files over: unchanged ones are free to replace.
      releasedOwners: owners.filter((owner) => replaces.includes(owner.bundleId)),
      forcePaths: forcePaths.map((forcePath) => path.resolve(forcePath))
    };
  }

  /**
   * The item's files without those that would land on a declined destination.
   * @param writer - Writer that places the item.
   * @param target - This workspace's repository target.
   * @param placement - The item and its files.
   * @param declined - Absolute declined destinations.
   */
  private async withoutDeclined(
    writer: FileTreeTargetWriter,
    target: Target,
    placement: ItemPlacement,
    declined: ReadonlySet<string>
  ): Promise<ExtractedFiles> {
    if (declined.size === 0) {
      return placement.files;
    }
    const plan = await writer.preflightManifestItems(target, placement.files, [placement.item]);
    const destinations = plan.destinations ?? [];
    const leftOut = new Set(plan.writable.filter((_bundlePath, index) => declined.has(path.resolve(destinations[index] ?? ''))));
    return new Map([...placement.files].filter(([bundlePath]) => !leftOut.has(bundlePath)));
  }

  /**
   * The placement item of a manifest entry and the bundle files it places;
   * `undefined`, with a warning, for an entry whose files are missing or outside the bundle.
   * @param bundlePath - Extracted bundle folder.
   * @param promptDef - Manifest entry.
   * @param promptDef.id
   * @param promptDef.file
   * @param promptDef.type
   * @param promptDef.tags
   */
  private async placementOf(
    bundlePath: string,
    promptDef: { id: string; file: string; type?: string; tags?: string[] }
  ): Promise<ItemPlacement | undefined> {
    const promptId = normalizePromptId(promptDef.id);
    if (promptDef.type === 'skill') {
      const skillFile = promptDef.file;
      if (!getSkillName(skillFile)) {
        this.logger.warn(`[RepositoryScopeService] Invalid skill path format: ${skillFile}`);
        return undefined;
      }
      const sourceDir = await resolveExistingPathInside(bundlePath, path.dirname(skillFile), true);
      if (!sourceDir || !fs.existsSync(sourceDir)) {
        this.logger.warn(`[RepositoryScopeService] Skill directory is missing or outside the bundle: ${skillFile}`);
        return undefined;
      }
      if (!fs.statSync(sourceDir).isDirectory()) {
        this.logger.warn(`[RepositoryScopeService] Skill path is not a directory: ${sourceDir}`);
        return undefined;
      }
      return {
        item: { id: promptId, file: skillFile, type: 'skill' },
        files: await this.readDirectoryIntoMap(sourceDir, path.dirname(skillFile))
      };
    }
    const sourcePath = await resolveExistingPathInside(bundlePath, promptDef.file);
    if (!sourcePath || !fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
      this.logger.warn(`[RepositoryScopeService] Source file is missing or outside the bundle: ${promptDef.file}`);
      return undefined;
    }
    const fileType = promptDef.type as CopilotFileType || determineFileType(promptDef.file, promptDef.tags);
    // An id built from a file name keeps its type marker (`x.agent`); drop it so the name is not `x-agent.agent.md`.
    const itemId = normalizePromptId(stripTypeSuffix(String(promptDef.id), fileType));
    return {
      item: { id: itemId, file: promptDef.file, type: fileType, tags: promptDef.tags },
      files: new Map<string, Uint8Array>([[promptDef.file, await readFile(sourcePath)]])
    };
  }

  /**
   * Update git exclude for local-only mode, consolidating skill directories
   * @param relativePaths
   */
  private async updateGitExcludeForLocalOnly(relativePaths: string[]): Promise<void> {
    const pathsForExclude = this.consolidateSkillPathsForGitExclude(relativePaths);
    await this.addToGitExclude(pathsForExclude);
  }

  /**
   * Roll back an installation file by file: remove the files it wrote, put back
   * the ones it replaced with their execute bit, then remove the skill folders it
   * created once nothing is left in them.
   * @param tracker
   */
  private async rollbackInstallation(tracker: InstallationTracker): Promise<void> {
    this.logger.error(`[RepositoryScopeService] Installation failed, rolling back...`);

    const writer = new FileTreeTargetWriter({ fs: new NodeWriterFs(), env: process.env });
    try {
      await writer.rollback(this.getTarget(), tracker.absolutePaths, tracker.snapshots);
    } catch (error) {
      this.logger.warn(`[RepositoryScopeService] Rollback was incomplete: ${error instanceof Error ? error.message : String(error)}`);
    }

    for (const skillDir of tracker.skillDirs) {
      try {
        await this.removeEmptyDirectories(skillDir);
      } catch {
        this.logger.warn(`[RepositoryScopeService] Failed to rollback skill directory: ${skillDir}`);
      }
    }
  }

  /**
   * Remove a directory and its subdirectories that hold no file.
   * @param dir - Directory to clear.
   * @returns Whether the directory was removed.
   */
  private async removeEmptyDirectories(dir: string): Promise<boolean> {
    if (!fs.existsSync(dir)) {
      return true;
    }
    let empty = true;
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      empty = entry.isDirectory() && await this.removeEmptyDirectories(path.join(dir, entry.name)) && empty;
    }
    if (empty) {
      await fs.promises.rmdir(dir);
    }
    return empty;
  }

  /**
   * Recursively read a directory's files into an in-memory map keyed by
   * bundle-relative path (e.g. `skills/my-skill/scripts/run.sh`), for
   * `FileTreeTargetWriter.writeManifestItems()`'s skill-copy mode, which
   * expects every file under the skill's bundle-relative prefix to be
   * present in the `ExtractedFiles` map it's given.
   * @param sourceDir - Absolute source directory path.
   * @param relativePrefix - Bundle-relative path prefix used for map keys.
   * @returns Map of bundle-relative path to file bytes.
   */
  private async readDirectoryIntoMap(sourceDir: string, relativePrefix: string): Promise<Map<string, Uint8Array>> {
    const files = new Map<string, Uint8Array>();
    const entries = await readdir(sourceDir, { withFileTypes: true });

    for (const entry of entries) {
      const entryPath = path.join(sourceDir, entry.name);
      const entryPrefix = `${relativePrefix}/${entry.name}`;

      if (entry.isDirectory()) {
        const nested = await this.readDirectoryIntoMap(entryPath, entryPrefix);
        for (const [key, value] of nested) {
          files.set(key, value);
        }
      } else if (entry.isFile()) {
        files.set(entryPrefix, await readFile(entryPath));
      }
    }

    return files;
  }

  /**
   * Consolidate skill file paths to skill directory paths for git exclude.
   * Skill files like .github/skills/my-skill/SKILL.md are consolidated to .github/skills/my-skill
   * @param paths
   */
  private consolidateSkillPathsForGitExclude(paths: string[]): string[] {
    // Host-aware skills dir (e.g. ".github/skills" or ".kiro/skills"), no
    // trailing slash — derived from the layout, not hardcoded to .github.
    const skillsDir = this.getTargetDirectory('skill').replace(/\/+$/, '');
    const skillPrefix = `${skillsDir}/`;
    const result: string[] = [];
    const skillDirs = new Set<string>();

    for (const p of paths) {
      const normalized = p.replace(/\\/g, '/');
      if (normalized.startsWith(skillPrefix)) {
        // Collapse a skill's files (e.g. ".kiro/skills/my-skill/SKILL.md") to
        // the skill directory (".kiro/skills/my-skill") for one exclude entry.
        const skillName = normalized.slice(skillPrefix.length).split('/')[0];
        const skillDir = `${skillsDir}/${skillName}`;
        if (skillName && !skillDirs.has(skillDir)) {
          skillDirs.add(skillDir);
          result.push(skillDir);
        }
      } else {
        result.push(p);
      }
    }

    return result;
  }

  /**
   * Clean up empty AI Primitives Hub subdirectories for the current host.
   *
   * Removes only the directories this tool manages, resolved per host from the
   * layout — e.g. `.github/prompts|agents|instructions|skills` on VS Code, or
   * `.kiro/steering|agents|skills` on Kiro — and only when they are empty.
   *
   * Never removes the host root folder itself (`.github`/`.kiro`), which may
   * hold unrelated files (workflows, CODEOWNERS, other steering docs, etc.).
   */
  private async cleanupEmptyPromptRegistryDirectories(): Promise<void> {
    const seen = new Set<string>();

    for (const kind of MANAGED_KINDS) {
      // Host-appropriate managed dir (deduped: e.g. prompt+instructions both
      // resolve to .kiro/steering on Kiro).
      const relativeDir = this.getTargetDirectory(kind).replace(/\/+$/, '');
      if (seen.has(relativeDir)) {
        continue;
      }
      seen.add(relativeDir);

      const dirPath = path.join(this.workspaceRoot, relativeDir);
      if (!fs.existsSync(dirPath)) {
        continue;
      }

      try {
        // Skills are nested directories; clean their empty subdirs first.
        if (kind === 'skill') {
          await this.cleanupEmptySkillDirectories(dirPath);
        }

        const files = await readdir(dirPath);

        // Only remove if directory is empty
        if (files.length === 0) {
          await rm(dirPath, { recursive: true, force: true });
          this.logger.debug(`[RepositoryScopeService] Removed empty directory: ${this.getRelativePath(dirPath)}`);
        }
      } catch {
        this.logger.warn(`[RepositoryScopeService] Failed to check/remove directory: ${dirPath}`);
      }
    }
  }

  /**
   * Clean up empty skill directories within the host's skills folder
   * (e.g. `.github/skills/` or `.kiro/skills/`). Skills are directories, so we
   * recursively check and remove empty ones.
   * @param skillsDir
   */
  private async cleanupEmptySkillDirectories(skillsDir: string): Promise<void> {
    if (!fs.existsSync(skillsDir)) {
      return;
    }

    try {
      const entries = await readdir(skillsDir, { withFileTypes: true });

      for (const entry of entries) {
        if (entry.isDirectory()) {
          const skillDir = path.join(skillsDir, entry.name);
          await this.cleanupEmptyDirectoryRecursive(skillDir);
        }
      }
    } catch {
      this.logger.warn(`[RepositoryScopeService] Failed to clean up skill directories: ${skillsDir}`);
    }
  }

  /**
   * Recursively clean up empty directories from bottom up.
   * Removes a directory only if it's empty (after cleaning up its subdirectories).
   * @param dir
   */
  private async cleanupEmptyDirectoryRecursive(dir: string): Promise<boolean> {
    if (!fs.existsSync(dir)) {
      return true; // Already removed
    }

    try {
      const entries = await readdir(dir, { withFileTypes: true });

      // First, recursively clean up subdirectories
      for (const entry of entries) {
        if (entry.isDirectory()) {
          await this.cleanupEmptyDirectoryRecursive(path.join(dir, entry.name));
        }
      }

      // Re-read directory after cleaning subdirectories
      const remainingEntries = await readdir(dir);

      // Remove if empty
      if (remainingEntries.length === 0) {
        await rm(dir, { recursive: true, force: true });
        this.logger.debug(`[RepositoryScopeService] Removed empty directory: ${this.getRelativePath(dir)}`);
        return true;
      }

      return false;
    } catch {
      this.logger.warn(`[RepositoryScopeService] Failed to clean up directory: ${dir}`);
      return false;
    }
  }

  /**
   * Add paths to .git/info/exclude under the AI Primitives Hub section
   * @param paths - Relative paths to add
   */
  private async addToGitExclude(paths: string[]): Promise<void> {
    if (!this.hasGitDirectory()) {
      this.logger.warn('[RepositoryScopeService] No .git directory found, skipping git exclude');
      return;
    }

    try {
      const excludePath = this.getGitExcludePath();

      // Ensure .git/info directory exists
      await this.ensureDir(path.dirname(excludePath));

      // Read existing content
      let content = '';
      if (fs.existsSync(excludePath)) {
        content = await readFile(excludePath, 'utf8');
      }

      // Find or create our section
      const sectionIndex = content.indexOf(GIT_EXCLUDE_SECTION_HEADER);
      let beforeSection = content;
      let sectionContent = '';
      let afterSection = '';

      if (sectionIndex !== -1) {
        beforeSection = content.substring(0, sectionIndex);
        const afterHeaderIndex = sectionIndex + GIT_EXCLUDE_SECTION_HEADER.length;
        const remainingContent = content.substring(afterHeaderIndex);

        // Find the end of our section (next section header or end of file)
        const nextSectionMatch = remainingContent.match(/\n#[^\n]+/);
        if (nextSectionMatch && nextSectionMatch.index !== undefined) {
          sectionContent = remainingContent.substring(0, nextSectionMatch.index);
          afterSection = remainingContent.substring(nextSectionMatch.index);
        } else {
          sectionContent = remainingContent;
        }
      }

      // Parse existing entries in our section
      const existingEntries = new Set(
        sectionContent.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
      );

      // Add new paths (normalize to forward slashes for Git compatibility)
      for (const p of paths) {
        existingEntries.add(p.replace(/\\/g, '/'));
      }

      // Rebuild content
      const newSectionContent = Array.from(existingEntries).join('\n');
      const newContent = beforeSection.trimEnd()
        + (beforeSection.length > 0 ? '\n\n' : '')
        + GIT_EXCLUDE_SECTION_HEADER + '\n'
        + newSectionContent + '\n'
        + afterSection;

      await writeFile(excludePath, newContent.trim() + '\n', 'utf8');
      this.logger.debug(`[RepositoryScopeService] Added ${paths.length} paths to git exclude`);
    } catch (error) {
      this.logger.warn(`[RepositoryScopeService] Failed to update git exclude: ${error}`);
      // Don't throw - git exclude is optional
    }
  }

  /**
   * Remove paths from .git/info/exclude
   * @param paths - Relative paths to remove
   */
  private async removeFromGitExclude(paths: string[]): Promise<void> {
    if (!this.hasGitDirectory()) {
      return;
    }

    try {
      const excludePath = this.getGitExcludePath();
      if (!fs.existsSync(excludePath)) {
        return;
      }

      const content = await readFile(excludePath, 'utf8');

      // Find our section
      const sectionIndex = content.indexOf(GIT_EXCLUDE_SECTION_HEADER);
      if (sectionIndex === -1) {
        return;
      }

      const beforeSection = content.substring(0, sectionIndex);
      const afterHeaderIndex = sectionIndex + GIT_EXCLUDE_SECTION_HEADER.length;
      const remainingContent = content.substring(afterHeaderIndex);

      // Find the end of our section
      const nextSectionMatch = remainingContent.match(/\n#[^\n]+/);
      let sectionContent: string;
      let afterSection = '';

      if (nextSectionMatch && nextSectionMatch.index !== undefined) {
        sectionContent = remainingContent.substring(0, nextSectionMatch.index);
        afterSection = remainingContent.substring(nextSectionMatch.index);
      } else {
        sectionContent = remainingContent;
      }

      // Parse and filter entries (normalize paths to forward slashes for comparison)
      const pathsToRemove = new Set(paths.map((p) => p.replace(/\\/g, '/')));
      const remainingEntries = sectionContent
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !pathsToRemove.has(line));

      // Rebuild content
      const newContent: string = remainingEntries.length === 0
        ? beforeSection.trimEnd() + afterSection
        : beforeSection.trimEnd()
          + (beforeSection.length > 0 ? '\n\n' : '')
          + GIT_EXCLUDE_SECTION_HEADER + '\n'
          + remainingEntries.join('\n') + '\n'
          + afterSection;

      await writeFile(excludePath, newContent.trim() + '\n', 'utf8');
      this.logger.debug(`[RepositoryScopeService] Removed ${paths.length} paths from git exclude`);
    } catch (error) {
      this.logger.warn(`[RepositoryScopeService] Failed to update git exclude: ${error}`);
    }
  }

  /**
   * Exclude cleanup, empty-folder cleanup and the log line after an uninstall.
   * @param wasLocalOnly - Whether removed paths may be in `info/exclude`.
   * @param deleted - Workspace-relative removed paths.
   * @param kept - Paths kept (shared or modified).
   */
  private async afterFilesRemoved(wasLocalOnly: boolean, deleted: readonly string[], kept: readonly string[]): Promise<void> {
    if (deleted.length > 0) {
      if (wasLocalOnly) {
        await this.removeFromGitExclude(this.consolidateSkillPathsForGitExclude([...deleted]));
      }
      await this.cleanupEmptyPromptRegistryDirectories();
    }
    if (kept.length > 0) {
      this.logger.info(`[RepositoryScopeService] Preserved ${kept.length} files (shared or modified): ${kept.join(', ')}`);
    }
  }

  private fromRootRelative(root: string, recordedPath: string): string {
    return path.relative(this.workspaceRoot, path.join(root, ...recordedPath.split('/'))).split(path.sep).join('/');
  }

  /**
   * Get the target path for a file of a given type.
   * Implements IScopeService.getTargetPath
   * @param fileType - The Copilot file type
   * @param fileName - The name of the file (without extension)
   * @returns The full target path where the file should be placed
   */
  public getTargetPath(fileType: CopilotFileType, fileName: string): string {
    const relativeDir = this.getTargetDirectory(fileType);
    const targetFileName = getTargetFileName(fileName, fileType);
    return path.join(this.workspaceRoot, relativeDir, targetFileName);
  }

  /**
   * Resolve the workspace-relative output directory for a file type on the
   * detected host, straight from `default-layouts.json` (the same resolution
   * the writer performs). This is the single source of truth for repository
   * destinations — no hardcoded `.github` map.
   * @param type - The Copilot file type being placed.
   * @returns The workspace-relative directory (e.g. `.kiro/agents/`).
   */
  public getTargetDirectory(type: CopilotFileType): string {
    const layout = resolveLayout(this.getTarget());
    const routeKey = KIND_TO_ROUTE_KEY[type];
    const route = layout.kindRoutes[routeKey];
    if (route === undefined) {
      throw new Error(
        `No repository route defined for file type "${type}" (route key "${routeKey}") in layout "${this.targetType}". Add it to default-layouts.json.`
      );
    }
    // baseDir is the resolved workspace folder (e.g. `<workspaceRoot>/.github`)
    // and routes are relative to it, mirroring user scope. Return the
    // workspace-relative directory (e.g. `.github/prompts/`) so callers can
    // join it onto the workspace root exactly as before.
    const absolute = path.join(layout.baseDir, route);
    const relative = path.relative(this.workspaceRoot, absolute).split(path.sep).join('/');
    return relative.endsWith('/') ? relative : `${relative}/`;
  }

  /**
   * The destinations the bundle's record entry for the host tool declined.
   * @param bundleId - Bundle being installed.
   * @param version - Its version.
   * @returns Absolute paths, each with the bundle holding it when there is one.
   */
  public async declinedFor(bundleId: string, version: string): Promise<DeclinedDestination[]> {
    return declinedDestinationsOf(await this.records.listAllEntries(this.workspaceRoot), bundleId, version, this.records.hostTool);
  }

  /**
   * The files already in the way of a bundle, before anything is written: a
   * file the install record does not list, one another bundle owns, or one
   * of this bundle edited since its install. Destinations in `forcePaths` or
   * `declinedPaths` are left out.
   * @param bundleId - Bundle being installed.
   * @param version - Its version.
   * @param bundlePath - Extracted bundle folder.
   * @param choices - Destinations already decided.
   * @param choices.forcePaths - To replace.
   * @param choices.declinedPaths - To leave as they are.
   * @param choices.replaces - Ids of the entries the install replaces.
   * @returns The conflicts, one per destination.
   */
  public async planConflicts(
    bundleId: string,
    version: string,
    bundlePath: string,
    choices: { forcePaths: readonly string[]; declinedPaths: readonly string[]; replaces?: readonly string[] }
  ): Promise<(InstallDestinationConflict & { source?: string })[]> {
    const manifestPath = path.join(bundlePath, 'deployment-manifest.yml');
    if (!fs.existsSync(manifestPath)) {
      return [];
    }
    const manifest = yaml.load(await readFile(manifestPath, 'utf8')) as DeploymentManifest;
    const target = this.getTarget();
    const writer = new FileTreeTargetWriter({ fs: new NodeWriterFs(), env: process.env });
    const policy = await this.writePolicy(bundleId, version, choices.forcePaths, choices.replaces);
    const declined = new Set(choices.declinedPaths.map((declinedPath) => path.resolve(declinedPath)));
    // Two items on one file are refused for the whole manifest first, as the CLI refuses them (#779).
    const placements = (await Promise.all((manifest.prompts || []).map((promptDef) => this.placementOf(bundlePath, promptDef))))
      .filter((placement): placement is ItemPlacement => placement !== undefined);
    assertNoCollisions(await writer.preflightManifestItems(
      target,
      new Map(placements.flatMap((placement) => [...placement.files])),
      placements.map((placement) => placement.item)
    ));
    const conflicts = new Map<string, InstallDestinationConflict & { source?: string }>();
    for (const promptDef of manifest.prompts || []) {
      const placement = await this.placementOf(bundlePath, promptDef);
      if (placement === undefined) {
        continue;
      }
      const plan = await writer.preflightManifestItems(target, placement.files, [placement.item], policy);
      for (const conflict of plan.conflicts ?? []) {
        if (!declined.has(path.resolve(conflict.path)) && !conflicts.has(conflict.path)) {
          // The bundle's own file for the destination, so the user can compare the two (#761).
          const index = (plan.destinations ?? []).findIndex((destination) => path.resolve(destination) === path.resolve(conflict.path));
          const bundleFile = plan.writable[index];
          conflicts.set(conflict.path, bundleFile === undefined ? conflict : { ...conflict, source: path.join(bundlePath, ...bundleFile.split('/')) });
        }
      }
    }
    return [...conflicts.values()];
  }

  /**
   * Sync a bundle's files to the appropriate .github/ directories.
   * Implements IScopeService.syncBundle
   * @param bundleId - The unique identifier of the bundle
   * @param bundlePath - The path to the installed bundle directory
   * @param options - Optional sync options including commitMode
   * @returns Absolute paths of the files written; empty without a manifest.
   */
  public async syncBundle(bundleId: string, bundlePath: string, options?: SyncBundleOptions): Promise<string[]> {
    try {
      this.logger.debug(`[RepositoryScopeService] Syncing bundle: ${bundleId}`);
      this.logger.debug(`[RepositoryScopeService] Bundle path: ${bundlePath}`);
      this.logger.debug(`[RepositoryScopeService] Workspace root: ${this.workspaceRoot}`);

      // Get commit mode from options first, then fall back to storage lookup
      let commitMode: RepositoryCommitMode;
      if (options?.commitMode) {
        commitMode = options.commitMode;
        this.logger.debug(`[RepositoryScopeService] Using commitMode from options: ${commitMode}`);
      } else {
        const installedBundle = await this.storage.getInstalledBundle(bundleId, 'repository');
        commitMode = installedBundle?.commitMode ?? 'commit';
        this.logger.debug(`[RepositoryScopeService] Using commitMode from storage: ${commitMode}`);
      }

      // Read deployment manifest
      const manifestPath = path.join(bundlePath, 'deployment-manifest.yml');
      this.logger.debug(`[RepositoryScopeService] Looking for manifest at: ${manifestPath}`);
      if (!fs.existsSync(manifestPath)) {
        this.logger.warn(`[RepositoryScopeService] No manifest found for bundle: ${bundleId}`);
        return [];
      }
      this.logger.debug(`[RepositoryScopeService] Manifest found, reading content...`);

      const manifestContent = await readFile(manifestPath, 'utf8');
      const manifest = yaml.load(manifestContent) as DeploymentManifest;
      this.logger.debug(`[RepositoryScopeService] Manifest parsed. Keys: ${Object.keys(manifest).join(', ')}`);
      this.logger.debug(`[RepositoryScopeService] manifest.prompts exists: ${!!manifest.prompts}, length: ${manifest.prompts?.length ?? 'N/A'}`);

      if (!manifest.prompts || manifest.prompts.length === 0) {
        this.logger.info(`[RepositoryScopeService] Bundle ${bundleId} has no prompts to sync`);
      } else {
        this.logger.info(`[RepositoryScopeService] Found ${manifest.prompts.length} prompts to sync`);
        for (const p of manifest.prompts) {
          this.logger.info(`[RepositoryScopeService]   - Prompt: id=${p.id}, file=${p.file}, type=${p.type}`);
        }
      }

      // Install files (handles empty prompts array gracefully)
      const installedPaths = await this.installFiles(bundlePath, manifest, commitMode, options?.destinations);

      this.logger.info(`[RepositoryScopeService] ✅ Synced ${installedPaths.length} files for bundle: ${bundleId}`);
      return installedPaths;
    } catch (error) {
      this.logger.error(`[RepositoryScopeService] Failed to sync bundle ${bundleId}`, error as Error);
      throw error;
    }
  }

  /**
   * Remove synced files for a bundle, keeping files another entry lists or
   * that changed since the install. Older records are migrated first.
   * Implements IScopeService.unsyncBundle
   * @param bundleId - The unique identifier of the bundle to unsync
   * @throws {RegistryError} Any `RECORD.*` error.
   */
  public async unsyncBundle(bundleId: string): Promise<void> {
    try {
      this.logger.debug(`[RepositoryScopeService] Removing files for bundle: ${bundleId}`);
      const located = await this.records.findHostEntry(this.workspaceRoot, bundleId);
      if (located === undefined) {
        this.logger.debug(`[RepositoryScopeService] Bundle ${bundleId} has no ${this.records.hostTool} entry in the install record`);
        return;
      }
      const { location } = located;
      const removed = await this.records.service.uninstallEntry({ location, bundleId, tool: this.records.hostTool });
      for (const warning of removed.warnings) {
        this.logger.warn(`[RepositoryScopeService] ${warning}`);
      }
      await this.afterFilesRemoved(location.commitMode === 'local-only', removed.deleted.map((file) => this.fromRootRelative(location.root, file)), removed.kept);
      this.logger.info(`[RepositoryScopeService] ✅ Removed ${removed.deleted.length} files for bundle: ${bundleId}`);
    } catch (error) {
      if (isRecordError(error)) {
        throw error;
      }
      this.logger.error(`[RepositoryScopeService] Failed to unsync bundle ${bundleId}`, error as Error);
    }
  }

  /**
   * Switch the commit mode for a bundle: move the host entry to the other
   * record file and update `info/exclude` for paths no other entry lists.
   * An older version there is replaced and its own unmodified files deleted.
   * @param bundleId - Bundle identifier
   * @param newMode - New commit mode
   * @throws {RegistryError} Any `RECORD.*` error.
   */
  public async switchCommitMode(bundleId: string, newMode: RepositoryCommitMode): Promise<void> {
    try {
      this.logger.debug(`[RepositoryScopeService] Switching commit mode for ${bundleId} to ${newMode}`);
      const located = await this.records.findHostEntry(this.workspaceRoot, bundleId);
      if (located === undefined) {
        this.logger.warn(`[RepositoryScopeService] Bundle ${bundleId} has no ${this.records.hostTool} entry in the install record`);
        return;
      }
      if ((located.location.commitMode ?? 'commit') === newMode) {
        this.logger.debug(`[RepositoryScopeService] Bundle ${bundleId} already in ${newMode} mode`);
        return;
      }
      const root = located.location.root;
      const replaced = (await this.records.findHostEntries(this.workspaceRoot, located.bundleId, located.entry.version))
        .filter((other) => other.location.path !== located.location.path);
      const modified = new Set(await findModifiedFiles(this.records.fs, root, replaced.flatMap((other) => other.entry.files)));
      const moved = await this.records.service.moveEntry({ location: located.location, bundleId: located.bundleId, tool: this.records.hostTool });
      const removal = await this.records.service.deleteSuperseded({
        location: moved.to,
        deletedFiles: moved.deletedFiles.filter((file) => !modified.has(file))
      });
      [...moved.warnings, ...removal.warnings].forEach((warning) => this.logger.warn(`[RepositoryScopeService] ${warning}`));
      await this.afterFilesRemoved(
        newMode === 'local-only',
        removal.deleted.map((file) => this.fromRootRelative(root, file)),
        [...moved.keptSharedFiles, ...moved.deletedFiles.filter((file) => modified.has(file))]
      );
      // Paths the file the entry left still lists keep their exclude state.
      const otherMode = await this.records.listedPathsIn(moved.from);
      const paths = located.entry.files.map((file) => file.path).filter((file) => !otherMode.has(file))
        .map((file) => this.fromRootRelative(root, file));
      const forExclude = this.consolidateSkillPathsForGitExclude(paths);
      await (newMode === 'local-only' ? this.addToGitExclude(forExclude) : this.removeFromGitExclude(forExclude));
      this.logger.info(`[RepositoryScopeService] ✅ Switched ${bundleId} to ${newMode} mode`);
    } catch (error) {
      if (isRecordError(error)) {
        throw error;
      }
      this.logger.error(`[RepositoryScopeService] Failed to switch commit mode for ${bundleId}`, error as Error);
    }
  }

  /**
   * Kinds (`kindRoutes` keys such as `prompts/`) the manifest's items write.
   * @param manifest - Deployment manifest of the installed bundle.
   */
  public routeKeysFor(manifest: DeploymentManifest): string[] {
    const keys = new Set<string>();
    for (const promptDef of manifest.prompts ?? []) {
      const fileType = promptDef.type as CopilotFileType || determineFileType(promptDef.file, promptDef.tags);
      keys.add(KIND_TO_ROUTE_KEY[fileType]);
    }
    return [...keys];
  }
}
