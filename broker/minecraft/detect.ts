/**
 * Lazy, structural-marker-only Minecraft target recognizer and JAR metadata inspector.
 *
 * Guarantees (PAL_Minecraft_Plan.md §3.2 & PAL_Minecraft_Verification.md T-04, T-11, Holdout 3):
 *  - ZERO Gradle invocations, ZERO JVM spawns, ZERO network access, ZERO filesystem writes.
 *  - Recognizes Forge (1.19.2/1.20.1), NeoForge (1.21.1 & 26.x), Fabric, Quilt, multi-module
 *    mod repos, CurseForge / Modrinth / Prism / MultiMC instances, standalone resource & data
 *    packs, and `.mrpack` / CurseForge export `.zip` archives.
 *  - Non-Minecraft folders (even if READMEs or chat mention "Minecraft" or "Forge") always
 *    return `kind: 'general_folder', loader: 'unknown', confidence: 'none'`.
 */
import { existsSync, readdirSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import type { JarModMetadata, LoaderKind, ModSubproject, TargetIdentity } from './types.ts';
import { readZipEntries, sha256File, ZipSecurityError } from './zip-reader.ts';

const AUXILIARY_JAR_PATTERNS: { suffix: RegExp; reason: string }[] = [
  { suffix: /-sources\.jar$/i, reason: 'sources jar' },
  { suffix: /-javadoc\.jar$/i, reason: 'javadoc jar' },
  { suffix: /-api\.jar$/i, reason: 'api jar' },
  { suffix: /-slim\.jar$/i, reason: 'slim jar' },
  { suffix: /-dev\.jar$/i, reason: 'dev jar' },
  { suffix: /-shadow-dev\.jar$/i, reason: 'shadow-dev jar' },
  { suffix: /-all-dev\.jar$/i, reason: 'all-dev jar' },
  { suffix: /-smoketest\.jar$/i, reason: 'smoketest jar' },
  { suffix: /-runtime-probe\.jar$/i, reason: 'runtime-probe jar' },
  { suffix: /-runtime-test\.jar$/i, reason: 'runtime-test jar' },
  { suffix: /-test\.jar$/i, reason: 'test jar' },
];

export function classifyAuxiliaryJar(fileName: string): { isAuxiliary: boolean; reason: string | null } {
  for (const { suffix, reason } of AUXILIARY_JAR_PATTERNS) {
    if (suffix.test(fileName)) return { isAuxiliary: true, reason };
  }
  return { isAuxiliary: false, reason: null };
}

async function readTextBounded(filePath: string, maxBytes = 512 * 1024): Promise<string | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size > maxBytes) return null;
    return await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

/** Parses Java `.properties` key=value pairs (ignoring comments). */
export function parseGradleProperties(content: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const eq = line.search(/[=:]/);
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (key) props[key] = val;
  }
  return props;
}

/** Parses `[versions]` entries from `gradle/libs.versions.toml`. */
export function parseVersionCatalog(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  let inVersions = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (line.startsWith('[')) {
      inVersions = line === '[versions]';
      continue;
    }
    if (!inVersions) continue;
    const match = /^([A-Za-z0-9_.-]+)\s*=\s*"([^"]*)"/.exec(line);
    if (match) out[match[1]] = match[2];
  }
  return out;
}

/** Resolves `${prop}` / `${file.jarVersion}` placeholders from gradle.properties + libs.versions.toml. */
function resolvePlaceholder(value: string | null | undefined, props: Record<string, string>): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const resolved = trimmed.replace(/\$\{([^}]+)\}/g, (_m, key: string) => {
    const k = key.trim();
    if (k in props) return props[k];
    const snake = k.replace(/[.-]/g, '_');
    if (snake in props) return props[snake];
    return `\${${k}}`;
  });
  return resolved;
}

