/**
 * Effective Resource & Data Layer Resolver (WP-1.4 / R-04).
 *
 * Guarantees (PAL_Minecraft_Plan.md §3.5 & PAL_Minecraft_Verification.md T-02, T-11, T-13):
 *  - Resolves any Minecraft resource/data identifier across workspace sources, mod JARs,
 *    embedded `builtin_packs/*`, `resourcepacks/`, and `datapacks/` (including global/openloader).
 *  - Distinguishes full-file replacement (`semantics: 'override'`) from additive tag merging
 *    (`semantics: 'merge'`, honoring `"replace": true | false` across ordered layers).
 *  - Reads `options.txt` (`resourcePacks:[...]`) for resource pack order; NEVER fabricates a
 *    winner when order is unknown (`orderSource: 'unknown'`, `winner: null`, `confidence: 'unknown'`).
 *  - Rejects symlinks escaping pack root (`SYMLINK_ESCAPE` / skipped with warning).
 *  - Tolerates JSON5 / commented JSON (`syntaxNote: 'non_strict_json'`) without crashing.
 *  - Bounded static scan for programmatic resource hooks (`AddPackFindersEvent`,
 *    `SimpleJsonResourceReloadListener`, `Pack.Position`, `StarterPolicy` / dynamic normalizers),
 *    downgrading confidence to `'partial_static'` and providing a concrete `runtimeCheckHint`.
 *  - Checks `pack_format` compatibility and 1.20 plural vs 1.21+ singular datapack directories
 *    using declarative `pack-formats.json`.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative } from 'node:path';
import { detectMinecraftTarget, parsePackMcmeta } from './detect.ts';
import type { JarDirScanner } from './parity.ts';
import type {
  ProgrammaticHook,
  ResourceLayerEntry,
  ResourceResolution,
} from './types.ts';
import { readZipEntries, readZipEntry, ZipSecurityError } from './zip-reader.ts';

type PackFormatsTable = {
  schema: number;
  versions: Record<string, { resource: number; data: number; singularDataDirs: boolean }>;
  dataDirAliases: [string, string][];
};

const PACK_FORMATS: PackFormatsTable = JSON.parse(
  readFileSync(new URL('./pack-formats.json', import.meta.url), 'utf8'),
);

const ASSET_PREFIXES = [
  'textures/', 'models/', 'lang/', 'blockstates/', 'sounds/', 'sounds.json',
  'shaders/', 'font/', 'particles/', 'atlases/', 'texts/', 'post_effect/', 'equipment/', 'items/',
];

const DATA_PREFIXES = [
  'loot_tables/', 'loot_table/', 'recipes/', 'recipe/', 'tags/',
  'advancements/', 'advancement/', 'predicates/', 'predicate/',
  'item_modifiers/', 'item_modifier/', 'structures/', 'structure/',
  'functions/', 'function/', 'worldgen/', 'dimension/', 'dimension_type/',
  'damage_type/', 'enchantment/', 'trim_material/', 'trim_pattern/', 'banner_pattern/',
];

export type ParsedResourceQuery = {
  domain: 'assets' | 'data';
  namespace: string;
  relPath: string;
  normalizedPath: string;
  candidatePaths: string[];
  isTag: boolean;
};

export function parseResourceQuery(rawQuery: string, explicitDomain?: 'assets' | 'data'): ParsedResourceQuery {
  let q = rawQuery.trim().replace(/^\/+/, '').replace(/\\/g, '/');
  let isTag = false;
  if (q.startsWith('#')) {
    isTag = true;
    q = q.slice(1);
  }

  let domain: 'assets' | 'data' | undefined = explicitDomain;
  let namespace = 'minecraft';
  let relPath = q;

  const fullMatch = /^(assets|data)\/([a-z0-9_.-]+)\/(.+)$/.exec(q);
  if (fullMatch) {
    domain = domain || (fullMatch[1] as 'assets' | 'data');
    namespace = fullMatch[2];
    relPath = fullMatch[3];
  } else if (q.includes(':')) {
    const colon = q.indexOf(':');
    namespace = q.slice(0, colon) || 'minecraft';
    relPath = q.slice(colon + 1);
    if (isTag && !relPath.startsWith('tags/')) {
      relPath = `tags/${relPath}`;
    }
    if (isTag && !relPath.endsWith('.json')) {
      relPath = `${relPath}.json`;
    }
  }

  if (!domain) {
    if (isTag || DATA_PREFIXES.some(p => relPath.startsWith(p))) domain = 'data';
    else if (ASSET_PREFIXES.some(p => relPath.startsWith(p))) domain = 'assets';
    else domain = 'data';
  }

  if (relPath.startsWith('tags/')) isTag = true;

  const normalizedPath = `${domain}/${namespace}/${relPath}`;
  const candidatePaths = new Set<string>([normalizedPath]);

  // Expand 1.20 plural <-> 1.21+ singular datapack directory aliases
  if (domain === 'data') {
    for (const [plural, singular] of PACK_FORMATS.dataDirAliases) {
      if (relPath.startsWith(`${plural}/`)) {
        candidatePaths.add(`data/${namespace}/${singular}/${relPath.slice(plural.length + 1)}`);
      } else if (relPath.startsWith(`${singular}/`)) {
        candidatePaths.add(`data/${namespace}/${plural}/${relPath.slice(singular.length + 1)}`);
      }
    }
  }

  return {
    domain,
    namespace,
    relPath,
    normalizedPath,
    candidatePaths: [...candidatePaths],
    isTag,
  };
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function parseJsonLenient(buf: Buffer, entryPath: string): {
  parsed: any | null;
  syntaxNote: 'strict_json' | 'non_strict_json' | 'non_json';
} {
  const ext = extname(entryPath).toLowerCase();
  if (ext !== '.json' && ext !== '.json5' && ext !== '.mcmeta') {
    return { parsed: null, syntaxNote: 'non_json' };
  }
  const text = buf.toString('utf8');
  try {
    return { parsed: JSON.parse(text), syntaxNote: 'strict_json' };
  } catch {
    try {
      const stripped = text
        .replace(/^\uFEFF/, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1')
        .replace(/,\s*([}\]])/g, '$1');
      return { parsed: JSON.parse(stripped), syntaxNote: 'non_strict_json' };
    } catch {
      return { parsed: null, syntaxNote: 'non_json' };
    }
  }
}

function extractTagFields(parsed: any): { replace: boolean | null; tagValues?: string[] } {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { replace: null };
  const replace = typeof parsed.replace === 'boolean' ? parsed.replace : false;
  const values: string[] = [];
  if (Array.isArray(parsed.values)) {
    for (const item of parsed.values) {
      if (typeof item === 'string') values.push(item);
      else if (item && typeof item === 'object' && typeof item.id === 'string') {
        values.push(item.required === false ? `${item.id}?` : item.id);
      }
    }
  }
  return { replace, tagValues: values };
}

/** Parses Minecraft `options.txt` `resourcePacks:[...]` line into ordered pack IDs (lowest -> highest priority). */
export function parseOptionsResourcePacks(content: string): string[] | null {
  for (const rawLine of content.split(/\r?\n/)) {
    if (!rawLine.startsWith('resourcePacks:')) continue;
    const rawVal = rawLine.slice('resourcePacks:'.length).trim();
    try {
      const arr = JSON.parse(rawVal);
      if (Array.isArray(arr) && arr.every(x => typeof x === 'string')) return arr;
    } catch {}
  }
  return null;
}

