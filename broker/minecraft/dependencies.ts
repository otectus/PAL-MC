/**
 * MC-01: the module map and the dependency matrix. Three descriptions of a mod can differ: the template in its
 * source, the descriptor a build generated and the one inside the JAR a player receives. They are compared as three
 * sources, and the packaged one decides when it exists. What is installed is a fourth, separate observation.
 */
import type { DeclaredDependency, Descriptor } from './descriptors.ts';
import type { Context } from './operations.ts';
import { fill, type ProjectModule } from './modules.ts';
import { CoverageLog, type ReadScope } from './reader.ts';
import { plural, quote, Report } from './report.ts';
import { readClasses, noteSkipped } from './jvm-index.ts';
import type { AnalysisReport, LoaderKind, Span } from './types.ts';
import { checkRange, rangeSyntaxFor, type RangeCheck } from './versions.ts';
import { installedView, isPlatform, meantFor, newestBuild, Owners, projectView, type InstalledView } from './workspace.ts';

export type DependencyState = 'satisfied' | 'required missing' | 'required incompatible' | 'optional absent' | 'optional incompatible' | 'conflict present' | 'conflict absent' | 'embedded' | 'duplicate' | 'unresolved' | 'not checked' | 'not needed';
export type MatrixRow = { modId: string; owner: string; module: string; loader: LoaderKind; relation: DeclaredDependency['relation']; range: string | null; side: DeclaredDependency['side']; client: DependencyState; server: DependencyState; installed: string | null; declaredIn: string[]; gradle: string[]; evidence: Span[] };
export const rangeText = (range: string | string[] | null) => Array.isArray(range) ? range.join(' || ') : range;
export const platformIds = new Set(['minecraft', 'forge', 'neoforge', 'java', 'fabricloader', 'fabric-loader', 'quilt_loader']);
const compact = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Dependency identity inside one module: which mod asks for which mod. Ids keep their case, since it matters to the loader. */
const keyOf = (item: DeclaredDependency) => item.owner + '\0' + item.modId;
export function filled(descriptor: Descriptor, values: Record<string, string>): Descriptor {
  const put = (text: string) => fill(text, { values });
  return { ...descriptor, mods: descriptor.mods.map(mod => ({ ...mod, modId: put(mod.modId), version: mod.version && put(mod.version) })), dependencies: descriptor.dependencies.map(item => ({ ...item, owner: put(item.owner), modId: put(item.modId), versionRange: Array.isArray(item.versionRange) ? item.versionRange.map(put) : item.versionRange && put(item.versionRange) })) };
}

/** What an instance has under each mod id: files, provided ids and jars inside jars. */
export function installedIds(view: InstalledView) {
  const ids = new Map<string, { version: string | null; file: string; embedded: boolean }[]>(), put = (id: string, value: { version: string | null; file: string; embedded: boolean }) => { const list = ids.get(id); if (list) list.push(value); else ids.set(id, [value]); };
  // One file may describe itself to several loaders; it is still one copy of the mod.
  for (const jar of view.jars) { for (const mod of jar.meta.declared.filter((mod, at, all) => all.findIndex(other => other.modId === mod.modId) === at)) put(mod.modId, { version: mod.version, file: jar.meta.fileName, embedded: false }); for (const item of jar.meta.embedded) put(item.id.split(':').at(-1)!, { version: item.version, file: `${jar.meta.fileName}!/${item.path}`, embedded: true }); }
  if (view.mcVersion) put('minecraft', { version: view.mcVersion, file: 'the instance', embedded: false });
  if (view.identity.loaderVersion) for (const id of view.loader === 'fabric' ? ['fabricloader', 'fabric-loader'] : view.loader === 'quilt' ? ['quilt_loader', 'fabricloader'] : [view.loader]) put(id, { version: view.identity.loaderVersion, file: 'the instance', embedded: false });
  return ids;
}
export function dependencyState(item: DeclaredDependency, loader: LoaderKind, installed: ReturnType<typeof installedIds> | null, embedded: boolean): { state: DependencyState; version: string | null; range: RangeCheck | null } {
  if (item.modId.includes('${') || rangeText(item.versionRange)?.includes('${')) return { state: 'unresolved', version: null, range: null };
  if (!installed) return { state: embedded ? 'embedded' : 'not checked', version: null, range: null };
  const copies = installed.get(item.modId) || [], files = copies.filter(copy => !copy.embedded);
  if (item.modId === 'java' || platformIds.has(item.modId) && !copies.length) return { state: 'not checked', version: null, range: null };
  if (!copies.length) return { state: embedded ? 'embedded' : item.relation === 'required' ? 'required missing' : item.relation === 'optional' ? 'optional absent' : 'conflict absent', version: null, range: null };
  if (files.length > 1) return { state: 'duplicate', version: files.map(copy => copy.version || '?').join(', '), range: null };
  const { version } = files[0] || copies[0], range = checkRange(version, item.versionRange, rangeSyntaxFor(loader));
  const clash = item.relation === 'incompatible' || item.relation === 'discouraged';
  const state: DependencyState = range === 'unresolved' ? 'unresolved' : clash ? range === 'satisfied' ? 'conflict present' : 'conflict absent' : range === 'unsatisfied' ? item.relation === 'required' ? 'required incompatible' : 'optional incompatible' : files.length ? 'satisfied' : 'embedded';
  return { state, version, range };
}

