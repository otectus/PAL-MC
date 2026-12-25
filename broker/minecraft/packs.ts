/** One way to read a pack, whether it is a folder, a ZIP, or a folder inside either. */
import { basename } from 'node:path';
import { credentialName } from '../workspace/credential-names.ts';
import { ConfinedRoot, ReadRefusal, type CoverageLog, type FileIdentity } from './reader.ts';
import { readPackMeta, type PackMeta } from './descriptors.ts';
import { ZipArchive, ZipSecurityError } from './zip-reader.ts';

export interface PackSource {
  readonly name: string;
  readonly location: string;
  /** The member's bytes, or null when the pack does not hold it. Anything else that prevents reading throws. */
  read(path: string, maxBytes?: number): Promise<Buffer | null>;
  /** Files below a prefix, or every file. Stops at `limit` and says so. */
  files(prefix?: string, limit?: number): Promise<{ paths: string[]; truncated: boolean }>;
}
export const packLimits = { member: 2 * 1024 * 1024, files: 60_000 } as const;

export class FolderPack implements PackSource {
  readonly name: string; readonly location: string;
  private readonly root: ConfinedRoot; private readonly base: string; private readonly signal?: AbortSignal; private readonly coverage?: CoverageLog;
  constructor(root: ConfinedRoot, base: string, name?: string, signal?: AbortSignal, coverage?: CoverageLog) {
    this.root = root; this.base = base; this.signal = signal; this.coverage = coverage;
    this.location = base ? root.path + '/' + base : root.path; this.name = name || basename(this.location);
  }
  private at(path: string) { return this.base ? this.base + '/' + path : path; }
  async read(path: string, maxBytes: number = packLimits.member) {
    try { return (await this.root.bytes(this.at(path), maxBytes, this.signal)).data; }
    catch (error: any) { if (error instanceof ReadRefusal && (error.code === 'missing' || error.code === 'not-a-folder')) return null; throw error; }
  }
  async files(prefix = '', limit: number = packLimits.files) {
    const paths: string[] = [], queue = [prefix]; let truncated = false;
    while (queue.length) {
      const folder = queue.shift()!;
      if (folder.split('/').length > 32) { this.coverage?.omit(1, 'too-deep'); truncated = true; continue; }
      let listed;
      try { listed = await this.root.list(this.at(folder), this.signal); }
      catch (error: any) { if (error instanceof ReadRefusal && error.code === 'missing') continue; if (!this.coverage) throw error; this.coverage.failed(this.at(folder), error); truncated = true; continue; }
      if (listed.truncated) truncated = true;
      for (const entry of listed.entries) {
        const path = folder ? folder + '/' + entry.name : entry.name;
        let kind: string = entry.kind;
        if (kind === 'link') kind = await this.root.kind(this.at(path), this.signal);
        if (kind === 'folder') { if (!entry.name.startsWith('.')) queue.push(path); }
        else if (kind === 'file') { if (credentialName(entry.name)) continue; if (paths.length >= limit) return { paths, truncated: true }; paths.push(path); }
        else { this.coverage?.skip(this.at(path), kind === 'other' ? 'special' : kind); truncated = true; }
      }
    }
    return { paths, truncated };
  }
}
export class ZipPack implements PackSource {
  readonly name: string; readonly location: string;
  private readonly archive: ZipArchive; private readonly base: string;
  constructor(archive: ZipArchive, base: string, name: string, location: string) { this.archive = archive; this.base = base; this.name = name; this.location = location; }
  async read(path: string, maxBytes: number = packLimits.member) { const at = this.base ? this.base + '/' + path : path; return this.archive.has(at) ? await this.archive.read(at, maxBytes) : null; }
  async files(prefix = '', limit: number = packLimits.files) {
    const base = this.base ? this.base + '/' : '', start = base + (prefix ? prefix + '/' : ''), paths: string[] = [], seen = new Set<string>();
    for (const entry of this.archive.entries) if (!entry.isDirectory && entry.name.startsWith(start) && !seen.has(entry.name)) { if (paths.length >= limit) return { paths, truncated: true }; seen.add(entry.name); paths.push(entry.name.slice(base.length)); }
    return { paths: paths.sort(), truncated: false };
  }
}
/** Opens an archive below a root for as long as `use` runs, and refuses the result if the file changed meanwhile. */
export async function withZip<T>(root: ConfinedRoot, rel: string, use: (archive: ZipArchive, identity: FileIdentity) => Promise<T>, signal?: AbortSignal): Promise<T> {
  return (await root.stable(rel, async (handle, identity) => await use(await ZipArchive.open(handle, identity.size, signal), identity), signal)).value;
}
export type OpenZip = { archive: ZipArchive; close(): Promise<void> };
/** An archive kept open for many separate lookups. The caller closes it, also after a failure. */
export async function openZip(root: ConfinedRoot, rel: string, signal?: AbortSignal): Promise<OpenZip> {
  const held = await root.hold(rel, signal);
  try { return { archive: await ZipArchive.open(held.handle, held.identity.size, signal), close: held.close }; } catch (error) { await held.handle.close(); throw error; }
}
export async function packMeta(pack: PackSource): Promise<{ meta: PackMeta | null; problem: string | null }> {
  try { const data = await pack.read('pack.mcmeta', 256 * 1024); return { meta: data ? readPackMeta(data.toString('utf8')) : null, problem: null }; }
  catch (error: any) { if (!(error instanceof ReadRefusal) && !(error instanceof ZipSecurityError)) throw error; return { meta: null, problem: error.code }; }
}
