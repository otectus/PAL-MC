/** What the deeper analyses share: a project with its built JARs, an instance with its installed ones, and who owns a class. */
import { descriptorPaths, readDescriptor, type DescriptorKind } from './descriptors.ts';
import { detectIn } from './detect.ts';
import type { JarIndex, JarRecord } from './index.ts';
import { noteSkipped, readClasses, readPackages, type ClassInfo } from './jvm-index.ts';
import { readProject, type ProjectModel, type ProjectModule } from './modules.ts';
import { packMeta, withZip, ZipPack } from './packs.ts';
import { gameRootOf, loadsOn } from './parity.ts';
import { ConfinedRoot, CoverageLog, ReadRefusal } from './reader.ts';
import type { Artifact } from './transforms.ts';
import type { LoaderKind, TargetIdentity } from './types.ts';
import { ZipSecurityError, type ZipArchive } from './zip-reader.ts';
export { packMeta, ZipPack };

export const folderName = (path: string) => path.split('/').at(-1) || path;
export function mergeCoverage(into: CoverageLog, log: CoverageLog) {
  const { value } = log; into.seen(value.considered); into.read(value.read);
  for (const item of value.examples) into.skip(item.path, item.reason);
  if (value.skipped > value.examples.length) into.omit(value.skipped - value.examples.length, 'not-listed');
  if (value.omitted) into.omit(value.omitted, 'limit');
}

export type Built = JarRecord & { module: ProjectModule };
export type ProjectView = { root: ConfinedRoot; label: string; project: ProjectModel; built: Built[] };
const named = (module: ProjectModule, wanted: string) => module.id === wanted || module.path === wanted || module.name === wanted;
/** A project with every JAR its modules have built, newest first. */
export async function projectView(index: JarIndex, root: ConfinedRoot, options: { module?: string; generated?: boolean; label?: string }, coverage: CoverageLog, signal?: AbortSignal): Promise<ProjectView> {
  const project = await readProject(root, { generated: options.generated, signal }), built: Built[] = [], log = new CoverageLog(); log.value = project.coverage; mergeCoverage(coverage, log);
  if (options.module && !project.modules.some(module => named(module, options.module!))) throw Object.assign(new Error(`This project has no module ${options.module}. It has ${project.modules.map(module => module.id).slice(0, 20).join(', ')}.`), { code: 'MODULE_MISSING', choices: project.modules.map(module => module.id) });
  if (!project.hasBuild && !project.modules[0].descriptors.length) throw Object.assign(new Error('This folder is not a Minecraft mod project.'), { code: 'NOT_A_PROJECT' });
  for (const module of project.modules) {
    if (options.module && !named(module, options.module)) continue;
    const scan = await index.scan(root, module.path ? module.path + '/build/libs' : 'build/libs', signal); mergeCoverage(coverage, scan.coverage);
    for (const jar of scan.jars) built.push({ ...jar, module });
  }
  built.sort((a, b) => b.meta.mtimeMs - a.meta.mtimeMs || (a.rel < b.rel ? -1 : 1));
  return { root, label: options.label || folderName(root.path), project, built };
}
/** The newest primary JAR a module built, or null when nothing was built that identifies itself. */
export const newestBuild = (view: ProjectView, module?: ProjectModule, loader?: LoaderKind) => view.built.find(jar => (!module || jar.module === module) && !jar.meta.isAuxiliary && jar.meta.modIds.length > 0 && (!loader || jar.meta.loaders.includes(loader))) || null;

/** The modules one edition is built from: its own and the shared code of the same build. */
export const editionModules = (project: ProjectModel, module: ProjectModule) => [module, ...project.modules.filter(other => other !== module && other.role === 'common' && !module.independent && (!other.mcVersion || !module.mcVersion || other.mcVersion.value === module.mcVersion.value))];
/**
 * A project reduced to one edition. A checkout can hold several, such as Forge 1.20.1 and NeoForge 1.21.1, whose files
 * never meet in one game. The named module decides, then the instance it is checked with, then the first one.
 */
export function oneEdition(view: ProjectView, options: { module?: string; pack?: InstalledView | null }): { view: ProjectView; module: ProjectModule | null; others: ProjectModule[] } {
  const able = view.project.modules.filter(module => module.loader !== 'unknown' && module.sourceSets.length), wanted = options.module ? view.project.modules.find(module => named(module, options.module!)) : undefined;
  if (!wanted && able.length < 2) return { view, module: able[0] || null, others: [] };
  const module = wanted || (options.pack && able.find(item => meantFor(item, [item.loader], options.pack!) === true)) || able[0], modules = editionModules(view.project, module);
  return { view: { ...view, project: { ...view.project, modules }, built: view.built.filter(jar => modules.includes(jar.module)) }, module, others: able.filter(item => !modules.includes(item)) };
}
/** Folders with a module's Java and Kotlin code, without its tests. */
export const sourceFolders = (modules: ProjectModule[]) => modules.flatMap(module => module.sourceSets.filter(set => !/test/i.test(set.name)).flatMap(set => (['java', 'kotlin'] as const).filter(kind => set[kind]).map(kind => `${module.path ? module.path + '/' : ''}src/${set.name}/${kind}`)));

