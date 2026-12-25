/**
 * MC-02: whether a mod can load when an optional mod is absent, and whether its mixins and access rules match what they
 * change. Loading is followed the way the game starts a mod: from its entry points through supertypes, reflection over
 * event listeners and code that runs, up to the first class another mod owns. Nothing is loaded or executed.
 */
import { typesOf, dotted, type Call, type ClassInfo, type Method, Classpath, readClasses } from './jvm-index.ts';
import type { Context } from './operations.ts';
import { CoverageLog, type ReadScope } from './reader.ts';
import { plural, Report } from './report.ts';
import { checkAccess, checkMixins, mixinCollisions, readMixin, readMixinConfig, type Artifact, type MixinFacts } from './transforms.ts';
import type { AnalysisReport, LoaderKind, Span } from './types.ts';
import { gameFor, gameJars, installedView, isPlatform, meantFor, newestBuild, Owners, projectView, withArtifact, type InstalledView } from './workspace.ts';

type Side = 'both' | 'client' | 'server';
export type Entry = { name: string; why: string; side: Side; method: string | null; /** Every method signature is resolved by reflection. */ reflective: boolean };
const value = (raw: unknown): any => Array.isArray(raw) ? raw.length === 1 ? raw[0] : raw : raw;
const sideOf = (raw: unknown): Side => { const names = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).map(item => String((item as any)?.value ?? item)); return names.length === 1 ? /CLIENT/i.test(names[0]) ? 'client' : /SERVER/i.test(names[0]) ? 'server' : 'both' : 'both'; };

/** Where the loader starts running a mod's code. */
export function entryPoints(artifact: { classes: Map<string, ClassInfo>; kind: string }, fabric: { kind: string; value: string }[] = []): Entry[] {
  const out: Entry[] = [];
  for (const info of artifact.classes.values()) for (const annotation of info.annotations) {
    const type = annotation.type;
    if (/^net\/(?:minecraftforge|neoforged)\/fml\/common\/Mod$/.test(type)) out.push({ name: info.name, why: '@Mod', side: sideOf(annotation.values.dist), method: '<init>', reflective: false });
    else if (/^net\/(?:minecraftforge|neoforged)\/(?:fml\/common\/(?:Mod\$)?EventBusSubscriber|fml\/common\/EventBusSubscriber)$/.test(type)) out.push({ name: info.name, why: '@EventBusSubscriber', side: sideOf(annotation.values.value), method: null, reflective: true });
  }
  for (const item of fabric) { const [owner, method] = item.value.split('::'), name = owner.replaceAll('.', '/'); if (artifact.classes.has(name)) out.push({ name, why: `the ${item.kind} entry point`, side: item.kind === 'client' ? 'client' : item.kind === 'server' ? 'server' : 'both', method: method || ({ main: 'onInitialize', client: 'onInitializeClient', server: 'onInitializeServer' } as Record<string, string>)[item.kind] || null, reflective: false }); }
  return out;
}
const presence = /^(?:isLoaded|isModLoaded|getModContainerById|getModFileById|getModContainer)$/;
const modIdText = /^[a-z][a-z0-9_-]{1,63}$/;
/** Methods of the mod that answer whether another mod is present, with the ids they ask about. `*` is an id only known at run time. */
export type Helpers = Map<string, string[]>;
/** The mod ids a call asks about, or null when it asks nothing of the kind. */
function asked(call: Call, helpers: Helpers): string[] | null {
  if (call.how !== 'call') return null;
  const text = call.text && modIdText.test(call.text) ? [call.text] : null;
  if (presence.test(call.name) && /(?:ModList|LoadingModList|FabricLoader|QuiltLoader)$/.test(call.owner)) return text || ['*'];
  const known = helpers.get(`${call.owner}.${call.name}`); return known ? known.includes('*') && text ? text : known : null;
}
export function presenceHelpers(classes: Map<string, ClassInfo>, known: string[] = []): Helpers {
  const out: Helpers = new Map(), squeeze = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, ''), names = known.filter(id => id.length > 3).map(id => [id, squeeze(id)] as const);
  // A yes-or-no method named after a mod, such as `CuriosCompat.isAvailable()`, answers for it even when it asks through a stored field.
  if (names.length) for (const info of classes.values()) for (const method of info.methods) if (method.desc.endsWith(')Z') && /present|loaded|supported|available|installed|enabled|active/i.test(method.name)) { const text = squeeze(info.name.split('/').at(-1)! + method.name), ids = names.filter(([, name]) => text.includes(name)).map(([id]) => id); if (ids.length) out.set(`${info.name}.${method.name}`, ids); }
  for (const info of classes.values()) for (const method of info.methods) if (method.desc.endsWith(')Z')) { const ids = method.calls.flatMap(call => asked(call, out) || []); if (ids.length) out.set(`${info.name}.${method.name}`, [...new Set([...ids, ...out.get(`${info.name}.${method.name}`) || []])]); }
  return out;
}
export type Reference = { target: string; from: string; method: string | null; how: 'supertype' | 'signature' | 'code' | 'field' | 'verification'; guarded: string[]; deferred: boolean; path: string[]; side: Side; line: number | null };

