/**
 * Recognizes what a folder or archive is, from structural markers only: launcher manifests, pack metadata,
 * mod descriptors and Gradle files. No Gradle, no JVM, no network, no writes. Prose that mentions Minecraft is
 * never evidence, and neither is a value of the wrong type: what a manifest does not state stays unknown and
 * lowers the confidence.
 */
import { basename, extname } from 'node:path';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseJson, type Parsed } from './content/parse.ts';
import { fill, readProject } from './modules.ts';
import { readPackMeta } from './descriptors.ts';
import { withZip } from './packs.ts';
import { ConfinedRoot, ReadRefusal, scopeOf, type ReadScope } from './reader.ts';
import type { LoaderKind, ModSubproject, TargetIdentity } from './types.ts';
import { ZipSecurityError } from './zip-reader.ts';
export { inspectJarMetadata } from './jars.ts';

const loaderNamed = (name: string): LoaderKind => /neoforge/i.test(name) ? 'neoforge' : /forge/i.test(name) ? 'forge' : /fabric/i.test(name) ? 'fabric' : /quilt/i.test(name) ? 'quilt' : 'unknown';
/** Reads typed fields out of an untrusted manifest and remembers which ones had the wrong type. */
class Fields {
  problems: string[] = [];
  private readonly file: string;
  constructor(file: string) { this.file = file; }
  text(value: unknown, name: string): string | null {
    if (typeof value === 'string') return value.slice(0, 200) || null;
    if (value !== undefined && value !== null) this.problems.push(`${this.file}: ${name} is not text and was ignored`);
    return null;
  }
}
const record = (value: any): Record<string, any> | null => value && typeof value === 'object' && !Array.isArray(value) ? value : null;
const located = (file: string, parsed: Parsed) => parsed.diagnostics.filter(item => item.severity === 'error').slice(0, 2).map(item => `${file}:${item.line}: ${item.message}`);

function empty(rootPath: string): TargetIdentity {
  return { schema: 1, rootPath, kind: 'general_folder', loader: 'unknown', loaderVersion: null, mcVersion: null, modId: null, modIds: [], displayName: null, version: null, packFormat: null, javaVersion: null, subprojects: [], markers: [], confidence: 'none', notes: [] };
}
const sure = (identity: TargetIdentity, problems: string[]): TargetIdentity => ({ ...identity, notes: [...identity.notes, ...problems].slice(0, 20), confidence: !problems.length && identity.mcVersion && identity.loader !== 'unknown' ? 'verified' : 'partial' });