export type ModuleMapInput = { mod: ReadScope; pack?: ReadScope; module?: string; gameRoot?: string };
export async function moduleMap({ index, signal, open }: Context, input: ModuleMapInput): Promise<AnalysisReport> {
  const report = new Report('mc_module_map'), coverage = new CoverageLog(), view = await projectView(index, await open(input.mod), { module: input.module, generated: true }, coverage, signal), { project } = view;
  const pack = input.pack ? await installedView(index, await open(input.pack), { gameRoot: input.gameRoot }, coverage, signal) : null, installed = pack && installedIds(pack), target = 'project';
  const shown = project.modules.filter(module => !input.module || [module.id, module.path, module.name].includes(input.module)), rows: MatrixRow[] = [], ownIds = new Set(project.modules.flatMap(module => module.modIds));

  for (const text of [...project.unresolved, ...shown.flatMap(module => module.unresolved.map(item => `${module.id} ${item}`))]) report.limit(text);
  report.limit('Values a build script computes, environment overrides and command-line properties are not evaluated.');
  for (const module of shown) {
    if (module.conflict) report.add({ rule: 'loader-conflict', severity: 'warning', confidence: 'likely', title: `${module.id} describes one loader and builds for another`, detail: module.loaderEvidence.map(item => `${item.value} from ${item.source}`).slice(0, 6).join('; '), evidence: module.loaderEvidence.slice(0, 6).map(item => spanOf(target, item.source)) });
    const sources = module.descriptors.filter(item => item.view === 'source').map(item => filled(item.descriptor, { ...module.properties, ...propertiesOf(module) })), generated = module.descriptors.filter(item => item.view === 'generated').map(item => item.descriptor), build = newestBuild(view, module);
    for (const { descriptor } of module.descriptors) for (const item of descriptor.diagnostics) report.add({ rule: 'descriptor-' + (item.severity === 'error' ? 'invalid' : 'warning'), severity: item.severity, confidence: 'verified', title: `${module.id}: ${item.message}`, evidence: [{ target, path: descriptor.file, line: item.line }] });
    compareDescriptors(report, target, module, sources, generated, build);
    const fits = !pack || meantFor(module, build?.meta.loaders || [module.loader], pack) !== false, seen = fits ? installed : null;
    if (!fits) report.limit(`${module.id} is built for ${module.loader}${module.mcVersion ? ' ' + module.mcVersion.value : ''}, so it was not compared with ${pack!.label}.`);
    // The most direct description that exists decides; the others are listed beside it.
    const packaged = build?.meta.dependencies || [], effective = new Map<string, { item: DeclaredDependency; from: string[]; evidence: Span[] }>();
    const take = (items: DeclaredDependency[], from: string, file: string, member?: string) => { for (const item of items) { const key = keyOf(item), old = effective.get(key), span: Span = { target, path: file, ...(member ? { member } : {}), ...(item.line !== null ? { line: item.line } : {}) }; if (old) { old.from.push(from); old.evidence.push(span); } else effective.set(key, { item, from: [from], evidence: [span] }); } };
    if (build) take(packaged, 'packaged', build.rel, build.meta.loader === 'neoforge' ? 'META-INF/neoforge.mods.toml' : build.meta.loader === 'forge' ? 'META-INF/mods.toml' : 'fabric.mod.json');
    for (const item of generated) take(item.dependencies, 'generated', item.file);
    // An entry a script block writes in a loop has no name of its own; the built file shows what came of it.
    for (const item of sources) take(build && item.scripted ? item.dependencies.filter(entry => !entry.modId.includes('${')) : item.dependencies, 'source', item.file);
    if (sources.some(item => item.scripted) && !build) report.limit(`${module.id}: the build runs code inside the descriptor template, so its dependencies are only known after a build.`);
    const inside = new Set((build?.meta.embedded || []).map(item => compact(item.id.split(':').at(-1)!)));
    for (const { item, from, evidence } of effective.values()) {
      const loader = build?.meta.loader || module.loader, embedded = inside.has(compact(item.modId)), { state, version } = dependencyState(item, loader, seen, embedded);
      const gradle = module.declaredDependencies.filter(entry => entry.coordinate.split(/[:/()]/).some(part => compact(part.replace(/-(?:fabric|forge|neoforge|common|\d).*$/i, '')) === compact(item.modId))).map(entry => entry.configuration);
      const row: MatrixRow = { modId: item.modId, owner: item.owner, module: module.id, loader, relation: item.relation, range: rangeText(item.versionRange), side: item.side, client: item.side === 'SERVER' ? 'not needed' : state, server: item.side === 'CLIENT' ? 'not needed' : state, installed: version, declaredIn: [...new Set(from)], gradle: [...new Set(gradle)], evidence };
      rows.push(row); explain(report, row, state, platformIds.has(item.modId), pack);
    }
    // A mod the build compiles against, but no descriptor mentions, is a dependency nobody is told about.
    if (pack && build && fits) await undeclared(index, view.root, build, pack, new Set([...effective.values()].map(entry => entry.item.modId)), ownIds, report, coverage, signal);
    if (!build) report.limit(`${module.id} has no built JAR in build/libs, so what a player would receive was not checked.`);
  }

  report.table('modules', 'Modules', ['Module', 'Folder', 'Role', 'Loader', 'Minecraft', 'Loader version', 'Java', 'Mappings', 'Mod IDs', 'Source sets', 'Newest JAR'], shown.map(module => [module.id, module.path || '.', module.role, module.loader, module.mcVersion?.value, module.loaderVersion?.value, module.javaVersion?.value, module.mappings?.value, module.modIds.join(', '), module.sourceSets.map(set => set.name + (set.kotlin ? ' (Kotlin)' : '')).join(', '), newestBuild(view, module)?.meta.fileName]));
  report.table('dependencies', 'Dependency matrix', ['Dependency', 'Needed by', 'Module', 'Loader', 'Relation', 'Range', 'Client', 'Server', 'Installed', 'Declared in', 'Gradle'], rows.sort((a, b) => Number(platformIds.has(a.modId)) - Number(platformIds.has(b.modId)) || (a.modId < b.modId ? -1 : a.modId > b.modId ? 1 : 0)).map(row => [row.modId, row.owner, row.module, row.loader, row.relation, row.range, row.client, row.server, row.installed, row.declaredIn.join(', '), row.gradle.join(', ')]));
  report.table('evidence', 'Where each value comes from', ['Module', 'Value', 'Is', 'From'], shown.flatMap(module => ([['Minecraft', module.mcVersion], ['Loader version', module.loaderVersion], ['Java', module.javaVersion], ['Mappings', module.mappings], ['Version', module.modVersion], ['Archive name', module.archiveName]] as const).filter(([, value]) => value).map(([name, value]) => [module.id, name, String(value!.value), value!.source]).concat(module.loaderEvidence.map(item => [module.id, 'Loader', item.value, item.source]))));
  report.data = { modules: shown.map(({ descriptors, properties: _private, ...module }) => ({ ...module, descriptors: descriptors.map(({ view, descriptor }) => ({ view, file: descriptor.file, kind: descriptor.kind, mods: descriptor.mods, mixins: descriptor.mixins.map(item => item.config) })) })), dependencies: rows };
  if (!pack) report.next('Link an instance to compare these dependencies with what is installed.');
  const bad = rows.filter(row => ['required missing', 'required incompatible', 'conflict present', 'duplicate'].includes(row.client) || ['required missing', 'required incompatible', 'conflict present', 'duplicate'].includes(row.server)).length, loaders = [...new Set(shown.map(module => module.loader).filter(loader => loader !== 'unknown'))];
  return report.finish({
    targets: [{ role: target, label: view.label }, ...(pack ? [{ role: 'instance', label: pack.label }] : [])], coverage: coverage.value,
    verdict: bad ? 'dependencies_unmet' : report.count('error') ? 'problems' : 'mapped',
    summary: `${plural(shown.length, 'module')} for ${loaders.join(', ') || 'no recognized loader'}, ${plural(rows.filter(row => !platformIds.has(row.modId)).length, 'mod dependency', 'mod dependencies')}${pack ? bad ? `, ${bad} not met in ${pack.label}` : `, all required ones met in ${pack.label}` : ''}.`,
  });
}
export const spanOf = (target: string, source: string): Span => { const match = /^(.+):(\d+)$/.exec(source); return match ? { target, path: match[1], line: Number(match[2]) } : { target, path: source }; };
export const propertiesOf = (module: ProjectModule): Record<string, string> => ({ ...(module.modVersion && !module.modVersion.value.includes('${') ? { mod_version: module.modVersion.value, version: module.modVersion.value } : {}) });

