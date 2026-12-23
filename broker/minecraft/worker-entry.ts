/**
 * Bounded background Worker entry for PAL for Minecraft JAR inspection & SQLite caching.
 *
 * Isolation & memory guarantees (PAL_Minecraft_Plan.md §3.3 & PAL_Minecraft_Verification.md):
 *  - Runs off the broker event loop inside a Node Worker capped at 256 MiB heap.
 *  - Persists derived metadata & resource-entry manifests ONLY in `<state>/minecraft-index.sqlite`
 *    (never inside `pal.sqlite`), keyed by `(path, dev, ino, size, mtime_ms)`.
 *  - Never writes to any inspected mod repo or pack directory.
 *  - Checks AbortSignal between archives and inside ZIP/SHA-256 reads so cancellation settles in <50 ms.
 */
import { chmodSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { privateDir } from '../paths.ts';
import { inspectJarMetadata } from './detect.ts';
import type { JarModMetadata } from './types.ts';
import { listZipEntries } from './zip-reader.ts';

if (!parentPort) {
  throw new Error('minecraft worker-entry must be launched inside worker_threads');
}

export type CachedJarRecord = {
  meta: JarModMetadata;
  resourceEntries: string[];
  cached: boolean;
};

type WorkerRequest =
  | { id: number; cmd: 'cancel'; payload: { targetId: number } }
  | { id: number; cmd: 'scan_dir_jars'; payload: { dirPath: string; includeEntries?: boolean } }
  | { id: number; cmd: 'inspect_jar'; payload: { jarPath: string; includeEntries?: boolean } }
  | { id: number; cmd: 'purge_prefix'; payload: { prefix?: string } }
  | { id: number; cmd: 'stats'; payload: Record<string, never> }
  | { id: number; cmd: 'close'; payload: Record<string, never> };

const indexPath: string = workerData.indexPath;
privateDir(dirname(indexPath));
const db = new DatabaseSync(indexPath);
try { chmodSync(indexPath, 0o600); } catch {}
db.exec(`
  PRAGMA journal_mode=WAL;
  PRAGMA synchronous=NORMAL;
  PRAGMA secure_delete=ON;
  PRAGMA busy_timeout=3000;
  CREATE TABLE IF NOT EXISTS jar_cache (
    path TEXT PRIMARY KEY,
    dir_path TEXT NOT NULL,
    dev INTEGER NOT NULL,
    ino INTEGER NOT NULL,
    size INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    sha256 TEXT NOT NULL,
    meta_json TEXT NOT NULL,
    entries_json TEXT NOT NULL,
    updated INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS jar_cache_dir ON jar_cache(dir_path);
`);

const stmtSelectByPath = db.prepare('SELECT dev, ino, size, mtime_ms, meta_json, entries_json FROM jar_cache WHERE path = ?');
const stmtSelectDirRows = db.prepare('SELECT path, dev, ino, size, mtime_ms, meta_json, entries_json FROM jar_cache WHERE dir_path = ?');
const stmtUpsert = db.prepare(`
  INSERT OR REPLACE INTO jar_cache
    (path, dir_path, dev, ino, size, mtime_ms, sha256, meta_json, entries_json, updated)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const stmtDeleteByPath = db.prepare('DELETE FROM jar_cache WHERE path = ?');
const stmtCount = db.prepare('SELECT count(*) AS n FROM jar_cache');

const controllers = new Map<number, AbortController>();

function isTrackedResourceEntry(name: string): boolean {
  if (name.endsWith('/')) return false;
  return (
    name === 'pack.mcmeta' ||
    name.startsWith('assets/') ||
    name.startsWith('data/') ||
    name.startsWith('builtin_packs/') ||
    name.startsWith('resourcepacks/') ||
    name.startsWith('datapacks/')
  );
}

const yieldLoop = () => new Promise<void>(resolve => setImmediate(resolve));

async function inspectOneJar(
  jarPath: string,
  dirPath: string,
  includeEntries: boolean,
  signal: AbortSignal,
): Promise<CachedJarRecord> {
  signal.throwIfAborted();
  const info = await stat(jarPath);
  const dev = Number(info.dev);
  const ino = Number(info.ino);
  const size = info.size;
  const mtimeMs = info.mtimeMs;

  const row = stmtSelectByPath.get(jarPath) as {
    dev: number;
    ino: number;
    size: number;
    mtime_ms: number;
    meta_json: string;
    entries_json: string;
  } | undefined;

  if (row && Number(row.dev) === dev && Number(row.ino) === ino && Number(row.size) === size && Number(row.mtime_ms) === mtimeMs) {
    const meta = JSON.parse(row.meta_json) as JarModMetadata;
    const resourceEntries = includeEntries ? (JSON.parse(row.entries_json) as string[]) : [];
    return { meta, resourceEntries, cached: true };
  }

  signal.throwIfAborted();
  const meta = await inspectJarMetadata(jarPath, signal);
  let resourceEntries: string[] = [];
  if (!meta.zipError) {
    try {
      const listing = await listZipEntries(jarPath, signal);
      resourceEntries = listing.entries.filter(e => isTrackedResourceEntry(e.name)).map(e => e.name);
    } catch (error: any) {
      if (signal.aborted) throw error;
    }
  }

  stmtUpsert.run(
    jarPath,
    dirPath,
    dev,
    ino,
    size,
    mtimeMs,
    meta.sha256,
    JSON.stringify(meta),
    JSON.stringify(resourceEntries),
    Date.now(),
  );

  return { meta, resourceEntries: includeEntries ? resourceEntries : [], cached: false };
}

async function scanDirJars(dirPath: string, includeEntries: boolean, signal: AbortSignal) {
  signal.throwIfAborted();
  let dirEntries;
  try {
    dirEntries = await readdir(dirPath, { withFileTypes: true });
  } catch (error: any) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { jars: [] as CachedJarRecord[], cacheHits: 0, cacheMisses: 0 };
    }
    throw error;
  }

  const jarNames = dirEntries
    .filter(e => (e.isFile() || e.isSymbolicLink()) && extname(e.name).toLowerCase() === '.jar')
    .map(e => e.name)
    .sort((a, b) => a.localeCompare(b));

  const seenPaths = new Set<string>();
  const jars: CachedJarRecord[] = [];
  let cacheHits = 0;
  let cacheMisses = 0;

  // Fetch all cached metadata for this directory in ONE SQLite query instead of N round-trips.
  const cachedByPath = new Map<string, {
    dev: number;
    ino: number;
    size: number;
    mtime_ms: number;
    meta_json: string;
    entries_json: string;
  }>();
  for (const row of stmtSelectDirRows.all(dirPath) as any[]) {
    cachedByPath.set(String(row.path), row);
  }

  // Stat in bounded parallel batches of 16 so warm 425-JAR scans stay sub-20ms even under CPU contention,
  // while checking AbortSignal between every batch for <20ms cancellation latency.
  const BATCH = 16;
  for (let i = 0; i < jarNames.length; i += BATCH) {
    if (i > 0) await yieldLoop();
    signal.throwIfAborted();
    const slice = jarNames.slice(i, i + BATCH);
    const stats = await Promise.all(
      slice.map(async (name) => {
        const jarPath = join(dirPath, name);
        try {
          return { jarPath, info: await stat(jarPath) };
        } catch (error: any) {
          if (error?.code === 'ENOENT') return null;
          throw error;
        }
      }),
    );

    for (const item of stats) {
      if (!item) continue;
      signal.throwIfAborted();
      const { jarPath, info } = item;
      seenPaths.add(jarPath);
      const dev = Number(info.dev);
      const ino = Number(info.ino);
      const size = info.size;
      const mtimeMs = info.mtimeMs;
      const row = cachedByPath.get(jarPath);

      if (row && Number(row.dev) === dev && Number(row.ino) === ino && Number(row.size) === size && Number(row.mtime_ms) === mtimeMs) {
        const meta = JSON.parse(row.meta_json) as JarModMetadata;
        const resourceEntries = includeEntries ? (JSON.parse(row.entries_json) as string[]) : [];
        jars.push({ meta, resourceEntries, cached: true });
        cacheHits++;
        continue;
      }

      const meta = await inspectJarMetadata(jarPath, signal);
      let resourceEntries: string[] = [];
      if (!meta.zipError) {
        try {
          const listing = await listZipEntries(jarPath, signal);
          resourceEntries = listing.entries.filter(e => isTrackedResourceEntry(e.name)).map(e => e.name);
        } catch (error: any) {
          if (signal.aborted) throw error;
        }
      }
      stmtUpsert.run(
        jarPath,
        dirPath,
        dev,
        ino,
        size,
        mtimeMs,
        meta.sha256,
        JSON.stringify(meta),
        JSON.stringify(resourceEntries),
        Date.now(),
      );
      jars.push({ meta, resourceEntries: includeEntries ? resourceEntries : [], cached: false });
      cacheMisses++;
    }
  }

  // Prune stale rows for removed JARs in this directory
  for (const oldPath of cachedByPath.keys()) {
    if (!seenPaths.has(oldPath)) stmtDeleteByPath.run(oldPath);
  }

  return { jars, cacheHits, cacheMisses };
}

function purgePrefix(prefix?: string) {
  if (!prefix) {
    db.exec('DELETE FROM jar_cache');
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
    return { clearedAll: true };
  }
  const normalized = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  db.prepare('DELETE FROM jar_cache WHERE path = ? OR dir_path = ? OR path LIKE ? OR dir_path LIKE ?')
    .run(normalized, normalized, `${normalized}/%`, `${normalized}/%`);
  return { clearedAll: false, prefix: normalized };
}

parentPort.on('message', async (msg: WorkerRequest) => {
  if (msg.cmd === 'cancel') {
    const ctrl = controllers.get(msg.payload.targetId);
    if (ctrl) ctrl.abort(new Error('Cancelled'));
    return;
  }

  const ctrl = new AbortController();
  controllers.set(msg.id, ctrl);
  try {
    let result: unknown;
    switch (msg.cmd) {
      case 'scan_dir_jars':
        result = await scanDirJars(msg.payload.dirPath, !!msg.payload.includeEntries, ctrl.signal);
        break;
      case 'inspect_jar':
        result = await inspectOneJar(msg.payload.jarPath, dirname(msg.payload.jarPath), !!msg.payload.includeEntries, ctrl.signal);
        break;
      case 'purge_prefix':
        result = purgePrefix(msg.payload.prefix);
        break;
      case 'stats': {
        const row = stmtCount.get() as { n: number };
        const mem = process.memoryUsage();
        result = { cachedJars: Number(row?.n || 0), memoryRssBytes: mem.rss, heapUsedBytes: mem.heapUsed };
        break;
      }
      case 'close':
        for (const active of controllers.values()) active.abort(new Error('Worker closing'));
        try { db.close(); } catch {}
        result = { closed: true };
        break;
    }
    parentPort!.postMessage({ id: msg.id, ok: true, result });
  } catch (error: any) {
    parentPort!.postMessage({
      id: msg.id,
      ok: false,
      error: {
        name: error?.name || 'Error',
        code: error?.code || (ctrl.signal.aborted ? 'ABORT_ERR' : 'WORKER_ERROR'),
        message: String(error?.message || error),
      },
    });
  } finally {
    controllers.delete(msg.id);
  }
});
