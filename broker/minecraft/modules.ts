/**
 * The static project model: which Gradle modules a checkout has, which loader and versions each one targets and
 * where every value came from. Settings, build scripts, properties and version catalogs are read as text. No
 * build script is ever run, so anything a script computes is listed as unresolved instead of being guessed.
 */
import { descriptorPaths, readDescriptor, readPackMeta, type Descriptor } from './descriptors.ts';
import { parseProperties, parseToml } from './content/parse.ts';
import { ConfinedRoot, CoverageLog, type Coverage } from './reader.ts';
import type { LoaderKind } from './types.ts';

export type Evidence<T = string> = { value: T; source: string };
export type DescriptorView = 'source' | 'generated';
export type ProjectModule = {
  /** Gradle path: ":" for the root project, ":fabric" for a child. */
  id: string; name: string; path: string; declared: boolean; independent: boolean;
  role: 'root' | 'common' | 'loader' | 'other';
  loader: LoaderKind; loaderEvidence: Evidence<LoaderKind>[]; conflict: boolean;
  mcVersion: Evidence | null; loaderVersion: Evidence | null; javaVersion: Evidence<number> | null; mappings: Evidence | null; modVersion: Evidence | null; archiveName: Evidence | null;
  plugins: string[]; sourceSets: { name: string; java: boolean; kotlin: boolean; resources: boolean }[];
  descriptors: { view: DescriptorView; descriptor: Descriptor }[]; modIds: string[]; displayName: string | null; packFormat: number | null;
  declaredDependencies: { configuration: string; coordinate: string; source: string }[];
  unresolved: string[];
  /** The Gradle properties this module sees, its own above the root's. They may hold secrets, so they never leave the broker. */
  properties: Record<string, string>;
};
export type ProjectModel = { modules: ProjectModule[]; hasBuild: boolean; architectury: boolean; markers: string[]; unresolved: string[]; properties: Record<string, string>; coverage: Coverage };

/** Removes Groovy/Kotlin comments without touching string contents, keeping every line in place. */
export function withoutComments(text: string): string {
  let out = '', i = 0;
  while (i < text.length) {
    const char = text[i];
    if (char === '"' || char === "'") {
      const fence = text.startsWith(char.repeat(3), i) ? char.repeat(3) : char; let end = i + fence.length;
      while (end < text.length && !text.startsWith(fence, end)) { if (text[end] === '\\') end++; else if (fence.length === 1 && text[end] === '\n') break; end++; }
      end = Math.min(text.length, end + fence.length); out += text.slice(i, end); i = end;
    } else if (char === '/' && text[i + 1] === '/') { const end = text.indexOf('\n', i); i = end < 0 ? text.length : end; }
    else if (char === '/' && text[i + 1] === '*') { const end = text.indexOf('*/', i + 2), stop = end < 0 ? text.length : end + 2; out += text.slice(i, stop).replace(/[^\n]/g, ' '); i = stop; }
    else { out += char; i++; }
  }
  return out;
}
const lineAt = (text: string, index: number) => { let line = 1; for (let i = text.indexOf('\n'); i >= 0 && i < index; i = text.indexOf('\n', i + 1)) line++; return line; };

export type Catalog = { versions: Record<string, string>; plugins: Record<string, { id: string; version: string | null }>; libraries: Record<string, { module: string; version: string | null }> };
export function readCatalog(content: string): Catalog {
  const root = parseToml(content).value || {}, versions: Record<string, string> = {};
  for (const [name, value] of Object.entries(root.versions || {})) { const version = typeof value === 'string' ? value : (value as any)?.strictly || (value as any)?.require || (value as any)?.prefer; if (typeof version === 'string') versions[name] = version; }
  const version = (value: any) => typeof value === 'string' ? value : typeof value?.ref === 'string' ? versions[value.ref] ?? null : value?.strictly || value?.require || null;
  const plugins: Catalog['plugins'] = {}, libraries: Catalog['libraries'] = {};
  for (const [name, value] of Object.entries<any>(root.plugins || {})) { const id = typeof value === 'string' ? value.split(':')[0] : value?.id; if (typeof id === 'string') plugins[name] = { id, version: typeof value === 'string' ? value.split(':')[1] ?? null : version(value.version) }; }
  for (const [name, value] of Object.entries<any>(root.libraries || {})) {
    const module = typeof value === 'string' ? value.split(':').slice(0, 2).join(':') : value?.module || (value?.group && value?.name ? value.group + ':' + value.name : null);
    if (typeof module === 'string') libraries[name] = { module, version: typeof value === 'string' ? value.split(':')[2] ?? null : version(value.version) };
  }
  return { versions, plugins, libraries };
}
const accessor = (name: string) => name.replace(/[-_.]/g, '.').toLowerCase();

