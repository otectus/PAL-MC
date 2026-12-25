/**
 * Mixin configurations, access transformers and access wideners, checked against the classes they change.
 * A target that cannot be seen here is reported as unchecked. No replacement name or mapping is ever suggested.
 */
import { parseJsonAny } from './content/parse.ts';
import { ACC, dotted, slashed, type Annotation, type AnnotationValue, type ClassInfo, type Classpath, type Method } from './jvm-index.ts';
import { quote, type Report } from './report.ts';
import type { DescriptorKind } from './descriptors.ts';
import type { Span } from './types.ts';

// ── Mixin configurations ────────────────────────────────────────────────────────────────────────────
export type MixinConfig = { file: string; ok: boolean; problem: string | null; package: string; required: boolean; plugin: string | null; refmap: string | null; compatibility: string | null; defaultRequire: number; classes: { name: string; side: 'common' | 'client' | 'server'; line: number | null }[] };
export function readMixinConfig(text: string, file: string): MixinConfig {
  const parsed = parseJsonAny(text), root = parsed.value, out: MixinConfig = { file, ok: parsed.ok && !!root && typeof root === 'object' && !Array.isArray(root), problem: null, package: '', required: false, plugin: null, refmap: null, compatibility: null, defaultRequire: 0, classes: [] };
  if (!out.ok) { const at = parsed.diagnostics.find(item => item.severity === 'error'); out.problem = at ? `line ${at.line}: ${at.message}` : 'The configuration is not an object'; return out; }
  const word = (value: unknown) => typeof value === 'string' && value ? value : null;
  out.package = (word(root.package) || '').replace(/\.$/, ''); out.required = root.required === true; out.plugin = word(root.plugin); out.refmap = word(root.refmap); out.compatibility = word(root.compatibilityLevel);
  out.defaultRequire = Number.isInteger(root.injectors?.defaultRequire) ? root.injectors.defaultRequire : 0;
  for (const [key, side] of [['mixins', 'common'], ['client', 'client'], ['server', 'server']] as const) (Array.isArray(root[key]) ? root[key] : []).forEach((name: unknown, index: number) => { if (typeof name === 'string') out.classes.push({ name, side, line: parsed.lineOf(key, index) }); });
  return out;
}

const list = (value: AnnotationValue | undefined): AnnotationValue[] => value === undefined ? [] : Array.isArray(value) ? value : [value];
const strings = (value: AnnotationValue | undefined) => list(value).filter((item): item is string => typeof item === 'string');
const isAnnotation = (value: AnnotationValue | undefined): value is Annotation => !!value && typeof value === 'object' && !Array.isArray(value) && 'values' in value;
const simple = (type: string) => type.split('/').at(-1)!.split('$').at(-1)!;