function launcherManifest(base: TargetIdentity, file: string, content: string, folderName: string): TargetIdentity | null {
  const parsed = parseJson(content), root = record(parsed.value), fields = new Fields(file);
  if (!root) return file === 'profile.json' || file === 'instance.json' || file === 'modrinth.index.json' ? null : { ...base, kind: 'modpack_instance', displayName: folderName, markers: [file], confidence: 'partial', notes: [`${file} present but could not be parsed cleanly`, ...located(file, parsed)] };
  if (file === 'minecraftinstance.json') {
    const loader = record(root.baseModLoader), name = fields.text(loader?.name, 'baseModLoader.name') || '', forge = fields.text(loader?.forgeVersion, 'baseModLoader.forgeVersion');
    const addons = Array.isArray(root.installedAddons) ? root.installedAddons.length : null;
    return sure({ ...base, kind: 'modpack_instance', loader: loaderNamed(name || forge || ''), loaderVersion: forge || (name.includes('-') ? name.slice(name.indexOf('-') + 1) : null),
      mcVersion: fields.text(root.gameVersion, 'gameVersion') || fields.text(loader?.minecraftVersion, 'baseModLoader.minecraftVersion'), displayName: fields.text(root.name, 'name') || folderName,
      version: fields.text(record(record(root.installedModpack)?.installedFile)?.displayName, 'installedModpack.installedFile.displayName'), markers: [file], notes: [addons !== null ? `CurseForge instance (${addons} tracked addons)` : 'CurseForge instance'] }, fields.problems);
  }
  if (file === 'mmc-pack.json') {
    const components = (Array.isArray(root.components) ? root.components : []).map(record).filter(item => !!item) as Record<string, any>[], find = (uid: string) => components.find(item => item.uid === uid);
    const kinds: [string, LoaderKind][] = [['net.neoforged', 'neoforge'], ['net.minecraftforge', 'forge'], ['net.fabricmc.fabric-loader', 'fabric'], ['org.quiltmc.quilt-loader', 'quilt']];
    const loader = kinds.find(([uid]) => find(uid)), game = find('net.minecraft');
    if (!game) fields.problems.push(`${file}: no net.minecraft component`);
    return sure({ ...base, kind: 'modpack_instance', loader: loader ? loader[1] : game ? 'vanilla' : 'unknown', loaderVersion: loader ? fields.text(find(loader[0])!.version, `${loader[0]} version`) : null, mcVersion: fields.text(game?.version, 'net.minecraft version'),
      displayName: folderName, markers: [file], notes: ['Prism/MultiMC instance'] }, fields.problems);
  }
  if (file === 'profile.json') {
    if (typeof root.game_version !== 'string' && typeof root.loader !== 'string') return null;
    const loader = fields.text(root.loader, 'loader') || '';
    return sure({ ...base, kind: 'modpack_instance', loader: loader === 'vanilla' ? 'vanilla' : loaderNamed(loader), loaderVersion: fields.text(root.loader_version, 'loader_version'), mcVersion: fields.text(root.game_version, 'game_version'), displayName: fields.text(root.name, 'name') || folderName, markers: [file], notes: ['Modrinth instance'] }, fields.problems);
  }
  // ATLauncher
  const launcher = record(root.launcher), version = record(launcher?.loaderVersion);
  if (!launcher || (typeof root.id !== 'string' && typeof launcher.version !== 'string')) return null;
  return sure({ ...base, kind: 'modpack_instance', loader: version ? loaderNamed(fields.text(version.type, 'loaderVersion.type') || '') : 'vanilla', loaderVersion: fields.text(version?.version, 'loaderVersion.version'), mcVersion: fields.text(root.id, 'id'), displayName: fields.text(launcher.name, 'launcher.name') || folderName, markers: [file], notes: ['ATLauncher instance'] }, fields.problems);
}

/** The folder that holds mods, config and logs: the launcher's own folder, or the game folder inside it. */
async function gameFolder(root: ConfinedRoot, signal?: AbortSignal): Promise<{ gameRoot: string | null; choices: string[] }> {
  const holdsGame = async (path: string) => { for (const name of ['mods', 'config', 'options.txt', 'logs', 'resourcepacks', 'saves']) { const kind = await root.kind(path ? path + '/' + name : name, signal); if (kind === 'folder' || kind === 'file') return true; } return false; };
  const nested: string[] = [];
  for (const name of ['.minecraft', 'minecraft']) if (await root.isFolder(name, signal)) nested.push(name);
  const used: string[] = []; for (const name of ['', ...nested]) if (await holdsGame(name)) used.push(name);
  if (used.length === 1) return { gameRoot: used[0], choices: [] };
  if (used.length > 1) return { gameRoot: null, choices: used };
  return nested.length === 1 ? { gameRoot: nested[0], choices: [] } : nested.length ? { gameRoot: null, choices: nested } : { gameRoot: '', choices: [] };
}