const nothing = () => {};
const both = (a: string[], b: string[]) => a.filter(item => b.includes(item));
/**
 * Follows loading and execution. `foreign` decides which classes are the ones that may be missing. A method is followed
 * again only when it is reached with fewer checks than before, so the walk ends however many checks a mod combines.
 */
export async function follow(classes: Map<string, ClassInfo>, entries: Entry[], foreign: (name: string) => boolean, helpers: Helpers = new Map(), handlers: Set<string> = new Set(), signal?: AbortSignal): Promise<Reference[]> {
  const found = new Map<string, Reference[]>(), loaded = new Map<string, string[]>(), ran = new Map<string, string[]>();
  type Step = { path: string[]; guarded: string[]; deferred: boolean; side: Side };
  const queue: (() => void)[] = [];
  /** The checks known to hold on every path here so far, or null when this visit adds no new way in. */
  const fewer = (seen: Map<string, string[]>, name: string, step: Step): string[] | null => {
    const wide = step.side === 'both' ? undefined : seen.get(name + '|both'); if (wide && wide.every(id => step.guarded.includes(id))) return null;
    const key = `${name}|${step.side}`, old = seen.get(key); if (old && old.every(id => step.guarded.includes(id))) return null;
    const now = old ? both(old, step.guarded) : step.guarded; seen.set(key, now); return now;
  };
  const note = (target: string, from: string, how: Reference['how'], step: Step, method: Method | null) => {
    const key = [target, from, how, step.side].join('|'), old = found.get(key) || []; if (old.length >= 12 || old.some(item => item.guarded.every(id => step.guarded.includes(id)))) return;
    if (!old.length) found.set(key, old); old.push({ target, from, method: method?.name ?? null, how, guarded: step.guarded, deferred: step.deferred, path: step.path, side: step.side, line: method?.line ?? null });
  };
  const load = (name: string, step: Step) => {
    const info = classes.get(name); if (!info || !fewer(loaded, name, step)) return;
    for (const parent of [info.superName, ...info.interfaces]) if (parent) { if (foreign(parent)) note(parent, name, 'supertype', step, null); else if (classes.has(parent)) load(parent, { ...step, path: [...step.path, parent] }); }
  };
  const starts = new Map<string, Method | undefined>();
  const initialize = (name: string, step: Step) => { load(name, step); if (!starts.has(name)) starts.set(name, classes.get(name)?.methods.find(method => method.name === '<clinit>')); const start = starts.get(name); if (start) queue.push(() => run(name, start, step)); };
  const reflect = (name: string, step: Step) => { const info = classes.get(name); if (!info) return; for (const method of info.methods) for (const type of typesOf(method.desc)) if (foreign(type)) note(type, name, 'signature', step, method); };
  const resolve = (call: Call): [ClassInfo, Method] | null => { for (let owner = classes.get(call.owner); owner; owner = owner.superName ? classes.get(owner.superName) : undefined) { const method = owner.methods.find(item => item.name === call.name && item.desc === call.desc); if (method) return [owner, method]; } return null; };
  const run = (name: string, method: Method, from: Step) => {
    if (!fewer(ran, `${name}.${method.name}${method.desc}`, from)) return;
    const checks = method.calls.flatMap((call, at) => { const ids = asked(call, helpers); return ids ? [{ at, ids, branch: call.branch }] : []; });
    // A check covers what runs only after it said yes, or everything behind it when its answer is kept for later.
    const at = (index: number): Step => { if (method.caught?.some(range => index >= range[0] && index < range[1])) return { ...from, guarded: [...new Set([...from.guarded, '*'])].sort() }; const ids = checks.filter(check => check.branch ? index >= check.branch[0] && index < check.branch[1] : index > check.at).flatMap(check => check.ids); return ids.length ? { ...from, guarded: [...new Set([...from.guarded, ...ids])].sort() } : from; };
    const sides = sideChecks(method), sideAt = (index: number, side: Side): Side => sides.findLast(check => index >= check.from && index < check.to)?.side || side;
    const packets = method.calls.some(registering);
    for (const [index, call] of method.calls.entries()) {
      if (!call.owner) continue; const step = { ...at(index), side: sideAt(index, from.side) }, covered = step.guarded.length > from.guarded.length;
      if (call.how === 'handle' && packets && classes.has(call.owner)) { const to = direction(method, index); if (to) step.side = to; else { handlers.add(`${call.owner}.${call.name}`); step.side = 'client'; } }
      const inner: Step = { ...step, deferred: step.deferred || call.how === 'handle', path: [...step.path, call.name && classes.has(call.owner) ? `${call.owner}.${call.name}` : call.owner] };
      if (foreign(call.owner)) { note(call.owner, name, call.how === 'field' || call.how === 'static-field' ? 'field' : 'code', step, method); continue; }
      for (const type of call.how === 'type' ? [] : typesOf(call.desc)) if (foreign(type) && classes.has(call.owner) && call.how === 'handle') note(type, name, 'signature', inner, method);
      const own = classes.get(call.owner); if (!own) continue;
      if (call.how === 'type') { load(call.owner, inner); continue; }
      // A guard in the same method does not help when checking that method already needs the class behind it.
      if (call.how === 'new' && covered) for (const parent of [own.superName, ...own.interfaces]) if (parent && foreign(parent) && parent === own.superName) note(parent, name, 'verification', { ...from, path: inner.path }, method);
      initialize(call.owner, inner); const target = resolve(call); if (target) queue.push(() => run(target[0].name, target[1], inner));
      // Handing an own object to an event bus makes the bus look at every one of its methods.
    }
    const registers = method.calls.some(call => call.name === 'register' && /IEventBus$/.test(call.owner));
    if (registers) for (const call of method.calls) if ((call.how === 'new' || call.how === 'type') && classes.get(call.owner)?.methods.some(item => item.annotations.some(annotation => annotation.type.endsWith('/SubscribeEvent')))) reflect(call.owner, { ...at(method.calls.indexOf(call)), path: [...from.path, call.owner] });
  };
  for (const entry of entries) {
    const info = classes.get(entry.name); if (!info) continue; const step: Step = { path: [entry.name], guarded: [], deferred: false, side: entry.side };
    initialize(entry.name, step); if (entry.reflective) reflect(entry.name, step);
    for (const method of info.methods) if (entry.method ? method.name === entry.method : method.annotations.some(item => item.type.endsWith('/SubscribeEvent'))) queue.push(() => run(entry.name, method, { ...step, deferred: entry.reflective }));
  }
  for (let at = 0; at < queue.length; at++) { queue[at](); queue[at] = nothing; if (at % 1000 === 999) { signal?.throwIfAborted(); await new Promise(resolve => setImmediate(resolve)); } }
  return [...found.values()].flat().sort((a, b) => a.path.length - b.path.length);
}

