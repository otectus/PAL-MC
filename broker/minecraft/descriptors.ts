/**
 * Mod descriptors: what a mod file or its source declares about itself. Whole tables are read before any of
 * them is interpreted, so the order of keys never changes the meaning, and every dependency keeps the mod that
 * declared it, its version range, its side and the line it was found on.
 *
 * Forge writes `mandatory`, NeoForge writes `type`. NeoForge's loader (FML 4.x `ModInfo$ModVersion`) reads only
 * `type`, so `mandatory=false` in neoforge.mods.toml still means a required dependency there and is reported.
 */
import { parseJson, parseJsonAny, parseToml, type Diagnostic, type Parsed } from './content/parse.ts';
import { rangeSyntaxFor, type RangeSyntax } from './versions.ts';

export type DescriptorKind = 'forge' | 'neoforge' | 'fabric' | 'quilt';
export type Relation = 'required' | 'optional' | 'incompatible' | 'discouraged';
export type DeclaredMod = { modId: string; version: string | null; displayName: string | null; line: number | null; authors: string[] };
export type DeclaredDependency = {
  owner: string; modId: string; relation: Relation; versionRange: string | string[] | null; syntax: RangeSyntax;
  side: 'BOTH' | 'CLIENT' | 'SERVER'; ordering: 'NONE' | 'BEFORE' | 'AFTER'; reason: string | null; line: number | null;
};
export type Descriptor = {
  file: string; kind: DescriptorKind; ok: boolean; mods: DeclaredMod[]; dependencies: DeclaredDependency[];
  mixins: { config: string; requiredMods: string[]; side: 'BOTH' | 'CLIENT' | 'SERVER' }[]; accessTransformers: string[]; accessWideners: string[];
  entrypoints: { kind: string; value: string }[]; provides: { modId: string; by: string }[]; embedded: string[];
  loaderRange: string | null; license: string | null; diagnostics: Diagnostic[];
  /** The build runs code in this template, so what it declares is not known from the text alone. */
  scripted?: boolean;
};
export const descriptorPaths = ['META-INF/neoforge.mods.toml', 'META-INF/mods.toml', 'fabric.mod.json', 'quilt.mod.json'] as const;

/** Names from `authors="A, B and C"`, a list of names or `{name}` entries, or Quilt's name-to-role table. */
const people = (value: unknown): string[] => [...new Set((Array.isArray(value) ? value.map(item => typeof item === 'string' ? item : text((item as any)?.name) || '') : value && typeof value === 'object' ? Object.keys(value) : (text(value) || '').split(/,|;|&|\band\b/i)).map(name => name.trim().slice(0, 120)).filter(Boolean))].slice(0, 32);
const text = (value: unknown): string | null => typeof value === 'string' && value ? value : typeof value === 'number' || typeof value === 'bigint' ? String(value) : null;
const tables = (value: unknown): Record<string, any>[] => (Array.isArray(value) ? value : value && typeof value === 'object' ? [value] : []).filter(item => item && typeof item === 'object' && !Array.isArray(item));
const side = (value: unknown) => { const name = String(value ?? 'BOTH').toUpperCase(); return name === 'CLIENT' || name === 'SERVER' ? name : 'BOTH'; };
const warning = (line: number | null, message: string): Diagnostic => ({ line: line ?? 1, column: 1, severity: 'warning', message });

/** Forge ids are lower case; one that differs only by case is a different, invalid id and is reported. */
export const validModId = (id: string) => /^[a-z][a-z0-9_]{1,63}$/.test(id);