const pluginLoaders: [RegExp, LoaderKind][] = [
  [/^net\.neoforged\.moddev\.legacyforge$/, 'forge'], [/^net\.neoforged\.(?:moddev|gradle)(?:\.|$)/, 'neoforge'], [/^net\.minecraftforge\.gradle$/, 'forge'],
  [/^(?:fabric-loom|net\.fabricmc\.fabric-loom(?:-remap)?)$/, 'fabric'], [/^org\.quiltmc\.loom$/, 'quilt'],
];
/** Property names that belong to exactly one loader. `loader_version` is shared by several templates and proves nothing alone. */
const propertyLoaders: [string, LoaderKind][] = [
  ['neo_version', 'neoforge'], ['neoforge_version', 'neoforge'], ['neoforge', 'neoforge'], ['neoVersion', 'neoforge'], ['neoforgeVersion', 'neoforge'],
  ['forge_version', 'forge'], ['forge', 'forge'], ['forgeVersion', 'forge'], ['fabric_version', 'fabric'], ['fabric_loader_version', 'fabric'], ['fabric_api_version', 'fabric'], ['fabricLoaderVersion', 'fabric'],
  ['quilt_loader_version', 'quilt'], ['quilted_fabric_api_version', 'quilt'],
];
const versionKeys: Record<string, string[]> = {
  minecraft: ['minecraft_version', 'mc_version', 'minecraftVersion', 'mcVersion', 'minecraft'],
  neoforge: ['neo_version', 'neoforge_version', 'neoVersion', 'neoforgeVersion', 'neoforge'], forge: ['forge_version', 'forgeVersion', 'forge'],
  fabric: ['fabric_loader_version', 'loader_version', 'fabricLoaderVersion', 'fabric_loader', 'fabric_version'], quilt: ['quilt_loader_version', 'loader_version'],
};

type Scope = { values: Record<string, string>; sources: Record<string, string> };
const within = (scope: Scope, content: string | null, file: string): Scope => {
  if (content === null) return scope;
  const parsed = parseProperties(content), values = { ...scope.values }, sources = { ...scope.sources };
  for (const [key, value] of Object.entries(parsed.value || {})) { values[key] = value; sources[key] = `${file}:${parsed.lineOf(key) ?? 1}`; }
  return { values, sources };
};
const pick = (scope: Scope, keys: string[]): Evidence | null => { for (const key of keys) if (Object.hasOwn(scope.values, key) && scope.values[key]) return { value: scope.values[key], source: scope.sources[key] }; return null; };
/** Fills `${name}` from this module's own declared properties. An unknown name stays as it is written. */
export function fill(value: string, scope: { values: Record<string, string> }): string {
  return value.replace(/\$\{\s*([^}]+?)\s*\}/g, (whole, name: string) => {
    for (const key of [name, name.replace(/[.-]/g, '_')]) if (Object.hasOwn(scope.values, key) && !scope.values[key].includes('${')) return scope.values[key];
    return whole;
  });
}

