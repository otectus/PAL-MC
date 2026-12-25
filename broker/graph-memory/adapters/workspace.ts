import { randomUUID } from 'node:crypto';
import { redactRemote } from '../../minecraft/redact.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath, stat } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { isInside } from '../../paths.ts';
import { ignoreFrom, IgnoreTree } from '../../ignore-rules.ts';
import { FolderWatch, type FolderWatchOptions, type RootCoverage } from '../../folder-watch.ts';
import type { LiveCollector, LiveObservation } from './contracts.ts';
import { LiveObservationFactory } from './live.ts';

const execFileAsync = promisify(execFile);

export interface FilesystemCollectorConfig {
  approvedRoots: string[];
  excludes?: RegExp[];
  ttlMs?: number;
  /** Told whenever what can be watched changes. */
  covered?: (coverage: CollectorCoverage) => void;
  watching?: Pick<FolderWatchOptions, 'watch' | 'retryMs' | 'maxRetryMs' | 'maxFolders' | 'maxPending'>;
}

const maximumIdentities = 2_000;

/** What a collector can see at the moment, for the person who chose it. */
export interface CollectorCoverage { source: LiveObservation['source']; roots: RootCoverage[] }

export class FilesystemMetadataCollector implements LiveCollector {
  readonly config: FilesystemCollectorConfig;
  private emit?: (observation: LiveObservation) => void;
  private factory: LiveObservationFactory;
  /** The files seen, oldest first. One that is gone is forgotten; if it returns it is another file. */
  private identities = new Map<string, { root: string; path: string; generation: string; device: number; inode: number }>();
  private folders?: FolderWatch;
  private ignores = new Map<string, IgnoreTree>();
  private stopped = false;
  constructor(config: FilesystemCollectorConfig) { this.config = config; this.factory = new LiveObservationFactory('filesystem', config.ttlMs ?? 10_000); }
  async start(emit: (observation: LiveObservation) => void): Promise<void> {
    if (this.stopped) return;
    this.emit = emit;
    this.folders = new FolderWatch(this.config.approvedRoots, {
      ...this.config.watching, changed: (root, path, kind) => this.observe(root, path, kind), gone: (_root, path) => this.forget(path),
      covered: roots => this.config.covered?.({ source: 'filesystem', roots }),
    });
    await this.folders.start();
  }
  coverage(): CollectorCoverage { return { source: 'filesystem', roots: this.folders?.coverage() || [] }; }
  /** How many files are remembered; the number stays bounded however often a folder is rebuilt. */
  get remembered() { return this.identities.size; }
  private forget(path: string) { for (const [key, item] of this.identities) if (isInside(path, item.path)) this.identities.delete(key); }
  private async observe(root: string, lexical: string, eventType: string) {
    if (!isInside(root, lexical) || this.config.excludes?.some(pattern => pattern.test(relative(root, lexical)))) return;
    let tree = this.ignores.get(root); if (!tree) this.ignores.set(root, tree = ignoreFrom(root));
    const rel = relative(root, lexical), at = rel.split('/'); if (at.at(-1) === IgnoreTree.file) tree.forget(at.slice(0, -1).join('/'));
    let canonical = lexical, fileStat: Awaited<ReturnType<typeof stat>> | undefined;
    try { canonical = await realpath(lexical); if (!isInside(root, canonical)) return; fileStat = await stat(canonical); } catch { /* deletion metadata uses the verified lexical root */ }
    // What the project's .palignore names is not observed, not even that it changed.
    if (await tree.hides(rel, !fileStat || fileStat.isDirectory())) { this.identities.delete(lexical); return; }
    // A watch callback completing after stop() must not reinsert revoked metadata.
    if (this.stopped) return;
    const prior = this.identities.get(lexical);
    const device = fileStat ? Number(fileStat.dev) : prior?.device ?? 0, inode = fileStat ? Number(fileStat.ino) : prior?.inode ?? 0;
    const generation = prior && (!fileStat || prior.device === device && prior.inode === inode) ? prior.generation : randomUUID();
    this.identities.delete(lexical);
    if (fileStat) { this.identities.set(lexical, { root, path: lexical, generation, device, inode }); if (this.identities.size > maximumIdentities) this.identities.delete(this.identities.keys().next().value!); }
    this.emit?.(this.factory.observation(`path:${root}:${relative(root, canonical)}`, generation, 'FILESYSTEM_METADATA', {
      eventType, root, path: canonical, exists: Boolean(fileStat), ...(fileStat ? {
        kind: fileStat.isDirectory() ? 'directory' : fileStat.isFile() ? 'file' : 'other', size: Number(fileStat.size),
        modifiedAtMs: Math.trunc(Number(fileStat.mtimeMs)), device, inode,
      } : {}),
    }));
  }
  /** After a lock or a sleep: watches what is there now, and says again what became of each file it knew. */
  async reconcile(): Promise<void> {
    if (this.stopped || !this.folders) return;
    await this.folders.rescan();
    for (const { root, path } of [...this.identities.values()]) { if (this.stopped) return; await this.observe(root, path, 'seen'); }
  }
  async stop(): Promise<void> { this.stopped = true; this.emit = undefined; await this.folders?.stop(); this.identities.clear(); this.ignores.clear(); }
}