export type InstalledView = { root: ConfinedRoot; label: string; identity: TargetIdentity; game: string; jars: JarRecord[]; loader: LoaderKind; mcVersion: string | null };
/** The mods an instance really loads: auxiliary files and files for another loader are left out. A single archive stands for itself. */
export async function installedView(index: JarIndex, root: ConfinedRoot, options: { gameRoot?: string; label?: string }, coverage: CoverageLog, signal?: AbortSignal): Promise<InstalledView> {
  const identity = await detectIn(root, signal), label = options.label || folderName(root.path);
  if (root.isFile) {
    if (!/\.jar$/i.test(root.path)) throw Object.assign(new Error('This archive lists mods without containing them. Link an installed instance or a JAR.'), { code: 'NOT_AN_INSTANCE' });
    const read = await index.read(root, '', signal); coverage.seen(); coverage.read(); return { root, label, identity, game: '', jars: [{ meta: read.meta, rel: '', cached: false }], loader: read.meta.loader, mcVersion: null };
  }
  const game = identity.kind === 'modpack_instance' ? await gameRootOf(root, identity, options.gameRoot, signal) : '';
  if (identity.kind !== 'modpack_instance') {
    // A plain folder of JARs can stand in as a classpath.
    const scan = await index.scan(root, '', signal); if (!scan.jars.length) throw Object.assign(new Error('This target has no installed mods.'), { code: 'NOT_AN_INSTANCE' });
    mergeCoverage(coverage, scan.coverage); return { root, label, identity, game, jars: scan.jars, loader: 'unknown', mcVersion: null };
  }
  const scan = await index.scan(root, game ? game + '/mods' : 'mods', signal), loader = identity.loader === 'unknown' ? usualLoader(scan.jars) : identity.loader; mergeCoverage(coverage, scan.coverage);
  return { root, label, identity, game, jars: scan.jars.filter(jar => !jar.meta.isAuxiliary && loadsOn(jar.meta.loaders, loader, identity.mcVersion) !== false), loader, mcVersion: identity.mcVersion };
}
/** A folder copied out of a launcher names no loader. Its mods do, when nearly all of them agree. */
function usualLoader(jars: JarRecord[]): LoaderKind {
  const counts = new Map<LoaderKind, number>(), single = jars.filter(jar => jar.meta.loaders.length === 1); for (const jar of single) counts.set(jar.meta.loaders[0], (counts.get(jar.meta.loaders[0]) || 0) + 1);
  const [first] = [...counts].sort((a, b) => b[1] - a[1]); return first && first[1] >= single.length * 0.9 ? first[0] : 'unknown';
}
/** Whether a module's build is meant for an instance. Null when either side does not say. */
export function meantFor(module: { loader: LoaderKind; mcVersion: { value: string } | null }, loaders: LoaderKind[], pack: InstalledView): boolean | null {
  if (pack.mcVersion && module.mcVersion && !module.mcVersion.value.includes('$') && module.mcVersion.value !== pack.mcVersion) return false;
  const known = loaders.filter(loader => loader !== 'unknown'); return known.length ? loadsOn(known, pack.loader, pack.mcVersion ?? module.mcVersion?.value ?? null) : null;
}

/** Game classes a development build has already prepared inside the project, in the names the source uses. */
export async function gameJars(root: ConfinedRoot, project: ProjectModel, coverage: CoverageLog, signal?: AbortSignal): Promise<{ rel: string; module: ProjectModule }[]> {
  const out: { rel: string; module: ProjectModule }[] = []; let folders = 0;
  for (const module of project.modules) for (const place of ['build/moddev/artifacts', 'build/fg_cache/net/minecraftforge/forge', 'build/fg_cache/net/minecraft', '.gradle/loom-cache/minecraftMaven/net/minecraft']) {
    const queue = [(module.path ? module.path + '/' : '') + place];
    while (queue.length && folders++ < 120) {
      const folder = queue.shift()!; let listed; try { listed = await root.list(folder, signal, 400); } catch (error) { if (!(error instanceof ReadRefusal)) throw error; if (!['missing', 'not-a-folder'].includes(error.code)) coverage.failed(folder, error); continue; }
      for (const entry of listed.entries) if (entry.kind === 'folder') queue.push(entry.path); else if (/\.jar$/i.test(entry.name) && !/-(?:sources|javadoc|launcher|client-extra|resources)/i.test(entry.name) && !/sources/i.test(entry.name)) out.push({ rel: entry.path, module });
    }
  }
  return out;
}

