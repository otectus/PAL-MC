/**
 * The worker that reads Minecraft files. Runs off the broker's loop with a bounded heap, owns the derived index
 * and never writes anywhere else. A purge first stops and waits for work that touches the same place, so a scan
 * that was already running cannot bring back what was just removed.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { isInside } from '../paths.ts';
import { JarIndex } from './index.ts';
import { runOperation, scopesIn } from './operations.ts';

if (!parentPort) throw new Error('The Minecraft worker must run in a worker thread');
const port = parentPort;
let index: JarIndex | null = null;
const open = () => index ??= new JarIndex(workerData.indexPath);
type Work = { controller: AbortController; paths: string[]; done: Promise<void> };
const running = new Map<number, Work>();
let closing = false;
type Request = { id: number; cmd: 'cancel' | 'run' | 'purge' | 'stats' | 'close'; name?: string; input?: unknown; prefix?: string; target?: number };

async function drain(match: (work: Work) => boolean, reason: string) {
  const work = [...running.values()].filter(match);
  for (const item of work) item.controller.abort(Object.assign(new Error(reason), { name: 'AbortError', code: 'ABORT_ERR' }));
  await Promise.all(work.map(item => item.done));
}
async function handle(message: Request): Promise<unknown> {
  switch (message.cmd) {
    case 'purge': {
      const prefix = message.prefix;
      await drain(work => !prefix || work.paths.some(path => isInside(prefix, path) || isInside(path, prefix)), 'Cancelled because its files were removed from PAL');
      return open().purge(prefix);
    }
    case 'stats': { const memory = process.memoryUsage(); return { cachedJars: open().count(), memoryRssBytes: memory.rss, heapUsedBytes: memory.heapUsed, running: running.size }; }
    case 'close': closing = true; await drain(() => true, 'Cancelled because the Minecraft worker is stopping'); index?.close(); index = null; return { closed: true };
    default: throw new Error('Unknown Minecraft worker request');
  }
}
port.on('message', (message: Request) => {
  if (message.cmd === 'cancel') { running.get(message.target!)?.controller.abort(Object.assign(new Error('Cancelled'), { name: 'AbortError', code: 'ABORT_ERR' })); return; }
  const reply = (work: Promise<unknown>) => work.then(result => port.postMessage({ id: message.id, ok: true, result }), (error: any) => port.postMessage({ id: message.id, ok: false, error: { name: error?.name || 'Error', code: error?.code || 'WORKER_ERROR', message: String(error?.message || error), choices: error?.choices } }));
  if (message.cmd !== 'run') { void reply(handle(message)); return; }
  if (closing) { void reply(Promise.reject(Object.assign(new Error('The Minecraft worker is stopping'), { code: 'WORKER_STOPPED' }))); return; }
  const controller = new AbortController(), work = runOperation(open(), message.name!, message.input, controller.signal).finally(() => { running.delete(message.id); if (!running.size && !closing) try { index?.trim(); } catch {} });
  running.set(message.id, { controller, paths: scopesIn(message.input).map(scope => scope.path), done: work.then(() => {}, () => {}) });
  void reply(work);
});