export interface CheckoutMetadata {
  checkoutId: string;
  checkoutRoot: string;
  gitDirectory: string;
  commonDirectory: string;
  branch: string | null;
  remote: string | null;
}

const checkoutIds = new Map<string, string>();

export async function inspectGitCheckout(path: string, git = 'git'): Promise<CheckoutMetadata> {
  // Git reports relative metadata paths against the -C directory, not the checkout root.
  // Request absolute paths, and resolve any relative fallback against the -C directory.
  const base = await realpath(path);
  const rootResult = await execFileAsync(git, ['-C', base, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir'], { timeout: 3_000, maxBuffer: 256 * 1024 });
  const [rootText, gitDirectoryText, commonDirectoryText] = rootResult.stdout.trim().split('\n');
  if (!rootText || !gitDirectoryText || !commonDirectoryText) throw new Error('Git returned incomplete checkout metadata');
  const checkoutRoot = await realpath(resolve(base, rootText)), gitDirectory = await realpath(resolve(base, gitDirectoryText)), commonDirectory = await realpath(resolve(base, commonDirectoryText));
  const rootStat = await stat(checkoutRoot);
  const identityKey = JSON.stringify([Number(rootStat.dev), Number(rootStat.ino), checkoutRoot, gitDirectory]);
  let checkoutId = checkoutIds.get(identityKey);
  if (!checkoutId) { checkoutId = randomUUID(); checkoutIds.set(identityKey, checkoutId); }
  const branchResult = await execFileAsync(git, ['-C', checkoutRoot, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { timeout: 3_000, maxBuffer: 64 * 1024 }).catch(() => undefined);
  const remoteResult = await execFileAsync(git, ['-C', checkoutRoot, 'remote', 'get-url', 'origin'], { timeout: 3_000, maxBuffer: 64 * 1024 }).catch(() => undefined);
  return {
    checkoutId, checkoutRoot, gitDirectory, commonDirectory, branch: branchResult?.stdout.trim() || null,
    remote: remoteResult?.stdout.trim() ? redactRemote(remoteResult.stdout.trim()) : null,
  };
}

export class RepositoryCollector implements LiveCollector {
  readonly roots: string[];
  private emit?: (observation: LiveObservation) => void;
  private factory = new LiveObservationFactory('repository', 60_000);
  constructor(roots: string[]) { this.roots = roots; }
  async start(emit: (observation: LiveObservation) => void): Promise<void> { this.emit = emit; await this.reconcile(); }
  async reconcile(): Promise<void> {
    for (const path of this.roots) try {
      const checkout = await inspectGitCheckout(path);
      this.emit?.(this.factory.observation(`checkout:${checkout.checkoutId}`, checkout.checkoutId, 'CHECKOUT_METADATA', { ...checkout }));
    } catch { /* an unavailable root is an optional collector capability */ }
  }
  async stop(): Promise<void> { this.emit = undefined; }
}