async function isConfinedRealPath(parentReal: string, candidate: string): Promise<string | null> {
  try {
    const resolved = await realpath(candidate);
    const rel = relative(parentReal, resolved);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return resolved;
    return null;
  } catch {
    return null;
  }
}

async function readPackMcmetaDir(dirPath: string): Promise<number | null> {
  try {
    const text = await readFile(join(dirPath, 'pack.mcmeta'), 'utf8');
    return parsePackMcmeta(text).packFormat;
  } catch {
    return null;
  }
}

const HOOK_PATTERNS: { kind: ProgrammaticHook['kind']; regex: RegExp }[] = [
  { kind: 'AddPackFindersEvent', regex: /\bAddPackFindersEvent\b/ },
  { kind: 'SimpleJsonResourceReloadListener', regex: /\b(?:SimpleJsonResourceReloadListener|ResourceManagerReloadListener|PreparableReloadListener)\b/ },
  { kind: 'PackPosition', regex: /\bPack(?:\$|\.)Position\.(?:TOP|BOTTOM)\b/ },
  { kind: 'DynamicNormalizer', regex: /\b(?:StarterPolicy|ReloadableServerResources|normalizeResources|ResourceNormalizer)\b/ },
];

async function scanJavaSourceHooks(sourceRoot: string, signal?: AbortSignal): Promise<{ hooks: ProgrammaticHook[]; hasPackPositionTop: boolean }> {
  const hooks: ProgrammaticHook[] = [];
  let hasPackPositionTop = false;
  const srcDir = join(sourceRoot, 'src');
  if (!existsSync(srcDir)) return { hooks, hasPackPositionTop };

  const queue: string[] = [srcDir];
  let filesScanned = 0;
  const maxFiles = 200;

  while (queue.length > 0 && filesScanned < maxFiles && hooks.length < 12) {
    signal?.throwIfAborted();
    const dir = queue.shift()!;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (filesScanned >= maxFiles || hooks.length >= 12) break;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !['build', 'generated', 'test'].includes(entry.name)) {
          queue.push(full);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = extname(entry.name).toLowerCase();
      if (ext !== '.java' && ext !== '.kt') continue;
      filesScanned++;
      try {
        const st = await stat(full);
        if (st.size > 512 * 1024) continue;
        const text = await readFile(full, 'utf8');
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length && hooks.length < 12; i++) {
          const line = lines[i];
          for (const { kind, regex } of HOOK_PATTERNS) {
            if (regex.test(line)) {
              if (kind === 'PackPosition' && /TOP/.test(line)) hasPackPositionTop = true;
              hooks.push({
                kind,
                file: relative(sourceRoot, full),
                line: i + 1,
                snippet: line.trim().slice(0, 180),
              });
            }
          }
        }
      } catch {}
    }
  }
  return { hooks, hasPackPositionTop };
}