/** Registering a handler, as opposed to sending through the same channel. */
const registering = (call: Call) => call.how === 'call' && registrar.test(call.owner) && /^(?:register|messageBuilder|consumer|add$|play|common|configuration|optional)/i.test(call.name);
const registrar = /(?:SimpleChannel(?:\$MessageBuilder)?|PayloadRegistrar|IPayloadRegistrar|ClientPlayNetworking|ServerPlayNetworking|ClientConfigurationNetworking|ServerConfigurationNetworking)$/;
/** Which side runs a packet handler, when the registration around it says so. */
function direction(method: Method, index: number): Side | null {
  const after = method.calls.slice(index + 1, index + 12).find(registering), before = method.calls.slice(Math.max(0, index - 14), index + 6);
  if (after) { if (/ToClient$/.test(after.name) || /^Client/.test(after.owner.split('/').at(-1)!)) return 'client'; if (/ToServer$/.test(after.name) || /^Server/.test(after.owner.split('/').at(-1)!)) return 'server'; }
  const named = before.findLast(call => call.how === 'static-field' && /_TO_(?:CLIENT|SERVER)$/.test(call.name)); return named ? named.name.endsWith('CLIENT') ? 'client' : 'server' : null;
}
/** Parts of a method that only one side runs, from checks of the distribution or of a level. */
function sideChecks(method: Method): { from: number; to: number; side: Side }[] {
  const out: { from: number; to: number; side: Side }[] = [], put = (range: [number, number] | undefined, side: Side) => { if (range && range[1] > range[0]) out.push({ from: range[0], to: range[1], side }); }, { calls } = method;
  for (const [index, call] of calls.entries()) {
    const other = calls[index - 1], constant = [call, other].find(item => item?.how === 'static-field' && /\/(?:Dist|EnvType)$/.test(item.owner) && /^(?:CLIENT|DEDICATED_SERVER|SERVER)$/.test(item.name));
    let yes: Side | null = null;
    if (call.branch && call.how === 'static-field' && constant) yes = constant.name === 'CLIENT' ? 'client' : 'server';
    else if (call.branch && /^(?:isClient|isClientSide)$/.test(call.name)) yes = 'client'; else if (call.branch && /^(?:isDedicatedServer|isServer)$/.test(call.name) && /(?:Dist|EnvType)$/.test(call.owner)) yes = 'server';
    if (yes) { put(call.branch, yes); put(call.otherwise, yes === 'client' ? 'server' : 'client'); continue; }
    // DistExecutor.unsafeRunWhenOn(Dist.CLIENT, () -> …): the lambdas between the constant and the call run there alone.
    if (/DistExecutor$/.test(call.owner) && /WhenOn$/.test(call.name)) { const start = calls.findLastIndex((item, at) => at < index && item.how === 'static-field' && /\/Dist$/.test(item.owner)); if (start >= 0) put([start, index + 1], calls[start].name === 'CLIENT' ? 'client' : 'server'); }
    else if (/DistExecutor$/.test(call.owner) && /RunForDist$/.test(call.name)) { const handles = calls.flatMap((item, at) => at < index && item.how === 'handle' ? [at] : []).slice(-2); if (handles.length === 2) { put([handles[0], handles[0] + 1], 'client'); put([handles[1], handles[1] + 1], 'server'); } }
  }
  // Inner ranges come later and win.
  return out.sort((a, b) => (b.to - b.from) - (a.to - a.from));
}