/** Lightweight TOML parser specifically for `mods.toml` / `neoforge.mods.toml` metadata. */
export function parseModsToml(content: string): {
  modIds: string[];
  version: string | null;
  displayName: string | null;
  mcVersionRange: string | null;
  isNeoForge: boolean;
  optionalDeps: string[];
} {
  const modIds: string[] = [];
  const optionalDeps: string[] = [];
  let version: string | null = null;
  let displayName: string | null = null;
  let mcVersionRange: string | null = null;
  let isNeoForge = false;
  let section = '';
  let currentDep: { modId: string; optional: boolean } | null = null;

  const flushDep = () => {
    if (currentDep && currentDep.optional && currentDep.modId) {
      const lower = currentDep.modId.toLowerCase();
      if (!['minecraft', 'forge', 'neoforge', 'java'].includes(lower)) {
        optionalDeps.push(currentDep.modId);
      }
    }
    currentDep = null;
  };

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (line.startsWith('[[') && line.endsWith(']]')) {
      flushDep();
      section = line.slice(2, -2).trim();
      if (section.startsWith('dependencies')) currentDep = { modId: '', optional: false };
      continue;
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      flushDep();
      section = line.slice(1, -1).trim();
      continue;
    }
    const match = /^([A-Za-z0-9_.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/.exec(line);
    if (!match) continue;
    const key = match[1];
    const val = match[2] ?? match[3] ?? match[4] ?? '';

    if (key === 'modLoader' && /neoforge/i.test(val)) isNeoForge = true;
    if (section === 'mods') {
      if (key === 'modId' && val) modIds.push(val);
      if (key === 'version' && !version && val) version = val;
      if (key === 'displayName' && !displayName && val) displayName = val;
    } else if (section.startsWith('dependencies')) {
      if (!currentDep) currentDep = { modId: '', optional: false };
      if (key === 'modId') {
        currentDep.modId = val;
        if (val.toLowerCase() === 'neoforge') isNeoForge = true;
      } else if (key === 'mandatory' && val.toLowerCase() === 'false') {
        currentDep.optional = true;
      } else if (key === 'type' && val.toLowerCase() === 'optional') {
        currentDep.optional = true;
      } else if (key === 'versionRange' && currentDep.modId.toLowerCase() === 'minecraft' && !mcVersionRange) {
        mcVersionRange = val;
      }
    }
  }
  flushDep();
  return { modIds: [...new Set(modIds)], version, displayName, mcVersionRange, isNeoForge, optionalDeps: [...new Set(optionalDeps)] };
}

/** Parses `META-INF/MANIFEST.MF` headers (with line-continuation unfolding). */
export function parseManifestMf(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  const unfolded = content.replace(/\r?\n[ \t]+/g, '');
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

/** Parses `pack.mcmeta` leniently (tolerates trailing commas / comments). */
export function parsePackMcmeta(content: string): { packFormat: number | null; description: string | null } {
  try {
    const clean = content
      .replace(/^\uFEFF/, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1')
      .replace(/,\s*([}\]])/g, '$1');
    const parsed = JSON.parse(clean);
    const pack = parsed?.pack || {};
    const fmt = typeof pack.pack_format === 'number'
      ? Math.trunc(pack.pack_format)
      : Array.isArray(pack.min_format) && typeof pack.min_format[0] === 'number'
        ? Math.trunc(pack.min_format[0])
        : typeof pack.min_format === 'number'
          ? Math.trunc(pack.min_format)
          : null;
    const desc = typeof pack.description === 'string'
      ? pack.description
      : typeof pack.description?.text === 'string'
        ? pack.description.text
        : null;
    return { packFormat: fmt, description: desc };
  } catch {
    return { packFormat: null, description: null };
  }
}

/** Parses a mod JAR's metadata & SHA-256 without loading the full archive into memory. */
export async function inspectJarMetadata(jarPath: string, signal?: AbortSignal): Promise<JarModMetadata> {
  const fileName = basename(jarPath);
  const aux = classifyAuxiliaryJar(fileName);
  const hashed = await sha256File(jarPath, signal);
  const meta: JarModMetadata = {
    path: jarPath,
    fileName,
    size: hashed.size,
    mtimeMs: hashed.mtimeMs,
    sha256: hashed.sha256,
    loader: 'unknown',
    modIds: [],
    primaryModId: null,
    version: null,
    displayName: null,
    mcVersionRange: null,
    packFormat: null,
    hasBuiltinPacks: [],
    isAuxiliary: aux.isAuxiliary,
    auxiliaryReason: aux.reason,
  };

  try {
    const { entries, contents } = await readZipEntries(
      jarPath,
      entry =>
        entry.name === 'META-INF/neoforge.mods.toml' ||
        entry.name === 'META-INF/mods.toml' ||
        entry.name === 'fabric.mod.json' ||
        entry.name === 'quilt.mod.json' ||
        entry.name === 'META-INF/MANIFEST.MF' ||
        entry.name === 'pack.mcmeta',
      { maxBytes: 512 * 1024, maxEntries: 12, signal },
    );

    // Detect embedded builtin packs (`builtin_packs/<name>/pack.mcmeta` or `resourcepacks/<name>/pack.mcmeta`)
    const builtinSet = new Set<string>();
    for (const entry of entries) {
      const m = /^(?:builtin_packs|resourcepacks|datapacks)\/([^/]+)\/pack\.mcmeta$/.exec(entry.name);
      if (m) builtinSet.add(m[1]);
    }
    meta.hasBuiltinPacks = [...builtinSet].sort();

    const manifestBuf = contents.get('META-INF/MANIFEST.MF');
    const manifest = manifestBuf ? parseManifestMf(manifestBuf.toString('utf8')) : {};
    const manifestVersion = manifest['Implementation-Version'] || manifest['Specification-Version'] || null;

    if (contents.has('META-INF/neoforge.mods.toml')) {
      const parsed = parseModsToml(contents.get('META-INF/neoforge.mods.toml')!.toString('utf8'));
      meta.loader = 'neoforge';
      meta.modIds = parsed.modIds;
      meta.primaryModId = parsed.modIds[0] || null;
      meta.displayName = parsed.displayName;
      meta.mcVersionRange = parsed.mcVersionRange;
      meta.version = parsed.version === '${file.jarVersion}' ? manifestVersion : (parsed.version || manifestVersion);
    } else if (contents.has('META-INF/mods.toml')) {
      const parsed = parseModsToml(contents.get('META-INF/mods.toml')!.toString('utf8'));
      meta.loader = parsed.isNeoForge ? 'neoforge' : 'forge';
      meta.modIds = parsed.modIds;
      meta.primaryModId = parsed.modIds[0] || null;
      meta.displayName = parsed.displayName;
      meta.mcVersionRange = parsed.mcVersionRange;
      meta.version = parsed.version === '${file.jarVersion}' ? manifestVersion : (parsed.version || manifestVersion);
    } else if (contents.has('fabric.mod.json')) {
      try {
        const parsed = JSON.parse(contents.get('fabric.mod.json')!.toString('utf8'));
        meta.loader = 'fabric';
        if (typeof parsed.id === 'string' && parsed.id) meta.modIds = [parsed.id];
        meta.primaryModId = meta.modIds[0] || null;
        meta.version = typeof parsed.version === 'string' ? parsed.version : manifestVersion;
        meta.displayName = typeof parsed.name === 'string' ? parsed.name : null;
        if (typeof parsed.depends?.minecraft === 'string') meta.mcVersionRange = parsed.depends.minecraft;
      } catch {}
    } else if (contents.has('quilt.mod.json')) {
      try {
        const parsed = JSON.parse(contents.get('quilt.mod.json')!.toString('utf8'));
        meta.loader = 'quilt';
        const q = parsed.quilt_loader || {};
        if (typeof q.id === 'string' && q.id) meta.modIds = [q.id];
        meta.primaryModId = meta.modIds[0] || null;
        meta.version = typeof q.version === 'string' ? q.version : manifestVersion;
        meta.displayName = typeof q.metadata?.name === 'string' ? q.metadata.name : null;
      } catch {}
    }

    if (contents.has('pack.mcmeta')) {
      meta.packFormat = parsePackMcmeta(contents.get('pack.mcmeta')!.toString('utf8')).packFormat;
    }
  } catch (error: any) {
    if (error?.name === 'AbortError' || signal?.aborted) throw error;
    meta.zipError = error instanceof ZipSecurityError ? `${error.code}: ${error.message}` : String(error?.message || error);
  }

  return meta;
}

function detectLoaderFromGradleText(text: string): { loader: LoaderKind; notes: string[] } {
  const notes: string[] = [];
  const hasNeo = /net\.neoforged\.(moddev|gradle)|neoforge|neo_version|neoforge_version/i.test(text);
  const hasForge = /net\.minecraftforge\.gradle|forgegradle|forge_version|minecraftforge/i.test(text);
  const hasFabric = /fabric-loom|net\.fabricmc|fabric_version|loader_version/i.test(text);
  const hasQuilt = /org\.quiltmc\.loom|quilt_loader/i.test(text);
  const hasArchitectury = /architectury-plugin|dev\.architectury/i.test(text);
  if (hasArchitectury) notes.push('Architectury multi-loader build markers detected');
  const count = [hasNeo, hasForge, hasFabric, hasQuilt].filter(Boolean).length;
  if (count > 1) return { loader: 'mixed', notes };
  if (hasNeo) return { loader: 'neoforge', notes };
  if (hasForge) return { loader: 'forge', notes };
  if (hasFabric) return { loader: 'fabric', notes };
  if (hasQuilt) return { loader: 'quilt', notes };
  return { loader: 'unknown', notes };
}

function parseJavaVersion(buildText: string, props: Record<string, string>): number | null {
  for (const key of ['java_version', 'javaVersion', 'minecraft_java']) {
    const n = Number(props[key]);
    if (Number.isInteger(n) && n >= 8 && n <= 30) return n;
  }
  const m = /JavaLanguageVersion\.of\(\s*(\d{1,2})\s*\)|sourceCompatibility\s*=\s*(?:JavaVersion\.VERSION_)?(\d{1,2})/i.exec(buildText);
  if (m) {
    const n = Number(m[1] || m[2]);
    if (Number.isInteger(n) && n >= 8 && n <= 30) return n;
  }
  return null;
}

async function inspectModMetadataDir(
  dirPath: string,
  props: Record<string, string>,
): Promise<{
  loader: LoaderKind;
  modIds: string[];
  displayName: string | null;
  version: string | null;
  packFormat: number | null;
  markers: string[];
  optionalDeps: string[];
}> {
  const resDir = join(dirPath, 'src', 'main', 'resources');
  const markers: string[] = [];
  let loader: LoaderKind = 'unknown';
  const modIds: string[] = [];
  const optionalDeps: string[] = [];
  let displayName: string | null = null;
  let version: string | null = null;
  let packFormat: number | null = null;

  const neoToml = await readTextBounded(join(resDir, 'META-INF', 'neoforge.mods.toml'));
  if (neoToml) {
    markers.push('META-INF/neoforge.mods.toml');
    const parsed = parseModsToml(neoToml);
    loader = 'neoforge';
    modIds.push(...parsed.modIds.map(id => resolvePlaceholder(id, props) || id));
    optionalDeps.push(...parsed.optionalDeps);
    displayName = resolvePlaceholder(parsed.displayName, props);
    version = resolvePlaceholder(parsed.version, props);
  }

  const forgeToml = await readTextBounded(join(resDir, 'META-INF', 'mods.toml'));
  if (forgeToml) {
    markers.push('META-INF/mods.toml');
    const parsed = parseModsToml(forgeToml);
    if (loader === 'unknown') loader = parsed.isNeoForge ? 'neoforge' : 'forge';
    modIds.push(...parsed.modIds.map(id => resolvePlaceholder(id, props) || id));
    optionalDeps.push(...parsed.optionalDeps);
    if (!displayName) displayName = resolvePlaceholder(parsed.displayName, props);
    if (!version) version = resolvePlaceholder(parsed.version, props);
  }

  const fabricJson = await readTextBounded(join(resDir, 'fabric.mod.json'));
  if (fabricJson) {
    markers.push('fabric.mod.json');
    try {
      const parsed = JSON.parse(fabricJson);
      if (loader === 'unknown') loader = 'fabric';
      else loader = 'mixed';
      if (typeof parsed.id === 'string' && parsed.id) modIds.push(resolvePlaceholder(parsed.id, props) || parsed.id);
      if (parsed.suggests && typeof parsed.suggests === 'object') {
        optionalDeps.push(...Object.keys(parsed.suggests));
      }
      if (!displayName && typeof parsed.name === 'string') displayName = resolvePlaceholder(parsed.name, props);
      if (!version && typeof parsed.version === 'string') version = resolvePlaceholder(parsed.version, props);
    } catch {}
  }

  const quiltJson = await readTextBounded(join(resDir, 'quilt.mod.json'));
  if (quiltJson) {
    markers.push('quilt.mod.json');
    try {
      const parsed = JSON.parse(quiltJson);
      if (loader === 'unknown') loader = 'quilt';
      else loader = 'mixed';
      const q = parsed.quilt_loader || {};
      if (typeof q.id === 'string' && q.id) modIds.push(resolvePlaceholder(q.id, props) || q.id);
      if (!displayName && typeof q.metadata?.name === 'string') displayName = resolvePlaceholder(q.metadata.name, props);
      if (!version && typeof q.version === 'string') version = resolvePlaceholder(q.version, props);
    } catch {}
  }

  const packMcmeta = await readTextBounded(join(resDir, 'pack.mcmeta'));
  if (packMcmeta) {
    packFormat = parsePackMcmeta(packMcmeta).packFormat;
  }

  return { loader, modIds: [...new Set(modIds)], displayName, version, packFormat, markers, optionalDeps: [...new Set(optionalDeps)] };
}

/**
 * Inspects a directory or pack archive (`.mrpack`, `.zip`) strictly using structural markers.
 * Never spawns Gradle/JVM and never writes anything to disk.
 */
export async function detectMinecraftTarget(rawTargetPath: string, signal?: AbortSignal): Promise<TargetIdentity> {
  signal?.throwIfAborted();
  const rootPath = await realpath(rawTargetPath);
  const info = await stat(rootPath);

  const empty: TargetIdentity = {
    schema: 1,
    rootPath,
    kind: 'general_folder',
    loader: 'unknown',
    loaderVersion: null,
    mcVersion: null,
    modId: null,
    modIds: [],
    displayName: null,
    version: null,
    packFormat: null,
    javaVersion: null,
    subprojects: [],
    markers: [],
    confidence: 'none',
    notes: [],
  };

  // 1. Archive file (.mrpack / CurseForge export .zip / standalone resource/data pack .zip)
  if (info.isFile()) {
    const ext = extname(rootPath).toLowerCase();
    if (ext !== '.mrpack' && ext !== '.zip') return empty;
    try {
      const { entries, contents } = await readZipEntries(
        rootPath,
        e => e.name === 'modrinth.index.json' || e.name === 'manifest.json' || e.name === 'pack.mcmeta',
        { maxBytes: 1024 * 1024, maxEntries: 4, signal },
      );
      if (contents.has('modrinth.index.json')) {
        const idx = JSON.parse(contents.get('modrinth.index.json')!.toString('utf8'));
        const deps = idx.dependencies || {};
        const loader: LoaderKind = deps.neoforge ? 'neoforge' : deps.forge ? 'forge' : deps['fabric-loader'] ? 'fabric' : deps['quilt-loader'] ? 'quilt' : 'unknown';
        const loaderVersion = deps.neoforge || deps.forge || deps['fabric-loader'] || deps['quilt-loader'] || null;
        return {
          ...empty,
          kind: 'pack_archive',
          loader,
          loaderVersion: typeof loaderVersion === 'string' ? loaderVersion : null,
          mcVersion: typeof deps.minecraft === 'string' ? deps.minecraft : null,
          displayName: typeof idx.name === 'string' ? idx.name : basename(rootPath),
          version: typeof idx.versionId === 'string' ? idx.versionId : null,
          markers: ['modrinth.index.json'],
          confidence: 'verified',
          notes: [`Modrinth .mrpack archive (${Array.isArray(idx.files) ? idx.files.length : 0} declared files)`],
        };
      }
      if (contents.has('manifest.json')) {
        const manifest = JSON.parse(contents.get('manifest.json')!.toString('utf8'));
        if (manifest?.minecraft && Array.isArray(manifest?.minecraft?.modLoaders)) {
          const primaryLoader = String(manifest.minecraft.modLoaders.find((l: any) => l?.primary)?.id || manifest.minecraft.modLoaders[0]?.id || '');
          const loader: LoaderKind = primaryLoader.startsWith('neoforge-') ? 'neoforge'
            : primaryLoader.startsWith('forge-') ? 'forge'
              : primaryLoader.startsWith('fabric-') ? 'fabric'
                : primaryLoader.startsWith('quilt-') ? 'quilt' : 'unknown';
          const loaderVersion = primaryLoader.includes('-') ? primaryLoader.slice(primaryLoader.indexOf('-') + 1) : null;
          return {
            ...empty,
            kind: 'pack_archive',
            loader,
            loaderVersion,
            mcVersion: typeof manifest.minecraft.version === 'string' ? manifest.minecraft.version : null,
            displayName: typeof manifest.name === 'string' ? manifest.name : basename(rootPath),
            version: typeof manifest.version === 'string' ? manifest.version : null,
            markers: ['manifest.json'],
            confidence: 'verified',
            notes: [`CurseForge export archive (${Array.isArray(manifest.files) ? manifest.files.length : 0} declared mods)`],
          };
        }
      }
      if (contents.has('pack.mcmeta')) {
        const pack = parsePackMcmeta(contents.get('pack.mcmeta')!.toString('utf8'));
        const hasAssets = entries.some(e => e.name.startsWith('assets/'));
        const hasData = entries.some(e => e.name.startsWith('data/'));
        return {
          ...empty,
          kind: hasData && !hasAssets ? 'data_pack' : 'resource_pack',
          loader: 'vanilla',
          displayName: pack.description || basename(rootPath),
          packFormat: pack.packFormat,
          markers: ['pack.mcmeta', ...(hasAssets ? ['assets/'] : []), ...(hasData ? ['data/'] : [])],
          confidence: 'verified',
          notes: [],
        };
      }
    } catch (error: any) {
      if (signal?.aborted) throw error;
      return { ...empty, notes: [`Archive could not be inspected safely: ${String(error?.message || error)}`] };
    }
    return empty;
  }

  if (!info.isDirectory()) return empty;

  // 2. Check CurseForge / Modrinth / Prism / MultiMC modpack instance markers
  const cfInstanceText = await readTextBounded(join(rootPath, 'minecraftinstance.json'), 4 * 1024 * 1024);
  if (cfInstanceText) {
    try {
      const cf = JSON.parse(cfInstanceText);
      const loaderName = String(cf.baseModLoader?.name || cf.baseModLoader?.forgeVersion || '');
      const loader: LoaderKind = /neoforge/i.test(loaderName) ? 'neoforge'
        : /forge/i.test(loaderName) ? 'forge'
          : /fabric/i.test(loaderName) ? 'fabric'
            : /quilt/i.test(loaderName) ? 'quilt' : 'unknown';
      const loaderVersion = typeof cf.baseModLoader?.forgeVersion === 'string'
        ? cf.baseModLoader.forgeVersion
        : loaderName.includes('-') ? loaderName.slice(loaderName.indexOf('-') + 1) : null;
      const mcVersion = typeof cf.gameVersion === 'string' ? cf.gameVersion
        : typeof cf.baseModLoader?.minecraftVersion === 'string' ? cf.baseModLoader.minecraftVersion : null;
      const addonCount = Array.isArray(cf.installedAddons) ? cf.installedAddons.length : null;
      return {
        ...empty,
        kind: 'modpack_instance',
        loader,
        loaderVersion,
        mcVersion,
        displayName: typeof cf.name === 'string' ? cf.name : basename(rootPath),
        version: typeof cf.installedModpack?.installedFile?.displayName === 'string' ? cf.installedModpack.installedFile.displayName : null,
        markers: ['minecraftinstance.json', ...(existsSync(join(rootPath, 'mods')) ? ['mods/'] : [])],
        confidence: 'verified',
        notes: addonCount !== null ? [`CurseForge instance (${addonCount} tracked addons)`] : ['CurseForge instance'],
      };
    } catch {
      return {
        ...empty,
        kind: 'modpack_instance',
        displayName: basename(rootPath),
        markers: ['minecraftinstance.json'],
        confidence: 'partial',
        notes: ['minecraftinstance.json present but could not be parsed cleanly'],
      };
    }
  }

  // Prism / MultiMC (`mmc-pack.json` + `instance.cfg`) or Modrinth app (`profile.json` + `mods/`)
  const mmcPackText = await readTextBounded(join(rootPath, 'mmc-pack.json'));
  if (mmcPackText) {
    try {
      const mmc = JSON.parse(mmcPackText);
      const comps: any[] = Array.isArray(mmc.components) ? mmc.components : [];
      const mc = comps.find(c => c.uid === 'net.minecraft');
      const neo = comps.find(c => c.uid === 'net.neoforged');
      const forge = comps.find(c => c.uid === 'net.minecraftforge');
      const fabric = comps.find(c => c.uid === 'net.fabricmc.fabric-loader');
      const quilt = comps.find(c => c.uid === 'org.quiltmc.quilt-loader');
      const loader: LoaderKind = neo ? 'neoforge' : forge ? 'forge' : fabric ? 'fabric' : quilt ? 'quilt' : 'vanilla';
      const loaderVersion = (neo || forge || fabric || quilt)?.version || null;
      return {
        ...empty,
        kind: 'modpack_instance',
        loader,
        loaderVersion,
        mcVersion: mc?.version || null,
        displayName: basename(rootPath),
        markers: ['mmc-pack.json'],
        confidence: 'verified',
        notes: ['Prism/MultiMC instance'],
      };
    } catch {}
  }

  const profileText = await readTextBounded(join(rootPath, 'profile.json'));
  if (profileText && existsSync(join(rootPath, 'mods'))) {
    try {
      const prof = JSON.parse(profileText);
      if (typeof prof.game_version === 'string' || typeof prof.loader === 'string') {
        const l = String(prof.loader || '').toLowerCase();
        const loader: LoaderKind = l.includes('neoforge') ? 'neoforge' : l.includes('forge') ? 'forge' : l.includes('fabric') ? 'fabric' : l.includes('quilt') ? 'quilt' : 'unknown';
        return {
          ...empty,
          kind: 'modpack_instance',
          loader,
          loaderVersion: typeof prof.loader_version === 'string' ? prof.loader_version : null,
          mcVersion: typeof prof.game_version === 'string' ? prof.game_version : null,
          displayName: typeof prof.name === 'string' ? prof.name : basename(rootPath),
          markers: ['profile.json', 'mods/'],
          confidence: 'verified',
          notes: ['Modrinth instance'],
        };
      }
    } catch {}
  }

  // Generic instance layout: mods/ + (config/ or options.txt) without build.gradle
  const hasGradleBuild = existsSync(join(rootPath, 'build.gradle')) || existsSync(join(rootPath, 'build.gradle.kts')) || existsSync(join(rootPath, 'settings.gradle')) || existsSync(join(rootPath, 'settings.gradle.kts'));
  if (!hasGradleBuild && existsSync(join(rootPath, 'mods')) && (existsSync(join(rootPath, 'config')) || existsSync(join(rootPath, 'options.txt')))) {
    return {
      ...empty,
      kind: 'modpack_instance',
      displayName: basename(rootPath),
      markers: ['mods/', ...(existsSync(join(rootPath, 'config')) ? ['config/'] : []), ...(existsSync(join(rootPath, 'options.txt')) ? ['options.txt'] : [])],
      confidence: 'partial',
      notes: ['Generic Minecraft instance layout (no launcher manifest found)'],
    };
  }

  // 3. Mod repository (Gradle + mod descriptor markers)
  const propsText = await readTextBounded(join(rootPath, 'gradle.properties'));
  const catalogText = await readTextBounded(join(rootPath, 'gradle', 'libs.versions.toml'));
  const buildText = (await readTextBounded(join(rootPath, 'build.gradle'))) || (await readTextBounded(join(rootPath, 'build.gradle.kts'))) || '';
  const settingsText = (await readTextBounded(join(rootPath, 'settings.gradle'))) || (await readTextBounded(join(rootPath, 'settings.gradle.kts'))) || '';
  const props: Record<string, string> = {
    ...(catalogText ? parseVersionCatalog(catalogText) : {}),
    ...(propsText ? parseGradleProperties(propsText) : {}),
  };

  const rootMeta = await inspectModMetadataDir(rootPath, props);
  const subprojects: ModSubproject[] = [];

  // Scan top-level subprojects (Architectury / multi-loader / multi-version repos)
  if (hasGradleBuild) {
    const dirEntries = await readdir(rootPath, { withFileTypes: true }).catch(() => []);
    for (const entry of dirEntries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || ['build', 'run', 'runs', 'gradle', 'node_modules'].includes(entry.name)) continue;
      const subDir = join(rootPath, entry.name);
      const subPropsText = await readTextBounded(join(subDir, 'gradle.properties'));
      const subProps = subPropsText ? { ...props, ...parseGradleProperties(subPropsText) } : props;
      const subMeta = await inspectModMetadataDir(subDir, subProps);
      const subBuild = (await readTextBounded(join(subDir, 'build.gradle'))) || (await readTextBounded(join(subDir, 'build.gradle.kts'))) || '';
      const subGradleLoader = subBuild ? detectLoaderFromGradleText(subBuild).loader : 'unknown';
      const subLoader = subMeta.loader !== 'unknown' ? subMeta.loader : subGradleLoader;
      if (subMeta.markers.length > 0 || (subBuild && subLoader !== 'unknown')) {
        const subMc = subProps.minecraft_version || subProps.mc_version || null;
        const subLoaderVer = subLoader === 'neoforge' ? (subProps.neo_version || subProps.neoforge_version || null)
          : subLoader === 'forge' ? (subProps.forge_version || null)
            : subLoader === 'fabric' ? (subProps.fabric_version || subProps.loader_version || null)
              : null;
        subprojects.push({
          name: entry.name,
          path: entry.name,
          loader: subLoader,
          mcVersion: subMc,
          loaderVersion: subLoaderVer,
          modIds: subMeta.modIds,
        });
      }
    }
  }

  const gradleCheck = detectLoaderFromGradleText(`${buildText}\n${settingsText}\n${propsText || ''}\n${catalogText || ''}`);
  const isModRepo = rootMeta.markers.length > 0 || subprojects.length > 0 || (hasGradleBuild && gradleCheck.loader !== 'unknown');

  if (isModRepo) {
    const markers = [...rootMeta.markers];
    if (existsSync(join(rootPath, 'build.gradle'))) markers.push('build.gradle');
    if (existsSync(join(rootPath, 'build.gradle.kts'))) markers.push('build.gradle.kts');
    if (propsText) markers.push('gradle.properties');
    if (catalogText) markers.push('gradle/libs.versions.toml');

    let loader: LoaderKind = rootMeta.loader !== 'unknown' ? rootMeta.loader : gradleCheck.loader;
    if (subprojects.length > 1) {
      const subLoaders = new Set(subprojects.map(s => s.loader).filter(l => l !== 'unknown'));
      if (subLoaders.size > 1) loader = 'mixed';
      else if (loader === 'unknown' && subLoaders.size === 1) loader = [...subLoaders][0];
    }

    const mcVersion = props.minecraft_version || props.mc_version || props.minecraft || subprojects.find(s => s.mcVersion)?.mcVersion || null;
    const loaderVersion = loader === 'neoforge' ? (props.neo_version || props.neoforge_version || props.neoforge || null)
      : loader === 'forge' ? (props.forge_version || props.forge || null)
        : loader === 'fabric' ? (props.loader_version || props.fabric_loader_version || props.fabric_version || null)
          : loader === 'quilt' ? (props.quilt_loader_version || null)
            : null;
    const allModIds = [...new Set([
      ...rootMeta.modIds,
      ...subprojects.flatMap(s => s.modIds),
      ...(props.mod_id ? [props.mod_id] : []),
    ])];
    const modId = allModIds[0] || null;
    const version = rootMeta.version && !rootMeta.version.includes('${') ? rootMeta.version : (props.mod_version || props.version || rootMeta.version || null);
    const displayName = rootMeta.displayName && !rootMeta.displayName.includes('${') ? rootMeta.displayName : (props.mod_name || rootMeta.displayName || basename(rootPath));
    const notes = [...gradleCheck.notes];
    if (mcVersion && /^26\./.test(mcVersion)) notes.push(`Minecraft ${mcVersion} unobfuscated NeoForge/modern target detected`);

    return {
      schema: 1,
      rootPath,
      kind: 'mod_repo',
      loader,
      loaderVersion,
      mcVersion,
      modId,
      modIds: allModIds,
      displayName,
      version,
      packFormat: rootMeta.packFormat,
      javaVersion: parseJavaVersion(buildText, props),
      subprojects,
      markers: [...new Set(markers)],
      ...(rootMeta.optionalDeps.length ? { optionalDeps: rootMeta.optionalDeps } : {}),
      confidence: rootMeta.markers.length > 0 || subprojects.length > 0 ? 'verified' : 'partial',
      notes,
    };
  }

  // 4. Standalone resource pack or data pack directory (`pack.mcmeta` at root)
  const rootPackText = await readTextBounded(join(rootPath, 'pack.mcmeta'));
  if (rootPackText) {
    const pack = parsePackMcmeta(rootPackText);
    const hasAssets = existsSync(join(rootPath, 'assets'));
    const hasData = existsSync(join(rootPath, 'data'));
    const kind = hasData && !hasAssets ? 'data_pack' : 'resource_pack';
    return {
      ...empty,
      kind,
      loader: 'vanilla',
      displayName: pack.description || basename(rootPath),
      packFormat: pack.packFormat,
      markers: ['pack.mcmeta', ...(hasAssets ? ['assets/'] : []), ...(hasData ? ['data/'] : [])],
      confidence: 'verified',
      notes: hasAssets && hasData ? ['Contains both assets/ and data/ directories'] : [],
    };
  }

  // 5. Non-Minecraft folder (Holdout 3: zero false positives from READMEs or prose)
  return empty;
}

