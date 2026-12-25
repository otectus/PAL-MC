/**
 * The broker's side of the Minecraft worker. Each started thread is its own generation with its own pending
 * calls, so the end of an old one can never settle a request a newer one accepted. Identical requests share one
 * run that is only cancelled when nobody waits for it any more, and a run that ignores its cancellation costs
 * the generation, not the broker.
 */
import { existsSync, rmSync, statSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { isInside } from '../paths.ts';
import { scopesIn, type CachedJarRecord, type OperationInput, type OperationName, type OperationResult } from './operations.ts';
import { scopeOf } from './reader.ts';
export type { CachedJarRecord } from './operations.ts';

const aborted = (reason?: unknown) => Object.assign(new Error(reason instanceof Error && /cancel/i.test(reason.message) ? reason.message : 'Cancelled'), { name: 'AbortError', code: 'ABORT_ERR' });
type Pending = { resolve(value: any): void; reject(error: Error): void };
class Generation {
  readonly worker: Worker; readonly pending = new Map<number, Pending>(); readonly exited: Promise<void>;
  ended = false; private nextId = 1;
  constructor(indexPath: string) {
    this.worker = new Worker(new URL('./worker-entry.ts', import.meta.url), { workerData: { indexPath }, resourceLimits: { maxOldGenerationSizeMb: 384, maxYoungGenerationSizeMb: 64 } });
    this.worker.unref();
    this.worker.on('message', message => {
      const call = this.pending.get(message.id); if (!call) return; this.pending.delete(message.id);
      if (message.ok) call.resolve(message.result); else call.reject(Object.assign(new Error(message.error?.message || 'The Minecraft worker failed'), { code: message.error?.code, name: message.error?.name || 'Error', ...(message.error?.choices ? { choices: message.error.choices } : {}) }));
    });
    this.worker.on('error', error => this.end(error instanceof Error ? error : new Error(String(error))));
    this.exited = new Promise(resolve => this.worker.once('exit', () => { this.end(Object.assign(new Error('The Minecraft worker stopped before it finished'), { code: 'WORKER_STOPPED' })); resolve(); }));
  }
  private end(error: Error) { this.ended = true; for (const [id, call] of [...this.pending]) { this.pending.delete(id); call.reject(error); } }
  send(message: Record<string, unknown>): { id: number; result: Promise<any> } {
    const id = this.nextId++;
    const result = new Promise((resolve, reject) => {
      if (this.ended) { reject(Object.assign(new Error('The Minecraft worker stopped'), { code: 'WORKER_STOPPED' })); return; }
      this.pending.set(id, { resolve, reject });
      try { this.worker.postMessage({ ...message, id }); } catch (error) { this.pending.delete(id); reject(error as Error); }
    });
    return { id, result };
  }
  cancel(target: number) { if (!this.ended) try { this.worker.postMessage({ id: 0, cmd: 'cancel', target }); } catch {} }
}
type Shared = { waiting: number; controller: AbortController; result: Promise<any>; settled: Promise<void>; paths: string[]; name: string };

export class MinecraftWorkerClient {
  readonly indexPath: string;
  /** How long one operation may run, and how long a cancelled one may take to stop. */
  deadlineMs = 180_000; stopMs = 5_000;
  private current: Generation | null = null;
  private starting: Promise<void> = Promise.resolve();
  private readonly shared = new Map<string, Shared>();
  constructor(indexPath: string) { this.indexPath = indexPath; }

  isRunning() { return !!this.current && !this.current.ended; }
  /** Operations whose work has not ended yet, cancelled ones included. */
  get active() { return this.shared.size; }
  indexSizeBytes(): number { let total = 0; for (const suffix of ['', '-wal', '-shm']) try { total += statSync(this.indexPath + suffix).size; } catch {} return total; }
  private async generation(): Promise<Generation> { await this.starting; if (!this.current || this.current.ended) this.current = new Generation(this.indexPath); return this.current; }

  /** Runs one named operation. The promise ends promptly on cancellation; `idle()` tells when the work itself has. */
  async run<K extends OperationName>(name: K, input: OperationInput<K>, signal?: AbortSignal): Promise<OperationResult<K>> {
    if (signal?.aborted) throw aborted(signal.reason);
    const key = name + '\0' + JSON.stringify(input);
    let work = this.shared.get(key);
    if (!work || work.controller.signal.aborted) {
      const controller = new AbortController(), result = this.start(name, input, controller.signal), entry: Shared = { waiting: 0, controller, result, settled: result.then(() => {}, () => {}), paths: scopesIn(input).map(scope => scope.path), name };
      this.shared.set(key, entry); void entry.settled.then(() => { if (this.shared.get(key) === entry) this.shared.delete(key); });
      work = entry;
    }
    const joined = work; joined.waiting++;
    return await new Promise((resolve, reject) => {
      const leave = () => { signal?.removeEventListener('abort', stop); if (!--joined.waiting && !joined.controller.signal.aborted) joined.controller.abort(signal?.reason); };
      const stop = () => { leave(); reject(aborted(signal!.reason)); };
      signal?.addEventListener('abort', stop, { once: true });
      joined.result.then(value => { if (!signal?.aborted) { signal?.removeEventListener('abort', stop); joined.waiting--; resolve(structuredClone(value)); } }, error => { if (!signal?.aborted) { signal?.removeEventListener('abort', stop); joined.waiting--; reject(error); } });
    });
  }
  private async start(name: string, input: unknown, signal: AbortSignal): Promise<any> {
    const generation = await this.generation(); if (signal.aborted) throw aborted(signal.reason);
    const { id, result } = generation.send({ cmd: 'run', name, input });
    let quarantine: NodeJS.Timeout | undefined;
    const stop = () => { generation.cancel(id); quarantine ??= setTimeout(() => { void this.discard(generation); }, this.stopMs); quarantine.unref(); };
    const deadline = setTimeout(() => { late = true; stop(); }, this.deadlineMs); deadline.unref(); let late = false;
    signal.addEventListener('abort', stop, { once: true });
    try { const value = await result; if (signal.aborted) throw aborted(signal.reason); return value; }
    catch (error) { if (late) throw Object.assign(new Error('The Minecraft check took too long and was stopped'), { code: 'DEADLINE' }); throw signal.aborted ? aborted(signal.reason) : error; }
    finally { clearTimeout(deadline); clearTimeout(quarantine); signal.removeEventListener('abort', stop); }
  }
  private async discard(generation: Generation) { if (this.current === generation) this.current = null; await generation.worker.terminate().catch(() => {}); await generation.exited; }
  /** Resolves when no operation is running, cancelled ones included. */
  async idle(match: (paths: string[]) => boolean = () => true) { await Promise.all([...this.shared.values()].filter(work => match(work.paths)).map(work => work.settled)); }

  async scanDirJars(dirPath: string, options: { includeEntries?: boolean; signal?: AbortSignal } = {}): Promise<OperationResult<'scan'>> {
    if (options.signal?.aborted) throw aborted(options.signal.reason);
    let target; try { target = await scopeOf(dirPath); } catch (error: any) { if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { jars: [], cacheHits: 0, cacheMisses: 0, coverage: { considered: 0, read: 0, skipped: 0, omitted: 0, reasons: {}, examples: [], complete: true } }; throw error; }
    return await this.run('scan', { target, includeEntries: !!options.includeEntries }, options.signal);
  }
  async inspectJar(jarPath: string, options: { includeEntries?: boolean; signal?: AbortSignal } = {}): Promise<CachedJarRecord> { return await this.run('jar', { target: await scopeOf(jarPath), includeEntries: !!options.includeEntries }, options.signal); }

  /** Cancels work below a location, waits for it, then removes what was derived from it. Throws when it could not. */
  async purge(prefix?: string): Promise<{ removed: number; remaining: number }> {
    const touches = (paths: string[]) => !prefix || paths.some(path => isInside(prefix, path) || isInside(path, prefix));
    for (const work of this.shared.values()) if (touches(work.paths)) work.controller.abort(new Error('Cancelled because its files were removed from PAL'));
    if (!this.isRunning() && !existsSync(this.indexPath)) return { removed: 0, remaining: 0 };
    if (!this.isRunning() && !prefix) { this.deleteIndexFiles(); return { removed: 0, remaining: 0 }; }
    await this.idle(touches);
    return await (await this.generation()).send({ cmd: 'purge', prefix }).result;
  }
  async stats(): Promise<{ cachedJars: number; memoryRssBytes: number; heapUsedBytes: number; running: number } | null> { return this.isRunning() ? await this.current!.send({ cmd: 'stats' }).result : null; }
  private deleteIndexFiles() {
    const failed: string[] = [];
    for (const suffix of ['', '-wal', '-shm', '-journal']) try { rmSync(this.indexPath + suffix, { force: true }); } catch (error: any) { failed.push(error?.code || 'error'); }
    if (failed.length || ['', '-wal', '-shm'].some(suffix => existsSync(this.indexPath + suffix))) throw Object.assign(new Error(`The Minecraft index could not be deleted (${failed[0] || 'it is still there'})`), { code: 'INDEX_NOT_DELETED' });
  }
  /** Stops the worker and waits until it is gone, so a new one never shares the index with it. */
  async destroy(deleteIndex = false): Promise<void> {
    for (const work of this.shared.values()) work.controller.abort(new Error('Cancelled because the Minecraft worker is stopping'));
    const generation = this.current; this.current = null;
    if (generation) {
      const stopping = (async () => {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([generation.send({ cmd: 'close' }).result.catch(() => {}), new Promise<void>(resolve => { timer = setTimeout(resolve, 1500); timer.unref(); })]); clearTimeout(timer);
        await generation.worker.terminate().catch(() => {}); await generation.exited;
      })();
      this.starting = this.starting.then(() => stopping);
    }
    await this.starting;
    if (deleteIndex) this.deleteIndexFiles();
  }
}