export function readModsToml(content: string, file: string): Descriptor {
  // A template may hold script blocks that a build runs. They are left out, and the lines keep their numbers.
  const scripted = /<%[\s\S]*?%>/.test(content), parsed = parseToml(scripted ? content.replace(/<%[\s\S]*?%>/g, block => block.replace(/[^\n]/g, ' ')) : content), root = parsed.value || {}, neo = file.endsWith('neoforge.mods.toml');
  const diagnostics = [...parsed.diagnostics], mods: DeclaredMod[] = [], dependencies: DeclaredDependency[] = [];
  tables(root.mods).forEach((mod, index) => {
    const modId = text(mod.modId), line = parsed.lineOf('mods', index, 'modId');
    if (!modId) { diagnostics.push(warning(parsed.lineOf('mods', index), 'A [[mods]] table has no modId')); return; }
    if (!modId.includes('${') && !validModId(modId)) diagnostics.push(warning(line, `"${modId}" is not a valid mod id`));
    mods.push({ modId, version: text(mod.version), displayName: text(mod.displayName), line, authors: people(mod.authors ?? root.authors) });
  });
  let usesNeo = neo;
  // [[dependencies.<owner>]], or a plain [[dependencies]] array in old files with a single mod.
  const groups: [string, Record<string, any>[], (string | number)[]][] = Array.isArray(root.dependencies) ? [[mods[0]?.modId || '', tables(root.dependencies), ['dependencies']]]
    : Object.entries(root.dependencies && typeof root.dependencies === 'object' ? root.dependencies : {}).map(([owner, value]) => [owner, tables(value), ['dependencies', owner]]);
  for (const [owner, entries, path] of groups) {
    if (owner && !owner.includes('${') && mods.length && !mods.some(mod => mod.modId === owner) && !mods.some(mod => mod.modId.includes('${')))
      diagnostics.push(warning(parsed.lineOf(...path, 0), `Dependencies are declared for "${owner}", which this file does not define`));
    entries.forEach((entry, index) => {
      const modId = text(entry.modId), line = parsed.lineOf(...path, index, 'modId') ?? parsed.lineOf(...path, index);
      if (!modId) { diagnostics.push(warning(parsed.lineOf(...path, index), 'A dependency has no modId')); return; }
      if (modId.toLowerCase() === 'neoforge') usesNeo = true;
      const type = text(entry.type)?.toLowerCase();
      let relation: Relation = 'required';
      if (type) {
        if (['required', 'optional', 'incompatible', 'discouraged'].includes(type)) relation = type as Relation;
        else diagnostics.push(warning(line, `Unknown dependency type "${type}" for ${modId}`));
      } else if (entry.mandatory !== undefined) {
        const optional = entry.mandatory === false || String(entry.mandatory).toLowerCase() === 'false';
        if (neo) { if (optional) diagnostics.push(warning(line, `NeoForge ignores "mandatory"; ${modId} is required here. Use type="optional"`)); }
        else relation = optional ? 'optional' : 'required';
      }
      const ordering = String(entry.ordering ?? 'NONE').toUpperCase();
      dependencies.push({ owner, modId, relation, versionRange: text(entry.versionRange), syntax: 'maven', side: side(entry.side), ordering: ordering === 'BEFORE' || ordering === 'AFTER' ? ordering : 'NONE', reason: text(entry.reason), line });
    });
  }
  return {
    file, kind: usesNeo ? 'neoforge' : 'forge', ok: parsed.ok, mods, dependencies,
    mixins: tables(root.mixins).flatMap(item => text(item.config) ? [{ config: text(item.config)!, requiredMods: Array.isArray(item.requiredMods) ? item.requiredMods.filter((id: unknown) => typeof id === 'string') : [], side: 'BOTH' as const }] : []),
    accessTransformers: tables(root.accessTransformers).flatMap(item => text(item.file) || []), accessWideners: [], entrypoints: [], provides: [], embedded: [],
    loaderRange: text(root.loaderVersion), license: text(root.license), diagnostics, ...(scripted ? { scripted } : {}),
  };
}

