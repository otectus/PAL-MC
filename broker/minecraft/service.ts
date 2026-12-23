/**
 * Broker-owned Minecraft Workspace Intelligence service.
 *
 * Coordinates:
 *  - Lazy target recognition (`detect`) — never spawns the worker for detection or non-MC repos.
 *  - Scoped read-only `LinkGrant`s (`mc_links` table, `(dev, ino)`-pinned, per-link DestinationPolicy).
 *  - Bounded background JAR index worker (`<state>/minecraft-index.sqlite`), immediately killed and
 *    wiped when `settings.minecraft.enabled` is toggled off (`T-09`, `T-10`).
 */
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { Core } from '../core.ts';
import type { DestinationPolicy } from '../tools/contracts.ts';
import { detectMinecraftTarget, hasMinecraftMarkersSync } from './detect.ts';
import { MinecraftLinks } from './links.ts';
import { checkModParity } from './parity.ts';
import { loadMinecraftProfile, saveMinecraftProfile } from './profile.ts';
import { resolveEffectiveResource } from './resources.ts';
import { runMinecraftTool, type McToolExecution } from './tools.ts';
import type { LinkGrant, MinecraftProfile, MinecraftStatus, ParityReport, ResourceResolution, TargetIdentity } from './types.ts';
import { MinecraftWorkerClient } from './worker.ts';
import type { CachedJarRecord } from './worker-entry.ts';

export class MinecraftWorkspaceService {
  private core: Core;
  readonly links: MinecraftLinks;
  readonly worker: MinecraftWorkerClient;

  constructor(core: Core) {
    this.core = core;
    this.links = new MinecraftLinks(core.store);
    this.worker = new MinecraftWorkerClient(join(core.store.directory, 'minecraft-index.sqlite'));
  }

  isEnabled(): boolean {
    return this.core.settings.minecraft?.enabled !== false;
  }

  /**
   * Synchronous gate for advertising `mc_*` tools in Workbench and PAL MCP.
   * Non-Minecraft projects without any LinkGrants receive zero Minecraft tools (T-09).
   */
  isMinecraftSessionSync(cwd?: string): boolean {
    if (!this.isEnabled() || !cwd) return false;
    if (hasMinecraftMarkersSync(cwd)) return true;
    try {
      const real = realpathSync(cwd);
      const row = this.core.store.db.prepare('SELECT 1 FROM mc_links WHERE source_cwd = ? LIMIT 1').get(real);
      return !!row;
    } catch {
      return false;
    }
  }

  requireEnabled(): void {
    if (!this.isEnabled()) {
      throw new Error('Minecraft workspace tools are disabled in Settings. Enable them in Settings › Application to inspect Minecraft workspaces.');
    }
  }

  async detect(targetPath: string, signal?: AbortSignal): Promise<TargetIdentity> {
    this.requireEnabled();
    if (typeof targetPath !== 'string' || !targetPath || targetPath.includes('\0')) {
      throw new Error('Choose a valid target path to inspect');
    }
    return await detectMinecraftTarget(targetPath, signal);
  }

  async addLink(params: {
    sourceCwd: string;
    targetPath: string;
    policy?: DestinationPolicy;
    label?: string;
    sessionId?: string;
  }): Promise<LinkGrant> {
    this.requireEnabled();
    const session = params.sessionId ? (() => { try { return this.core.store.session(params.sessionId); } catch { return null; } })() : null;
    const grant = await this.links.add({
      sourceCwd: params.sourceCwd,
      targetPath: params.targetPath,
      policy: params.policy,
      label: params.label,
      session,
      settings: this.core.settings,
    });
    this.core.changed();
    return grant;
  }

  async listLinks(sourceCwd?: string): Promise<LinkGrant[]> {
    return await this.links.list(sourceCwd, true);
  }

  setLinkPolicy(id: string, policy: DestinationPolicy): LinkGrant {
    this.requireEnabled();
    const updated = this.links.setPolicy(id, policy);
    this.core.changed();
    return updated;
  }

  async removeLink(id: string): Promise<boolean> {
    const removed = this.links.remove(id);
    if (!removed) return false;
    await this.worker.purge(removed.targetPath).catch(() => {});
    this.core.changed();
    return true;
  }

