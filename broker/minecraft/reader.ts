/**
 * Confined, identity-pinned reads below one approved folder or archive.
 *
 * A folder that was checked once is not a boundary: a name below it can be a symbolic link, or be swapped
 * for one between the check and the open. Every component here is opened relative to the already open parent
 * directory and never followed by the kernel (O_NOFOLLOW through /proc/self/fd), so what is read is what was
 * reached. Links are resolved by this code, component by component, and one that leaves the approved folder
 * is refused before anything behind it is opened. Folders another permission restricts are excluded by their
 * device and inode, so an alias of one is excluded too.
 *
 * Reads are bounded, compare the file's identity before and after, and report why something was not read.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, readlink, realpath, type FileHandle } from 'node:fs/promises';
import { basename, posix, relative } from 'node:path';
import { credentialName } from '../workspace/credential-names.ts';
import { isInside } from '../paths.ts';
import { ignoreLimits, IgnoreTree } from '../ignore-rules.ts';

export type ReadProblem =
  | 'missing' | 'outside' | 'excluded' | 'special' | 'not-a-folder' | 'not-a-file' | 'too-large' | 'changed'
  | 'unreadable' | 'too-deep' | 'credential' | 'ignored' | 'budget';

export class ReadRefusal extends Error {
  code: ReadProblem;
  path: string;
  constructor(code: ReadProblem, path: string, message?: string) {
    super(message || refusalText(code, path));
    this.name = 'ReadRefusal';
    this.code = code;
    this.path = path;
  }
}
function refusalText(code: ReadProblem, path: string) {
  const name = path || 'The selected target';
  switch (code) {
    case 'missing': return `${name} does not exist`;
    case 'outside': return `${name} is a link to a place outside the approved folder`;
    case 'excluded': return `${name} is covered by a stricter permission`;
    case 'special': return `${name} is not an ordinary file or folder`;
    case 'not-a-folder': return `${name} is not a folder`;
    case 'not-a-file': return `${name} is not a file`;
    case 'too-large': return `${name} is larger than the inspection limit`;
    case 'changed': return `${name} changed while it was being read`;
    case 'too-deep': return `${name} is nested too deeply`;
    case 'credential': return `${name} looks like a credential file and is never read`;
    case 'ignored': return `${name} is left out by this project’s .palignore`;
    case 'budget': return 'The inspection reached its total read limit';
    default: return `${name} could not be read`;
  }
}

/** Lossless identity of a file or folder: device and inode exactly as the kernel reports them. */
export type Identity = { dev: string; ino: string };
export type FileIdentity = Identity & { size: number; mtimeNs: string; ctimeNs: string; mtimeMs: number };
/** What an authorization decision hands to a scan. `file` is an approved archive rather than a folder. */
export type ReadScope = { path: string; file: boolean; dev: string; ino: string; exclude: Identity[]; label?: string };

/** Bytes and files one analysis may read in total. Shared by every root it touches. */
export class ReadBudget {
  bytes: number;
  files: number;
  constructor(bytes = 512 * 1024 * 1024, files = 60_000) { this.bytes = bytes; this.files = files; }
  charge(bytes: number, path = '') {
    this.files -= 1; this.bytes -= bytes;
    if (this.files < 0 || this.bytes < 0) throw new ReadRefusal('budget', path);
  }
}

const FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const FOLDER = FILE | constants.O_DIRECTORY;
const at = (handle: FileHandle, name: string) => `/proc/self/fd/${handle.fd}/${name}`;

export function fileIdentity(info: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }): FileIdentity {
  return { dev: String(info.dev), ino: String(info.ino), size: Number(info.size), mtimeNs: String(info.mtimeNs), ctimeNs: String(info.ctimeNs), mtimeMs: Number(info.mtimeNs / 1000n) / 1000 };
}
export const sameFile = (a: FileIdentity, b: FileIdentity) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