async function detectArchive(root: ConfinedRoot, base: TargetIdentity, signal?: AbortSignal): Promise<TargetIdentity> {
  const name = basename(root.path), extension = extname(name).toLowerCase();
  if (extension !== '.mrpack' && extension !== '.zip') return base;
  try {
    return await withZip(root, '', async archive => {
      const read = async (file: string) => archive.has(file) ? (await archive.read(file, 1024 * 1024)).toString('utf8') : null;
      const index = await read('modrinth.index.json');
      if (index !== null) {
        const parsed = parseJson(index), value = record(parsed.value), fields = new Fields('modrinth.index.json');
        if (!value) return { ...base, kind: 'pack_archive', displayName: name, markers: ['modrinth.index.json'], confidence: 'partial', notes: located('modrinth.index.json', parsed) };
        const deps = record(value.dependencies) || {}, kinds: [string, LoaderKind][] = [['neoforge', 'neoforge'], ['forge', 'forge'], ['fabric-loader', 'fabric'], ['quilt-loader', 'quilt']], loader = kinds.find(([key]) => deps[key] !== undefined);
        return { ...sure({ ...base, kind: 'pack_archive', loader: loader ? loader[1] : 'vanilla', loaderVersion: loader ? fields.text(deps[loader[0]], loader[0]) : null, mcVersion: fields.text(deps.minecraft, 'dependencies.minecraft'), displayName: fields.text(value.name, 'name') || name, version: fields.text(value.versionId, 'versionId'),
          markers: ['modrinth.index.json'], notes: [`Modrinth .mrpack archive (${Array.isArray(value.files) ? value.files.length : 0} declared files, not included in the archive)`] }, fields.problems), capabilities: ['resources', 'content'] };
      }
      const manifest = await read('manifest.json');
      if (manifest !== null) {
        const parsed = parseJson(manifest), value = record(parsed.value), game = record(value?.minecraft), fields = new Fields('manifest.json');
        if (value && game && Array.isArray(game.modLoaders)) {
          const loaders = game.modLoaders.map(record).filter(Boolean) as Record<string, any>[], id = fields.text((loaders.find(item => item.primary === true) || loaders[0])?.id, 'minecraft.modLoaders.id') || '';
          return { ...sure({ ...base, kind: 'pack_archive', loader: loaderNamed(id.split('-')[0]), loaderVersion: id.includes('-') ? id.slice(id.indexOf('-') + 1) : null, mcVersion: fields.text(game.version, 'minecraft.version'), displayName: fields.text(value.name, 'name') || name, version: fields.text(value.version, 'version'),
            markers: ['manifest.json'], notes: [`CurseForge export archive (${Array.isArray(value.files) ? value.files.length : 0} declared mods, not included in the archive)`] }, fields.problems), capabilities: ['resources', 'content'] };
        }
      }
      const mcmeta = await read('pack.mcmeta');
      if (mcmeta !== null) {
        const meta = readPackMeta(mcmeta), assets = archive.entries.some(entry => entry.name.startsWith('assets/')), data = archive.entries.some(entry => entry.name.startsWith('data/'));
        return { ...base, kind: data && !assets ? 'data_pack' : 'resource_pack', loader: 'vanilla', displayName: meta.description || name, packFormat: meta.packFormat, markers: ['pack.mcmeta', ...(assets ? ['assets/'] : []), ...(data ? ['data/'] : [])], confidence: meta.ok ? 'verified' : 'partial',
          notes: [...(assets && data ? ['Contains both assets/ and data/'] : []), ...meta.diagnostics.slice(0, 2).map(item => `pack.mcmeta:${item.line}: ${item.message}`)], capabilities: ['resources', 'content'] };
      }
      return base;
    }, signal);
  } catch (error: any) {
    if (!(error instanceof ZipSecurityError) && !(error instanceof ReadRefusal)) throw error;
    return { ...base, notes: [`Archive could not be inspected safely: ${error.message}`] };
  }
}