async function scanJarProgrammaticHooks(jarPath: string, signal?: AbortSignal): Promise<{ hooks: ProgrammaticHook[]; hasPackPositionTop: boolean }> {
  const hooks: ProgrammaticHook[] = [];
  let hasPackPositionTop = false;
  try {
    const { contents } = await readZipEntries(
      jarPath,
      entry =>
        (entry.name.endsWith('.class') || entry.name.endsWith('.java')) &&
        /(?:Pack|Reload|Policy|Listener|Resource|Bootstrap|Mod|Event)/i.test(entry.name),
      { maxBytes: 128 * 1024, maxEntries: 32, signal },
    );
    for (const [entryName, buf] of contents) {
      // Binary .class constant pools store UTF-8 class/method identifiers as ASCII substrings.
      const text = buf.toString('latin1');
      if (/AddPackFindersEvent/.test(text)) {
        hooks.push({ kind: 'AddPackFindersEvent', file: `${basename(jarPath)}!/${entryName}`, line: 1, snippet: 'AddPackFindersEvent reference in archive bytecode/source' });
      }
      if (/SimpleJsonResourceReloadListener|ResourceManagerReloadListener/.test(text)) {
        hooks.push({ kind: 'SimpleJsonResourceReloadListener', file: `${basename(jarPath)}!/${entryName}`, line: 1, snippet: 'Resource reload listener reference in archive' });
      }
      if (/Pack(?:\$|\.)Position/.test(text) && /\bTOP\b/.test(text)) {
        hasPackPositionTop = true;
        hooks.push({ kind: 'PackPosition', file: `${basename(jarPath)}!/${entryName}`, line: 1, snippet: 'Pack.Position.TOP reference in archive' });
      }
      if (/StarterPolicy|ReloadableServerResources/.test(text)) {
        hooks.push({ kind: 'DynamicNormalizer', file: `${basename(jarPath)}!/${entryName}`, line: 1, snippet: 'Dynamic resource policy/normalizer reference in archive' });
      }
      if (hooks.length >= 10) break;
    }
  } catch {}
  return { hooks, hasPackPositionTop };
}