const clientOnly = (name: string) => /^(?:net\/minecraft\/client\/|com\/mojang\/blaze3d\/|net\/(?:minecraftforge|neoforged\/neoforge)\/client\/)/.test(name);
export type LinkageInput = { mod: ReadScope; pack?: ReadScope; module?: string; loader?: LoaderKind; optionalMod?: string; gameRoot?: string };
export async function linkageReview({ index, signal, open }: Context, input: LinkageInput): Promise<AnalysisReport> {
  const report = new Report('mc_linkage_review'), coverage = new CoverageLog(), root = await open(input.mod), view = await projectView(index, root, { module: input.module }, coverage, signal);
  const pack = input.pack ? await installedView(index, await open(input.pack), { gameRoot: input.gameRoot }, coverage, signal) : null, targets = [{ role: 'project', label: view.label }, ...(pack ? [{ role: 'instance', label: pack.label }] : [])];
  const modules = view.project.modules.filter(module => !input.module || [module.id, module.path, module.name].includes(input.module)), builds = modules.map(module => newestBuild(view, module, input.loader)).filter(jar => !!jar);
  if (!builds.length) { report.next('Build the project, then run this check again.'); return report.finish({ targets, coverage: coverage.value, verdict: 'unbuilt', confidence: 'unknown', summary: `${view.label} has no built JAR${input.loader ? ' for ' + input.loader : ''}, and loading can only be followed through compiled classes.` }); }
  const mixinRows: string[][] = [], accessRows: string[][] = [], pathRows: string[][] = [], known = await gameJars(root, view.project, coverage, signal);
  for (const jar of builds) await withArtifact(index, root, jar, jar.meta.fileName, jar.module.mcVersion?.value || null, coverage, async artifact => {
    const classpath = new Classpath(index, artifact.classes, signal);
    try {
    for (const item of gameFor(known, jar.module)) { const read = await index.read(root, item.rel, signal).catch(error => { coverage.failed(item.rel, error); return null; }); if (read) await classpath.add(root, item.rel, read.meta.sha256, item.rel.split('/').at(-1)!); }
    const ids = new Set(jar.meta.modIds), fits = pack && meantFor(jar.module, jar.meta.loaders, pack) !== false, others = (fits ? pack!.jars : []).filter(other => !other.meta.modIds.some(id => ids.has(id)));
    if (pack && !fits) report.limit(`${jar.module.id} is built for ${jar.module.loader}${jar.module.mcVersion ? ' ' + jar.module.mcVersion.value : ''}, so it was not compared with ${pack.label}.`);
    for (const other of others) await classpath.add(pack!.root, other.rel, other.meta.sha256, other.meta.primaryModId || other.meta.fileName);
    mixinRows.push(...await mixins(artifact, classpath, pack, others, report, coverage, { index, signal })); accessRows.push(...(await checkAccess(artifact, classpath, report)).map(row => [jar.module.id, ...row]));
    pathRows.push(...await loading(artifact, jar, pack, others, input.optionalMod, report, coverage, { index, signal }));
    } finally { await classpath.close(); }
  }, signal);
  if (!known.length && !pack) report.limit('No game or mod classes were supplied, so names inside other files were not checked.');
  report.table('paths', 'Loading paths into other mods', ['Module', 'Mod', 'Class', 'Reached from', 'How', 'Guard', 'Side'], pathRows);
  report.table('mixins', 'Mixins', ['Mixin', 'Target', 'Listed for', 'Target class', 'Changes'], mixinRows); report.table('access', 'Access rules', ['Module', 'File', 'Line', 'Access', 'Class', 'Member'], accessRows);
  const errors = report.count('error'), warnings = report.count('warning');
  return report.finish({ targets, coverage: coverage.value, verdict: errors ? 'problems' : warnings ? 'review' : 'clear', summary: errors || warnings ? `${plural(errors, 'problem')} and ${plural(warnings, 'point')} to review in ${builds.map(jar => jar.meta.fileName).join(', ')}.` : `No loading, mixin or access problem found in ${builds.map(jar => jar.meta.fileName).join(', ')}.` });
}

