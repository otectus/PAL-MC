/**
 * What one JAR is: its hash, descriptors, embedded packs and nested jars, all read from a single open file so
 * the hash and the metadata describe the same bytes. Each part has its own state; a JAR whose archive or
 * descriptor cannot be read keeps its hash and says what is missing instead of disappearing.
 */
import type { FileHandle } from 'node:fs/promises';
import { basename } from 'node:path';
import { descriptorPaths, parseManifestMf, readDescriptor, readPackMeta, type Descriptor } from './descriptors.ts';
import { parseJsonAny } from './content/parse.ts';
import { ConfinedRoot, hashHandle, scopeOf, type FileIdentity } from './reader.ts';
import type { JarModMetadata, LoaderKind } from './types.ts';
import { ZipArchive, ZipSecurityError } from './zip-reader.ts';

/** Longest suffix first, so `-shadow-dev` is not reported as `-dev`. `fixed` ones never name a mod of their own. */
const auxiliaryPatterns: { suffix: string; reason: string; fixed?: boolean }[] = [
  { suffix: '-runtime-probe', reason: 'runtime-probe jar' }, { suffix: '-runtime-test', reason: 'runtime-test jar' }, { suffix: '-shadow-dev', reason: 'shadow-dev jar', fixed: true },
  { suffix: '-smoketest', reason: 'smoketest jar' }, { suffix: '-all-dev', reason: 'all-dev jar', fixed: true }, { suffix: '-sources', reason: 'sources jar', fixed: true }, { suffix: '-javadoc', reason: 'javadoc jar', fixed: true },
  { suffix: '-slim', reason: 'slim jar', fixed: true }, { suffix: '-test', reason: 'test jar' }, { suffix: '-api', reason: 'api jar' }, { suffix: '-dev', reason: 'dev jar', fixed: true },
].sort((a, b) => b.suffix.length - a.suffix.length);

/**
 * A classifier in a file name marks a secondary output. A mod that is itself called `something-api` or
 * `something-test` is not one: its own id ends the same way and no version stands before the suffix.
 */
export function classifyAuxiliaryJar(fileName: string, modIds: string[] = []): { isAuxiliary: boolean; reason: string | null } {
  const stem = fileName.replace(/\.jar$/i, '').toLowerCase(), found = auxiliaryPatterns.find(item => stem.endsWith(item.suffix));
  if (!found) return { isAuxiliary: false, reason: null };
  const before = stem.slice(0, -found.suffix.length), tail = found.suffix.slice(1).replaceAll('-', '');
  if (!found.fixed && !/\d+\.\d+/.test(before) && modIds.some(id => id.toLowerCase().replace(/[-_]/g, '').endsWith(tail))) return { isAuxiliary: false, reason: null };
  return { isAuxiliary: true, reason: found.reason };
}

/** Splits a member into the pack that holds it and the path inside that pack. The JAR's own pack has an empty root. */
export function splitEntry(name: string): { root: string; logical: string } | null {
  if (name === 'pack.mcmeta' || name.startsWith('assets/') || name.startsWith('data/')) return { root: '', logical: name };
  const match = /^(.+?)\/((?:assets|data)\/.+|pack\.mcmeta)$/.exec(name);
  return match ? { root: match[1], logical: match[2] } : null;
}
export const trackedEntry = (name: string) => !name.endsWith('/') && splitEntry(name) !== null;
/** `assets/<namespace>` or `data/<namespace>` groups a JAR can answer for, embedded packs included. */
export function namespacesOf(entries: string[]): string[] {
  const out = new Set<string>();
  for (const name of entries) { const match = /^(?:assets|data)\/[^/]+/.exec(splitEntry(name)?.logical || ''); if (match) out.add(match[0]); }
  return [...out].sort();
}