async function inspectPackFolderOrZip(
  containerDir: string,
  containerKind: 'resource_pack' | 'data_pack',
  candidates: string[],
  notes: string[],
  signal?: AbortSignal,
): Promise<ResourceLayerEntry[]> {
  const results: ResourceLayerEntry[] = [];
  if (!existsSync(containerDir)) return results;

  const containerReal = await realpath(containerDir);
  const entries = await readdir(containerReal, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    signal?.throwIfAborted();
    const rawPath = join(containerReal, entry.name);

    // Strictly reject symlink escapes outside the pack container (T-11)
    let st;
    try {
      st = await lstat(rawPath);
    } catch { continue; }
    if (st.isSymbolicLink()) {
      const confined = await isConfinedRealPath(containerReal, rawPath);
      if (!confined) {
        notes.push(`SYMLINK_ESCAPE: Refused symlink outside ${basename(containerReal)}: ${entry.name}`);
        continue;
      }
      st = await stat(confined);
    }

    if (st.isDirectory()) {
      const packFormat = await readPackMcmetaDir(rawPath);
      for (const cand of candidates) {
        const target = join(rawPath, cand);
        const confined = await isConfinedRealPath(rawPath, target);
        if (!confined) {
          if (existsSync(target)) notes.push(`SYMLINK_ESCAPE: Refused escaping file ${cand} inside ${entry.name}`);
          continue;
        }
        try {
          const fst = await stat(confined);
          if (!fst.isFile() || fst.size > 2 * 1024 * 1024) continue;
          const buf = await readFile(confined);
          const { parsed, syntaxNote } = parseJsonLenient(buf, cand);
          const tag = cand.includes('/tags/') ? extractTagFields(parsed) : undefined;
          results.push({
            sourceKind: containerKind,
            sourceName: entry.name,
            sourcePath: rawPath,
            entryPath: cand,
            orderIndex: null,
            enabled: null,
            sha256: sha256Buffer(buf),
            size: buf.length,
            packFormat,
            ...(tag ? { replace: tag.replace, tagValues: tag.tagValues } : {}),
            syntaxNote,
          });
          break;
        } catch {}
      }
    } else if (st.isFile() && extname(entry.name).toLowerCase() === '.zip') {
      try {
        const { contents } = await readZipEntries(
          rawPath,
          e => e.name === 'pack.mcmeta' || candidates.includes(e.name),
          { maxBytes: 2 * 1024 * 1024, maxEntries: 8, signal },
        );
        const packFormat = contents.has('pack.mcmeta')
          ? parsePackMcmeta(contents.get('pack.mcmeta')!.toString('utf8')).packFormat
          : null;
        for (const cand of candidates) {
          const buf = contents.get(cand);
          if (!buf) continue;
          const { parsed, syntaxNote } = parseJsonLenient(buf, cand);
          const tag = cand.includes('/tags/') ? extractTagFields(parsed) : undefined;
          results.push({
            sourceKind: containerKind,
            sourceName: entry.name,
            sourcePath: rawPath,
            entryPath: cand,
            orderIndex: null,
            enabled: null,
            sha256: sha256Buffer(buf),
            size: buf.length,
            packFormat,
            ...(tag ? { replace: tag.replace, tagValues: tag.tagValues } : {}),
            syntaxNote,
          });
          break;
        }
      } catch (error: any) {
        if (signal?.aborted) throw error;
        const msg = error instanceof ZipSecurityError ? `${error.code}: ${error.message}` : String(error?.message || error);
        notes.push(`Skipped archive ${entry.name}: ${msg}`);
      }
    }
  }
  return results;
}

function checkPackFormatWarnings(
  mcVersion: string | null,
  domain: 'assets' | 'data',
  layers: ResourceLayerEntry[],
): string[] {
  const warnings: string[] = [];
  if (!mcVersion) return warnings;
  const spec = PACK_FORMATS.versions[mcVersion];
  if (!spec) return warnings;

  const expectedFmt = domain === 'assets' ? spec.resource : spec.data;
  for (const layer of layers) {
    if (layer.packFormat !== null && layer.packFormat !== expectedFmt) {
      warnings.push(
        `${layer.sourceName} declares pack_format ${layer.packFormat}, expected ${expectedFmt} for MC ${mcVersion} (${domain}).`,
      );
    }
    if (domain === 'data') {
      const rel = layer.entryPath.split('/').slice(2).join('/');
      for (const [plural, singular] of PACK_FORMATS.dataDirAliases) {
        if (spec.singularDataDirs && rel.startsWith(`${plural}/`)) {
          warnings.push(`${layer.sourceName} uses pre-1.21 plural folder "${plural}/" on MC ${mcVersion} (expected "${singular}/").`);
        } else if (!spec.singularDataDirs && rel.startsWith(`${singular}/`)) {
          warnings.push(`${layer.sourceName} uses 1.21+ singular folder "${singular}/" on MC ${mcVersion} (expected "${plural}/").`);
        }
      }
    }
  }
  return [...new Set(warnings)];
}