  async scanDirJars(
    dirPath: string,
    options: { includeEntries?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ jars: CachedJarRecord[]; cacheHits: number; cacheMisses: number }> {
    this.requireEnabled();
    return await this.worker.scanDirJars(dirPath, options);
  }

  async inspectJar(
    jarPath: string,
    options: { includeEntries?: boolean; signal?: AbortSignal } = {},
  ): Promise<CachedJarRecord> {
    this.requireEnabled();
    return await this.worker.inspectJar(jarPath, options);
  }

  async checkParity(params: {
    modRoot: string;
    packRoot?: string;
    linkId?: string;
    modId?: string;
    testedSha256?: string;
    signal?: AbortSignal;
  }): Promise<ParityReport> {
    this.requireEnabled();
    let packRoot = params.packRoot;
    if (params.linkId) {
      const grant = this.links.get(params.linkId);
      if (!grant) throw new Error('Linked Minecraft pack no longer exists');
      await this.links.assertAvailable(grant);
      packRoot = grant.targetPath;
    } else if (packRoot) {
      // If a LinkGrant exists for this pair, verify its (dev, ino) pin before reading.
      const existing = this.links.findForPair(params.modRoot, packRoot);
      if (existing) await this.links.assertAvailable(existing);
    }
    if (!packRoot) {
      const links = await this.links.list(params.modRoot, true);
      const firstAvail = links.find(l => l.status === 'available' && l.targetKind === 'modpack_instance') || links.find(l => l.status === 'available');
      if (!firstAvail) throw new Error('Specify a packRoot or link a Minecraft instance first');
      packRoot = firstAvail.targetPath;
    }
    return await checkModParity(
      {
        modRoot: params.modRoot,
        packRoot,
        modId: params.modId,
        testedSha256: params.testedSha256,
        signal: params.signal,
      },
      (dir, opts) => this.scanDirJars(dir, opts),
    );
  }

  async resolveResource(params: {
    targetRoot?: string;
    linkId?: string;
    resourceId: string;
    domain?: 'assets' | 'data';
    modRoot?: string;
    signal?: AbortSignal;
  }): Promise<ResourceResolution> {
    this.requireEnabled();
    if (typeof params.resourceId !== 'string' || !params.resourceId.trim()) {
      throw new Error('Specify a Minecraft resource or data identifier to resolve');
    }
    let targetRoot = params.targetRoot;
    if (params.linkId) {
      const grant = this.links.get(params.linkId);
      if (!grant) throw new Error('Linked Minecraft target no longer exists');
      await this.links.assertAvailable(grant);
      targetRoot = grant.targetPath;
    } else if (targetRoot && params.modRoot) {
      const existing = this.links.findForPair(params.modRoot, targetRoot);
      if (existing) await this.links.assertAvailable(existing);
    }
    if (!targetRoot) throw new Error('Specify a targetRoot or linkId to resolve resources in');
    return await resolveEffectiveResource(
      {
        targetRoot,
        resourceId: params.resourceId,
        domain: params.domain,
        modRoot: params.modRoot,
        signal: params.signal,
      },
      (dir, opts) => this.scanDirJars(dir, opts),
    );
  }

  async invalidate(targetPath?: string): Promise<void> {
    await this.worker.purge(targetPath);
  }

  async setEnabled(enabled: boolean): Promise<void> {
    if (!enabled) {
      await this.worker.destroy(true);
    }
  }

  async status(): Promise<MinecraftStatus> {
    const workerStats = await this.worker.stats().catch(() => null);
    return {
      enabled: this.isEnabled(),
      workerRunning: this.worker.isRunning(),
      indexPath: this.worker.indexPath,
      indexBytes: this.worker.indexSizeBytes(),
      linkCount: this.links.count(),
      cachedJars: workerStats?.cachedJars ?? 0,
    };
  }

  async getProfile(): Promise<{ profile: MinecraftProfile | null; path: string; warning?: string }> {
    return await loadMinecraftProfile(this.core.store.directory);
  }

  async saveProfile(profile: unknown): Promise<{ profile: MinecraftProfile; path: string }> {
    const saved = await saveMinecraftProfile(this.core.store.directory, profile);
    this.core.changed();
    return saved;
  }

  async runTool(
    sessionId: string,
    toolName: 'mc_inspect_target' | 'mc_check_parity' | 'mc_resolve_resource',
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McToolExecution> {
    return await runMinecraftTool(this.core, sessionId, toolName, args, signal);
  }

  async close(): Promise<void> {
    await this.worker.destroy(false);
  }
}