const environment = (value: unknown) => value === 'client' ? 'CLIENT' as const : value === 'server' || value === 'dedicated_server' ? 'SERVER' as const : 'BOTH' as const;
const range = (value: unknown): string | string[] | null => typeof value === 'string' ? value : Array.isArray(value) && value.every(item => typeof item === 'string') ? value : null;
const blank = (file: string, kind: DescriptorKind, parsed: Parsed): Descriptor => ({ file, kind, ok: parsed.ok, mods: [], dependencies: [], mixins: [], accessTransformers: [], accessWideners: [], entrypoints: [], provides: [], embedded: [], loaderRange: null, license: null, diagnostics: [...parsed.diagnostics] });

function readFabric(content: string, file: string): Descriptor {
  const parsed = parseJson(content), out = blank(file, 'fabric', parsed), root = parsed.value;
  if (!root || typeof root !== 'object' || Array.isArray(root)) return out;
  const modId = text(root.id);
  if (!modId) { out.ok = false; out.diagnostics.push({ line: 1, column: 1, severity: 'error', message: 'The descriptor has no id' }); return out; }
  out.mods.push({ modId, version: text(root.version), displayName: text(root.name), line: parsed.lineOf('id'), authors: people(root.authors) });
  const relations: [string, Relation][] = [['depends', 'required'], ['recommends', 'optional'], ['suggests', 'optional'], ['conflicts', 'discouraged'], ['breaks', 'incompatible']];
  for (const [key, relation] of relations) for (const [id, value] of Object.entries(root[key] && typeof root[key] === 'object' ? root[key] : {}))
    out.dependencies.push({ owner: modId, modId: id, relation, versionRange: range(value), syntax: 'semver', side: environment(root.environment), ordering: 'NONE', reason: null, line: parsed.lineOf(key, id) });
  for (const item of Array.isArray(root.mixins) ? root.mixins : []) { const config = text(item) || text(item?.config); if (config) out.mixins.push({ config, requiredMods: [], side: environment(item?.environment) }); }
  if (text(root.accessWidener)) out.accessWideners.push(text(root.accessWidener)!);
  for (const [kind, list] of Object.entries(root.entrypoints && typeof root.entrypoints === 'object' ? root.entrypoints : {})) for (const item of Array.isArray(list) ? list : [list]) { const value = text(item) || text((item as any)?.value); if (value) out.entrypoints.push({ kind, value }); }
  for (const id of Array.isArray(root.provides) ? root.provides : []) if (text(id)) out.provides.push({ modId: text(id)!, by: modId });
  for (const jar of tables(root.jars)) if (text(jar.file)) out.embedded.push(text(jar.file)!);
  out.license = Array.isArray(root.license) ? root.license.filter((item: unknown) => typeof item === 'string').join(', ') || null : text(root.license);
  return out;
}
function readQuilt(content: string, file: string): Descriptor {
  const parsed = parseJsonAny(content), out = blank(file, 'quilt', parsed), loader = parsed.value?.quilt_loader;
  if (!loader || typeof loader !== 'object') { out.ok = false; return out; }
  const modId = text(loader.id); if (!modId) { out.ok = false; return out; }
  out.mods.push({ modId, version: text(loader.version), displayName: text(loader.metadata?.name), line: parsed.lineOf('quilt_loader', 'id'), authors: people(loader.metadata?.contributors) });
  for (const [key, relation] of [['depends', 'required'], ['breaks', 'incompatible']] as const) (Array.isArray(loader[key]) ? loader[key] : []).forEach((item: any, index: number) => {
    const id = text(item) || text(item?.id); if (!id) return;
    const versions = item?.versions;
    out.dependencies.push({ owner: modId, modId: id.split(':').at(-1)!, relation: item?.optional === true && relation === 'required' ? 'optional' : relation, versionRange: range(versions), syntax: 'semver', side: environment(item?.environment), ordering: 'NONE', reason: text(item?.reason), line: parsed.lineOf('quilt_loader', key, index) });
  });
  for (const item of [parsed.value.mixin].flat()) { const config = text(item) || text(item?.config); if (config) out.mixins.push({ config, requiredMods: [], side: environment(item?.environment) }); }
  for (const item of [parsed.value.access_widener].flat()) if (text(item)) out.accessWideners.push(text(item)!);
  for (const [kind, list] of Object.entries(loader.entrypoints && typeof loader.entrypoints === 'object' ? loader.entrypoints : {})) for (const item of [list].flat()) { const value = text(item) || text((item as any)?.value); if (value) out.entrypoints.push({ kind, value }); }
  for (const item of Array.isArray(loader.provides) ? loader.provides : []) { const id = text(item) || text(item?.id); if (id) out.provides.push({ modId: id.split(':').at(-1)!, by: modId }); }
  for (const jar of Array.isArray(loader.jars) ? loader.jars : []) if (text(jar)) out.embedded.push(text(jar)!);
  return out;
}