function readSettings(text: string, file: string) {
  const clean = withoutComments(text), projects = new Map<string, { path: string; source: string }>(), unresolved: string[] = [];
  const literal = /(['"])((?:(?!\1)[^\\\n])*)\1/g;
  for (const match of clean.matchAll(/(?:^|[\s;{])include\s*(\(([^)]*)\)|[^\n;}]*)/g)) {
    const args = match[2] ?? match[1], source = `${file}:${lineAt(clean, match.index! + 1)}`, names = [...args.matchAll(literal)].map(item => item[2]);
    if (args.replace(literal, '').replace(/[\s,()]/g, '') || !names.length || names.some(name => /[$]/.test(name))) unresolved.push(`${source}: an included project is computed by the script`);
    for (const name of names) if (!name.includes('$')) {
      const parts = name.split(':').filter(Boolean);
      // Including ":a:b" also creates ":a".
      parts.forEach((_part, index) => { const id = ':' + parts.slice(0, index + 1).join(':'); if (!projects.has(id)) projects.set(id, { path: parts.slice(0, index + 1).join('/'), source }); });
    }
  }
  for (const match of clean.matchAll(/project\(\s*(['"])([^'"]+)\1\s*\)\s*\.\s*projectDir\s*=\s*([^\n;]+)/g)) {
    const id = ':' + match[2].split(':').filter(Boolean).join(':'), target = /^(?:new\s+File\(\s*(?:settingsDir|rootDir|rootProject\.projectDir)\s*,\s*|file\(\s*)(['"])([^'"$]+)\1\s*\)\s*$/.exec(match[3].trim()), known = projects.get(id);
    if (known && target) known.path = target[2].replace(/^\.\//, '').replace(/\/+$/, ''); else unresolved.push(`${file}:${lineAt(clean, match.index!)}: the folder of ${id} is computed by the script`);
  }
  for (const match of clean.matchAll(/includeBuild\s*\(?\s*([^\n){]*)/g)) unresolved.push(`${file}:${lineAt(clean, match.index!)}: composite build ${match[1].trim().slice(0, 80)} was not followed`);
  if (/\.(?:each|eachDir|forEach|listFiles)\b/.test(clean) && /include/.test(clean)) unresolved.push(`${file}: projects are included in a loop`);
  return { projects, unresolved: [...new Set(unresolved)] };
}

function readBuild(text: string, file: string, catalog: Catalog, scope: Scope) {
  const clean = withoutComments(text), plugins: Evidence[] = [], unresolved: string[] = [], dependencies: ProjectModule['declaredDependencies'] = [];
  const at = (index: number) => `${file}:${lineAt(clean, index)}`;
  for (const match of clean.matchAll(/(?:^|[\s{;(])id\s*\(?\s*(['"])([\w.-]+)\1\s*\)?([^\n;}]*)/g)) if (!/apply\s*\(?\s*false/.test(match[3])) plugins.push({ value: match[2], source: at(match.index! + 1) });
  for (const match of clean.matchAll(/apply\s*\(?\s*plugin\s*[:=]\s*(['"])([\w.-]+)\1/g)) plugins.push({ value: match[2], source: at(match.index!) });
  for (const match of clean.matchAll(/alias\s*\(?\s*libs\.plugins\.([\w.]+)\s*\)?([^\n;}]*)/g)) {
    const found = Object.entries(catalog.plugins).find(([name]) => accessor(name) === match[1].toLowerCase().replace(/\.get$/, ''));
    if (!found) unresolved.push(`${at(match.index!)}: catalog plugin ${match[1]} is not declared`); else if (!/apply\s*\(?\s*false/.test(match[2])) plugins.push({ value: found[1].id, source: at(match.index!) });
  }
  const java = /JavaLanguageVersion\.of\(\s*(?:(\d{1,2})|([\w.]+)|(['"])([^'"]+)\3)\s*\)|(?:source|target)Compatibility\s*=\s*(?:JavaVersion\.VERSION_|['"]?)(\d{1,2})/.exec(clean);
  let javaVersion: Evidence<number> | null = null;
  if (java) { const direct = Number(java[1] || java[5]), name = java[2]?.split('.').at(-1), value = direct || (name && Number(scope.values[name])) || 0; if (value >= 8 && value <= 40) javaVersion = { value, source: at(java.index) }; else unresolved.push(`${at(java.index)}: the Java version is computed by the script`); }
  const archive = /(?:archivesBaseName|archivesName)\s*(?:=|\.set\()\s*(?:(['"])([^'"]+)\1|(?:project\.)?([\w.]+))/.exec(clean);
  const archiveName = archive ? (value => value && !value.includes('$') ? { value, source: at(archive.index) } : null)(archive[2] ? fill(archive[2].replace(/\$(\w+)/g, '${$1}'), scope) : scope.values[archive[3]?.split('.').at(-1) || '']) : null;
  const mapping = /mappings\s+channel\s*:\s*['"](\w+)['"]\s*,\s*version\s*:\s*['"]([^'"]+)['"]/.exec(clean) || /mappings\s*\(?\s*(loom\.officialMojangMappings|['"][^'"]+['"])/.exec(clean) || /(parchment)\s*\{/.exec(clean);
  const mappings = mapping ? { value: fill([mapping[1], mapping[2]].filter(Boolean).join(' ').replace(/['"]/g, ''), scope), source: at(mapping.index) } : null;
  const block = /(?:^|\n)\s*dependencies\s*\{/.exec(clean);
  if (block) {
    let depth = 0, end = block.index + block[0].length - 1; for (; end < clean.length; end++) { if (clean[end] === '{') depth++; else if (clean[end] === '}' && !--depth) break; }
    const from = block.index + block[0].length, body = clean.slice(from, end);
    for (const match of body.matchAll(/(?:^|\n)\s*([a-zA-Z]\w*)\s*\(?\s*(?:fg\.deobf\(\s*|platform\(\s*)?(?:(['"])([^'"\n]+)\2|(libs\.[\w.]+)|project\(\s*(?:path\s*[:=]\s*)?(['"])([^'"]+)\5[^)]*\))/g)) {
      if (dependencies.length >= 400) break;
      const library = match[4] ? Object.entries(catalog.libraries).find(([name]) => accessor(name) === match[4].slice(5).toLowerCase()) : null;
      const coordinate = match[3] ? fill(match[3].replace(/\$(\w+)/g, '${$1}').replace(/\$\{(?:project\.|rootProject\.)/g, '${'), scope) : library ? library[1].module + (library[1].version ? ':' + library[1].version : '') : match[6] ? 'project(' + match[6] + ')' : match[4];
      dependencies.push({ configuration: match[1], coordinate, source: at(from + match.index! + 1) });
    }
  }
  return { plugins, unresolved, javaVersion, archiveName, mappings, dependencies };
}

const skipChildren = new Set(['build', 'run', 'runs', 'gradle', 'node_modules', 'src', 'out', 'bin', 'buildSrc']);
async function readModule(root: ConfinedRoot, options: { id: string; path: string; declared: boolean; scope: Scope; catalog: Catalog; coverage: CoverageLog; signal?: AbortSignal; generated: boolean }): Promise<ProjectModule> {
  const { id, path, catalog, coverage, signal } = options, at = (name: string) => path ? path + '/' + name : name;
  signal?.throwIfAborted();
  const text = async (name: string) => { const value = await root.optional(at(name), 512 * 1024, signal, problem => coverage.skip(at(name), problem.code)); if (value !== null) coverage.read(); return value; };
  const scope = path ? within(options.scope, await text('gradle.properties'), at('gradle.properties')) : options.scope;
  const buildFile = await text('build.gradle') !== null ? 'build.gradle' : 'build.gradle.kts', buildText = await text(buildFile);
  const build = readBuild(buildText || '', at(buildFile), catalog, scope), unresolved = [...build.unresolved];
  const sourceSets: ProjectModule['sourceSets'] = [], descriptors: ProjectModule['descriptors'] = [];
  const src = await root.list(at('src'), signal, 200).catch(error => { if (error.code !== 'missing') coverage.failed(at('src'), error); return { entries: [], truncated: false }; });
  for (const item of src.entries) if (item.kind !== 'file') {
    const names = new Set((await root.list(item.path, signal, 200).catch(error => { coverage.failed(item.path, error); return { entries: [] }; })).entries.map(entry => entry.name));
    if (names.has('java') || names.has('kotlin') || names.has('resources')) sourceSets.push({ name: item.name, java: names.has('java'), kotlin: names.has('kotlin'), resources: names.has('resources') });
  }
  let packFormat: number | null = null;
  const views: [DescriptorView, string][] = [['source', at('src/main/resources')], ...(options.generated ? [['generated', at('build/resources/main')], ['generated', at('src/generated/resources')]] as [DescriptorView, string][] : [])];
  // Architectury and MultiLoader templates may keep the metadata in a folder of its own.
  if (await root.isFolder(at('src/main/templates'), signal)) views.push(['source', at('src/main/templates')]);
  for (const [view, folder] of views) {
    for (const name of descriptorPaths) {
      const file = folder + '/' + name, content = await root.optional(file, 512 * 1024, signal, problem => coverage.skip(file, problem.code));
      if (content === null) continue; coverage.read();
      const descriptor = readDescriptor(content, file);
      if (view === 'source' ? !descriptors.some(item => item.view === 'source' && item.descriptor.file.endsWith(name)) : true) descriptors.push({ view, descriptor });
    }
    if (view === 'source' && packFormat === null) { const meta = await root.optional(folder + '/pack.mcmeta', 256 * 1024, signal, problem => coverage.skip(folder + '/pack.mcmeta', problem.code)); if (meta !== null) packFormat = readPackMeta(meta).packFormat; }
  }
  const loaderEvidence: Evidence<LoaderKind>[] = [], declaredBy = (kind: LoaderKind, source: string) => { if (!loaderEvidence.some(item => item.value === kind && item.source === source)) loaderEvidence.push({ value: kind, source }); };
  for (const { view, descriptor } of descriptors) if (view === 'source') declaredBy(descriptor.kind, descriptor.file);
  const fromDescriptors = new Set(loaderEvidence.map(item => item.value)), fromPlugins = new Set<LoaderKind>();
  for (const plugin of build.plugins) {
    const direct = pluginLoaders.find(([pattern]) => pattern.test(plugin.value))?.[1], platform = plugin.value === 'dev.architectury.loom' ? scope.values['loom.platform'] || 'fabric' : '';
    const kind = direct || (['forge', 'neoforge', 'fabric', 'quilt'].includes(platform) ? platform as LoaderKind : undefined);
    if (kind) { fromPlugins.add(kind); declaredBy(kind, plugin.source); }
  }
  const fromProperties = new Set<LoaderKind>();
  for (const [key, kind] of propertyLoaders) if (Object.hasOwn(scope.values, key)) { fromProperties.add(kind); declaredBy(kind, scope.sources[key]); }
  // A descriptor says what is shipped, a plugin what is built, a property only what is named.
  const decisive = fromDescriptors.size ? fromDescriptors : fromPlugins.size ? fromPlugins : buildText !== null || !path ? fromProperties : new Set<LoaderKind>();
  const loader: LoaderKind = decisive.size > 1 ? 'mixed' : [...decisive][0] || 'unknown';
  const conflict = fromDescriptors.size === 1 && fromPlugins.size === 1 && [...fromDescriptors][0] !== [...fromPlugins][0] && !(loader === 'fabric' && fromPlugins.has('quilt'));
  if (conflict) unresolved.push(`The descriptor names ${[...fromDescriptors][0]} but the build plugin is for ${[...fromPlugins][0]}`);
  const own = descriptors.filter(item => item.view === 'source').flatMap(item => item.descriptor.mods), named = own.map(mod => fill(mod.modId, scope));
  for (const name of named) if (name.includes('${')) unresolved.push(`Mod id ${name} is filled in by the build`);
  const languages = sourceSets.some(set => set.java || set.kotlin), name = path.split('/').at(-1) || '';
  const versioned = own[0]?.version ? fill(own[0].version, scope) : null;
  const modVersion = versioned && !versioned.includes('${') ? { value: versioned, source: descriptors[0].descriptor.file } : pick(scope, ['mod_version', 'modVersion', 'version']);
  const display = own[0]?.displayName ? fill(own[0].displayName, scope) : null;
  return {
    id, name: name || 'root', path, declared: options.declared, independent: !!path && (await root.hasFile(at('settings.gradle'), signal) || await root.hasFile(at('settings.gradle.kts'), signal)),
    role: !path ? 'root' : loader !== 'unknown' && (fromDescriptors.size || fromPlugins.size) ? 'loader' : /^(?:common|core|shared|xplat|api)$/i.test(name) || languages ? 'common' : 'other',
    loader, loaderEvidence, conflict, mcVersion: pick(scope, versionKeys.minecraft) || (catalog.versions.minecraft ? { value: catalog.versions.minecraft, source: 'gradle/libs.versions.toml' } : null),
    loaderVersion: versionKeys[loader] ? pick(scope, versionKeys[loader]) || (catalog.versions[loader] ? { value: catalog.versions[loader], source: 'gradle/libs.versions.toml' } : null) : null,
    javaVersion: build.javaVersion || (value => value && Number(value.value) >= 8 && Number(value.value) <= 40 ? { value: Number(value.value), source: value.source } : null)(pick(scope, ['java_version', 'javaVersion', 'minecraft_java'])),
    mappings: build.mappings || pick(scope, ['mapping_version', 'parchment_version', 'parchment_mappings_version', 'neogradle.subsystems.parchment.mappingsVersion']), modVersion, archiveName: build.archiveName || pick(scope, ['archives_base_name', 'archivesBaseName', 'archive_name']),
    plugins: [...new Set(build.plugins.map(plugin => plugin.value))], sourceSets, descriptors, modIds: [...new Set(named.filter(value => !value.includes('${')))], displayName: display && !display.includes('${') ? display : scope.values.mod_name || null, packFormat,
    declaredDependencies: build.dependencies, unresolved, properties: scope.values,
  };
}

/** Reads the whole project model. `generated` also reads descriptors a build has already written. */
export async function readProject(root: ConfinedRoot, options: { generated?: boolean; signal?: AbortSignal } = {}): Promise<ProjectModel> {
  const { signal } = options, coverage = new CoverageLog(), unresolved: string[] = [];
  const text = async (file: string) => await root.optional(file, 512 * 1024, signal, problem => coverage.skip(file, problem.code));
  const catalogText = await text('gradle/libs.versions.toml'), catalog = catalogText ? readCatalog(catalogText) : { versions: {}, plugins: {}, libraries: {} };
  let scope: Scope = { values: {}, sources: {} };
  scope = within(scope, await text('gradle.properties'), 'gradle.properties');
  const settingsFile = await root.hasFile('settings.gradle', signal) ? 'settings.gradle' : 'settings.gradle.kts', settingsText = await text(settingsFile);
  const hasBuild = settingsText !== null || await root.hasFile('build.gradle', signal) || await root.hasFile('build.gradle.kts', signal);
  const settings = settingsText === null ? { projects: new Map<string, { path: string; source: string }>(), unresolved: [] } : readSettings(settingsText, settingsFile);
  unresolved.push(...settings.unresolved);
  const generated = !!options.generated, modules = [await readModule(root, { id: ':', path: '', declared: true, scope, catalog, coverage, signal, generated })];
  if (hasBuild) {
    const seen = new Set<string>(['']);
    for (const [id, project] of settings.projects) {
      if (modules.length >= 80) { coverage.omit(settings.projects.size - modules.length + 1, 'module-limit'); break; }
      const path = project.path.split('/').filter(part => part && part !== '.').join('/');
      if (path.split('/').includes('..')) { unresolved.push(`${project.source}: ${id} lies outside this folder and needs its own permission`); continue; }
      if (seen.has(path)) continue; seen.add(path);
      const kind = await root.kind(path, signal);
      if (kind !== 'folder') { if (kind !== 'missing') coverage.skip(path, kind); unresolved.push(`${project.source}: the folder of ${id} was not found`); continue; }
      modules.push(await readModule(root, { id, path, declared: true, scope, catalog, coverage, signal, generated }));
    }
    // Checkouts that keep one build per folder, and settings this reader could not follow.
    const children = await root.list('', signal, 2000).catch(error => { coverage.failed('', error); return { entries: [], truncated: false }; });
    for (const child of children.entries) {
      if (child.kind === 'file' || child.name.startsWith('.') || skipChildren.has(child.name) || seen.has(child.path)) continue;
      if (modules.length >= 80) { coverage.omit(1, 'module-limit'); break; }
      if (await root.kind(child.path, signal) !== 'folder') continue;
      const module = await readModule(root, { id: ':' + child.name, path: child.path, declared: false, scope, catalog, coverage, signal, generated });
      if (module.descriptors.some(item => item.view === 'source') || (module.plugins.length && module.loader !== 'unknown')) modules.push(module);
    }
  }
  const markers = modules[0].descriptors.filter(item => item.view === 'source').map(item => item.descriptor.file.replace(/^src\/main\/(?:resources|templates)\//, ''));
  for (const name of ['build.gradle', 'build.gradle.kts', 'gradle.properties', 'gradle/libs.versions.toml']) if (name === 'gradle/libs.versions.toml' ? catalogText !== null : await root.hasFile(name, signal)) markers.push(name);
  return { modules, hasBuild, architectury: modules.some(module => module.plugins.some(plugin => plugin === 'architectury-plugin' || plugin.startsWith('dev.architectury'))), markers: [...new Set(markers)], unresolved, properties: scope.values, coverage: coverage.value };
}
