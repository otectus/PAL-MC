/**
 * What most likely ended a run, and what merely went wrong along the way. A cause starts from the loader's own words
 * or an exception chain, is given to a mod by the strongest evidence there is, and is then compared with the files
 * installed now. What speaks against it stays part of it.
 */
import type { installedIds } from '../dependencies.ts';
import { dotted, slashed, type Classpath } from '../jvm-index.ts';
import type { Context } from '../operations.ts';
import { plural, quote } from '../report.ts';
import type { Span } from '../types.ts';
import { checkRange, rangeSyntaxFor } from '../versions.ts';
import { isPlatform, type InstalledView } from '../workspace.ts';
import type { ExceptionGroup, Frame, Launch, LoadFailure, LogDocument, Throwable, Unmet } from './ingest.ts';
import { explainMixin, mixinOf } from './mixins.ts';

export type CauseKind = 'dependency' | 'mixin' | 'linkage' | 'registry' | 'network' | 'reload' | 'watchdog' | 'memory' | 'loading' | 'native' | 'exception';
/** How a mod was tied to a cause: the loader named it, a stack frame lies in its file, its mixin is on the stack, or only a hint. */
export type Basis = 'named' | 'frame' | 'mixin' | 'hint' | 'none';
export type Cause = { kind: CauseKind; rule: string; fatal: boolean; mods: string[]; basis: Basis; confidence: 'verified' | 'likely' | 'possible'; title: string; detail: string[]; against: string[]; next: string; line: number | null; count: number; frames: Frame[]; spans: Span[] };
export type Scene = Pick<Context, 'index' | 'signal'> & { document: LogDocument; launch: Launch; pack: InstalledView | null; installed: ReturnType<typeof installedIds> | null; classpath: Classpath | null };

// ── Dependencies in the loader's words ──────────────────────────────────────────────────────────────
/** "1.2 or above, and below 2" as a range. Undefined when the words are not understood, null for any version. */
export function rangeFromWords(words: string): string | null | undefined {
  const text = words.replace(/\s+/g, ' ').trim().replace(/[.!]$/, ''), v = '([\\w.+-]+)'; if (/^any(?: version)?$/i.test(text)) return null;
  const forms: [string, (a: string, b: string) => string][] = [
    [`${v} or (?:above|later),? and below ${v}`, (a, b) => `[${a},${b})`], [`above ${v},? and ${v} or below`, (a, b) => `(${a},${b}]`], [`between ${v} and ${v} \\(inclusive\\)`, (a, b) => `[${a},${b}]`], [`between ${v} and ${v}(?: \\(exclusive\\))?`, (a, b) => `(${a},${b})`],
    [`${v} or (?:above|later)`, a => `[${a},)`], [`above ${v}`, a => `(${a},)`], [`${v} or below`, a => `(,${a}]`], [`below ${v}`, a => `(,${a})`], [v, a => `[${a}]`],
  ];
  for (const [form, build] of forms) { const match = new RegExp(`^${form}$`, 'i').exec(text); if (match) return build(match[1], match[2]); }
  return /^[[(].*[\])]$/.test(text) ? text : undefined;
}
/** Dependency complaints of Forge, NeoForge and Fabric. */
export function unmetIn(text: string, line: number | null): Unmet | null {
  const fml = /Mod (\S+) (?:requires|only supports) (\S+)(?: ([^\n]*?))?\s*[\n ]Currently, \S+ is ([^\n]+)/.exec(text);
  if (fml) return { by: fml[1].toLowerCase(), needs: fml[2].toLowerCase(), range: fml[3] || '', found: /not installed/i.test(fml[4]) ? null : fml[4].trim(), line };
  const fabric = /Mod '[^']*' \(([\w-]+)\) \S+ requires (any version|version \S+(?: or later)?|\S+ or later) of (?:mod )?(?:'[^']*' \()?([\w-]+)\)?, (?:which is missing|but only the wrong version is present: ([^\s!]+))/.exec(text);
  return fabric ? { by: fabric[1], needs: fabric[3], range: fabric[2].replace(/^version /, ''), found: fabric[4] || null, line } : null;
}
function dependencyCause(scene: Scene, item: Unmet, fatal: boolean): Cause {
  const range = rangeFromWords(item.range), wanted = range === undefined ? item.range || 'in another version' : range === null ? 'any version' : item.range, copies = scene.installed?.get(item.needs) || null, spans: Span[] = [], against: string[] = [], detail: string[] = [];
  const by = scene.installed?.get(item.by), now = copies?.find(copy => !copy.embedded) || copies?.[0], check = now && range !== undefined ? checkRange(now.version, range, rangeSyntaxFor(scene.pack?.loader || scene.launch.loader)) : null;
  if (scene.installed && !by) against.push(`${item.by} is not installed any more.`);
  if (now && check === 'satisfied') against.push(`${now.file} (${now.version || 'no version'}) is installed now and meets this, so the files changed after this run.`);
  else if (now && item.found === null) against.push(`${now.file} is installed now, version ${now.version || 'unknown'}.`); else if (scene.installed && !now && item.found) against.push(`${item.needs} is not installed now, although this run found ${item.found}.`);
  if (scene.pack) for (const file of [by?.[0]?.file, now?.file]) if (file && file !== 'the instance') spans.push({ target: scene.pack.label, path: file });
  const holds = scene.installed && by && (check === 'unsatisfied' || !now);
  if (holds && !against.length) detail.push(now ? `${now.file} is still version ${now.version}.` : `No installed file provides ${item.needs}.`);
  return { kind: 'dependency', rule: 'dependency-unmet', fatal, mods: [item.by], basis: 'named', confidence: holds && !against.length ? 'verified' : 'likely', title: `${item.by} needs ${item.needs} ${wanted}, and ${item.found ? 'found ' + item.found : 'it was not there'}`, detail, against, line: item.line, count: 1, frames: [], spans,
    next: against.length ? 'Start the game once more: the installed files are no longer the ones of this run.' : item.found ? `Install a version of ${item.needs} that ${item.by} accepts, or a version of ${item.by} made for ${item.needs} ${item.found}.` : `Add ${item.needs} ${wanted === 'any version' ? '' : wanted + ' '}to a copy of the instance, or take ${item.by} out, and start it once.` };
}