export function compareDescriptors(report: Report, target: string, module: ProjectModule, sources: Descriptor[], generated: Descriptor[], build: ReturnType<typeof newestBuild>) {
  if (!build) return;
  const where: Span = { target, path: build.rel };
  for (const mod of build.meta.declared) if (mod.version?.includes('${')) report.add({ rule: 'placeholder-shipped', severity: 'error', confidence: 'verified', title: `${build.meta.fileName} still contains ${mod.version}`, detail: 'The build did not fill in this value.', evidence: [where] });
  for (const item of build.meta.dependencies) { const range = rangeText(item.versionRange); if (range?.includes('${') || item.modId.includes('${')) report.add({ rule: 'placeholder-shipped', severity: 'error', confidence: 'verified', title: `${build.meta.fileName} ships the unfilled value ${quote(range?.includes('${') ? range : item.modId, 80)}`, evidence: [where] }); }
  for (const [name, list] of [['the source', sources], ['the generated descriptor', generated]] as const) for (const descriptor of list) {
    if (descriptor.kind !== build.meta.loader && !build.meta.loaders.includes(descriptor.kind)) continue;
    const version = descriptor.mods[0]?.version, shipped = build.meta.declared.find(item => item.modId === descriptor.mods[0]?.modId)?.version;
    if (version && shipped && !version.includes('${') && version !== shipped) report.add({ rule: 'packaged-version-differs', severity: 'warning', confidence: 'verified', title: `${build.meta.fileName} is version ${shipped}, and ${name} says ${version}`, detail: 'The JAR was built before the version changed, or the build sets it another way.', evidence: [where, { target, path: descriptor.file, line: descriptor.mods[0].line ?? undefined }] });
    const packaged = new Map(build.meta.dependencies.map(item => [keyOf(item), item]));
    for (const item of descriptor.dependencies) {
      if (item.modId.includes('${')) continue; const other = packaged.get(keyOf(item)), span: Span = { target, path: descriptor.file, line: item.line ?? undefined }; packaged.delete(keyOf(item));
      if (!other) { report.add({ rule: 'packaged-dependency-missing', severity: 'warning', confidence: 'verified', title: `${module.id}: ${name} declares ${item.modId}, and ${build.meta.fileName} does not`, evidence: [span, where] }); continue; }
      const [a, b] = [rangeText(item.versionRange), rangeText(other.versionRange)];
      if (item.relation !== other.relation || item.side !== other.side || a !== b && !a?.includes('${')) report.add({ rule: 'packaged-dependency-differs', severity: 'warning', confidence: 'verified', title: `${module.id}: ${item.modId} is ${item.relation} ${a || 'any'} in ${name}, and ${other.relation} ${b || 'any'} in ${build.meta.fileName}`, evidence: [span, where] });
    }
    if (!descriptor.scripted && (descriptor.dependencies.length || descriptor.mods.length)) for (const item of packaged.values()) report.add({ rule: 'packaged-dependency-extra', severity: 'info', confidence: 'verified', title: `${module.id}: ${build.meta.fileName} declares ${item.modId}, and ${name} does not`, evidence: [where] });
  }
}
function explain(report: Report, row: MatrixRow, state: DependencyState, platform: boolean, pack: InstalledView | null) {
  const need = `${row.modId}${row.range ? ' ' + row.range : ''}`, where = pack?.label || '', evidence = row.evidence.slice(0, 3);
  const say = (rule: string, severity: 'error' | 'warning' | 'info', title: string, detail?: string) => report.add({ rule, severity, confidence: 'verified', title, detail, evidence });
  if (state === 'required missing') say('required-missing', 'error', `${row.owner} needs ${need}, which ${where} does not have`);
  else if (state === 'required incompatible') say('required-incompatible', 'error', `${row.owner} needs ${need}, and ${where} has ${row.installed}`, platform ? 'This build is for another version of the game or loader.' : undefined);
  else if (state === 'optional incompatible') say('optional-incompatible', 'warning', `${row.owner} supports ${need} when present, and ${where} has ${row.installed}`, row.loader === 'forge' || row.loader === 'neoforge' ? 'The loader refuses to start when an optional mod is present in a version outside its range.' : undefined);
  else if (state === 'conflict present') say('conflict-present', row.relation === 'incompatible' ? 'error' : 'warning', `${row.owner} declares ${row.modId} ${row.relation}, and ${where} has ${row.installed}`);
  else if (state === 'duplicate') say('duplicate-mod', 'error', `${where} has more than one ${row.modId}: ${row.installed}`);
  else if (state === 'unresolved') say('range-unresolved', 'info', `The range of ${row.modId} for ${row.owner} could not be evaluated: ${row.range || 'no version is known'}`);
}
async function undeclared(index: Context['index'], root: Parameters<typeof readClasses>[1], build: NonNullable<ReturnType<typeof newestBuild>>, pack: InstalledView, declared: Set<string>, ownIds: Set<string>, report: Report, coverage: CoverageLog, signal: AbortSignal) {
  const set = await readClasses(index, root, build.rel, build.meta.sha256, signal), owners = new Owners(), found = new Map<string, { from: string; to: string }[]>(); noteSkipped(set, build.meta.fileName, coverage);
  for (const jar of pack.jars) if (!jar.meta.modIds.some(id => ownIds.has(id))) await owners.add(index, pack.root, jar, coverage, signal);
  for (const [name, info] of set.classes) for (const method of info.methods) for (const call of method.calls) {
    if (set.classes.has(call.owner) || isPlatform(call.owner)) continue; const ids = owners.of(call.owner); if (ids.length !== 1 || declared.has(ids[0])) continue;
    const list = found.get(ids[0]); if (!list) found.set(ids[0], [{ from: name, to: call.owner }]); else if (list.length < 6 && !list.some(item => item.from === name)) list.push({ from: name, to: call.owner });
  }
  for (const [id, uses] of found) report.add({ rule: 'undeclared-reference', severity: 'warning', confidence: 'likely', title: `${build.meta.fileName} uses classes of ${id}, which no descriptor mentions`, detail: 'Declare it as optional or required so the loader can check its version and load order.', evidence: uses.map(use => ({ target: 'project', path: build.rel, member: use.from + '.class', excerpt: use.to })) });
}