const failure = (error: any, path: string) => {
  if (error instanceof ReadRefusal || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') return error;
  if (error?.code === 'ENOENT') return new ReadRefusal('missing', path);
  if (error?.code === 'ENOTDIR') return new ReadRefusal('not-a-folder', path);
  return new ReadRefusal('unreadable', path, `${path || 'The selected target'} could not be read (${error?.code || 'error'})`);
};

export type Entry = { name: string; path: string; kind: 'file' | 'folder' | 'link' | 'other' };
export type Located = { handle: FileHandle; identity: FileIdentity; path: string; kind: 'file' | 'folder' };

/** Identity of an approved target as it is now, for a scope or a comparison. */
export async function identifyTarget(path: string): Promise<{ path: string; file: boolean } & Identity> {
  const real = await realpath(path), info = await lstat(real, { bigint: true });
  if (!info.isDirectory() && !info.isFile()) throw new ReadRefusal('special', basename(real));
  return { path: real, file: info.isFile(), dev: String(info.dev), ino: String(info.ino) };
}
/** A scope over an existing location with nothing excluded, for a target the user of this desktop chose. */
export async function scopeOf(path: string, exclude: Identity[] = []): Promise<ReadScope> {
  const target = await identifyTarget(path);
  return { ...target, exclude };
}

const jar = /\.jar(?:\.disabled)?$/i;
export class ConfinedRoot {
  readonly scope: ReadScope;
  readonly path: string;
  readonly budget: ReadBudget;
  private readonly handle: FileHandle;
  private readonly identity: FileIdentity;
  private readonly excluded: Set<string>;
  /** How many entries a .palignore kept from this check. Their names are not told: that is what it is for. */
  leftOut = 0;
  private asked: string[] = []; private everything = false;
  private readonly ignore = new IgnoreTree(async folder => {
    try { return (await this.stable(folder ? folder + '/' + IgnoreTree.file : IgnoreTree.file, async (handle, identity) => { if (identity.size > ignoreLimits.bytes) throw new ReadRefusal('too-large', IgnoreTree.file); return await readRange(handle, 0, identity.size); }, undefined, true)).value.toString('utf8'); }
    catch (error) { if (error instanceof ReadRefusal && ['missing', 'not-a-folder'].includes(error.code)) return null; throw error; }
  });
  private constructor(scope: ReadScope, handle: FileHandle, identity: FileIdentity, budget: ReadBudget) {
    this.scope = scope; this.path = scope.path; this.handle = handle; this.identity = identity; this.budget = budget;
    this.excluded = new Set(scope.exclude.map(value => value.dev + ':' + value.ino));
  }

  static async open(scope: ReadScope, budget = new ReadBudget()): Promise<ConfinedRoot> {
    let handle: FileHandle;
    try { handle = await open(scope.path, scope.file ? FILE : FOLDER); } catch (error) { throw failure(error, scope.label || basename(scope.path)); }
    try {
      const info = await handle.stat({ bigint: true }), identity = fileIdentity(info);
      if (scope.file ? !info.isFile() : !info.isDirectory()) throw new ReadRefusal('special', scope.label || basename(scope.path));
      if (identity.dev !== scope.dev || identity.ino !== scope.ino) throw new ReadRefusal('changed', scope.label || basename(scope.path), 'The approved target was replaced on disk after it was approved');
      return new ConfinedRoot(scope, handle, identity, budget);
    } catch (error) { await handle.close(); throw error; }
  }
  async close() { await this.handle.close().catch(() => {}); }
  /** The approved target itself, when it is a file. */
  get isFile() { return this.scope.file; }

  /**
   * Places this check is about, which a .palignore does not keep from it: the log someone asks to have read, or with
   * no place a whole project that is only copied for its own build. Build outputs and installed JARs are always read by
   * `inventory`, because comparing them is what was asked for.
   */
  ask(...places: string[]) { if (places.length) this.asked.push(...places.map(place => place.replace(/^\/+|\/+$/g, ''))); else this.everything = true; }
  private async hides(rel: string, directory: boolean): Promise<boolean> {
    if (this.everything || this.scope.file || !rel || this.asked.some(place => rel === place || rel.startsWith(place + '/'))) return false;
    return await this.ignore.names(rel, directory);
  }
  /** Opens what a relative path names. The caller owns the handle. */
  async locate(rel: string, signal?: AbortSignal): Promise<Located> {
    signal?.throwIfAborted();
    if (this.scope.file) {
      if (rel) throw new ReadRefusal('not-a-folder', rel);
      const handle = await open(`/proc/self/fd/${this.handle.fd}`, constants.O_RDONLY).catch(error => { throw failure(error, ''); });
      return { handle, identity: this.identity, path: '', kind: 'file' };
    }
    const stack: { handle: FileHandle; name: string }[] = [];
    const current = () => stack.length ? stack[stack.length - 1].handle : this.handle;
    let pending = split(rel), links = 0;
    try {
      for (let steps = 0; pending.length; steps++) {
        if (steps > 256) throw new ReadRefusal('too-deep', rel);
        const name = pending.shift()!;
        if (name === '.' || !name) continue;
        if (name === '..') {
          const left = stack.pop();
          if (!left) throw new ReadRefusal('outside', rel);
          await left.handle.close(); continue;
        }
        const info = await lstat(at(current(), name), { bigint: true });
        if (this.excluded.size && this.excluded.has(info.dev + ':' + info.ino)) throw new ReadRefusal('excluded', rel);
        if (info.isSymbolicLink()) {
          if (++links > 8) throw new ReadRefusal('too-deep', rel);
          const target = await readlink(at(current(), name));
          if (target.startsWith('/')) {
            const real = isInside(this.path, target) ? relative(this.path, posix.normalize(target)) : null;
            if (real === null) throw new ReadRefusal('outside', rel);
            for (const item of stack.splice(0)) await item.handle.close();
            pending = [...split(real), ...pending];
          } else pending = [...target.split('/'), ...pending];
          continue;
        }
        const folder = info.isDirectory();
        if (!folder && !info.isFile()) throw new ReadRefusal('special', rel);
        if (!folder && pending.some(part => part && part !== '.')) throw new ReadRefusal('not-a-folder', rel);
        const handle = await open(at(current(), name), folder ? FOLDER : FILE);
        const opened = await handle.stat({ bigint: true }).catch(async error => { await handle.close(); throw error; });
        if (opened.dev !== info.dev || opened.ino !== info.ino) { await handle.close(); throw new ReadRefusal('changed', rel); }
        stack.push({ handle, name });
        if (!folder) return this.take(stack, fileIdentity(opened), 'file');
      }
      if (!stack.length) {
        const handle = await open(`/proc/self/fd/${this.handle.fd}`, constants.O_RDONLY | constants.O_DIRECTORY);
        return { handle, identity: this.identity, path: '', kind: 'folder' };
      }
      return this.take(stack, fileIdentity(await current().stat({ bigint: true })), 'folder');
    } catch (error) { throw failure(error, rel); }
    finally { for (const item of stack) await item.handle.close().catch(() => {}); }
  }
  private take(stack: { handle: FileHandle; name: string }[], identity: FileIdentity, kind: 'file' | 'folder'): Located {
    const path = stack.map(item => item.name).join('/');
    return { handle: stack.pop()!.handle, identity, path, kind };
  }

  /** What a path is, or why it cannot be used. Never throws for an ordinary absence. */
  async kind(rel: string, signal?: AbortSignal): Promise<'file' | 'folder' | ReadProblem> {
    try { const found = await this.locate(rel, signal); await found.handle.close(); return found.kind; }
    catch (error: any) { if (error instanceof ReadRefusal) return error.code; throw error; }
  }
  async isFolder(rel: string, signal?: AbortSignal) { return await this.kind(rel, signal) === 'folder'; }
  async hasFile(rel: string, signal?: AbortSignal) { return await this.kind(rel, signal) === 'file'; }
  async identify(rel: string, signal?: AbortSignal): Promise<{ identity: FileIdentity; kind: 'file' | 'folder' }> {
    const found = await this.locate(rel, signal); await found.handle.close();
    return { identity: found.identity, kind: found.kind };
  }

  /** Names directly inside a folder, sorted, with whether the limit left some out. */
  async list(rel: string, signal?: AbortSignal, limit = 20_000, all = false): Promise<{ entries: Entry[]; truncated: boolean }> {
    const found = await this.locate(rel, signal);
    if (found.kind !== 'folder') { await found.handle.close(); throw new ReadRefusal('not-a-folder', rel); }
    try {
      if (!all && (await this.hides(rel, true) || found.path !== rel && await this.hides(found.path, true))) throw new ReadRefusal('ignored', rel);
      const entries: Entry[] = [], directory = await opendir(`/proc/self/fd/${found.handle.fd}`);
      let truncated = false;
      for await (const item of directory) {
        signal?.throwIfAborted();
        if (entries.length >= limit) { truncated = true; break; }
        entries.push({ name: item.name, path: rel ? rel + '/' + item.name : item.name, kind: item.isFile() ? 'file' : item.isDirectory() ? 'folder' : item.isSymbolicLink() ? 'link' : 'other' });
      }
      const inside = all || this.everything ? null : await this.ignore.inside(rel);
      const shown = inside ? entries.filter(entry => !inside(entry.name, entry.kind === 'folder') || this.asked.some(place => entry.path === place || entry.path.startsWith(place + '/'))) : entries; this.leftOut += entries.length - shown.length;
      return { entries: shown.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0), truncated };
    } catch (error) { throw failure(error, rel); }
    finally { await found.handle.close(); }
  }

  /** Files directly inside a folder with their identity, for comparing against a cache without opening each one. */
  async inventory(rel: string, wanted: (name: string) => boolean, signal?: AbortSignal, limit = 20_000): Promise<{ files: { path: string; identity: FileIdentity }[]; skipped: { path: string; problem: ReadRefusal }[]; truncated: boolean }> {
    const found = await this.locate(rel, signal);
    if (found.kind !== 'folder') { await found.handle.close(); throw new ReadRefusal('not-a-folder', rel); }
    const files: { path: string; identity: FileIdentity }[] = [], skipped: { path: string; problem: ReadRefusal }[] = [];
    try {
      const listed = await this.list(rel, signal, limit, true), names = listed.entries.filter(entry => entry.kind !== 'folder' && wanted(entry.name));
      for (let index = 0; index < names.length; index += 32) {
        signal?.throwIfAborted();
        const read = await Promise.all(names.slice(index, index + 32).map(async entry => {
          try {
            if (entry.kind === 'link') { const target = await this.identify(entry.path, signal); if (target.kind !== 'file') throw new ReadRefusal('not-a-file', entry.path); return { path: entry.path, identity: target.identity }; }
            const info = await lstat(at(found.handle, entry.name), { bigint: true });
            if (!info.isFile()) throw new ReadRefusal('special', entry.path);
            if (this.excluded.has(info.dev + ':' + info.ino)) throw new ReadRefusal('excluded', entry.path);
            return { path: entry.path, identity: fileIdentity(info) };
          } catch (error) { const problem = failure(error, entry.path); if (!(problem instanceof ReadRefusal)) throw problem; return { path: entry.path, problem }; }
        }));
        for (const item of read) if ('identity' in item) files.push(item as { path: string; identity: FileIdentity }); else if (item.problem.code !== 'missing') skipped.push(item);
      }
      return { files, skipped, truncated: listed.truncated };
    } finally { await found.handle.close(); }
  }

  /** Runs `use` on one open file, and refuses its result when the file changed meanwhile. Retries a change once. */
  async stable<T>(rel: string, use: (handle: FileHandle, identity: FileIdentity) => Promise<T>, signal?: AbortSignal, all = false): Promise<{ value: T; identity: FileIdentity; path: string }> {
    for (let attempt = 0; ; attempt++) {
      const found = await this.locate(rel, signal);
      if (found.kind !== 'file') { await found.handle.close(); throw new ReadRefusal('not-a-file', rel); }
      try {
        if (!all && !jar.test(rel) && (await this.hides(rel, false) || found.path !== rel && await this.hides(found.path, false))) throw new ReadRefusal('ignored', rel);
        const before = fileIdentity(await found.handle.stat({ bigint: true }));
        let value: T, problem: unknown;
        try { value = await use(found.handle, before); } catch (error) { signal?.throwIfAborted(); problem = error; }
        const after = fileIdentity(await found.handle.stat({ bigint: true }));
        if (sameFile(before, after)) {
          // A replacement by rename leaves this handle intact, so the name is compared as well.
          const now = await this.identify(rel, signal).catch(error => { signal?.throwIfAborted(); return null; });
          if (now && sameFile(now.identity, after)) { if (problem) throw problem; return { value: value!, identity: after, path: found.path }; }
        }
        if (attempt) throw new ReadRefusal('changed', rel);
      } catch (error) { throw failure(error, rel); }
      finally { await found.handle.close(); }
    }
  }
  /** One file held open across many reads. `close` refuses everything read from it when the file changed meanwhile. */
  async hold(rel: string, signal?: AbortSignal): Promise<{ handle: FileHandle; identity: FileIdentity; close(): Promise<void> }> {
    const found = await this.locate(rel, signal);
    try {
      if (found.kind !== 'file') throw new ReadRefusal('not-a-file', rel);
      if (!jar.test(rel) && (await this.hides(rel, false) || found.path !== rel && await this.hides(found.path, false))) throw new ReadRefusal('ignored', rel);
      const identity = fileIdentity(await found.handle.stat({ bigint: true }));
      return { handle: found.handle, identity, close: async () => {
        try { const now = await this.identify(rel).catch(() => null); if (!sameFile(identity, fileIdentity(await found.handle.stat({ bigint: true }))) || !now || !sameFile(now.identity, identity)) throw new ReadRefusal('changed', rel); }
        finally { await found.handle.close(); }
      } };
    } catch (error) { await found.handle.close(); throw failure(error, rel); }
  }
  async bytes(rel: string, maxBytes: number, signal?: AbortSignal): Promise<{ data: Buffer; identity: FileIdentity; path: string }> {
    if (credentialName(rel.split('/').at(-1) || '')) throw new ReadRefusal('credential', rel);
    const read = await this.stable(rel, async (handle, identity) => {
      if (identity.size > maxBytes) throw new ReadRefusal('too-large', rel);
      this.budget.charge(identity.size, rel);
      return await readRange(handle, 0, identity.size, signal);
    }, signal);
    return { data: read.value, identity: read.identity, path: read.path };
  }
  async text(rel: string, maxBytes = 512 * 1024, signal?: AbortSignal): Promise<string> {
    return (await this.bytes(rel, maxBytes, signal)).data.toString('utf8');
  }
  /** Text of an optional file: null when it is not there, and a noted reason when it is there but was not read. */
  async optional(rel: string, maxBytes = 512 * 1024, signal?: AbortSignal, refused?: (problem: ReadRefusal) => void): Promise<string | null> {
    try { return await this.text(rel, maxBytes, signal); }
    catch (error: any) {
      if (!(error instanceof ReadRefusal) || error.code === 'budget') throw error;
      if (!['missing', 'not-a-folder'].includes(error.code)) refused?.(error);
      return null;
    }
  }
}