export async function resolveEffectiveResource(
  params: {
    targetRoot: string;
    resourceId: string;
    domain?: 'assets' | 'data';
    modRoot?: string;
    signal?: AbortSignal;
  },
  scanDirJars: JarDirScanner,
): Promise<ResourceResolution> {
  const signal = params.signal;
  signal?.throwIfAborted();

  const targetRoot = await realpath(params.targetRoot);
  const modRoot = params.modRoot ? await realpath(params.modRoot) : null;
  const query = parseResourceQuery(params.resourceId, params.domain);
  const targetIdentity = await detectMinecraftTarget(targetRoot, signal);

  const layers: ResourceLayerEntry[] = [];
  const notes: string[] = [];
  const programmaticHooks: ProgrammaticHook[] = [];
  let hasPackPositionTop = false;

  // 1. Standalone resource_pack / data_pack root OR mod_repo src/main/resources
  const workspaceRootsToCheck: { dir: string; name: string; kind: 'workspace_source' | 'resource_pack' | 'data_pack' }[] = [];
  if (targetIdentity.kind === 'resource_pack' || targetIdentity.kind === 'data_pack') {
    workspaceRootsToCheck.push({ dir: targetRoot, name: targetIdentity.displayName || basename(targetRoot), kind: targetIdentity.kind });
  } else if (targetIdentity.kind === 'mod_repo') {
    const mainRes = join(targetRoot, 'src', 'main', 'resources');
    if (existsSync(mainRes)) workspaceRootsToCheck.push({ dir: mainRes, name: basename(targetRoot), kind: 'workspace_source' });
  }
  if (modRoot && modRoot !== targetRoot) {
    const mainRes = join(modRoot, 'src', 'main', 'resources');
    if (existsSync(mainRes)) workspaceRootsToCheck.push({ dir: mainRes, name: basename(modRoot), kind: 'workspace_source' });
  }

  for (const ws of workspaceRootsToCheck) {
    const packFormat = await readPackMcmetaDir(ws.dir);
    for (const cand of query.candidatePaths) {
      const full = join(ws.dir, cand);
      const confined = await isConfinedRealPath(ws.dir, full);
      if (!confined) continue;
      try {
        const fst = await stat(confined);
        if (!fst.isFile() || fst.size > 2 * 1024 * 1024) continue;
        const buf = await readFile(confined);
        const { parsed, syntaxNote } = parseJsonLenient(buf, cand);
        const tag = query.isTag ? extractTagFields(parsed) : undefined;
        layers.push({
          sourceKind: ws.kind,
          sourceName: ws.name,
          sourcePath: ws.dir,
          entryPath: cand,
          orderIndex: null,
          enabled: true,
          sha256: sha256Buffer(buf),
          size: buf.length,
          packFormat,
          ...(tag ? { replace: tag.replace, tagValues: tag.tagValues } : {}),
          syntaxNote,
        });
        break;
      } catch {}
    }
  }

  // 2. Scan mod JARs & embedded builtin_packs inside <targetRoot>/mods/ using cached worker entry manifests!
  const modsDir = join(targetRoot, 'mods');
  const matchedJarPaths = new Set<string>();
  if (existsSync(modsDir)) {
    const scanned = await scanDirJars(modsDir, { includeEntries: true, signal });
    const candSet = new Set(query.candidatePaths);
    for (const rec of scanned.jars) {
      if (rec.meta.zipError) continue;
      const directHit = rec.resourceEntries.find(e => candSet.has(e));
      const builtinHits: { packName: string; fullEntry: string; logicalEntry: string }[] = [];
      for (const e of rec.resourceEntries) {
        const m = /^(?:builtin_packs|resourcepacks|datapacks)\/([^/]+)\/(.+)$/.exec(e);
        if (m && candSet.has(m[2])) {
          builtinHits.push({ packName: m[1], fullEntry: e, logicalEntry: m[2] });
        }
      }

      if (!directHit && builtinHits.length === 0) continue;
      matchedJarPaths.add(rec.meta.path);

      if (directHit) {
        try {
          const buf = await readZipEntry(rec.meta.path, directHit, { signal });
          const { parsed, syntaxNote } = parseJsonLenient(buf, directHit);
          const tag = query.isTag ? extractTagFields(parsed) : undefined;
          layers.push({
            sourceKind: 'mod_jar',
            sourceName: rec.meta.primaryModId || rec.meta.fileName,
            sourcePath: rec.meta.path,
            entryPath: directHit,
            orderIndex: null,
            enabled: true,
            sha256: sha256Buffer(buf),
            size: buf.length,
            packFormat: rec.meta.packFormat,
            ...(tag ? { replace: tag.replace, tagValues: tag.tagValues } : {}),
            syntaxNote,
          });
        } catch (error: any) {
          notes.push(`Could not read ${directHit} from ${rec.meta.fileName}: ${String(error?.message || error)}`);
        }
      }

      for (const hit of builtinHits) {
        try {
          const buf = await readZipEntry(rec.meta.path, hit.fullEntry, { signal });
          let packFormat = rec.meta.packFormat;
          const prefix = hit.fullEntry.slice(0, hit.fullEntry.length - hit.logicalEntry.length);
          try {
            const mcmetaBuf = await readZipEntry(rec.meta.path, `${prefix}pack.mcmeta`, { maxBytes: 64 * 1024, signal });
            packFormat = parsePackMcmeta(mcmetaBuf.toString('utf8')).packFormat;
          } catch {}
          const { parsed, syntaxNote } = parseJsonLenient(buf, hit.logicalEntry);
          const tag = query.isTag ? extractTagFields(parsed) : undefined;
          layers.push({
            sourceKind: 'builtin_pack',
            sourceName: hit.packName,
            sourcePath: `${rec.meta.path}!/${prefix.replace(/\/$/, '')}`,
            entryPath: hit.logicalEntry,
            orderIndex: null,
            enabled: true,
            sha256: sha256Buffer(buf),
            size: buf.length,
            packFormat,
            ...(tag ? { replace: tag.replace, tagValues: tag.tagValues } : {}),
            syntaxNote,
          });
        } catch (error: any) {
          notes.push(`Could not read builtin pack entry ${hit.fullEntry} from ${rec.meta.fileName}: ${String(error?.message || error)}`);
        }
      }
    }
  }

  // 3. Scan resourcepacks/ (assets) or datapacks/ & global/openloader/kubejs data (data)
  let optionsPackOrder: string[] | null = null;
  if (query.domain === 'assets') {
    const optPath = join(targetRoot, 'options.txt');
    if (existsSync(optPath)) {
      try {
        optionsPackOrder = parseOptionsResourcePacks(await readFile(optPath, 'utf8'));
      } catch {}
    }
    const rpLayers = await inspectPackFolderOrZip(join(targetRoot, 'resourcepacks'), 'resource_pack', query.candidatePaths, notes, signal);
    layers.push(...rpLayers);
  } else {
    const dataDirs = [
      join(targetRoot, 'datapacks'),
      join(targetRoot, 'global_packs', 'required_data'),
      join(targetRoot, 'openloader', 'data'),
    ];
    for (const d of dataDirs) {
      const dpLayers = await inspectPackFolderOrZip(d, 'data_pack', query.candidatePaths, notes, signal);
      layers.push(...dpLayers);
    }
    // Check kubejs/data directly if present
    const kubeData = join(targetRoot, 'kubejs');
    if (existsSync(join(kubeData, 'data'))) {
      for (const cand of query.candidatePaths) {
        const full = join(kubeData, cand);
        const confined = await isConfinedRealPath(kubeData, full);
        if (!confined) continue;
        try {
          const fst = await stat(confined);
          if (!fst.isFile() || fst.size > 2 * 1024 * 1024) continue;
          const buf = await readFile(confined);
          const { parsed, syntaxNote } = parseJsonLenient(buf, cand);
          const tag = query.isTag ? extractTagFields(parsed) : undefined;
          layers.push({
            sourceKind: 'data_pack',
            sourceName: 'kubejs',
            sourcePath: kubeData,
            entryPath: cand,
            orderIndex: null,
            enabled: true,
            sha256: sha256Buffer(buf),
            size: buf.length,
            packFormat: null,
            ...(tag ? { replace: tag.replace, tagValues: tag.tagValues } : {}),
            syntaxNote,
          });
          break;
        } catch {}
      }
    }
  }

  // 4. Static scan for programmatic resource hooks (modRoot Java sources + matched mod JARs)
  for (const srcRoot of [targetIdentity.kind === 'mod_repo' ? targetRoot : null, modRoot]) {
    if (!srcRoot) continue;
    const found = await scanJavaSourceHooks(srcRoot, signal);
    if (found.hasPackPositionTop) hasPackPositionTop = true;
    programmaticHooks.push(...found.hooks);
  }
  for (const jarPath of matchedJarPaths) {
    const found = await scanJarProgrammaticHooks(jarPath, signal);
    if (found.hasPackPositionTop) hasPackPositionTop = true;
    programmaticHooks.push(...found.hooks);
  }

  // 5. Establish authoritative layer ordering (NEVER fabricate order when unknown!)
  let orderSource: ResourceResolution['orderSource'] = 'unknown';
  let orderedLayers: ResourceLayerEntry[] = [...layers];
  let winner: ResourceLayerEntry | null = null;

  const hasExternalDataPacks = layers.some(l => l.sourceKind === 'data_pack');
  const hasExternalResourcePacks = layers.some(l => l.sourceKind === 'resource_pack');

  if (layers.length === 0) {
    orderSource = targetIdentity.kind === 'resource_pack' || targetIdentity.kind === 'data_pack' ? 'pack_default' : 'unknown';
    notes.push(`No layer in ${basename(targetRoot)} supplies ${query.normalizedPath}.`);
  } else if (layers.length === 1 && !hasExternalDataPacks && !(query.domain === 'assets' && hasExternalResourcePacks && !optionsPackOrder)) {
    orderedLayers[0] = { ...orderedLayers[0], orderIndex: 0, enabled: true };
    orderSource = 'pack_default';
    winner = orderedLayers[0];
  } else if (query.domain === 'assets') {
    if (optionsPackOrder) {
      orderSource = 'options_txt';
      const modIdx = optionsPackOrder.findIndex(p => p === 'mod_resources' || p === 'fabric' || p === 'vanilla');
      const baseModOrder = modIdx >= 0 ? modIdx : 0;
      const scored = orderedLayers.map((layer) => {
        if (layer.sourceKind === 'resource_pack') {
          const idx = optionsPackOrder!.findIndex(p => p === `file/${layer.sourceName}` || p === layer.sourceName);
          return { ...layer, enabled: idx >= 0, orderIndex: idx >= 0 ? idx : null };
        }
        if (layer.sourceKind === 'builtin_pack') {
          const idx = optionsPackOrder!.findIndex(p => p.includes(layer.sourceName));
          return { ...layer, enabled: idx >= 0 ? true : true, orderIndex: idx >= 0 ? idx : (hasPackPositionTop ? optionsPackOrder!.length + 1 : baseModOrder + 1) };
        }
        return { ...layer, enabled: true, orderIndex: baseModOrder };
      });
      scored.sort((a, b) => (a.orderIndex ?? -1) - (b.orderIndex ?? -1));
      orderedLayers = scored;
      const enabled = scored.filter(l => l.enabled === true && l.orderIndex !== null);
      winner = enabled.length ? enabled[enabled.length - 1] : null;
    } else if (targetIdentity.kind === 'resource_pack' && layers.length === 1) {
      orderedLayers[0] = { ...orderedLayers[0], orderIndex: 0, enabled: true };
      orderSource = 'pack_default';
      winner = orderedLayers[0];
    } else {
      orderSource = 'unknown';
      winner = null;
      notes.push('options.txt resourcePacks order is unavailable; cannot determine winning resource pack layer without guessing.');
    }
  } else {
    // domain === 'data'
    if (hasExternalDataPacks) {
      // Without reading world level.dat enabled datapacks list, external datapack order is unknown! (T-02 c)
      orderSource = 'unknown';
      winner = null;
      notes.push('World datapack load order is unknown (level.dat not inspected); listing all candidate layers without fabricating a winner.');
    } else {
      const hasBuiltin = layers.some(l => l.sourceKind === 'builtin_pack');
      const modLayers = layers.filter(l => l.sourceKind === 'mod_jar' || l.sourceKind === 'workspace_source');
      const builtinLayers = layers.filter(l => l.sourceKind === 'builtin_pack');
      if (hasBuiltin && builtinLayers.length === 1 && modLayers.length >= 1 && (hasPackPositionTop || modLayers.length === 1)) {
        // Mod default layer(s) below embedded builtin_pack (Pack.Position.TOP) (T-02 a)
        orderSource = 'pack_default';
        orderedLayers = [
          ...modLayers.map((l, i) => ({ ...l, orderIndex: i, enabled: true })),
          ...builtinLayers.map((l, i) => ({ ...l, orderIndex: modLayers.length + i, enabled: true })),
        ];
        winner = orderedLayers[orderedLayers.length - 1];
      } else if (modLayers.length > 1 && !hasBuiltin) {
        // Multiple distinct mod JARs supplying the same data resource without explicit order:
        // For additive tags with replace:false, order does not fabricate a winner for full-file override,
        // wait: if all layers are tags with replace:false, merging is order-independent (set union)!
        if (query.isTag && modLayers.every(l => l.replace === false)) {
          orderSource = 'pack_default';
          orderedLayers = modLayers.map((l, i) => ({ ...l, orderIndex: i, enabled: true }));
          winner = orderedLayers[orderedLayers.length - 1];
        } else {
          orderSource = 'unknown';
          winner = null;
          notes.push('Multiple mod JARs supply this data file without an authoritative datapack order; refusing to guess winner.');
        }
      } else {
        orderSource = 'unknown';
        winner = null;
        notes.push('Multiple data layers supply this identifier with undetermined priority order.');
      }
    }
  }

  // 6. Compute merged tag values when isTag && orderSource !== 'unknown' (T-02 b)
  let mergedTagValues: string[] | null = null;
  if (query.isTag && orderSource !== 'unknown' && orderedLayers.length > 0) {
    let acc: string[] = [];
    for (const layer of orderedLayers) {
      if (layer.enabled === false) continue;
      const vals = layer.tagValues || [];
      if (layer.replace === true) {
        acc = [...vals];
      } else {
        for (const v of vals) {
          if (!acc.includes(v)) acc.push(v);
        }
      }
    }
    mergedTagValues = acc;
  }

  // 7. Compute confidence & runtime check hint
  let confidence: ResourceResolution['confidence'];
  let runtimeCheckHint: string | null = null;
  if (orderSource === 'unknown') {
    confidence = 'unknown';
    runtimeCheckHint = query.domain === 'data'
      ? 'Verify live world datapack order with `/datapack list enabled` in-game.'
      : 'Check `options.txt` (`resourcePacks:[...]`) or active Resource Packs screen in-game.';
  } else if (programmaticHooks.length > 0) {
    confidence = 'partial_static';
    const hookKinds = [...new Set(programmaticHooks.map(h => h.kind))].join(', ');
    runtimeCheckHint = `Detected programmatic resource hook(s) (${hookKinds}); confirm final runtime state after \`/reload\` in an isolated test world.`;
  } else {
    confidence = 'verified_static';
  }

  const packFormatWarnings = checkPackFormatWarnings(targetIdentity.mcVersion, query.domain, orderedLayers);

  return {
    schema: 1,
    checkedAt: Date.now(),
    targetRoot,
    resourceId: params.resourceId,
    namespace: query.namespace,
    domain: query.domain,
    normalizedPath: query.normalizedPath,
    isTag: query.isTag,
    semantics: query.isTag ? 'merge' : 'override',
    orderSource,
    confidence,
    winner,
    layers: orderedLayers,
    mergedTagValues,
    programmaticHooks,
    packFormatWarnings,
    runtimeCheckHint,
    notes,
  };
}