export type Injection = { kind: string; handler: string; selectors: string[]; points: { value: string; target: string | null; ordinal: number | null }[]; require: number | null; exclusive: boolean };
export type MixinFacts = { name: string; targets: string[]; injections: Injection[]; shadows: { kind: 'field' | 'method'; name: string; desc: string }[]; accessors: { kind: 'field' | 'method'; name: string; desc: string; handler: string }[]; overwrites: { name: string; desc: string }[]; priority: number };
const injectors = new Set(['Inject', 'Redirect', 'ModifyArg', 'ModifyArgs', 'ModifyVariable', 'ModifyConstant', 'WrapOperation', 'ModifyExpressionValue', 'ModifyReturnValue', 'ModifyReceiver', 'WrapWithCondition', 'WrapMethod']);
/** Two of these at one place cannot both apply. */
const exclusive = new Set(['Redirect', 'ModifyConstant']);
export function readMixin(info: ClassInfo): MixinFacts | null {
  const mixin = info.annotations.find(item => item.type === 'org/spongepowered/asm/mixin/Mixin'); if (!mixin) return null;
  const out: MixinFacts = { name: info.name, targets: [], injections: [], shadows: [], accessors: [], overwrites: [], priority: typeof mixin.values.priority === 'number' ? mixin.values.priority : 1000 };
  for (const value of list(mixin.values.value)) if (value && typeof value === 'object' && 'class' in value) out.targets.push((value as { class: string }).class);
  for (const value of strings(mixin.values.targets)) out.targets.push(slashed(value.replace(/^L|;$/g, '')));
  for (const field of info.fields) if (field.annotations.some(item => simple(item.type) === 'Shadow')) out.shadows.push({ kind: 'field', name: field.name, desc: field.desc });
  for (const method of info.methods) for (const annotation of method.annotations) {
    const kind = simple(annotation.type), explicit = strings(annotation.values.value)[0];
    if (kind === 'Shadow') { const prefix = strings(annotation.values.prefix)[0] || 'shadow$'; out.shadows.push({ kind: 'method', name: method.name.startsWith(prefix) ? method.name.slice(prefix.length) : method.name, desc: method.desc }); }
    else if (kind === 'Overwrite') out.overwrites.push({ name: method.name, desc: method.desc });
    else if (kind === 'Accessor') { const name = explicit || method.name.replace(/^(?:get|set|is|access)(?=[A-Z0-9_])/, '').replace(/^([A-Z])(?![A-Z0-9_]+$)/, first => first.toLowerCase()); out.accessors.push({ kind: 'field', name, desc: '', handler: method.name }); }
    else if (kind === 'Invoker') { const name = explicit || method.name.replace(/^(?:call|invoke|new|create)(?=[A-Z])/, '').replace(/^[A-Z]/, first => first.toLowerCase()); out.accessors.push({ kind: 'method', name: name.replace(/\(.*$/, ''), desc: name.includes('(') ? name.slice(name.indexOf('(')) : name === '<init>' ? '' : method.desc, handler: method.name }); }
    else if (injectors.has(kind)) {
      const points = list(annotation.values.at).filter(isAnnotation).map(at => ({ value: strings(at.values.value)[0] || '', target: strings(at.values.target)[0] || null, ordinal: typeof at.values.ordinal === 'number' && at.values.ordinal >= 0 ? at.values.ordinal : null }));
      out.injections.push({ kind, handler: method.name, selectors: strings(annotation.values.method), points, require: typeof annotation.values.require === 'number' && annotation.values.require >= 0 ? annotation.values.require : null, exclusive: exclusive.has(kind) });
    }
  }
  return out;
}

/** A Mixin member selector: `name`, `name(args)ret`, `Lowner;name(args)ret`, `owner.name…`, with `*` for every overload. Null for a pattern. */
export function parseSelector(text: string): { owner: string | null; name: string; desc: string | null; every: boolean } | null {
  const plain = text.replace(/\s+/g, ''); if (!plain || plain.startsWith('/') || plain.startsWith('@')) return null;
  const open = plain.indexOf('('), colon = open < 0 ? plain.indexOf(':') : -1; let head = open >= 0 ? plain.slice(0, open) : colon >= 0 ? plain.slice(0, colon) : plain; const desc = open >= 0 ? plain.slice(open) : colon >= 0 ? plain.slice(colon + 1) : null;
  let owner: string | null = null; const full = /^L([^;]+);(.*)$/.exec(head);
  if (full) { owner = full[1]; head = full[2]; } else if (head.lastIndexOf('.') > 0) { const at = head.lastIndexOf('.'); owner = slashed(head.slice(0, at)); head = head.slice(at + 1); }
  const every = /(?:\*|\{[\d,]*\}|\+)$/.test(head) && head !== '*'; head = head.replace(/(?:\*|\{[\d,]*\}|\+)$/, name => head === '*' ? name : '');
  return { owner, name: head || '*', desc, every };
}
const matches = (selector: { name: string; desc: string | null }, member: { name: string; desc: string }) => (selector.name === '*' || selector.name === member.name) && (selector.desc === null || selector.desc === member.desc);
/** Occurrences of what an `INVOKE`, `FIELD` or `NEW` point names, in instruction order. Null when the point is of another kind. */
function occurrences(point: Injection['points'][number], method: Method): number | null {
  const kind = point.value.toUpperCase();
  if (!point.target || !['INVOKE', 'INVOKE_ASSIGN', 'FIELD', 'NEW'].includes(kind)) return null;
  if (kind === 'NEW') { const owner = slashed(point.target.replace(/^\(.*\)/, '').replace(/^L|;$/g, '')); return method.calls.filter(call => call.how === 'new' && call.owner === owner).length; }
  const selector = parseSelector(point.target); if (!selector) return null;
  return method.calls.filter(call => (kind === 'FIELD' ? call.how === 'field' || call.how === 'static-field' : call.how === 'call') && (!selector.owner || selector.owner === call.owner) && matches(selector, call)).length;
}

export type Declared = { config: string; side: string };
/** What one mod's artifact contains, for checking its declarations against. */
export type Artifact = {
  label: string; kind: DescriptorKind | 'unknown'; mcVersion: string | null; declared: Declared[]; transformers: string[]; wideners: string[];
  /** The text of a member, or null when it is not there. */
  text(member: string): Promise<string | null>; has(member: string): boolean; classes: Map<string, ClassInfo>;
};
/** Names in Forge's intermediate mapping, which only its 1.20.1-era production builds use. */
const srg = /^(?:[mf]_\d+_|func_\d+_|field_\d+_)/, classTuneable = (name: string) => name.split(/[\/.]/).at(-1)!;

export async function checkMixins(artifact: Artifact, classpath: Classpath, report: Report): Promise<{ rows: string[][]; facts: { mixin: MixinFacts; config: MixinConfig; side: string }[] }> {
  const { classes, kind, label } = artifact, rows: string[][] = [], facts: { mixin: MixinFacts; config: MixinConfig; side: string }[] = [], seen = new Set<string>(), listed = new Set<string>(), packages = new Map<string, string[]>(); let unseen = 0;
  const remapped = kind === 'fabric' || kind === 'quilt' || kind === 'forge';
  for (const { config: file } of artifact.declared) {
    if (seen.has(file)) continue; seen.add(file);
    const at = (extra: Partial<Span> = {}): Span => ({ target: label, path: file, ...extra }), text = await artifact.text(file);
    if (text === null) { report.add({ rule: 'mixin-config-missing', severity: 'error', confidence: 'verified', title: `${file} is declared but is not in the file`, detail: 'The loader stops when a declared mixin configuration cannot be opened.', evidence: [at()] }); continue; }
    const config = readMixinConfig(text, file);
    if (!config.ok) { report.add({ rule: 'mixin-config-invalid', severity: 'error', confidence: 'verified', title: `${file} cannot be read`, detail: config.problem || undefined, evidence: [at()] }); continue; }
    if (!config.package) report.add({ rule: 'mixin-package-missing', severity: 'error', confidence: 'verified', title: `${file} names no package`, evidence: [at()] });
    if (config.plugin && !classes.has(slashed(config.plugin))) report.add({ rule: 'mixin-plugin-missing', severity: 'error', confidence: 'verified', title: `${file} names the plugin ${classTuneable(config.plugin)}, which is not in the file`, evidence: [at({ excerpt: config.plugin })] });
    else if (config.plugin) report.limit(`${file} has a plugin that can turn mixins on and off while the game starts, so which of them apply is not certain.`);
    if (config.refmap && !artifact.has(config.refmap) && remapped) report.add({ rule: 'mixin-refmap-missing', severity: 'error', confidence: 'likely', title: `${file} names the refmap ${config.refmap}, which is not in the file`, detail: 'Without it the names in the mixins are not translated to the names a player’s game uses.', evidence: [at({ excerpt: config.refmap })] });
    const refmap = config.refmap && artifact.has(config.refmap) ? parseJsonAny(await artifact.text(config.refmap) || '').value?.mappings : null;
    for (const entry of config.classes) {
      const name = slashed(config.package ? config.package + '.' + entry.name : entry.name), info = classes.get(name) || classes.get(name.replace(/\/([^/]+)$/, (_all, last: string) => '/' + last.replaceAll('/', '$'))), span = at({ line: entry.line ?? undefined, excerpt: entry.name });
      if (!info) { report.add({ rule: 'mixin-class-missing', severity: 'error', confidence: 'verified', title: `${entry.name} is listed in ${file} but is not in the file`, evidence: [span] }); continue; }
      const mixin = readMixin(info); if (!mixin) { report.add({ rule: 'mixin-not-a-mixin', severity: 'error', confidence: 'verified', title: `${entry.name} is listed in ${file} but has no @Mixin annotation`, evidence: [span] }); continue; }
      facts.push({ mixin, config, side: entry.side });
      const here: Span = { target: label, path: name + '.class' };
      for (const targetName of mixin.targets) {
        const target = await classpath.find(targetName), owned = classpath.owners(targetName), shown = dotted(targetName);
        rows.push([entry.name, shown, entry.side, target ? 'checked' : owned.length ? 'missing' : 'not visible here', String(mixin.injections.length + mixin.overwrites.length + mixin.accessors.length)]);
        if (/^net\/minecraft\/(?:client|realms)\/|^com\/mojang\/blaze3d\//.test(targetName) && entry.side === 'common') report.add({ rule: 'mixin-client-target-common', severity: 'warning', confidence: 'verified', title: `${entry.name} changes a client class but is listed for both sides`, detail: `${shown} does not exist on a dedicated server. List the mixin under "client".`, evidence: [span, here] });
        if (!target) { if (owned.length) report.add({ rule: 'mixin-target-missing', severity: config.required ? 'error' : 'warning', confidence: 'verified', title: `${entry.name} targets ${shown}, which ${owned.join(', ')} does not contain`, evidence: [here] }); else unseen++; continue; }
        checkMembers(mixin, target, config, entry.name, here, refmap?.[name], report, classpath, srg.test(target.methods.find(method => srg.test(method.name))?.name || ''));
      }
    }
    if (config.package) packages.set(slashed(config.package) + '/', [...packages.get(slashed(config.package) + '/') || [], file]);
    for (const entry of config.classes) listed.add(slashed(config.package ? config.package + '.' + entry.name : entry.name));
  }
  // Several configurations may share one package, so a class is only left out when none of them names it.
  for (const [name, info] of classes) {
    if (listed.has(name) || !info.annotations.some(item => item.type === 'org/spongepowered/asm/mixin/Mixin')) continue; const files = [...packages].filter(([prefix]) => name.startsWith(prefix)).flatMap(([, list]) => list);
    if (files.length) report.add({ rule: 'mixin-unlisted', severity: 'warning', confidence: 'likely', title: `${classTuneable(name)} is a mixin that ${files.length > 1 ? 'none of ' + files.join(', ') : files[0] + ' does not'} list${files.length > 1 ? 's' : ''}`, detail: 'It never applies unless a plugin adds it. Loading it as an ordinary class fails.', evidence: [{ target: label, path: name + '.class' }] });
  }
  if (unseen) report.limit(`${unseen} mixin target class${unseen === 1 ? ' is' : 'es are'} in files that were not supplied, so names inside ${unseen === 1 ? 'it' : 'them'} were not checked. Link the game or mod JAR, or build the project once, to check them.`);
  return { rows, facts };
}

function checkMembers(mixin: MixinFacts, target: ClassInfo, config: MixinConfig, shown: string, here: Span, refmap: Record<string, string> | undefined, report: Report, classpath: Classpath, targetIsSrg: boolean) {
  const into = dotted(target.name), translate = (text: string) => refmap?.[text] ?? text;
  // Named selectors against intermediate names, or the reverse, say nothing about the target.
  const comparable = (name: string) => srg.test(name) === targetIsSrg || name.startsWith('<');
  for (const injection of mixin.injections) {
    const required = (injection.require ?? config.defaultRequire) > 0, evidence = [{ ...here, excerpt: `@${injection.kind} ${injection.handler}` }];
    if (!injection.selectors.length) continue;
    for (const raw of injection.selectors) {
      const selector = parseSelector(translate(raw)); if (!selector) { report.limit(`${shown}: ${quote(raw, 80)} is a pattern, which was not evaluated.`); continue; }
      const named = target.methods.filter(method => matches(selector, method)), plain = named.filter(method => !(method.access & ACC.synthetic)), found = selector.desc === null && plain.length ? plain : named;
      if (!found.length) {
        const sameName = target.methods.filter(method => method.name === selector.name);
        if (!comparable(selector.name)) { report.limit(`${shown}: names in the mixin and in the supplied ${into} come from different mappings, so they were not compared.`); continue; }
        report.add({ rule: 'mixin-method-missing', severity: required ? 'error' : 'warning', confidence: 'verified', title: `${shown}: ${into} has no method ${quote(selector.name + (selector.desc || ''), 120)}`, detail: sameName.length ? `It has ${sameName.map(method => method.name + method.desc).slice(0, 4).join(', ')}.` : required ? 'The injector requires a match, so the game stops when this mixin applies.' : 'Nothing requires a match, so the change is silently left out.', evidence }); continue;
      }
      if (found.length > 1 && !selector.every && selector.desc === null && selector.name !== '*') report.add({ rule: 'mixin-overload-ambiguous', severity: 'warning', confidence: 'verified', title: `${shown}: ${quote(selector.name, 80)} names ${found.length} overloads of ${into}`, detail: `Without a descriptor only one of them is changed: ${found.map(method => method.name + method.desc).slice(0, 4).join(', ')}.`, evidence });
      for (const point of injection.points) {
        const count = found.map(method => occurrences({ ...point, target: point.target && translate(point.target) }, method)), known = count.filter((value): value is number => value !== null); if (!known.length) continue;
        const most = Math.max(...known), selected = point.target ? parseSelector(translate(point.target)) : null; if (selected && !comparable(selected.name) && point.value.toUpperCase() !== 'NEW') continue;
        if (!most) report.add({ rule: 'mixin-point-missing', severity: required ? 'error' : 'warning', confidence: 'verified', title: `${shown}: ${injection.handler} finds no ${point.value} of ${quote(point.target!, 120)} in ${selector.name}`, evidence });
        else if (point.ordinal !== null && point.ordinal >= most) report.add({ rule: 'mixin-ordinal-out-of-range', severity: required ? 'error' : 'warning', confidence: 'verified', title: `${shown}: ${injection.handler} asks for occurrence ${point.ordinal}, and ${selector.name} has ${most}`, detail: 'Ordinals count from 0.', evidence });
      }
    }
  }
  const missing = (rule: string, what: string, name: string, severity: 'error' | 'warning' = 'error') => { if (comparable(name)) report.add({ rule, severity, confidence: 'verified', title: `${shown}: ${what} ${quote(name, 120)} is not in ${into}`, evidence: [here] }); };
  for (const item of mixin.overwrites) { const name = parseSelector(translate(item.name + item.desc))?.name || item.name; if (!target.methods.some(method => method.name === name && method.desc === item.desc)) missing('mixin-overwrite-missing', 'the overwritten method', name + item.desc); }
  for (const item of mixin.shadows) { const text = translate(item.name), name = parseSelector(text)?.name || item.name; if (!(item.kind === 'field' ? target.fields : target.methods).some(member => member.name === name && member.desc === item.desc)) missing('mixin-shadow-missing', `the shadowed ${item.kind}`, item.name); }
  for (const item of mixin.accessors) { const name = parseSelector(translate(item.name))?.name || item.name; if (!(item.kind === 'field' ? target.fields : target.methods).some(member => member.name === name && (!item.desc || item.kind === 'field' || member.desc === item.desc || member.name === '<init>'))) missing('mixin-accessor-missing', `the ${item.kind} for ${item.handler}`, name); }
}

/** Changes two mods make to one place that cannot both apply. */
export function mixinCollisions(all: { owner: string; mixin: MixinFacts }[], focus: string | null, report: Report) {
  const places = new Map<string, { owner: string; mixin: string; what: string }[]>();
  const put = (key: string, value: { owner: string; mixin: string; what: string }) => { const old = places.get(key); if (old) old.push(value); else places.set(key, [value]); };
  for (const { owner, mixin } of all) for (const target of mixin.targets) {
    for (const item of mixin.overwrites) put(`${dotted(target)}#${item.name}${item.desc}`, { owner, mixin: mixin.name, what: 'replaces the whole method' });
    for (const item of mixin.injections) if (item.exclusive) for (const selector of item.selectors) for (const point of item.points) if (point.target) put(`${dotted(target)}#${parseSelector(selector)?.name || selector} @${point.target}${point.ordinal === null ? '' : '#' + point.ordinal}`, { owner, mixin: mixin.name, what: `@${item.kind}` });
  }
  for (const [place, users] of places) { const owners = [...new Set(users.map(item => item.owner))]; if (owners.length < 2 || focus && !owners.includes(focus)) continue; report.add({ rule: 'mixin-collision', severity: 'warning', confidence: 'likely', title: `${owners.join(' and ')} change the same place`, detail: `${place}. Only the one with the higher priority applies; the other fails or is skipped.`, evidence: users.map(item => ({ target: item.owner, path: item.mixin + '.class', excerpt: item.what })) }); }
}

// ── Access transformers and wideners ────────────────────────────────────────────────────────────────
export type AccessRule = { file: string; line: number; text: string; access: 'public' | 'protected' | 'default' | 'private' | 'accessible' | 'extendable' | 'mutable'; final: '+f' | '-f' | null; owner: string; kind: 'class' | 'field' | 'method'; name: string; desc: string };
export type AccessFile = { file: string; grammar: 'transformer' | 'widener'; namespace: string | null; rules: AccessRule[]; problems: { line: number; message: string; text: string }[] };
const javaName = /^[\p{L}_$][\p{L}\p{N}_$]*$/u, classPath = (name: string, separator: string) => name.split(separator).every(part => javaName.test(part)), descriptor = /^\((?:\[*(?:[BCDFIJSZ]|L[^;()]+;))*\)\[*(?:[BCDFIJSZV]|L[^;()]+;)$/, fieldType = /^\[*(?:[BCDFIJSZ]|L[^;()]+;)$/;
export function parseTransformer(text: string, file: string): AccessFile {
  const out: AccessFile = { file, grammar: 'transformer', namespace: null, rules: [], problems: [] };
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.replace(/#.*$/, '').trim(); if (!line) return; const bad = (message: string) => { out.problems.push({ line: index + 1, message, text: quote(line) }); };
    const parts = line.split(/\s+/), access = /^(public|protected|default|private)([+-]f)?$/.exec(parts[0]); if (!access) return bad(`"${parts[0]}" is not an access change`);
    if (!parts[1] || !classPath(parts[1], '.')) return bad(parts[1]?.includes('/') ? 'A class is written with dots here' : 'The class name is not valid');
    if (parts.length > 3) return bad('There is text after the member');
    const base = { file, line: index + 1, text: quote(line), access: access[1] as AccessRule['access'], final: (access[2] || null) as AccessRule['final'], owner: slashed(parts[1]) }, member = parts[2];
    if (!member) { out.rules.push({ ...base, kind: 'class', name: '', desc: '' }); return; }
    const open = member.indexOf('('); if (open < 0) { if (member !== '*' && !javaName.test(member)) return bad('The field name is not valid'); out.rules.push({ ...base, kind: 'field', name: member, desc: '' }); return; }
    const name = member.slice(0, open), desc = member.slice(open); if (name === '*' && desc === '()') { out.rules.push({ ...base, kind: 'method', name: '*', desc: '' }); return; }
    if (name !== '<init>' && name !== '<clinit>' && !javaName.test(name)) return bad('The method name is not valid'); if (!descriptor.test(desc)) return bad('The method descriptor is not complete');
    out.rules.push({ ...base, kind: 'method', name, desc });
  });
  return out;
}
export function parseWidener(text: string, file: string): AccessFile {
  const out: AccessFile = { file, grammar: 'widener', namespace: null, rules: [], problems: [] }, lines = text.split(/\r?\n/), header = /^accessWidener\s+(v1|v2)\s+(\S+)\s*$/.exec(lines[0] || '');
  if (!header) { out.problems.push({ line: 1, message: 'The first line must be "accessWidener v1|v2 <namespace>"', text: quote(lines[0] || '') }); return out; }
  out.namespace = header[2];
  lines.slice(1).forEach((raw, index) => {
    const line = raw.replace(/#.*$/, '').trim(); if (!line) return; const bad = (message: string) => { out.problems.push({ line: index + 2, message, text: quote(line) }); }, parts = line.split(/\s+/), access = parts[0].replace(/^transitive-/, '');
    if (parts[0].startsWith('transitive-') && header[1] === 'v1') return bad('"transitive-" needs version v2');
    if (!['accessible', 'extendable', 'mutable'].includes(access)) return bad(`"${parts[0]}" is not an access change`);
    const kind = parts[1] as AccessRule['kind']; if (!['class', 'field', 'method'].includes(kind)) return bad(`"${parts[1] || ''}" is not class, field or method`);
    if (!parts[2] || !classPath(parts[2], '/')) return bad(parts[2]?.includes('.') ? 'A class is written with slashes here' : 'The class name is not valid');
    if (kind === 'class' ? parts.length !== 3 : parts.length !== 5) return bad(kind === 'class' ? 'A class rule has three parts' : `A ${kind} rule has five parts`);
    if (access === 'mutable' && kind !== 'field' || access === 'extendable' && kind === 'field') return bad(`"${access}" does not apply to a ${kind}`);
    if (kind === 'method' && !descriptor.test(parts[4]) || kind === 'field' && !fieldType.test(parts[4])) return bad('The descriptor is not complete');
    out.rules.push({ file, line: index + 2, text: quote(line), access: access as AccessRule['access'], final: null, owner: parts[2], kind, name: parts[3] || '', desc: parts[4] || '' });
  });
  return out;
}
export async function checkAccess(artifact: Artifact, classpath: Classpath, report: Report): Promise<string[][]> {
  const files: AccessFile[] = [], { kind, label } = artifact; let unseen = 0;
  const conventional = 'META-INF/accesstransformer.cfg', transformers = [...new Set([...artifact.transformers, ...(artifact.has(conventional) ? [conventional] : [])])];
  for (const [names, grammar] of [[transformers, 'transformer'], [artifact.wideners, 'widener']] as const) for (const file of names) {
    const text = await artifact.text(file); if (text === null) { report.add({ rule: 'access-file-missing', severity: 'error', confidence: 'verified', title: `${file} is declared but is not in the file`, evidence: [{ target: label, path: file }] }); continue; }
    files.push(grammar === 'transformer' ? parseTransformer(text, file) : parseWidener(text, file));
  }
  for (const file of files) {
    const at = (line: number, excerpt?: string): Span => ({ target: label, path: file.file, line, excerpt });
    for (const problem of file.problems) report.add({ rule: 'access-syntax', severity: 'error', confidence: 'verified', title: `${file.file}: ${problem.message}`, evidence: [at(problem.line, problem.text)] });
    if (file.grammar === 'widener' && (kind === 'forge' || kind === 'neoforge')) report.add({ rule: 'access-unsupported', severity: 'warning', confidence: 'verified', title: `${file.file} is an access widener, which ${kind === 'forge' ? 'Forge' : 'NeoForge'} does not read`, detail: 'It only has an effect if the build turns it into an access transformer.', evidence: [at(1)] });
    if (file.grammar === 'transformer' && (kind === 'fabric' || kind === 'quilt')) report.add({ rule: 'access-unsupported', severity: 'warning', confidence: 'verified', title: `${file.file} is an access transformer, which ${kind === 'fabric' ? 'Fabric' : 'Quilt'} does not read`, evidence: [at(1)] });
    const byMember = new Map<string, AccessRule>();
    for (const rule of file.rules) {
      const id = `${rule.owner}#${rule.kind}#${rule.name}${rule.desc}`, before = byMember.get(id);
      if (before && file.grammar === 'transformer') report.add({ rule: before.access === rule.access && before.final === rule.final ? 'access-duplicate' : 'access-contradiction', severity: before.access === rule.access && before.final === rule.final ? 'info' : 'warning', confidence: 'verified', title: `${file.file} names ${dotted(rule.owner)}${rule.name ? ' ' + rule.name : ''} twice${before.access === rule.access && before.final === rule.final ? '' : ' with different access'}`, evidence: [at(before.line, before.text), at(rule.line, rule.text)] });
      byMember.set(id, rule);
      if (file.grammar === 'transformer' && rule.name && rule.owner.startsWith('net/minecraft/') && kind !== 'unknown') {
        if (kind === 'neoforge' && srg.test(rule.name)) { report.add({ rule: 'access-namespace', severity: 'error', confidence: 'verified', title: `${rule.name} is an intermediate name, which NeoForge no longer uses`, detail: 'NeoForge 1.20.2 and later runs with Mojang’s names.', evidence: [at(rule.line, rule.text)] }); continue; }
        if (kind === 'forge' && artifact.mcVersion && /^1\.(?:1[7-9]|20(?:\.[1-5])?$)/.test(artifact.mcVersion) && !srg.test(rule.name) && !rule.name.startsWith('<') && rule.name !== '*') { report.add({ rule: 'access-namespace', severity: 'warning', confidence: 'likely', title: `${rule.name} is not an intermediate name`, detail: 'Forge for this game version matches members of the game by their m_…_ and f_…_ names in a player’s game.', evidence: [at(rule.line, rule.text)] }); continue; }
      }
      const target = await classpath.find(rule.owner); if (!target) { if (classpath.owners(rule.owner).length) report.add({ rule: 'access-target-missing', severity: 'warning', confidence: 'verified', title: `${dotted(rule.owner)} does not exist in ${classpath.owners(rule.owner).join(', ')}`, evidence: [at(rule.line, rule.text)] }); else unseen++; continue; }
      if (!rule.name || rule.name === '*') continue;
      const members = rule.kind === 'field' ? target.fields : target.methods, found = members.filter(member => member.name === rule.name && (!rule.desc || member.desc === rule.desc));
      const mapped = members.some(member => srg.test(member.name)); if (!found.length && mapped !== srg.test(rule.name)) { report.limit(`${file.file} and the supplied game classes use different mappings, so members were not compared.`); continue; }
      if (!found.length) report.add({ rule: 'access-target-missing', severity: 'warning', confidence: 'verified', title: `${dotted(rule.owner)} has no ${rule.kind} ${quote(rule.name + rule.desc, 120)}`, detail: members.some(member => member.name === rule.name) ? `It exists as ${members.filter(member => member.name === rule.name).map(member => member.name + member.desc).slice(0, 3).join(', ')}.` : undefined, evidence: [at(rule.line, rule.text)] });
      else if (rule.access === 'public' && found.every(member => member.access & ACC.public) && !(rule.final === '-f' && found.some(member => member.access & ACC.final))) report.add({ rule: 'access-already-public', severity: 'info', confidence: 'likely', title: `${dotted(rule.owner)} ${rule.name} is already public in the supplied file`, detail: 'The supplied file may already have this change applied.', evidence: [at(rule.line, rule.text)] });
    }
  }
  if (unseen) report.limit(`${unseen} access rule${unseen === 1 ? '' : 's'} name classes in files that were not supplied, so only the syntax was checked.`);
  return files.flatMap(file => file.rules.map(rule => [file.file, String(rule.line), rule.access + (rule.final || ''), dotted(rule.owner), rule.name + rule.desc]));
}
