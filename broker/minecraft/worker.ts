/**
 * Lazy, memory-bounded Worker client for Minecraft JAR inspection and SQLite caching.
 *
 * - Spawns zero workers until a Minecraft JAR/parity/resource operation actually runs.
 * - Caps worker heap (`maxOldGenerationSizeMb: 256`, `maxYoungGenerationSizeMb: 64`).
 * - Supports immediate AbortSignal cancellation (<50 ms) and clean full disposal with
 *   optional deletion of `<state>/minecraft-index.sqlite*`.
 */
import { existsSync, statSync, unlinkSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import type { CachedJarRecord } from './worker-entry.ts';

type PendingCall = {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  cleanup?: () => void;
};

export class MinecraftWorkerClient {
  readonly indexPath: string;
  private worker: Worker | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();

  constructor(indexPath: string) {
    this.indexPath = indexPath;
  }

  isRunning(): boolean {
    return this.worker !== null;
  }

  indexSizeBytes(): number {
    let total = 0;
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        const p = this.indexPath + suffix;
        if (existsSync(p)) total += statSync(p).size;
      } catch {}
    }
    return total;
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL('./worker-entry.ts', import.meta.url), {
      workerData: { indexPath: this.indexPath },
      resourceLimits: {
        maxOldGenerationSizeMb: 256,
        maxYoungGenerationSizeMb: 64,
      },
    });
    worker.unref();
    worker.on('message', (msg: { id: number; ok: boolean; result?: unknown; error?: { name?: string; code?: string; message?: string } }) => {
      const call = this.pending.get(msg.id);
      if (!call) return;
      this.pending.delete(msg.id);
      call.cleanup?.();
      if (msg.ok) {
        call.resolve(msg.result);
      } else {
        const err = Object.assign(new Error(msg.error?.message || 'Minecraft worker error'), {
          code: msg.error?.code,
          name: msg.error?.name || 'Error',
        });
        call.reject(err);
      }
    });
    worker.on('error', (error) => {
      if (this.worker === worker) this.worker = null;
      for (const [id, call] of this.pending) {
        this.pending.delete(id);
        call.cleanup?.();
        call.reject(error);
      }
    });
    worker.on('exit', () => {
      if (this.worker === worker) this.worker = null;
      for (const [id, call] of this.pending) {
        this.pending.delete(id);
        call.cleanup?.();
        call.reject(new Error('Minecraft worker exited before completing request'));
      }
    });
    this.worker = worker;
    return worker;
  }

  private call<T>(cmd: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error('Cancelled'), { name: 'AbortError', code: 'ABORT_ERR' }));
    }
    const worker = this.ensureWorker();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      };
      if (signal) {
        onAbort = () => {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          cleanup();
          try {
            worker.postMessage({ id: 0, cmd: 'cancel', payload: { targetId: id } });
          } catch {}
          reject(Object.assign(new Error('Cancelled'), { name: 'AbortError', code: 'ABORT_ERR' }));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.pending.set(id, { resolve, reject, cleanup });
      worker.postMessage({ id, cmd, payload });
    });
  }

  scanDirJars(
    dirPath: string,
    options: { includeEntries?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ jars: CachedJarRecord[]; cacheHits: number; cacheMisses: number }> {
    return this.call('scan_dir_jars', { dirPath, includeEntries: !!options.includeEntries }, options.signal);
  }

  inspectJar(
    jarPath: string,
    options: { includeEntries?: boolean; signal?: AbortSignal } = {},
  ): Promise<CachedJarRecord> {
    return this.call('inspect_jar', { jarPath, includeEntries: !!options.includeEntries }, options.signal);
  }

  async purge(prefix?: string): Promise<void> {
    if (!this.worker && !existsSync(this.indexPath)) return;
    if (!this.worker && !prefix) {
      this.deleteIndexFiles();
      return;
    }
    await this.call('purge_prefix', prefix ? { prefix } : {});
  }

  async stats(): Promise<{ cachedJars: number; memoryRssBytes: number; heapUsedBytes: number } | null> {
    if (!this.worker) return null;
    return await this.call('stats', {});
  }

  private deleteIndexFiles() {
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        const p = this.indexPath + suffix;
        if (existsSync(p)) unlinkSync(p);
      } catch {}
    }
  }

  async destroy(deleteIndex = false): Promise<void> {
    const worker = this.worker;
    this.worker = null;
    for (const [id, call] of this.pending) {
      this.pending.delete(id);
      call.cleanup?.();
      call.reject(Object.assign(new Error('Minecraft worker stopped'), { code: 'WORKER_STOPPED' }));
    }
    if (worker) {
      try {
        await Promise.race([
          new Promise<void>((resolve) => {
            const closeId = this.nextId++;
            const onMsg = (msg: any) => {
              if (msg?.id === closeId) {
                worker.off('message', onMsg);
                resolve();
              }
            };
            worker.on('message', onMsg);
            try { worker.postMessage({ id: closeId, cmd: 'close', payload: {} }); } catch { resolve(); }
          }),
          new Promise<void>(resolve => setTimeout(resolve, 400).unref()),
        ]);
      } catch {}
      try { await worker.terminate(); } catch {}
    }
    if (deleteIndex) this.deleteIndexFiles();
  }
}