export type JarInspection = { meta: JarModMetadata; entries: string[]; descriptors: Descriptor[] };
export async function inspectJarHandle(handle: FileHandle, identity: FileIdentity, path: string, signal?: AbortSignal): Promise<JarInspection> {
  const fileName = basename(path), meta: JarModMetadata = {
    path, fileName, size: identity.size, mtimeMs: identity.mtimeMs, sha256: await hashHandle(handle, identity.size, signal), loader: 'unknown', loaders: [], modIds: [], primaryModId: null, version: null, displayName: null, mcVersionRange: null,
    packFormat: null, packFormats: null, hasBuiltinPacks: [], isAuxiliary: false, auxiliaryReason: null, archiveState: 'ok', descriptorState: 'missing', declared: [], dependencies: [], mixins: [], embedded: [], problems: [],
  };
  const descriptors: Descriptor[] = [];
  let entries: string[] = [];
  const problem = (error: any, where: string) => { signal?.throwIfAborted(); if (!(error instanceof ZipSecurityError)) throw error; meta.problems.push(`${where}: ${error.code}`); return error; };
  try {
    const archive = await ZipArchive.open(handle, identity.size, signal);
    entries = [...new Set(archive.entries.map(entry => entry.name).filter(trackedEntry))];
    meta.hasBuiltinPacks = [...new Set(entries.flatMap(name => { const at = splitEntry(name); return at?.root && at.logical === 'pack.mcmeta' ? [at.root.split('/').at(-1)!] : []; }))].sort();
    let manifest: Record<string, string> = {};
    if (archive.has('META-INF/MANIFEST.MF')) try { manifest = parseManifestMf((await archive.read('META-INF/MANIFEST.MF', 512 * 1024)).toString('utf8')); } catch (error) { problem(error, 'META-INF/MANIFEST.MF'); }
    for (const file of descriptorPaths) if (archive.has(file)) try { descriptors.push(readDescriptor((await archive.read(file, 512 * 1024)).toString('utf8'), file)); } catch (error) { problem(error, file); meta.descriptorState = 'invalid'; }
    const usable = descriptors.filter(item => item.mods.length);
    if (descriptors.length) meta.descriptorState = usable.length === descriptors.length && usable.every(item => item.ok) && meta.descriptorState !== 'invalid' ? 'ok' : usable.length ? 'partial' : 'invalid';
    for (const item of descriptors) for (const diagnostic of item.diagnostics.slice(0, 4)) if (diagnostic.severity === 'error') meta.problems.push(`${item.file}:${diagnostic.line}: ${diagnostic.message}`);
    const version = manifest['Implementation-Version'] || manifest['Specification-Version'] || null;
    const actual = (value: string | null) => value && !value.includes('${') ? value : version;
    const main = usable[0];
    meta.loaders = [...new Set(usable.map(item => item.kind as LoaderKind))];
    if (main) {
      meta.loader = main.kind; meta.modIds = [...new Set(usable.flatMap(item => item.mods.map(mod => mod.modId)))]; meta.primaryModId = main.mods[0].modId;
      meta.version = actual(main.mods[0].version); meta.displayName = main.mods[0].displayName; meta.authors = [...new Set(usable.flatMap(item => item.mods.flatMap(mod => mod.authors)))].slice(0, 32);
      meta.declared = usable.flatMap(item => item.mods.map(mod => ({ modId: mod.modId, version: actual(mod.version), loader: item.kind })));
      const game = main.dependencies.find(item => item.modId.toLowerCase() === 'minecraft')?.versionRange;
      meta.mcVersionRange = Array.isArray(game) ? game.join(' || ') : game ?? null;
      meta.dependencies = usable.flatMap(item => item.dependencies).slice(0, 400);
    }
    meta.mixins = [...new Set([...descriptors.flatMap(item => item.mixins.map(mixin => mixin.config)), ...(manifest.MixinConfigs || '').split(',').map(name => name.trim()).filter(Boolean)])].slice(0, 60);
    if (archive.has('META-INF/jarjar/metadata.json')) try {
      const nested = parseJsonAny((await archive.read('META-INF/jarjar/metadata.json', 512 * 1024)).toString('utf8'));
      for (const jar of Array.isArray(nested.value?.jars) ? nested.value.jars.slice(0, 200) : []) if (typeof jar?.path === 'string') meta.embedded.push({ path: jar.path, id: [jar.identifier?.group, jar.identifier?.artifact].filter(part => typeof part === 'string').join(':'), version: typeof jar.version?.artifactVersion === 'string' ? jar.version.artifactVersion : null });
    } catch (error) { problem(error, 'META-INF/jarjar/metadata.json'); }
    for (const path of descriptors.flatMap(item => item.embedded).slice(0, 200)) if (!meta.embedded.some(item => item.path === path)) meta.embedded.push({ path, id: basename(path).replace(/\.jar$/, ''), version: null });
    if (archive.has('pack.mcmeta')) try { const pack = readPackMeta((await archive.read('pack.mcmeta', 256 * 1024)).toString('utf8')); meta.packFormat = pack.packFormat; meta.packFormats = pack.format; } catch (error) { problem(error, 'pack.mcmeta'); }
  } catch (error: any) {
    problem(error, 'archive'); meta.archiveState = 'unreadable'; meta.zipError = `${error.code}: ${error.message}`;
  }
  const auxiliary = classifyAuxiliaryJar(fileName, meta.modIds);
  meta.isAuxiliary = auxiliary.isAuxiliary; meta.auxiliaryReason = auxiliary.reason; meta.problems = meta.problems.slice(0, 12);
  return { meta, entries, descriptors };
}
/** One JAR by path, for callers outside a scan. */
export async function inspectJarMetadata(jarPath: string, signal?: AbortSignal): Promise<JarModMetadata> {
  const scope = await scopeOf(jarPath), root = await ConfinedRoot.open(scope);
  try { return (await root.stable('', (handle, identity) => inspectJarHandle(handle, identity, scope.path, signal), signal)).value.meta; }
  finally { await root.close(); }
}
