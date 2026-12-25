/** Typed resource locations and the pack formats and folder names each game version really uses. */
import { readFileSync } from 'node:fs';
import type { PackFormat } from './descriptors.ts';
import { compareMaven } from './versions.ts';

type Row = { resource: number | null; data: number; same: string[]; source: string };
const table: { versions: Record<string, Row>; singularSince: string; dataDirAliases: [string, string][] } = JSON.parse(readFileSync(new URL('./pack-formats.json', import.meta.url), 'utf8'));
export const dataDirAliases = table.dataDirAliases;
const byVersion = new Map(Object.entries(table.versions).flatMap(([version, row]) => [version, ...row.same].map(name => [name, row] as const)));
/** Expected formats for an exact release, or null when this version is not in the table. */
export const formatsFor = (mcVersion: string | null): { resource: number | null; data: number } | null => mcVersion && byVersion.get(mcVersion) || null;
/** Whether the data folders of a version are singular ("recipe"). Null for a version that cannot be compared. */
export const singularData = (mcVersion: string | null): boolean | null => mcVersion && /^\d+\.\d+/.test(mcVersion) ? compareMaven(mcVersion, table.singularSince) >= 0 : null;
export const accepts = (format: PackFormat, expected: number) => format.min <= expected && expected <= format.max;

export type ParsedResourceQuery = {
  domain: 'assets' | 'data'; namespace: string; relPath: string; normalizedPath: string; isTag: boolean;
  /** Paths the target's version reads. For an unknown version both spellings are here. */
  candidatePaths: string[];
  /** Paths that only another version reads. A file there is migration evidence, not a layer. */
  legacyPaths: string[];
};
export class LocationError extends Error { code = 'INVALID_LOCATION'; }
const assetFolders = ['textures/', 'models/', 'lang/', 'blockstates/', 'sounds/', 'sounds.json', 'shaders/', 'font/', 'particles/', 'atlases/', 'texts/', 'post_effect/', 'equipment/', 'items/', 'waypoint_style/', 'gpu_warnlist.json', 'regional_compliancies.json'];

export function parseResourceQuery(raw: string, explicit?: 'assets' | 'data', mcVersion: string | null = null): ParsedResourceQuery {
  let text = raw.trim(); const tag = text.startsWith('#'); if (tag) text = text.slice(1);
  if (!text || text.includes('\\')) throw new LocationError('Write a resource as namespace:path or as assets/<namespace>/<path> or data/<namespace>/<path>');
  text = text.replace(/^\/+/, '');
  let domain = explicit, namespace = 'minecraft', path = text;
  const full = /^(assets|data)\/([^/]+)\/(.+)$/.exec(text);
  if (full) { if (explicit && explicit !== full[1]) throw new LocationError(`${raw.trim()} is in ${full[1]}, but ${explicit} was asked for`); domain = full[1] as 'assets' | 'data'; namespace = full[2]; path = full[3]; }
  else if (/^(?:assets|data)(?:\/|$)/.test(text)) throw new LocationError('A path below assets or data needs a namespace and a file');
  else if (text.includes(':')) { const colon = text.indexOf(':'); namespace = text.slice(0, colon) || 'minecraft'; path = text.slice(colon + 1); }
  if (tag) { if (domain === 'assets') throw new LocationError('Tags are data, not assets'); domain = 'data'; if (!path.startsWith('tags/')) path = 'tags/' + path; if (!path.endsWith('.json')) path += '.json'; }
  if (!/^[a-z0-9_.-]+$/.test(namespace) || /^\.+$/.test(namespace)) throw new LocationError(`"${namespace}" is not a valid namespace. Namespaces use lower-case letters, digits, "_", "-" and "."`);
  if (!/^[a-z0-9_./-]+$/.test(path)) throw new LocationError(`"${path}" is not a valid resource path. Paths use lower-case letters, digits, "_", "-", "." and "/"`);
  if (path.split('/').some(part => !part || part === '.' || part === '..')) throw new LocationError(`"${path}" has an empty or relative part`);
  if (!domain) domain = assetFolders.some(folder => folder.endsWith('/') ? path.startsWith(folder) : path === folder) ? 'assets' : 'data';
  const at = (value: string) => `${domain}/${namespace}/${value}`, candidatePaths = [at(path)], legacyPaths: string[] = [];
  if (domain === 'data') {
    const singular = singularData(mcVersion);
    for (const [many, one] of dataDirAliases) for (const [from, to, isOne] of [[many, one, false], [one, many, true]] as const) if (path.startsWith(from + '/')) {
      const other = at(to + path.slice(from.length));
      if (singular === null) candidatePaths.push(other);
      else if (singular === isOne) legacyPaths.push(other);
      else { legacyPaths.push(candidatePaths[0]); candidatePaths[0] = other; }
    }
  }
  return { domain, namespace, relPath: path, normalizedPath: at(path), candidatePaths, legacyPaths, isTag: domain === 'data' && path.startsWith('tags/') };
}
