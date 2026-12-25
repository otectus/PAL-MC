/**
 * Watches folders for changes, one directory at a time. Node's own recursive watch is not used: when the system runs out
 * of watches it leaves the ones it already made open, and a folder created later ends the process with an error that no
 * listener receives. Here every watch has its listener before anything can go wrong, what cannot be watched is said, and
 * it is tried again at growing intervals. Nothing is read but names and kinds.
 */
import { watch as nodeWatch } from 'node:fs';
import { lstat, opendir, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';

/** Folders whose contents say nothing about what a person is working on, and change by the thousand. */
export const unwatched = new Set(['.git', 'node_modules', '.venv', 'venv', 'vendor', 'target', 'build', 'dist', '.cache', '__pycache__', '.next', '.gradle', '.idea', '.local-deps', 'coverage', 'run', 'runs', 'run-client', 'run-server', 'run-data', 'out', '.worktrees', '.port-work', '.extract', '.decompiled']);

export type WatchReason = '' | 'MISSING' | 'UNREADABLE' | 'SYSTEM_LIMIT' | 'FOLDER_LIMIT' | 'OVERFLOW';
export interface RootCoverage { root: string; state: 'starting' | 'watching' | 'partial' | 'unavailable'; reason: WatchReason; folders: number; retryAt: string }
export type ChangeKind = 'change' | 'rename';
interface Watcher { close(): void; on(event: 'error', listener: (error: NodeJS.ErrnoException) => void): unknown }
export type WatchFunction = (path: string, options: { persistent: false }, listener: (type: string, name: string | null) => void) => Watcher;
export interface FolderWatchOptions {
  /** A change at a path below a root. Awaited, so one slow answer holds back the next instead of piling up. */
  changed: (root: string, path: string, kind: ChangeKind) => unknown;
  /** The coverage of a root changed. */
  covered?: (coverage: RootCoverage[]) => void;
  /** A folder and everything in it is gone, or a whole root is. */
  gone?: (root: string, path: string) => void;
  recursive?: boolean;
  excluded?: (name: string, path: string) => boolean;
  maxFolders?: number;
  maxPending?: number;
  retryMs?: number;
  maxRetryMs?: number;
  watch?: WatchFunction;
}
interface Folder { watcher: Watcher; device: number; inode: number }
interface Root { given: string; real: string; state: RootCoverage['state']; reason: WatchReason; folders: Map<string, Folder>; wait: number; retryAt: number; timer?: NodeJS.Timeout; walking?: Promise<void>; again: boolean }

const below = (parent: string, path: string) => path === parent || path.startsWith(parent.endsWith(sep) ? parent : parent + sep);

export class FolderWatch {
  private roots: Root[]; private options: FolderWatchOptions; private stopped = false; private said = '';
  private pending = new Map<string, { root: Root; path: string; settle: boolean; kind: ChangeKind }>(); private draining?: Promise<void>;
  constructor(roots: string[], options: FolderWatchOptions) {
    this.options = options;
    this.roots = [...new Set(roots)].map(given => ({ given, real: '', state: 'starting', reason: '', folders: new Map(), wait: options.retryMs ?? 5_000, retryAt: 0, again: false }));
  }
  /** Resolves once every root was tried. A root that cannot be watched does not keep the others from being. */
  async start() { await Promise.all(this.roots.map(root => this.scan(root))); }
  coverage(): RootCoverage[] { return this.roots.map(root => ({ root: root.given, state: root.state, reason: root.reason, folders: root.folders.size, retryAt: root.retryAt ? new Date(root.retryAt).toISOString() : '' })); }
  /** Looks at every root again: folders made while nothing was seen are watched, folders that are gone are dropped. */
  async rescan() { await Promise.all(this.roots.map(root => this.scan(root))); }
  async stop() {
    this.stopped = true; this.pending.clear();
    for (const root of this.roots) { clearTimeout(root.timer); this.drop(root, root.real); root.retryAt = 0; }
    await Promise.allSettled([this.draining, ...this.roots.map(root => root.walking)]);
    // A watch opened by a walk that had not noticed yet.
    for (const root of this.roots) this.drop(root, root.real);
  }

  private say() {
    if (this.stopped) return;
    const now = JSON.stringify(this.roots.map(root => [root.state, root.reason])); if (now === this.said) return;
    this.said = now; this.options.covered?.(this.coverage());
  }
  private drop(root: Root, path: string) {
    let dropped = false;
    for (const [folder, item] of root.folders) if (below(path, folder)) { root.folders.delete(folder); item.watcher.close(); dropped = true; }
    return dropped;
  }
  private later(root: Root) {
    clearTimeout(root.timer); if (this.stopped) return;
    const wait = root.wait; root.wait = Math.min(root.wait * 2, this.options.maxRetryMs ?? 300_000); root.retryAt = Date.now() + wait;
    root.timer = setTimeout(() => { root.timer = undefined; root.retryAt = 0; void this.scan(root); }, wait); root.timer.unref();
  }
  private scan(root: Root): Promise<void> {
    if (root.walking) { root.again = true; return root.walking; }
    return root.walking = (async () => {
      do { root.again = false; await this.look(root); } while (root.again && !this.stopped);
    })().finally(() => { root.walking = undefined; });
  }
  private async look(root: Root) {
    if (this.stopped) return;
    clearTimeout(root.timer); root.timer = undefined; root.retryAt = 0;
    let real = ''; try { real = await realpath(root.given); if (!(await lstat(real)).isDirectory()) real = ''; } catch { /* said below */ }
    if (this.stopped) return;
    if (!real) {
      const was = root.real; if (was) { this.drop(root, was); this.options.gone?.(was, was); }
      root.real = ''; root.state = 'unavailable'; root.reason = 'MISSING'; this.later(root); this.say(); return;
    }
    if (root.real && root.real !== real) { this.drop(root, root.real); this.options.gone?.(root.real, root.real); }
    root.real = real;
    const seen = new Set<string>(), reason = await this.walk(root, real, false, seen);
    if (this.stopped) return;
    if (reason !== 'SYSTEM_LIMIT' && reason !== 'FOLDER_LIMIT') for (const folder of [...root.folders.keys()]) if (!seen.has(folder)) this.drop(root, folder);
    this.settled(root, reason);
  }
  private settled(root: Root, reason: WatchReason) {
    root.reason = reason; root.state = !root.folders.size ? 'unavailable' : reason ? 'partial' : 'watching';
    if (!root.folders.size && !root.reason) root.reason = 'MISSING';
    // More room, or a folder that comes back, can help. PAL's own limit and a folder it may not read stay as they are.
    if (reason === 'SYSTEM_LIMIT' || root.state === 'unavailable') this.later(root); else root.wait = this.options.retryMs ?? 5_000;
    this.say();
  }
  /** Watches a folder and those in it. With `announce`, what is found in it is reported: it arrived with the folder. */
  private async walk(root: Root, from: string, announce: boolean, seen = new Set<string>()): Promise<WatchReason> {
    const queue = [from]; let reason: WatchReason = '';
    while (queue.length) {
      const path = queue.pop()!; if (this.stopped) return reason;
      try {
        const status = await lstat(path); if (this.stopped) return reason;
        if (!status.isDirectory()) continue;
        const old = root.folders.get(path);
        if (old && (old.inode !== status.ino || old.device !== status.dev)) this.drop(root, path);
        if (!root.folders.has(path)) {
          if (this.roots.reduce((sum, item) => sum + item.folders.size, 0) >= (this.options.maxFolders ?? 16_384)) return 'FOLDER_LIMIT';
          this.open(root, path, status.dev, status.ino);
        }
        seen.add(path);
        // The watch is in place before the folder is read, so nothing made in between is missed.
        const entries = await opendir(path);
        for await (const entry of entries) {
          if (this.stopped) return reason;
          const next = join(path, entry.name); if (this.skipped(entry.name, next)) continue;
          if (entry.isDirectory()) { if (this.options.recursive !== false) queue.push(next); } else if (announce) this.queue(root, next, false, 'rename');
        }
      } catch (error: any) {
        if (error?.code === 'ENOSPC' || error?.code === 'EMFILE' || error?.code === 'ENFILE') return 'SYSTEM_LIMIT';
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') reason = 'UNREADABLE';
      }
    }
    return reason;
  }
  private open(root: Root, path: string, device: number, inode: number) {
    const watcher = (this.options.watch ?? (nodeWatch as unknown as WatchFunction))(path, { persistent: false }, (type, name) => {
      if (this.stopped || root.folders.get(path)?.watcher !== watcher) return;
      if (name === null) { void this.scan(root); return; }
      const at = join(path, String(name));
      // A folder that is itself removed or renamed reports its own name; so does an entry of that name inside it.
      if (type === 'rename' && String(name) === basename(path)) this.queue(root, path, true, 'rename');
      if (!this.skipped(String(name), at)) this.queue(root, at, type === 'rename', type === 'change' ? 'change' : 'rename');
    });
    root.folders.set(path, { watcher, device, inode });
    watcher.on('error', error => {
      if (this.stopped || root.folders.get(path)?.watcher !== watcher) return;
      this.drop(root, path); root.state = root.folders.size ? 'partial' : 'unavailable'; root.reason = error?.code === 'ENOSPC' || error?.code === 'EMFILE' ? 'SYSTEM_LIMIT' : 'UNREADABLE'; this.later(root); this.say();
    });
  }
  private skipped(name: string, path: string) { return this.options.excluded ? this.options.excluded(name, path) : unwatched.has(name); }
  private queue(root: Root, path: string, settle: boolean, kind: ChangeKind) {
    if (this.stopped) return;
    const old = this.pending.get(path);
    if (old) { old.settle ||= settle; if (kind === 'change') old.kind = kind; return; }
    if (this.pending.size >= (this.options.maxPending ?? 4096)) {
      // Too much at once to follow: forget the single changes and look at the folders as they are.
      this.pending.clear(); root.state = 'partial'; root.reason = 'OVERFLOW'; this.say(); void this.scan(root); return;
    }
    this.pending.set(path, { root, path, settle, kind });
    this.draining ??= this.drain().finally(() => { this.draining = undefined; });
  }
  private async drain() {
    await new Promise(resolve => setImmediate(resolve));
    while (!this.stopped) {
      const [path, item] = this.pending.entries().next().value ?? []; if (!path || !item) return;
      this.pending.delete(path);
      if (item.settle) await this.settle(item.root, path);
      if (this.stopped || !item.root.real) continue;
      if (path !== item.root.real) try { await this.options.changed(item.root.real, path, item.kind); } catch { /* one report that failed says nothing about the next */ }
    }
  }
  /** After something was made, moved or removed at a path: watches a folder that is there, drops one that is not. */
  private async settle(root: Root, path: string) {
    const status = await lstat(path).catch(() => undefined); if (this.stopped) return;
    if (path === root.real) { const watched = root.folders.get(path); if (!status?.isDirectory() || watched?.inode !== status.ino || watched?.device !== status.dev) await this.scan(root); return; }
    if (!status?.isDirectory()) { if (this.drop(root, path)) this.options.gone?.(root.real, path); return; }
    const watched = root.folders.get(path); if (watched?.inode === status.ino && watched.device === status.dev) return;
    if (watched) { this.drop(root, path); this.options.gone?.(root.real, path); }
    if (this.options.recursive === false || relative(root.real, dirname(path)).split(sep).some(part => part && this.skipped(part, path))) return;
    const reason = await this.walk(root, path, true); if (this.stopped || !reason) return;
    if (root.reason !== reason) this.settled(root, reason);
  }
}