// ── Who a stack trace belongs to ────────────────────────────────────────────────────────────────────
const injected = /^(?:handler|redirect|wrap\w*|modify\w*|localvar|constant|args|inject|merged)\$[a-z]{3}[0-9a-z]{3}\$(?:([a-z][a-z0-9_-]*)\$)?/, platformMods = new Set(['minecraft', 'forge', 'neoforge', 'java.base', 'fml_loader', 'fancymodloader', 'fabricloader']);
const own = (frame: Frame) => !isPlatform(slashed(frame.className));
/** The mod a frame's class comes from, by the module the game printed, its file name, or the installed file with that package. */
export function ownerOf(scene: Scene, frame: Frame): string | null {
  const known = (id: string) => scene.installed ? scene.installed.has(id) : Object.hasOwn(scene.launch.mods, id);
  if (frame.module && !platformMods.has(frame.module) && (known(frame.module) || !/\./.test(frame.module))) return frame.module;
  const jar = frame.jar && scene.pack?.jars.find(item => item.meta.fileName === frame.jar); if (jar) return jar.meta.primaryModId || jar.meta.fileName;
  const owners = scene.classpath?.owners(slashed(frame.className)) || []; return owners.length === 1 ? owners[0] : null;
}
/** The mod whose mixin put a method into a game class, from the method's name or the mixins listed on the frame. */
function injectorOf(scene: Scene, frame: Frame): string | null {
  const match = injected.exec(frame.method); if (!match) return null;
  if (match[1] && (scene.installed?.has(match[1]) || Object.hasOwn(scene.launch.mods, match[1]))) return match[1];
  const configs = [...new Set(frame.mixins.map(item => item.split(':')[0]))], owners = new Set(configs.flatMap(config => scene.pack?.jars.filter(jar => jar.meta.mixins.includes(config)).map(jar => jar.meta.primaryModId || jar.meta.fileName) || [])); return owners.size === 1 ? [...owners][0] : null;
}
/** The exceptions that explain a group. A bare wrapper keeps its reasons in the ones it suppressed; the first of those counts. */
export function chainOf(group: ExceptionGroup): Throwable[] {
  const root = group.chain.at(-1)!; if (root.message && root.message !== 'null' || !group.suppressed.length || root.frames.some(own)) return group.chain;
  const end = group.suppressed.findIndex((item, index) => index > 0 && !item.nested); return [...group.chain, ...group.suppressed.slice(0, end < 0 ? undefined : end)];
}
export function attribute(scene: Scene, group: ExceptionGroup): { mods: string[]; basis: Basis; frame: Frame | null } {
  if (group.modId) return { mods: [group.modId], basis: 'named', frame: null };
  // The innermost exception names the code that failed; the ones around it only passed it on.
  for (const item of chainOf(group).toReversed()) for (const frame of item.frames) {
    const mixin = injectorOf(scene, frame); if (mixin) return { mods: [mixin], basis: 'mixin', frame };
    if (own(frame)) { const owner = ownerOf(scene, frame); if (owner) return { mods: [owner], basis: 'frame', frame }; }
  }
  const { suspected } = scene.document.report || { suspected: [] }; return suspected.length ? { mods: suspected.slice(0, 3).map(item => item.modId), basis: 'hint', frame: null } : { mods: [], basis: 'none', frame: null };
}