export function readDescriptor(content: string, file: string): Descriptor {
  if (file.endsWith('.toml')) return readModsToml(content, file);
  return file.endsWith('quilt.mod.json') ? readQuilt(content, file) : readFabric(content, file);
}

/** `META-INF/MANIFEST.MF` headers, unfolded. Only the main section. */
export function parseManifestMf(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of content.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)) {
    if (!line.trim() && Object.keys(out).length) break;
    const at = line.indexOf(':'); if (at > 0) out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

export type PackFormat = { min: number; max: number; declared: number | null };
export type PackMeta = { ok: boolean; format: PackFormat | null; packFormat: number | null; description: string | null; overlays: { directory: string; format: PackFormat | null }[]; filters: { namespace: string | null; path: string | null }[]; diagnostics: Diagnostic[] };
/** A format number, `[major]`, `[major, minor]`, `[min, max]` or `{min_inclusive, max_inclusive}`, by the field it stands in. */
function major(value: unknown): number | null { const number = Array.isArray(value) ? value[0] : value; return typeof number === 'number' && Number.isFinite(number) ? Math.trunc(number) : null; }
function formats(pack: any): PackFormat | null {
  const declared = major(pack?.pack_format), supported = pack?.supported_formats ?? pack?.formats;
  let min = major(pack?.min_format), max = major(pack?.max_format);
  if (min === null && supported !== undefined) {
    if (typeof supported === 'number') min = max = Math.trunc(supported);
    else if (Array.isArray(supported) && supported.length === 2) [min, max] = [major(supported[0]), major(supported[1])];
    else if (supported && typeof supported === 'object') { min = major(supported.min_inclusive); max = major(supported.max_inclusive); }
  }
  if (min === null && declared === null) return null;
  return { min: min ?? declared!, max: max ?? min ?? declared!, declared };
}
export function readPackMeta(content: string): PackMeta {
  const parsed = parseJsonAny(content), pack = parsed.value?.pack, diagnostics = [...parsed.diagnostics];
  const known = !!pack && typeof pack === 'object' && !Array.isArray(pack), format = known ? formats(pack) : null;
  if (parsed.ok && !known) diagnostics.push({ line: 1, column: 1, severity: 'error', message: 'pack.mcmeta has no "pack" section' });
  else if (known && !format) diagnostics.push({ line: parsed.lineOf('pack') ?? 1, column: 1, severity: 'error', message: 'pack.mcmeta declares no usable pack format' });
  const list = (value: unknown) => tables(value);
  return {
    ok: parsed.ok && known && !!format, format, packFormat: format ? format.declared ?? format.min : null,
    description: known ? text(pack.description) ?? text(pack.description?.text) : null,
    overlays: list(parsed.value?.overlays?.entries).flatMap(item => text(item.directory) ? [{ directory: text(item.directory)!, format: formats(item) }] : []),
    filters: list(parsed.value?.filter?.block).map(item => ({ namespace: text(item.namespace), path: text(item.path) })), diagnostics,
  };
}
export { rangeSyntaxFor };
