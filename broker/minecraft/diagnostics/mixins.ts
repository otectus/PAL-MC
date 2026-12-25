/** Mixin failures: what the message names, and what the installed files say about it. */
import { ACC, dotted, readClasses, slashed, type ClassInfo, type Classpath } from '../jvm-index.ts';
import type { Context } from '../operations.ts';
import { withZip } from '../packs.ts';
import { quote } from '../report.ts';
import { parseJsonAny } from '../content/parse.ts';
import { parseSelector, readMixin, readMixinConfig, type MixinConfig, type MixinFacts } from '../transforms.ts';
import type { Span } from '../types.ts';
import type { InstalledView } from '../workspace.ts';
import type { ExceptionGroup } from './ingest.ts';

export type MixinFailure = { config: string | null; mixin: string | null; target: string | null; injector: string | null; handler: string | null; selector: string | null; refmap: string | null | undefined; /** The class whose absence made it fail. */ missingClass: string | null; reason: string };
const configName = '[\\w.\\-$/]+\\.json';
/** Reads the names out of a Mixin message. Null when the text is not about a mixin. */
export function mixinFailure(text: string): MixinFailure | null {
  if (!/mixin|Critical injection failure/i.test(text)) return null; const pick = (pattern: RegExp) => pattern.exec(text)?.[1] || null;
  const named = new RegExp(`(${configName}):([\\w.$]+)`).exec(text), target = pick(/(?:json:[\w.$]+(?: from mod \S+)? -> |@Mixin target |in the target class |matching (?:'[^']*'|\S+) in )([\w$]+(?:[./][\w$]+)+)/), selector = pick(/could not find any targets matching '([^']+)'/) || pick(/@Shadow (?:field|method) ([^\s(]+(?:\([^)]*\)\S*)?) (?:in \S+ )?was not located/) || pick(/No candidates were found matching ([^\s]+) in /);
  const refmap = /No refMap loaded/i.test(text) ? null : pick(/Using refmap ([\w.\-$]+)/i) || undefined, missingClass = pick(/ClassNotFoundException: ([\w$.]+)/) || pick(/ClassMetadataNotFoundException: ([\w$.]+)/) || pick(/NoClassDefFoundError: ([\w$/]+)/);
  if (!named && !target && !selector) return null;
  const reason = missingClass ? 'a class it uses is missing' : selector ? 'it could not find what it changes' : /was not found/.test(text) ? 'its target class is missing' : /Scanned (\d+) target|expected (\d+) invocation/i.test(text) ? 'its injection point matched fewer places than it requires' : /signature|Invalid descriptor/i.test(text) ? 'its handler does not fit the target' : /@Overwrite|merg/i.test(text) ? 'it clashes with the target or another mixin' : 'it could not be applied';
  return { config: named?.[1] || null, mixin: named?.[2] || null, target: target && target.replaceAll('/', '.'), injector: pick(/@(\w+) annotation on/), handler: pick(/annotation on ([\w$]+)/), selector, refmap, missingClass: missingClass && missingClass.replaceAll('/', '.'), reason };
}
/** The failure of a whole exception group: every message of the chain adds what it knows. */
export function mixinOf(group: Pick<ExceptionGroup, 'chain' | 'summary'>): MixinFailure | null {
  const texts = [group.summary, ...group.chain.map(item => `${item.type}: ${item.message}`)]; if (!texts.some(text => /MixinTransformerError|MixinApplyError|MixinPreProcessorException|InvalidInjection|InvalidMixin|InvalidAccessor|InjectionError|Mixin apply/.test(text))) return null;
  let out: MixinFailure | null = null; for (const text of texts) { const next = mixinFailure(text); if (!next) continue; if (!out) out = next; else for (const key of ['config', 'mixin', 'target', 'injector', 'handler', 'selector', 'missingClass'] as const) out[key] ||= next[key]; if (next.refmap !== undefined) out.refmap = next.refmap; if (next.reason !== 'it could not be applied') out.reason = next.reason; }
  // The class that was missing is often only named by the exceptions below the mixin's own.
  if (out && !out.missingClass) for (const text of texts) { const missing = /(?:ClassNotFoundException|ClassMetadataNotFoundException|NoClassDefFoundError): ([\w$.\/]+)/.exec(text)?.[1]; if (missing) { out.missingClass = missing.replaceAll('/', '.'); out.reason = 'a class it uses is missing'; } }
  return out;
}

export type MixinEvidence = { owner: InstalledView['jars'][number] | null; config: MixinConfig | null; mixin: MixinFacts | null; notes: string[]; spans: Span[] };
/** Follows a failure to the installed file it came from and compares it with the class it targets. */
export async function explainMixin({ index, signal }: Pick<Context, 'index' | 'signal'>, failure: MixinFailure, pack: InstalledView, classpath: Classpath): Promise<MixinEvidence> {
  const owner = failure.config ? pack.jars.find(jar => jar.meta.mixins.includes(failure.config!)) || null : null, out: MixinEvidence = { owner, config: null, mixin: null, notes: [], spans: [] }; if (!owner) return out;
  let info: ClassInfo | null = null, names: Record<string, string> | undefined, refmapHere = false;
  await withZip(pack.root, owner.rel, async archive => {
    if (!archive.has(failure.config!)) return; const config = readMixinConfig((await archive.read(failure.config!)).toString('utf8'), failure.config!); out.config = config; const entry = config.classes.find(item => item.name === failure.mixin); out.spans.push({ target: pack.label, path: owner.meta.fileName, member: failure.config!, ...(entry?.line ? { line: entry.line } : {}) });
    refmapHere = !!config.refmap && archive.has(config.refmap); if (refmapHere && failure.mixin) try { names = parseJsonAny((await archive.read(config.refmap!, 8 * 1024 * 1024)).toString('utf8')).value?.mappings?.[slashed(`${config.package}.${failure.mixin}`)]; } catch { /* An unreadable refmap leaves the names as written. */ }
  }, signal);
  const { config } = out; if (config && failure.mixin) { const name = slashed(`${config.package}.${failure.mixin}`); info = (await readClasses(index, pack.root, owner.rel, owner.meta.sha256, signal, new Set([name]))).classes.get(name) || null; if (info) out.spans.push({ target: pack.label, path: owner.meta.fileName, member: name + '.class' }); else out.notes.push(`The installed ${owner.meta.fileName} no longer contains this mixin, so the failure came from another build of it.`); }
  out.mixin = info && readMixin(info); if (config) out.notes.push(config.required ? 'Its configuration is marked required, so the game stops when it fails.' : 'Its configuration is not required, so the game goes on without the change.');
  if (failure.missingClass && failure.missingClass !== failure.target) { const name = slashed(failure.missingClass), from = classpath.owners(name); if (await classpath.find(name)) out.notes.push(`${from.join(' and ')} contains ${failure.missingClass} now, so the files changed after this run.`); else out.notes.push(from.length ? `${failure.missingClass} is not in the installed ${from.join(' or ')}, although that mod has other classes of its package.` : `No installed file contains ${failure.missingClass}.`); }
  const target = failure.target || out.mixin?.targets.map(dotted)[0]; if (!target) return out; const owned = classpath.owners(slashed(target)), found = await classpath.find(slashed(target));
  if (!found) { if (owned.length) out.notes.push(`${target} is not in the installed ${owned.join(' or ')}, although that mod has other classes of its package. Its version probably moved or removed the class.`); else if (!/^(?:net\.minecraft|com\.mojang)\./.test(target)) out.notes.push(`No installed mod contains ${target}.`); return out; }
  if (failure.selector) {
    const written = parseSelector(failure.selector), wanted = written && (parseSelector(names?.[failure.selector] || '')?.name || written.name), all = [...found.methods, ...found.fields]; if (!wanted) return out;
    if (all.some(item => item.name === wanted)) out.notes.push(`The installed ${owned.join(' or ') || 'game'} does have ${wanted} in ${target.split('.').at(-1)}. Its parameters may differ, or the files changed after this run.`);
    else { const near = found.methods.filter(item => !(item.access & ACC.synthetic) && !item.name.startsWith('<') && item.name.toLowerCase().includes(wanted.toLowerCase().slice(0, 5))).slice(0, 4).map(item => item.name); out.notes.push(`${target.split('.').at(-1)} in ${owned.join(' or ') || 'the game'} has no ${quote(wanted, 80)}${near.length ? `; it has ${near.join(', ')}` : ''}.`); }
  }
  // Forge up to 1.20.4 runs the game under intermediate names, so a mixin needs its refmap to find vanilla members.
  if (/^(?:net\.minecraft|com\.mojang)\./.test(target) || found.methods.some(item => /^m_\d+_$/.test(item.name))) if (failure.selector && !/^(?:[mf]_\d+_|<|method_|field_)/.test(parseSelector(failure.selector)?.name || '') && pack.loader === 'forge') {
    if (!config?.refmap) out.notes.push(`${failure.config} names no refmap, so its Mojang names are not translated to the ones a Forge ${pack.mcVersion || ''} game uses.`.replace('  ', ' ')); else if (!refmapHere) out.notes.push(`${failure.config} names the refmap ${config.refmap}, which is not in the file.`); else if (!names) out.notes.push(`The refmap ${config.refmap} has no entries for this mixin.`);
  }
  return out;
}