export async function detectIn(root: ConfinedRoot, signal?: AbortSignal): Promise<TargetIdentity> {
  signal?.throwIfAborted();
  const base = empty(root.path);
  if (root.isFile) return await detectArchive(root, base, signal);
  const folderName = basename(root.path), notes: string[] = [];
  const read = async (file: string, max = 512 * 1024) => await root.optional(file, max, signal, problem => notes.push(problem.message));
  const finish = (identity: TargetIdentity) => ({ ...identity, notes: [...identity.notes, ...notes].slice(0, 24) });

  const instance = async (identity: TargetIdentity) => {
    const game = await gameFolder(root, signal), at = game.gameRoot ? game.gameRoot + '/' : '';
    const marker = await root.isFolder(at + 'mods', signal) ? [at + 'mods/'] : [];
    return finish({ ...identity, gameRoot: game.gameRoot, ...(game.choices.length ? { gameRootChoices: game.choices } : {}), markers: [...identity.markers, ...marker], capabilities: ['parity_target', 'resources', 'logs', 'content'],
      confidence: game.gameRoot === null ? 'partial' : identity.confidence, notes: [...identity.notes, ...(game.gameRoot === null ? [`Several folders could hold the game: ${game.choices.map(name => name || 'the instance folder itself').join(', ')}`] : game.gameRoot ? [`Game files are in ${game.gameRoot}/`] : [])] });
  };
  for (const file of ['minecraftinstance.json', 'mmc-pack.json', 'profile.json', 'instance.json']) {
    const content = await read(file, file === 'minecraftinstance.json' ? 32 * 1024 * 1024 : 4 * 1024 * 1024);
    if (content === null || (file === 'profile.json' && !await root.isFolder('mods', signal))) continue;
    const identity = launcherManifest(base, file, content.length > 8 * 1024 * 1024 ? trimAddons(content) : content, folderName);
    if (identity) return await instance(identity);
  }
  const build = await root.hasFile('build.gradle', signal) || await root.hasFile('build.gradle.kts', signal) || await root.hasFile('settings.gradle', signal) || await root.hasFile('settings.gradle.kts', signal);
  if (!build && await root.isFolder('mods', signal)) {
    const markers = []; if (await root.isFolder('config', signal)) markers.push('config/'); if (await root.hasFile('options.txt', signal)) markers.push('options.txt'); if (await root.hasFile('server.properties', signal)) markers.push('server.properties');
    if (markers.length) return await instance({ ...base, kind: 'modpack_instance', displayName: folderName, markers, confidence: 'partial', notes: ['Generic Minecraft instance layout (no launcher manifest found)'] });
  }

  const project = await readProject(root, { signal }), main = project.modules[0], children = project.modules.slice(1).filter(module => module.loader !== 'unknown' && (module.descriptors.length || module.plugins.length || module.loaderEvidence.length) && (module.descriptors.some(item => item.view === 'source') || module.role === 'loader'));
  const described = main.descriptors.some(item => item.view === 'source');
  if (described || children.length || (project.hasBuild && main.loader !== 'unknown')) {
    const kinds = new Set(children.map(module => module.loader));
    let loader = main.loader;
    if (!described && kinds.size) loader = kinds.size > 1 ? 'mixed' : [...kinds][0];
    else if (described && [...kinds].some(kind => kind !== loader)) loader = 'mixed';
    const owner = !described && loader !== 'mixed' && children.length ? children.find(module => module.loader === loader)! : main;
    const modIds = [...new Set([...main.modIds, ...children.flatMap(module => module.modIds), ...(project.properties.mod_id && !project.properties.mod_id.includes('${') ? [project.properties.mod_id] : [])])];
    const optional = [...new Set([main, ...children].flatMap(module => module.descriptors.filter(item => item.view === 'source').flatMap(item => item.descriptor.dependencies)).filter(item => item.relation === 'optional' && !['minecraft', 'forge', 'neoforge', 'java', 'fabricloader', 'quilt_loader'].includes(item.modId.toLowerCase())).map(item => fill(item.modId, { values: project.properties })))];
    const mcVersion = main.mcVersion?.value || children.find(module => module.mcVersion)?.mcVersion?.value || null;
    const invalid = project.modules.flatMap(module => module.descriptors.filter(item => item.view === 'source' && !item.descriptor.ok).flatMap(item => item.descriptor.diagnostics.filter(diagnostic => diagnostic.severity === 'error').slice(0, 1).map(diagnostic => `${item.descriptor.file}:${diagnostic.line}: ${diagnostic.message}`)));
    const conflicts = project.modules.filter(module => module.conflict).flatMap(module => module.unresolved.slice(-1));
    return finish({
      ...base, kind: 'mod_repo', loader, loaderVersion: owner.loaderVersion?.value || (loader !== 'mixed' ? children.find(module => module.loader === loader)?.loaderVersion?.value : null) || null, mcVersion, modId: modIds[0] || null, modIds,
      displayName: main.displayName || children.find(module => module.displayName)?.displayName || folderName, version: main.modVersion?.value || children.find(module => module.modVersion)?.modVersion?.value || null, packFormat: main.packFormat ?? children.find(module => module.packFormat !== null)?.packFormat ?? null,
      javaVersion: main.javaVersion?.value ?? children.find(module => module.javaVersion)?.javaVersion?.value ?? null,
      subprojects: children.map((module): ModSubproject => ({ name: module.name, path: module.path, loader: module.loader, mcVersion: module.mcVersion?.value || null, loaderVersion: module.loaderVersion?.value || null, modIds: module.modIds })),
      markers: project.markers, ...(optional.length ? { optionalDeps: optional } : {}), confidence: (described || children.length) && !invalid.length && !conflicts.length ? 'verified' : 'partial',
      notes: [...(project.architectury ? ['Architectury multi-loader build markers detected'] : []), ...(mcVersion && /^2[6-9]\./.test(mcVersion) ? [`Minecraft ${mcVersion} unobfuscated modern target detected`] : []), ...invalid, ...conflicts, ...project.unresolved.slice(0, 6)],
      gameRoot: '', capabilities: ['parity_source', 'resources', 'content', 'release'],
    });
  }

  const mcmeta = await read('pack.mcmeta', 256 * 1024);
  if (mcmeta !== null) {
    const meta = readPackMeta(mcmeta), assets = await root.isFolder('assets', signal), data = await root.isFolder('data', signal);
    return finish({ ...base, kind: data && !assets ? 'data_pack' : 'resource_pack', loader: 'vanilla', displayName: meta.description || folderName, packFormat: meta.packFormat, markers: ['pack.mcmeta', ...(assets ? ['assets/'] : []), ...(data ? ['data/'] : [])], confidence: meta.ok ? 'verified' : 'partial',
      notes: [...(assets && data ? ['Contains both assets/ and data/ directories'] : []), ...meta.diagnostics.filter(item => item.severity === 'error').slice(0, 2).map(item => `pack.mcmeta:${item.line}: ${item.message}`)], gameRoot: '', capabilities: ['resources', 'content'] });
  }
  return finish(base);
}
/** CurseForge writes every tracked file into its manifest. Only the header fields before that list are needed. */
function trimAddons(content: string) {
  try { const value = JSON.parse(content); return JSON.stringify({ name: value.name, gameVersion: value.gameVersion, baseModLoader: value.baseModLoader && { name: value.baseModLoader.name, forgeVersion: value.baseModLoader.forgeVersion, minecraftVersion: value.baseModLoader.minecraftVersion }, installedAddons: Array.isArray(value.installedAddons) ? new Array(value.installedAddons.length).fill(0) : undefined, installedModpack: value.installedModpack && { installedFile: { displayName: value.installedModpack.installedFile?.displayName } } }); }
  catch { return content.slice(0, 1024); }
}