/** The prepared game classes that belong to a module: its own, or those of a module for the same game version and loader. */
export function gameFor(jars: { rel: string; module: ProjectModule }[], module: ProjectModule) {
  const own = jars.filter(item => item.module === module); if (own.length || !module.mcVersion) return own;
  return jars.filter(item => item.module.mcVersion?.value === module.mcVersion!.value && (item.module.loader === module.loader || module.role === 'common'));
}

/** One open JAR as an artifact whose declarations can be checked. `use` must finish with it before it closes. */
export async function withArtifact<T>(index: JarIndex, root: ConfinedRoot, jar: JarRecord, label: string, mcVersion: string | null, coverage: CoverageLog, use: (artifact: Artifact, archive: ZipArchive) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const set = await readClasses(index, root, jar.rel, jar.meta.sha256, signal); noteSkipped(set, jar.meta.fileName, coverage);
  return await withZip(root, jar.rel, async archive => await use(await artifactOf(archive, set.classes, label, mcVersion), archive), signal);
}
async function artifactOf(archive: ZipArchive, classes: Map<string, ClassInfo>, label: string, mcVersion: string | null): Promise<Artifact> {
  const text = async (member: string) => { const name = member.replace(/^\/+/, ''); if (!archive.has(name)) return null; try { return (await archive.read(name)).toString('utf8'); } catch (error) { if (error instanceof ZipSecurityError) return null; throw error; } };
  const descriptors = []; for (const file of descriptorPaths) { const content = await text(file); if (content !== null) descriptors.push(readDescriptor(content, file)); }
  const manifest = (await text('META-INF/MANIFEST.MF'))?.replace(/\r?\n[ \t]/g, '') || '', configs = /^MixinConfigs:\s*(.+)$/m.exec(manifest)?.[1].split(',').map(name => name.trim()).filter(Boolean) || [];
  const declared = [...descriptors.flatMap(item => item.mixins.map(mixin => ({ config: mixin.config, side: mixin.side as string }))), ...configs.map(config => ({ config, side: 'BOTH' }))];
  return { label, kind: (descriptors[0]?.kind || 'unknown') as DescriptorKind | 'unknown', mcVersion, declared, transformers: [...new Set(descriptors.flatMap(item => item.accessTransformers))], wideners: [...new Set([...descriptors.flatMap(item => item.accessWideners), ...(/^Fabric-Loom-.*Access-Widener:\s*(\S+)/m.exec(manifest)?.[1] ? [/^Fabric-Loom-.*Access-Widener:\s*(\S+)/m.exec(manifest)![1]] : [])])], text, has: member => archive.has(member.replace(/^\/+/, '')), classes };
}

/** Names that belong to the game, the loader or ordinary libraries, so a reference to them is never a mod dependency. */
const platformPackages = /^(?:java|javax|jdk|sun|com\/sun|kotlin|kotlinx|scala|groovy|net\/minecraft|com\/mojang|net\/minecraftforge|net\/neoforged|net\/fabricmc|org\/quiltmc|cpw\/mods|org\/spongepowered\/asm|com\/llamalad7\/mixinextras|org\/slf4j|org\/apache|org\/jetbrains|org\/intellij|org\/objectweb\/asm|org\/lwjgl|org\/joml|com\/google|it\/unimi\/dsi|io\/netty|org\/w3c|org\/xml|oshi|com\/electronwill|org\/openjdk|javassist|org\/checkerframework|org\/jspecify)(?:\/|$)/;
export const isPlatform = (name: string) => platformPackages.test(name);
/** Which installed mod defines a package. Two mods that define one package are both named. */
export class Owners {
  private readonly packages = new Map<string, Set<string>>();
  async add(index: JarIndex, root: ConfinedRoot, jar: JarRecord, coverage: CoverageLog, signal?: AbortSignal) {
    const id = jar.meta.primaryModId || jar.meta.fileName;
    try { for (const name of await readPackages(index, root, jar.rel, jar.meta.sha256, signal)) { const owners = this.packages.get(name); if (owners) owners.add(id); else this.packages.set(name, new Set([id])); } } catch (error) { coverage.failed(jar.rel, error); }
  }
  of(className: string): string[] { return [...this.packages.get(className.slice(0, className.lastIndexOf('/'))) || []]; }
}
