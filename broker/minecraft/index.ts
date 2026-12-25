/**
 * The derived index of JAR contents. It lives inside the worker and nowhere else, holds nothing that cannot be
 * rebuilt, and is keyed by the exact identity of each file plus the version of the code that read it, so a
 * rewrite that keeps size and modification time still counts as a different file. Member names are kept apart
 * from metadata: a scan that only needs metadata never loads them, and a lookup returns only matching files.
 */
import { chmodSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { privateDir } from '../paths.ts';
import { digestOf, PARSER_VERSION } from './content/parse.ts';
import { inspectJarHandle } from './jars.ts';
import { ConfinedRoot, CoverageLog, ReadRefusal, type FileIdentity } from './reader.ts';
import type { JarModMetadata } from './types.ts';

/** Facts are kept compressed; this is the most one may hold. */
const factBytes = 24 * 1024 * 1024;
const SCHEMA = 5;
export type JarRecord = { meta: JarModMetadata; rel: string; cached: boolean };
export type JarScan = { jars: JarRecord[]; cacheHits: number; cacheMisses: number; coverage: CoverageLog; present: boolean };
type Row = { path: string; dev: string; ino: string; size: number; mtime_ns: string; ctime_ns: string; parser: number; meta_json: string; digest: string };

export class JarIndex {
  readonly path: string;
  private db: DatabaseSync;
  constructor(path: string) {
    this.path = path; privateDir(dirname(path));
    try { this.db = this.connect(); } catch { for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true }); this.db = this.connect(); }
  }
  private connect() {
    const db = new DatabaseSync(this.path);
    try {
      chmodSync(this.path, 0o600);
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON; PRAGMA busy_timeout=3000; PRAGMA journal_size_limit=4194304;');
      if ((db.prepare('PRAGMA user_version').get() as any).user_version !== SCHEMA) {
        db.exec(`DROP TABLE IF EXISTS jar_cache; DROP TABLE IF EXISTS jar_entries; DROP TABLE IF EXISTS facts;`);
      }
      db.exec(`CREATE TABLE IF NOT EXISTS jar_cache (path TEXT PRIMARY KEY, dir_path TEXT NOT NULL, dev TEXT NOT NULL, ino TEXT NOT NULL, size INTEGER NOT NULL, mtime_ns TEXT NOT NULL, ctime_ns TEXT NOT NULL,
          parser INTEGER NOT NULL, sha256 TEXT NOT NULL, meta_json TEXT NOT NULL, digest TEXT NOT NULL, updated INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS jar_cache_dir ON jar_cache(dir_path);
        CREATE TABLE IF NOT EXISTS jar_entries (path TEXT PRIMARY KEY, dir_path TEXT NOT NULL, names TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS jar_entries_dir ON jar_entries(dir_path);
        CREATE TABLE IF NOT EXISTS facts (sha256 TEXT NOT NULL, kind TEXT NOT NULL, parser INTEGER NOT NULL, data BLOB NOT NULL, digest TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (sha256, kind));
        PRAGMA user_version=${SCHEMA};`);
      return db;
    } catch (error) { db.close(); throw error; }
  }
  private readonly validRow = (row: Row): JarModMetadata | null => {
    if (row.parser !== PARSER_VERSION || digestOf(row.meta_json) !== row.digest) return null;
    try { const meta = JSON.parse(row.meta_json); return meta && typeof meta === 'object' && Array.isArray(meta.modIds) && typeof meta.sha256 === 'string' ? meta : null; } catch { return null; }
  };
  private store(path: string, folder: string, identity: FileIdentity, meta: JarModMetadata, entries: string[]) {
    const json = JSON.stringify(meta);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT OR REPLACE INTO jar_cache VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(path, folder, identity.dev, identity.ino, identity.size, identity.mtimeNs, identity.ctimeNs, PARSER_VERSION, meta.sha256, json, digestOf(json), Date.now());
      this.db.prepare('INSERT OR REPLACE INTO jar_entries VALUES (?,?,?)').run(path, folder, '\n' + entries.join('\n') + '\n');
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  /** Reads one JAR and remembers it, always from its bytes. */
  async read(root: ConfinedRoot, rel: string, signal?: AbortSignal): Promise<{ meta: JarModMetadata; identity: FileIdentity }> {
    const path = root.path + (rel ? '/' + rel : ''), folder = dirname(path);
    const read = await root.stable(rel, async (handle, identity) => { root.budget.charge(identity.size, rel); return await inspectJarHandle(handle, identity, path, signal); }, signal);
    signal?.throwIfAborted();
    this.store(path, folder, read.identity, read.value.meta, read.value.entries);
    return { meta: read.value.meta, identity: read.identity };
  }
  /** Every JAR directly in a folder. Unchanged files come from the index; `present` is false when the folder is not there. */
  async scan(root: ConfinedRoot, rel: string, signal?: AbortSignal): Promise<JarScan> {
    const coverage = new CoverageLog(), out: JarScan = { jars: [], cacheHits: 0, cacheMisses: 0, coverage, present: true }, folder = root.path + (rel ? '/' + rel : '');
    let listed;
    try { listed = await root.inventory(rel, name => /\.jar$/i.test(name), signal); }
    catch (error: any) { if (!(error instanceof ReadRefusal)) throw error; out.present = false; if (error.code !== 'missing' && error.code !== 'not-a-folder') coverage.failed(rel, error); return out; }
    coverage.seen(listed.files.length + listed.skipped.length);
    for (const item of listed.skipped) coverage.skip(item.path, item.problem.code);
    if (listed.truncated) coverage.omit(1, 'folder-too-large');
    const known = new Map<string, Row>();
    for (const row of this.db.prepare('SELECT path,dev,ino,size,mtime_ns,ctime_ns,parser,meta_json,digest FROM jar_cache WHERE dir_path=?').all(folder) as Row[]) known.set(row.path, row);
    // A file that was opened but is no usable archive says nothing about what it holds.
    const looked = (meta: JarRecord['meta'], rel: string) => meta.archiveState === 'unreadable' ? coverage.skip(rel, 'unreadable-archive') : coverage.read();
    let work = 0;
    for (const file of listed.files) {
      signal?.throwIfAborted();
      const path = root.path + '/' + file.path, row = known.get(path), { identity } = file; known.delete(path);
      const fresh = row && row.dev === identity.dev && row.ino === identity.ino && Number(row.size) === identity.size && row.mtime_ns === identity.mtimeNs && row.ctime_ns === identity.ctimeNs ? this.validRow(row) : null;
      if (fresh) { out.jars.push({ meta: fresh, rel: file.path, cached: true }); out.cacheHits++; looked(fresh, file.path); continue; }
      try { const { meta } = await this.read(root, file.path, signal); out.jars.push({ meta, rel: file.path, cached: false }); out.cacheMisses++; looked(meta, file.path); }
      catch (error) { coverage.failed(file.path, error); this.forget(path); }
      if (++work % 16 === 0) await new Promise(resolve => setImmediate(resolve));
    }
    // Rows are only pruned after the whole folder was seen.
    if (!listed.truncated) for (const path of known.keys()) if (!listed.skipped.some(item => root.path + '/' + item.path === path)) this.forget(path);
    return out;
  }
  private forget(path: string) { this.db.prepare('DELETE FROM jar_cache WHERE path=?').run(path); this.db.prepare('DELETE FROM jar_entries WHERE path=?').run(path); }
  names(path: string): string[] { const row = this.db.prepare('SELECT names FROM jar_entries WHERE path=?').get(path) as { names: string } | undefined; return row ? row.names.split('\n').filter(Boolean) : []; }
  /** Members of a folder's JARs that hold one of these logical paths, at the top or inside an embedded pack. */
  holders(folder: string, logical: string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    if (!logical.length) return out;
    const where = logical.map(() => 'instr(names, ?) > 0').join(' OR ');
    for (const row of this.db.prepare(`SELECT path, names FROM jar_entries WHERE dir_path=? AND (${where})`).iterate(folder, ...logical.map(name => name + '\n')) as Iterable<{ path: string; names: string }>) {
      const found: string[] = [];
      for (const name of logical) for (let at = row.names.indexOf(name + '\n'); at >= 0; at = row.names.indexOf(name + '\n', at + 1)) {
        const before = row.names[at - 1]; if (before !== '\n' && before !== '/') continue;
        found.push(row.names.slice(row.names.lastIndexOf('\n', at - 1) + 1, at + name.length));
      }
      if (found.length) out.set(row.path, [...new Set(found)]);
    }
    return out;
  }
  /** A derived result about exact bytes, computed once per file content. */
  async fact<T>(sha256: string, kind: string, version: number, compute: () => Promise<T>): Promise<T> {
    const parser = PARSER_VERSION * 1000 + version, row = this.db.prepare('SELECT data,digest,parser FROM facts WHERE sha256=? AND kind=?').get(sha256, kind) as { data: Uint8Array; digest: string; parser: number } | undefined;
    if (row && row.parser === parser) try { const json = inflateRawSync(row.data, { maxOutputLength: factBytes }).toString('utf8'); if (digestOf(json) === row.digest) return JSON.parse(json); } catch {}
    const value = await compute(), json = JSON.stringify(value);
    if (Buffer.byteLength(json) < factBytes) this.db.prepare('INSERT OR REPLACE INTO facts VALUES (?,?,?,?,?,?)').run(sha256, kind, parser, deflateRawSync(json, { level: 3 }), digestOf(json), Date.now());
    return value;
  }
  /** Removes what was derived from a location; `remaining` counts only what is still there of it. */
  purge(prefix?: string): { removed: number; remaining: number } {
    const before = this.count(); let left = () => this.count();
    if (!prefix) this.db.exec('DELETE FROM jar_cache; DELETE FROM jar_entries; DELETE FROM facts;');
    else {
      const root = prefix.replace(/\/+$/, ''), below = root + '/';
      left = () => Number(this.db.prepare('SELECT count(*) AS n FROM jar_cache WHERE path=? OR dir_path=? OR substr(path,1,length(?))=?').get(root, root, below, below)?.n || 0);
      for (const table of ['jar_cache', 'jar_entries']) this.db.prepare(`DELETE FROM ${table} WHERE path=? OR dir_path=? OR substr(path,1,length(?))=?`).run(root, root, below, below);
      this.db.exec('DELETE FROM facts WHERE sha256 NOT IN (SELECT sha256 FROM jar_cache)');
    }
    this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    return { removed: before - this.count(), remaining: left() };
  }
  /** Keeps the index inside its budget by dropping what was derived longest ago. */
  trim(maxBytes = 192 * 1024 * 1024) {
    const size = () => Number((this.db.prepare('PRAGMA page_count').get() as any).page_count) * Number((this.db.prepare('PRAGMA page_size').get() as any).page_size);
    if (size() <= maxBytes) return;
    this.db.exec('DELETE FROM facts WHERE updated < (SELECT avg(updated) FROM facts); DELETE FROM jar_entries WHERE path IN (SELECT path FROM jar_cache ORDER BY updated LIMIT (SELECT count(*)/2 FROM jar_cache)); DELETE FROM jar_cache WHERE path NOT IN (SELECT path FROM jar_entries); VACUUM;');
  }
  count(): number { return Number((this.db.prepare('SELECT count(*) AS n FROM jar_cache').get() as any).n); }
  close() { this.db.close(); }
}