type Tools = { index: Context['index']; signal: AbortSignal };
async function mixins(artifact: Artifact, classpath: Classpath, pack: InstalledView | null, others: InstalledView['jars'], report: Report, coverage: CoverageLog, { index, signal }: Tools) {
  const { rows, facts } = await checkMixins(artifact, classpath, report), all: { owner: string; mixin: MixinFacts }[] = facts.map(item => ({ owner: artifact.label, mixin: item.mixin })), touched = new Set(facts.flatMap(item => item.mixin.targets));
  if (pack && touched.size) for (const jar of others) if (jar.meta.mixins.length) try { for (const mixin of await installedMixins(index, pack, jar, signal)) if (mixin.targets.some(target => touched.has(target))) all.push({ owner: jar.meta.primaryModId || jar.meta.fileName, mixin }); } catch (error) { coverage.failed(jar.rel, error); }
  mixinCollisions(all, artifact.label, report); return rows;
}
/** The mixins of an installed mod, remembered by its bytes. */
export async function installedMixins(index: Context['index'], pack: InstalledView, jar: InstalledView['jars'][number], signal?: AbortSignal): Promise<MixinFacts[]> {
  return await index.fact(jar.meta.sha256, 'mixins', 1, async () => {
    const { withZip } = await import('./packs.ts'), names = new Set<string>();
    await withZip(pack.root, jar.rel, async archive => { for (const file of jar.meta.mixins) if (archive.has(file)) { const config = readMixinConfig((await archive.read(file)).toString('utf8'), file); for (const item of config.classes) names.add(`${config.package}.${item.name}`.replaceAll('.', '/')); } }, signal);
    return [...(await readClasses(index, pack.root, jar.rel, jar.meta.sha256, signal, names)).classes.values()].flatMap(info => readMixin(info) || []);
  });
}