// ── One exception chain ─────────────────────────────────────────────────────────────────────────────
const simple = (name: string) => name.split('.').at(-1)!, wrapper = /Mod [Ll]oading has failed|ModLoadingCrashException|LoadingFailedException|Loading errors encountered/;
export const isWrapper = (group: ExceptionGroup) => group.chain.every(item => wrapper.test(item.type + ': ' + item.message));
export type Linkage = { type: 'class' | 'method' | 'field' | 'abstract' | 'access' | 'side' | 'init'; owner: string | null; member: string | null; user: string | null };
export function linkageOf(type: string, message: string): Linkage | null {
  const name = simple(type), side = /Attempted to load class ([\w./$]+) for invalid dist/.exec(message); if (side) return { type: 'side', owner: dotted(side[1]), member: null, user: null };
  if (name === 'NoClassDefFoundError' || name === 'ClassNotFoundException' || name === 'ClassMetadataNotFoundException') { const init = /Could not initialize class ([\w.$]+)/.exec(message); if (init) return { type: 'init', owner: init[1], member: null, user: null }; const found = /^L?([\w./$-]+)/.exec(message); return found ? { type: 'class', owner: dotted(found[1]), member: null, user: null } : null; }
  const method = /'(?:[\w.$[\]]+ )*([\w.$]+)\.([\w$<>]+)\(([^)]*)\)'/.exec(message);
  if (name === 'NoSuchMethodError') return method ? { type: 'method', owner: method[1], member: method[2], user: null } : null;
  if (name === 'AbstractMethodError') return { type: 'abstract', owner: method?.[1] || null, member: method?.[2] || /'(?:[\w.$[\]]+ )*([\w$]+)\([^)]*\)'/.exec(message)?.[1] || null, user: /(?:of abstract class|Receiver class) ([\w.$]+?)\.?(?:\s|$)/.exec(message)?.[1] || null };
  if (name === 'NoSuchFieldError') { const long = /Class ([\w.$]+) does not have member field '(?:\S+ )?([\w$]+)'/.exec(message); return { type: 'field', owner: long?.[1] || null, member: long?.[2] || /^([\w$]+)/.exec(message)?.[1] || null, user: null }; }
  if (name === 'IllegalAccessError') { const found = /class ([\w.$]+) .*?tried to access (?:private|protected|\w+)? ?(?:class|field|method) '?(?:\S+ )?([\w.$]+)\.([\w$<>]+)/.exec(message); return { type: 'access', owner: found?.[2] || null, member: found?.[3] || null, user: found?.[1] || null }; }
  return null;
}
const minutes = (ms: number) => ms < 3_600_000 ? plural(Math.max(1, Math.round(ms / 60_000)), 'minute') : ms < 172_800_000 ? plural(Math.round(ms / 3_600_000), 'hour') : plural(Math.round(ms / 86_400_000), 'day');
const gameName = (name: string) => /^(?:net\.minecraft|com\.mojang)\./.test(name);
async function explainLinkage(scene: Scene, link: Linkage, cause: Cause, group: ExceptionGroup) {
  const { pack, classpath, document } = scene;
  // Java 17 names only the missing field; the code that asked for it says whose it is.
  if (link.type === 'field' && !link.owner && link.member && classpath) for (const frame of group.chain.at(-1)!.frames.slice(0, 1)) { const caller = await classpath.find(slashed(frame.className)), owners = new Set(caller?.methods.flatMap(method => method.calls.filter(call => call.name === link.member && /field/.test(call.how)).map(call => call.owner))); if (owners.size === 1) link.owner = dotted([...owners][0]); }
  const user = cause.basis === 'hint' ? null : cause.mods[0] || null, who = user || (link.user ? simple(link.user) : 'A mod'), at = link.owner && link.member ? `${simple(link.owner)}.${link.member}` : link.member || (link.owner ? simple(link.owner) : 'something'), owner = link.owner && slashed(link.owner), owners = owner && classpath ? classpath.owners(owner) : [];
  const forge = pack?.loader || scene.launch.loader, info = owner && classpath && owners.length ? await classpath.find(owner) : null;
  if (link.type === 'init') {
    cause.rule = 'class-failed-earlier'; cause.title = `${simple(link.owner!)} could not be used because its setup had already failed`;
    const first = document.exceptions.find(item => item !== group && item.launch === group.launch && item.chain.some(part => part.frames.some(frame => frame.className === link.owner && frame.method === '<clinit>')));
    const inner = group.chain.map(item => item.type.endsWith('ExceptionInInitializerError') && /^Exception ([\w.$]+)(?:: (.*?))?(?: \[in thread .*)?$/s.exec(item.message)).find(Boolean); if (!cause.mods.length && owners.length === 1) { cause.mods = owners; cause.basis = 'hint'; }
    if (inner && !first) { cause.confidence = 'likely'; cause.detail.push(`The first failure was ${simple(inner[1])}${inner[2] ? ': ' + quote(inner[2], 160) : ''}.`); cause.next = 'Search the log of the same run for that first failure; it has the full reason.'; }
    else if (first) { cause.detail.push(`The first failure is on line ${first.line}: ${quote(`${simple(first.chain.at(-1)!.type)}: ${first.chain.at(-1)!.message}`, 200)}`); cause.next = `Look at the first failure on line ${first.line}; this one only repeats it.`; } else { cause.detail.push('The first failure of that class has the real reason, and it is not in this file.'); cause.confidence = 'possible'; cause.next = 'Search the log of the same run for the first exception in that class.'; }
    return;
  }
  if (link.type === 'side') { cause.rule = 'client-class-on-server'; cause.title = `${who} uses the client class ${simple(link.owner!)} on a dedicated server`; cause.next = 'Check that mod with the optional-mod and side review, or start the server once without it.'; return; }
  if (link.type === 'class') {
    cause.rule = 'missing-class'; const name = link.owner!;
    if (gameName(name) || isPlatform(slashed(name))) {
      const foreign = /^net\.minecraftforge\./.test(name) && forge === 'neoforge' ? 'Forge' : /^net\.neoforged\./.test(name) && forge === 'forge' ? 'NeoForge' : /^net\.fabricmc\./.test(name) && !['fabric', 'quilt'].includes(forge) ? 'Fabric' : null;
      cause.title = `${who} uses ${name}, which this game does not have`; cause.detail.push(foreign ? `That class belongs to ${foreign}, and the game runs ${forge}. The file is made for another loader.` : 'The mod was probably built for another version of the game or the loader.'); cause.next = `Install the build of ${user || 'this mod'} for ${forge === 'unknown' ? 'this loader' : forge} ${pack?.mcVersion || scene.launch.mcVersion || 'and this game version'}.`; return;
    }
    cause.title = `${who} uses ${name}, which is not there`;
    if (info) {
      const file = pack!.jars.find(jar => owners.includes(jar.meta.primaryModId || jar.meta.fileName)), before = !!file && file.meta.mtimeMs <= document.mtimeMs; if (!cause.mods.length) { cause.mods = owners.slice(0, 1); cause.basis = 'hint'; }
      cause.against.push(before ? `${owners.join(' and ')} does contain this class. Its file was written ${minutes(document.mtimeMs - file!.meta.mtimeMs)} before the crash: replacing a mod while the game runs causes exactly this.` : `${owners.join(' and ')} contains this class now, so the files changed after this run.`); cause.next = 'Close the game fully, then start it once with the files installed now.'; return;
    }
    if (owners.length) { cause.detail.push(`${owners.join(' and ')} is installed and has other classes of that package, so its version does not fit ${user || 'the mod that uses it'}.`); cause.next = `Install the version of ${owners[0]} that ${user || 'the mod'} was built with.`; if (user && owners.includes(user)) { cause.detail.push('The class is missing from the mod’s own file, so that file was packed incompletely.'); cause.next = `Build or download ${user} again and compare the files.`; } return; }
    if (!classpath) return;
    const optional = pack!.jars.find(jar => jar.meta.primaryModId === user)?.meta.dependencies.find(item => item.relation === 'optional' && name.toLowerCase().replace(/[^a-z0-9]/g, '').includes(item.modId.replace(/[^a-z0-9]/g, '')) && !scene.installed!.has(item.modId));
    cause.detail.push(optional ? `${user} declares ${optional.modId} as optional, and it is not installed. The code reaches it without checking.` : 'No installed file has a class in that package.');
    cause.next = optional ? `Start the same build in a copy of the instance with ${optional.modId} added. If it then starts, the check for ${optional.modId} is missing in ${user}.` : `Find out which mod provides ${name.split('.').slice(0, 3).join('.')} and whether ${user || 'the mod'} needs it.`; return;
  }
  cause.rule = link.type === 'abstract' ? 'missing-implementation' : link.type === 'access' ? 'access-refused' : 'missing-member'; cause.title = link.type === 'abstract' ? `${link.user ? simple(link.user) : who} does not implement ${at}` : link.type === 'access' ? `${who} may not use ${at}` : `${who} uses ${at}, which does not exist`;
  if (link.owner && gameName(link.owner) || !link.owner && link.member && /^[mf]_\d+_$/.test(link.member)) {
    const srg = /^[mf]_\d+_$/.test(link.member || ''), official = forge === 'forge' && !srg && !/^</.test(link.member || '<');
    if (official) { cause.detail.push('A Forge game before 1.20.6 runs under intermediate names (m_…_, f_…_), and this mod asks for the readable one. It is a development build that was not converted.'); cause.next = `Install the JAR that ${user || 'the project'}’s reobfJar or build task makes, not the development one.`; }
    else if (srg && forge !== 'forge') { cause.detail.push('The mod uses the intermediate names of a Forge build, and this game runs under other names.'); cause.next = `Use the build of ${user || 'this mod'} made for ${forge}.`; }
    else { cause.detail.push('The mod was probably built for another version of the game.'); cause.next = `Install the build of ${user || 'this mod'} for Minecraft ${pack?.mcVersion || scene.launch.mcVersion || 'of this instance'}.`; }
    return;
  }
  if (info && link.member && link.type !== 'abstract') { if ([...info.methods, ...info.fields].some(item => item.name === link.member)) cause.against.push(`${owners.join(' and ')} has ${at} now. Its parameters may differ, or the files changed after this run.`); else { cause.detail.push(`The installed ${owners.join(' and ')} has ${simple(link.owner!)} without ${link.member}.`); if (cause.mods.length) cause.confidence = 'verified'; } }
  const other = owners.find(id => id !== user); cause.next = other ? `Bring ${user || 'the mod'} and ${other} to versions made for each other.` : `Check which version of the mod or library with ${link.owner ? simple(link.owner) : at} ${user || 'the mod'} was built against.`;
}

async function groupCause(scene: Scene, original: ExceptionGroup, fatal: boolean, failure?: LoadFailure): Promise<Cause> {
  const chain = chainOf(original), group = chain === original.chain ? original : { ...original, chain, suppressed: [] }, root = chain.at(-1)!, { mods, basis, frame } = attribute(scene, group), text = group.chain.map(item => `${item.type}: ${item.message}`).join('\n'), who = mods[0];
  const cause: Cause = { kind: 'exception', rule: fatal ? 'crash' : 'exception-logged', fatal, mods, basis, confidence: basis === 'named' || basis === 'frame' || basis === 'mixin' ? 'likely' : 'possible', title: '', detail: [], against: [], next: '', line: root.line ?? group.line, count: group.count, frames: root.frames.filter(own).slice(0, 6), spans: [] };
  if (failure?.message && failure.message.split('\n')[0]) cause.detail.push(quote(failure.message.split('\n')[0], 240));
  if (root.truncated || !root.frames.length) cause.detail.push('The innermost exception has no stack trace here, so its origin is not shown.');
  if (group !== original) { const more = original.suppressed.filter(item => !item.nested).length - 1; if (more > 0) cause.detail.push(`${plural(more, 'further failure')} happened in the same step.`); }
  const mixin = mixinOf(group), linked = group.chain.toReversed().map(item => linkageOf(item.type, item.message)).find(Boolean) || null;
  if (mixin) {
    cause.kind = 'mixin'; cause.rule = 'mixin-failed'; const proof = scene.pack && scene.classpath ? await explainMixin(scene, mixin, scene.pack, scene.classpath) : null, owner = proof?.owner?.meta.primaryModId || proof?.owner?.meta.fileName || null;
    // A mixin fails while its target loads, so the mod that happened to load the class is not the one to blame.
    if (owner && owner !== who) { if (who && basis === 'named') cause.detail.push(`${who} was loading when it happened.`); cause.mods = [owner]; cause.basis = 'mixin'; cause.confidence = 'likely'; } else if (!owner && basis !== 'named') { cause.mods = []; cause.basis = 'none'; cause.confidence = 'possible'; }
    cause.title = `${cause.mods[0] ? cause.mods[0] + '’s mixin' : 'The mixin'} ${mixin.mixin || mixin.config || ''}${mixin.target ? ` for ${simple(mixin.target)}` : ''} failed: ${mixin.reason}`.replace(/\s+/g, ' ');
    const parts = [mixin.config && `configuration ${mixin.config}`, mixin.injector && `@${mixin.injector}`, mixin.handler && `handler ${mixin.handler}`, mixin.selector && `looks for ${quote(mixin.selector, 120)}`, mixin.missingClass && `needs ${mixin.missingClass}`, mixin.refmap === null ? 'no refmap loaded' : mixin.refmap && `refmap ${mixin.refmap}`].filter(Boolean); if (parts.length) cause.detail.push(parts.join(', '));
    if (proof) { for (const note of proof.notes) (/no longer contains|files changed after/.test(note) ? cause.against : cause.detail).push(note); cause.spans.push(...proof.spans); if (owner && proof.notes.some(note => /(?:has no ["“'`]|is not in the installed|names no refmap|not in the file)/.test(note))) cause.confidence = 'verified'; }
    const target = mixin.target && scene.classpath?.owners(slashed(mixin.target))[0]; cause.next = `Start a copy of the instance ${target && target !== cause.mods[0] ? `with the version of ${target} that ${cause.mods[0] || 'the mixin'} was made for` : `without ${cause.mods[0] || 'that mod'}`}, and see whether it gets further.`; return cause;
  }
  if (/OutOfMemoryError/.test(text)) { cause.kind = 'memory'; cause.rule = 'out-of-memory'; cause.mods = []; cause.basis = 'none'; cause.confidence = 'verified'; const memory = scene.document.report?.details.Memory; cause.title = /native thread/.test(text) ? 'The computer refused another thread' : /Direct buffer|Metaspace/i.test(text) ? `The game ran out of ${/Metaspace/i.test(text) ? 'class' : 'direct buffer'} memory` : 'The game ran out of memory'; if (memory) cause.detail.push('Memory: ' + memory); if (who) cause.detail.push(`${who} asked for memory last. That does not say who holds it.`); cause.next = 'Compare the memory limit with what the pack needs, then record a heap summary before adding more.'; return cause; }
  if (/Watching Server|ServerWatchdog|server tick took/i.test(text + group.summary)) { cause.kind = 'watchdog'; cause.rule = 'server-stalled'; cause.confidence = 'possible'; cause.title = `The server stood still for too long${who ? `, last seen in ${who}` : ''}`; cause.detail.push('The stack shows where it was when the watchdog looked, which may be a slow place or only a waiting one.'); cause.next = 'Record a profile of the same world up to the stall and compare the server thread.'; return cause; }
  if (linked) { cause.kind = 'linkage'; await explainLinkage(scene, linked, cause, original); const asked = frame || chain.toReversed().flatMap(item => item.frames.slice(0, 8)).find(own); if (asked && linked.type !== 'init') cause.detail.push(`${simple(asked.className)}.${asked.method} (${asked.at}) asked for it.`); if (basis === 'hint' && mods.length) cause.detail.push(`The report suspects ${mods.join(', ')}.`); return cause; }
  const registry = /Registry Object not present: ([\w.-]+):[\w./-]+|Registry is already frozen(?:[^:]*:.*?([a-z0-9_.-]+):[a-z0-9_./-]+)?|Unbound values in registry|Missing registry/i.exec(text), network = /DecoderException|EncoderException|Failed to (?:decode|encode) packet|Payload \S+ may not be sent/.exec(text), location = /ResourceLocationException: (.*)/.exec(text);
  if (registry) { cause.kind = 'registry'; cause.rule = 'registry-failed'; const space = registry[1] || registry[2]; if (space && !cause.mods.length) { cause.mods = [space]; cause.basis = 'hint'; } cause.title = `Registration failed: ${quote(root.message || registry[0], 160)}`; cause.next = space && scene.installed && !scene.installed.has(space) ? `${space} is not installed; add it or take out what refers to it.` : 'Check that the entry is registered before it is used, on the event the loader provides for it.'; return cause; }
  if (network) { cause.kind = 'network'; cause.rule = 'network-failed'; const space = /(?:payload|packet)[^\n]*?\b([a-z0-9_.-]+):[a-z0-9_./-]+/i.exec(text)?.[1]; if (space && space !== 'minecraft' && !cause.mods.length) { cause.mods = [space]; cause.basis = 'hint'; } cause.title = `A network message could not be read or written${cause.mods[0] ? ` (${cause.mods[0]})` : ''}: ${quote(root.message, 140)}`; cause.next = 'Compare the versions of that mod on the client and the server, then its write and read order.'; return cause; }
  if (failure) { cause.kind = 'loading'; cause.rule = 'mod-load-failed'; } const said = `${simple(root.type)}${root.message && root.message !== 'null' ? ': ' + quote(root.message, 180) : ''}`;
  cause.title = failure ? `${failure.modId} failed to load: ${said}` : `${who ? `${who}${basis === 'hint' ? ' (suspected)' : ''}: ` : ''}${said}`; if (location) cause.detail.push('A name in a data file or in code has characters the game does not allow, often a doubled namespace.');
  if (frame) cause.detail.push(basis === 'mixin' ? `Its injected method ${frame.method} in ${simple(frame.className)} is on the stack.` : `The first mod code on the stack is ${simple(frame.className)}.${frame.method} (${frame.at}).`); else if (!mods.length) cause.detail.push('Only code of the game or the loader is on the stack, which says little about who caused it.');
  const outer = group.chain[0]; if (outer !== root && !wrapper.test(outer.message)) cause.detail.push(`It ended as ${simple(outer.type)}${outer.message ? ': ' + quote(outer.message, 120) : ''}.`);
  cause.next = !fatal ? 'It did not end the run. Look at it only when something in the game misbehaves.' : who ? `Repeat it in a copy of the instance without ${who}, or with only ${who} and what it needs.` : 'Repeat it with the same steps in a copy of the instance, removing half of the mods at a time.'; return cause;
}

// ── A whole run ─────────────────────────────────────────────────────────────────────────────────────
const ending = /Reported exception thrown|Unreported exception|Encountered an unexpected exception|Failed to start the minecraft server|Exception in server tick|Preparing crash report|Game crashed|This crash report has been saved/i;
/** Every cause of the chosen launch, what ended it first, and otherwise in the order it happened. */
export async function collectCauses(scene: Scene): Promise<Cause[]> {
  const { document, launch } = scene, { report } = document, out: Cause[] = [], unmet = new Map<string, { item: Unmet; fatal: boolean }>(), at = <T extends { launch: number }>(list: T[]) => list.filter(item => item.launch === launch.index);
  const need = (item: Unmet | null, fatal: boolean) => { if (item && !unmet.has(item.by + '\0' + item.needs)) unmet.set(item.by + '\0' + item.needs, { item, fatal }); };
  const groups = at(document.exceptions), events = at(document.events), stopped = events.some(event => event.kind === 'crash'), taken = new Set<ExceptionGroup>();
  for (const item of launch.unmet) need(item, true);
  for (const failure of report?.failures || []) {
    const words = unmetIn(failure.message, failure.line); if (words) { need(words, true); if (failure.group) taken.add(failure.group); continue; }
    if (failure.group) { taken.add(failure.group); out.push(await groupCause(scene, failure.group, true, failure)); }
    else out.push({ kind: 'loading', rule: 'mod-load-failed', fatal: true, mods: [failure.modId], basis: 'named', confidence: 'likely', title: `${failure.modId} failed to load: ${quote(failure.message || 'no reason given', 200)}`, detail: [], against: [], next: `Start a copy of the instance without ${failure.modId}.`, line: failure.line, count: 1, frames: [], spans: [] });
  }
  for (const event of events) if (event.kind === 'dependency') need(unmetIn(event.text, event.line), event.level === 'ERROR' || event.level === 'FATAL');
  for (const { item, fatal } of unmet.values()) out.push(dependencyCause(scene, item, fatal));
  // In a log the crash is the exception announced as one; in a crash report it is the first.
  const main = report ? groups.find(group => !group.modId) : undefined;
  for (const group of groups) {
    scene.signal.throwIfAborted(); if (taken.has(group) || isWrapper(group) && out.length) continue; if (out.length > 160) break;
    const words = unmetIn(group.chain.map(item => item.message).join('\n'), group.line); if (words) { need(words, true); continue; }
    const closes = events.some(event => event.kind === 'crash' && event.line !== null && group.line !== null && event.line >= group.line - 1 && event.line <= group.line + 1);
    out.push(await groupCause(scene, group, group === main || group.level === 'FATAL' || ending.test(group.summary) || closes || stopped && /Mod Loading|LoadingFailed/.test(group.chain[0].type)));
  }
  const suspected = report?.suspected.map(item => item.modId) || [];
  for (const cause of out) if (cause.fatal && suspected.length && cause.mods.length && !cause.mods.some(id => suspected.includes(id))) { cause.against.push(`The report itself suspects ${suspected.slice(0, 4).join(', ')}.`); if (cause.kind === 'exception') cause.confidence = 'possible'; }
  // Without its dependencies nothing else could load, so a complaint about them comes before everything that followed.
  const rank = (cause: Cause) => (cause.fatal ? 0 : 100) + (cause.kind === 'dependency' ? 0 : cause.rule === 'class-failed-earlier' ? 20 : 10) + (cause.against.some(text => /files changed after/.test(text)) ? 1 : 0) + (cause.basis === 'none' && cause.kind === 'exception' ? 5 : 0);
  return merge(out).sort((a, b) => rank(a) - rank(b) || (a.line ?? Infinity) - (b.line ?? Infinity));
}
/** The same statement about several places of one run is one cause. */
function merge(causes: Cause[]): Cause[] {
  const out = new Map<string, Cause>(); for (const cause of causes) { const key = cause.kind + '\0' + cause.title, old = out.get(key); if (!old) out.set(key, cause); else { old.count += cause.count; old.fatal ||= cause.fatal; if (cause.line !== null && (old.line === null || cause.line < old.line)) old.line = cause.line; } } return [...out.values()];
}
/** Data files the game skipped, by namespace. These never end a run. */
export function skippedData(document: LogDocument, launch: Launch): { space: string; count: number; line: number | null; text: string }[] {
  const out = new Map<string, { space: string; count: number; line: number | null; text: string }>();
  for (const event of document.events) if (event.kind === 'reload' && event.launch === launch.index) { const space = /\b([a-z0-9_.-]{2,64}):[a-z0-9_./-]{2,}/.exec(event.text)?.[1] || 'unknown', old = out.get(space); if (old) old.count++; else out.set(space, { space, count: 1, line: event.line, text: event.text }); }
  return [...out.values()].sort((a, b) => b.count - a.count);
}
export const countOf = (count: number) => count > 1 ? ` (${plural(count, 'time')})` : '';