export async function detectMinecraftTarget(target: string | ReadScope, signal?: AbortSignal): Promise<TargetIdentity> {
  signal?.throwIfAborted();
  const root = await ConfinedRoot.open(typeof target === 'string' ? await scopeOf(target) : target);
  try { return await detectIn(root, signal); } finally { await root.close(); }
}

/**
 * The first look at a folder, cheap enough to run inline: a fixed handful of names and never a directory
 * listing. `null` means the folder has a Gradle build whose modules have to be read to answer.
 */
export function quickMinecraftMarkers(dirPath: string): boolean | null {
  const has = (...parts: string[]) => existsSync(join(dirPath, ...parts));
  if (!dirPath || !has()) return false;
  if (has('minecraftinstance.json') || has('mmc-pack.json') || has('pack.mcmeta')) return true;
  const resources = ['src', 'main', 'resources'];
  if (has(...resources, 'META-INF', 'mods.toml') || has(...resources, 'META-INF', 'neoforge.mods.toml') || has(...resources, 'fabric.mod.json') || has(...resources, 'quilt.mod.json')) return true;
  if (has('mods') && (has('profile.json') || has('config') || has('options.txt') || has('server.properties')) && !has('build.gradle') && !has('build.gradle.kts')) return true;
  return has('build.gradle') || has('build.gradle.kts') || has('settings.gradle') || has('settings.gradle.kts') || (has('instance.json') && has('mods')) ? null : false;
}