async function loading(artifact: Artifact, jar: { rel: string; meta: { modIds: string[]; dependencies: { modId: string; relation: string }[]; fileName: string }; module: { id: string } }, pack: InstalledView | null, others: InstalledView['jars'], wanted: string | undefined, report: Report, coverage: CoverageLog, { index, signal }: Tools): Promise<string[][]> {
  const { classes } = artifact, owners = new Owners(); for (const other of others) await owners.add(index, pack!.root, other, coverage, signal);
  const relation = new Map(jar.meta.dependencies.map(item => [item.modId, item.relation])), declared = [...relation.keys()], required = new Set([...relation].filter(([, value]) => value === 'required').map(([id]) => id));
  const compact = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');
  /** The mod a class belongs to: defined by an installed file, or named in its package by a declared mod. */
  const ownerOf = (name: string): { id: string; sure: boolean } | null => {
    const ids = owners.of(name); if (ids.length === 1) return { id: ids[0], sure: true };
    const parts = name.split('/').slice(0, -1).map(compact), id = declared.find(item => parts.includes(compact(item)) || parts.length > 1 && parts.some((_part, at) => compact(parts.slice(at, at + 2).join('')) === compact(item))); return id ? { id, sure: false } : null;
  };
  const outside = (name: string) => !classes.has(name) && !artifact.has(name + '.class') && !name.startsWith('[') && !isPlatform(name);
  const interesting = (name: string) => { if (!outside(name)) return false; const owner = ownerOf(name); return wanted ? owner?.id === wanted : !owner || !required.has(owner.id); };
  const helpers = presenceHelpers(classes, [...relation.keys()]);
  const { readDescriptor } = await import('./descriptors.ts'), fabricText = await artifact.text('fabric.mod.json') ?? await artifact.text('quilt.mod.json'), fabric = fabricText ? readDescriptor(fabricText, artifact.has('fabric.mod.json') ? 'fabric.mod.json' : 'quilt.mod.json').entrypoints : [];
  const entries = entryPoints(artifact, artifact.kind === 'fabric' || artifact.kind === 'quilt' ? fabric : []); if (!entries.length) { report.limit(`${artifact.label} has no entry point PAL recognizes, so loading was not followed.`); return []; }
  const span = (reference: Reference): Span => ({ target: 'project', path: jar.rel, member: reference.from + '.class', ...(reference.line ? { line: reference.line } : {}), excerpt: reference.target }), rows: string[][] = [], told = new Set<string>(), unknown = new Map<string, Reference[]>();
  const say = (path: string[]) => path.map(step => dotted(step).split('.').slice(-2).join('.')).slice(0, 8).join(' → ');
  for (const reference of await follow(classes, entries, interesting, helpers, undefined, signal)) {
    const owner = ownerOf(reference.target), id = owner?.id || 'an unidentified mod', guarded = owner ? reference.guarded.includes(owner.id) || reference.guarded.includes('*') : reference.guarded.length > 0, how = { supertype: 'loads with the class', signature: 'listener signature', code: 'runs', field: 'field', verification: 'checked with the method' }[reference.how];
    rows.push([jar.module.id, id, dotted(reference.target), dotted(reference.from), how + (reference.deferred ? ', later' : ''), guarded ? 'checked first' : 'none', reference.side]);
    const key = `${id}|${reference.from}|${reference.how === 'supertype'}`; if (told.has(key)) continue;
    if (reference.how === 'verification') { told.add(key); report.add({ rule: 'guard-in-same-method', severity: 'info', confidence: 'possible', subject: key, title: `${dotted(reference.from)}.${reference.method} checks for ${id} and creates a class that extends one of its classes`, detail: 'Java may load that class while it checks the method, before the presence check runs. Create it from a separate class.', evidence: [span(reference)] }); continue; }
    if (guarded) continue; told.add(key);
    if (!owner) { const family = dotted(reference.target).split('.').slice(0, 3).join('.'), uses = unknown.get(family); if (uses) uses.push(reference); else unknown.set(family, [reference]); continue; }
    const elsewhere = reference.guarded.length > 0, eager = !elsewhere && (reference.how === 'supertype' || reference.how === 'signature' || !reference.deferred);
    report.add({
      rule: 'optional-class-unguarded', severity: eager ? 'error' : 'warning', confidence: elsewhere ? 'possible' : owner.sure ? reference.deferred ? 'likely' : 'verified' : 'likely', subject: key,
      title: `${dotted(reference.from)} needs ${id} ${eager ? 'as soon as it loads' : 'when it runs'}`,
      detail: `${say(reference.path)} reaches ${dotted(reference.target)} (${how}). Nothing on this path asks whether ${id} is present${relation.get(id) === 'optional' ? ', although it is declared optional' : !relation.has(id) ? ', and no descriptor mentions it' : ''}.${elsewhere ? ` It does ask about ${reference.guarded.join(', ')}, which may be enough when that mod always brings ${id}.` : ''}`,
      evidence: [span(reference)], next: `Move the code that needs ${id} into its own class and reach it only after a presence check.`,
    });
  }
  for (const [family, uses] of unknown) report.add({ rule: 'unknown-owner', severity: 'info', confidence: 'possible', subject: family, title: `${plural(uses.length, 'class', 'classes')} of this mod use${uses.length === 1 ? 's' : ''} ${family}, and no declared dependency is known to contain it`, detail: `${say(uses[0].path)} is one way there, without a presence check. Link an instance that has the mod to find out whose it is.`, evidence: uses.slice(0, 6).map(span) });
  // The same walk, asking about classes a dedicated server does not have.
  const common = entries.filter(entry => entry.side !== 'client'), handlers = new Set<string>();
  for (const reference of await follow(classes, common, clientOnly, new Map(), handlers, signal)) {
    if (reference.side === 'client') continue; if (reference.deferred && reference.how === 'code' || reference.how === 'verification') continue; const key = `client|${reference.from}`; if (told.has(key)) continue; told.add(key);
    const asks = classes.get(reference.from)?.methods.some(method => method.calls.some(call => /(?:FMLEnvironment|DistExecutor|FMLLoader)$/.test(call.owner))) || reference.path.some(step => { const at = step.lastIndexOf('.'); return at > 0 && classes.get(step.slice(0, at))?.methods.some(method => method.name === step.slice(at + 1) && method.calls.some(call => /(?:FMLEnvironment|DistExecutor|FMLLoader)$/.test(call.owner))); });
    report.add({ rule: 'client-class-on-server', severity: asks ? 'info' : reference.how === 'code' ? 'warning' : 'error', confidence: asks ? 'possible' : 'likely', subject: key, title: `${dotted(reference.from)} reaches the client class ${dotted(reference.target)} on both sides`, detail: `${say(reference.path)}. A dedicated server does not have it.${asks ? ' A side check is on this path; confirm that it comes first.' : ''}`, evidence: [span(reference)] });
  }
  if (handlers.size) report.limit(`${artifact.label}: ${plural(handlers.size, 'packet handler')} did not say which side runs ${handlers.size === 1 ? 'it' : 'them'} and ${handlers.size === 1 ? 'was' : 'were'} taken as client code, for example ${dotted([...handlers][0])}.`);
  return rows;
}