function split(rel: string) {
  if (rel.includes('\0') || rel.startsWith('/')) throw new ReadRefusal('outside', rel.replaceAll('\0', ''));
  return rel.split('/').filter(Boolean);
}

/** Exactly `length` bytes, or a truncation error. */
export async function readRange(handle: FileHandle, position: number, length: number, signal?: AbortSignal): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, done, Math.min(length - done, 1024 * 1024), position + done);
    if (bytesRead <= 0) throw new ReadRefusal('changed', '', 'The file ended before its expected size');
    done += bytesRead;
  }
  return buffer;
}
/** SHA-256 of an open file, streamed. */
export async function hashHandle(handle: FileHandle, size: number, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(Math.min(256 * 1024, Math.max(1, size)));
  for (let position = 0; position < size;) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position);
    if (bytesRead <= 0) throw new ReadRefusal('changed', '', 'The file ended before its expected size');
    hash.update(buffer.subarray(0, bytesRead)); position += bytesRead;
  }
  return hash.digest('hex');
}

/** What one inspection looked at and what it left out, so a conclusion can say how much it rests on. */
export type Coverage = { considered: number; read: number; skipped: number; omitted: number; reasons: Record<string, number>; examples: { path: string; reason: string }[]; complete: boolean };
export class CoverageLog {
  value: Coverage = { considered: 0, read: 0, skipped: 0, omitted: 0, reasons: {}, examples: [], complete: true };
  seen(count = 1) { this.value.considered += count; }
  read(count = 1) { this.value.read += count; }
  skip(path: string, reason: string) {
    this.value.skipped++; this.value.complete = false;
    this.value.reasons[reason] = (this.value.reasons[reason] || 0) + 1;
    if (this.value.examples.length < 12) this.value.examples.push({ path, reason });
  }
  omit(count: number, reason: string) {
    if (count <= 0) return;
    this.value.omitted += count; this.value.complete = false;
    this.value.reasons[reason] = (this.value.reasons[reason] || 0) + count;
  }
  /** Records a failure and rethrows what must stop the whole inspection. */
  failed(path: string, error: any) {
    if (!(error instanceof ReadRefusal) && error?.name !== 'ZipSecurityError') throw error;
    if (error.code === 'budget') throw error;
    this.skip(path, error.code);
  }
}