/**
 * Fast, synchronous, structural-marker-only check used to gate Minecraft tool advertisement
 * so non-Minecraft conversations pay zero tool-schema tokens, zero worker spawns, and zero overhead (T-09).
 */
export function hasMinecraftMarkersSync(dirPath: string): boolean {
  if (!dirPath || !existsSync(dirPath)) return false;
  if (
    existsSync(join(dirPath, 'minecraftinstance.json')) ||
    existsSync(join(dirPath, 'mmc-pack.json')) ||
    existsSync(join(dirPath, 'pack.mcmeta')) ||
    existsSync(join(dirPath, 'src', 'main', 'resources', 'META-INF', 'mods.toml')) ||
    existsSync(join(dirPath, 'src', 'main', 'resources', 'META-INF', 'neoforge.mods.toml')) ||
    existsSync(join(dirPath, 'src', 'main', 'resources', 'fabric.mod.json')) ||
    existsSync(join(dirPath, 'src', 'main', 'resources', 'quilt.mod.json'))
  ) {
    return true;
  }
  if (existsSync(join(dirPath, 'profile.json')) && existsSync(join(dirPath, 'mods'))) {
    return true;
  }
  const hasGradle = existsSync(join(dirPath, 'build.gradle')) || existsSync(join(dirPath, 'build.gradle.kts')) || existsSync(join(dirPath, 'settings.gradle')) || existsSync(join(dirPath, 'settings.gradle.kts'));
  if (!hasGradle && existsSync(join(dirPath, 'mods')) && (existsSync(join(dirPath, 'config')) || existsSync(join(dirPath, 'options.txt')))) {
    return true;
  }
  if (hasGradle) {
    try {
      for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || ['build', 'run', 'runs', 'gradle', 'node_modules'].includes(entry.name)) continue;
        const sub = join(dirPath, entry.name, 'src', 'main', 'resources');
        if (
          existsSync(join(sub, 'META-INF', 'mods.toml')) ||
          existsSync(join(sub, 'META-INF', 'neoforge.mods.toml')) ||
          existsSync(join(sub, 'fabric.mod.json')) ||
          existsSync(join(sub, 'quilt.mod.json'))
        ) {
          return true;
        }
      }
    } catch {}
  }
  return false;
}
