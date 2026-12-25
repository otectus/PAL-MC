/**
 * Compiled classes read as data: names, members, annotations and what each method refers to. No class is ever
 * loaded or run. A file that does not follow the class format is refused with a reason instead of being guessed.
 */
import type { JarIndex } from './index.ts';
import type { ConfinedRoot, CoverageLog } from './reader.ts';
import { openZip, withZip, type OpenZip } from './packs.ts';
import { ZipSecurityError } from './zip-reader.ts';

export type AnnotationValue = string | number | boolean | bigint | null | { class: string } | { enum: string; value: string } | Annotation | AnnotationValue[];
export type Annotation = { type: string; values: Record<string, AnnotationValue> };
/**
 * One reference, in instruction order. `text` is the text constant loaded right before a call, usually its argument.
 * `branch` is the range of later references that only run when a yes-or-no value said yes, when the code tests it at once,
 * and `otherwise` the range that only runs when it said no. A comparison with a constant, such as `Dist.CLIENT`, counts too.
 */
export type Call = { owner: string; name: string; desc: string; how: 'call' | 'new' | 'field' | 'static-field' | 'handle' | 'type'; text?: string; /** Constants handed to the constructor of a watched class, in order. */ given?: (string | number | { owner: string; name: string })[]; branch?: [number, number]; otherwise?: [number, number] };
export type Method = { name: string; desc: string; access: number; annotations: Annotation[]; calls: Call[]; strings: string[]; line: number | null; /** Ranges of `calls` whose missing classes a handler catches. */ caught?: [number, number][] };
export type Field = { name: string; desc: string; access: number; annotations: Annotation[] };
export type ClassInfo = { name: string; access: number; major: number; superName: string | null; interfaces: string[]; annotations: Annotation[]; fields: Field[]; methods: Method[]; source: string | null };
export const ACC = { public: 1, private: 2, protected: 4, static: 8, final: 16, interface: 0x200, abstract: 0x400, synthetic: 0x1000 } as const;
export class ClassFormatError extends Error { code = 'INVALID_CLASS'; }

/** Operand bytes after each opcode. 170, 171 and 196 are handled where they occur. */
const operands = (() => {
  const table = new Uint8Array(256), set = (value: number, ...codes: (number | [number, number])[]) => { for (const code of codes) if (typeof code === 'number') table[code] = value; else for (let at = code[0]; at <= code[1]; at++) table[at] = value; };
  set(1, 16, 18, [21, 25], [54, 58], 169, 188); set(2, 17, 19, 20, 132, [153, 168], [178, 184], 187, 189, 192, 193, 198, 199); set(3, 197); set(4, 185, 186, 200, 201);
  return table;
})();
const descriptorTypes = (desc: string) => [...desc.matchAll(/L([^;<]+);/g)].map(match => match[1]);
export const typesOf = descriptorTypes;
export const dotted = (name: string) => name.replaceAll('/', '.');
export const slashed = (name: string) => name.replaceAll('.', '/');

/** Java's modified UTF-8, which differs from UTF-8 only for NUL and characters outside the basic plane. */
function modifiedUtf8(bytes: Buffer) { const text = bytes.toString('utf8'); return text.includes('\ufffd') ? text.replaceAll('\ufffd\ufffd', '\0') : text; }

/** `watch` names one class whose constructor calls keep the constants passed to them. */
export function parseClass(data: Buffer, watch = ''): ClassInfo {
  let at = 0;
  const need = (length: number) => { if (at + length > data.length) throw new ClassFormatError('The class file ends too early'); };
  const u1 = () => { need(1); return data[at++]; }, u2 = () => { need(2); const value = data.readUInt16BE(at); at += 2; return value; }, u4 = () => { need(4); const value = data.readUInt32BE(at); at += 4; return value; };
  if (u4() !== 0xcafebabe) throw new ClassFormatError('Not a class file');
  u2(); const major = u2(), count = u2(), tag = new Uint8Array(count), one = new Uint32Array(count), two = new Uint32Array(count), texts: (string | undefined)[] = [];
  for (let i = 1; i < count; i++) {
    tag[i] = u1();
    switch (tag[i]) {
      case 1: { const length = u2(); need(length); one[i] = at; two[i] = length; at += length; break; }
      case 3: case 4: one[i] = u4(); break;
      case 5: case 6: one[i] = u4(); two[i] = u4(); i++; break;
      case 7: case 8: case 16: case 19: case 20: one[i] = u2(); break;
      case 9: case 10: case 11: case 12: case 17: case 18: one[i] = u2(); two[i] = u2(); break;
      case 15: one[i] = u1(); two[i] = u2(); break;
      default: throw new ClassFormatError(`Unknown constant ${tag[i]}`);
    }
  }
  const utf = (i: number): string => { if (tag[i] !== 1) throw new ClassFormatError('A constant is not text'); return texts[i] ??= modifiedUtf8(data.subarray(one[i], one[i] + two[i])); };
  const className = (i: number): string => { if (tag[i] !== 7) throw new ClassFormatError('A constant is not a class'); return utf(one[i]); };
  /** The class an array or plain type stands for, or null for a primitive array. */
  const element = (name: string) => name[0] === '[' ? /^\[+L([^;]+);$/.exec(name)?.[1] || null : name;
  const member = (i: number) => { if (tag[i] < 9 || tag[i] > 11 || tag[two[i]] !== 12) throw new ClassFormatError('A constant is not a member'); const pair = two[i]; return { owner: element(className(one[i])) || 'java/lang/Object', name: utf(one[pair]), desc: utf(two[pair]) }; };
  const number = (i: number): AnnotationValue => { const raw = Buffer.alloc(8); if (tag[i] === 3) return one[i] | 0; raw.writeUInt32BE(one[i], 0); if (tag[i] === 4) return raw.readFloatBE(0); raw.writeUInt32BE(two[i], 4); return tag[i] === 5 ? raw.readBigInt64BE(0) : raw.readDoubleBE(0); };
  const annotation = (depth = 0): Annotation => { if (depth > 16) throw new ClassFormatError('Annotations are nested too deeply'); const type = utf(u2()).replace(/^L|;$/g, ''), values: Annotation['values'] = {}; for (let pairs = u2(); pairs > 0; pairs--) { const name = utf(u2()); values[name] = value(depth + 1); } return { type, values }; };
  const value = (depth: number): AnnotationValue => {
    const kind = String.fromCharCode(u1());
    if (kind === 's') return utf(u2());
    if (kind === 'e') { const type = utf(u2()).replace(/^L|;$/g, ''); return { enum: type, value: utf(u2()) }; }
    if (kind === 'c') return { class: utf(u2()).replace(/^L|;$/g, '') };
    if (kind === '@') return annotation(depth);
    if (kind === '[') { if (depth > 16) throw new ClassFormatError('Annotations are nested too deeply'); const out: AnnotationValue[] = []; for (let left = u2(); left > 0; left--) out.push(value(depth + 1)); return out; }
    const constant = number(u2()); return kind === 'Z' ? constant !== 0 : constant;
  };
  const annotations = (end: number) => { const out: Annotation[] = []; for (let left = u2(); left > 0; left--) out.push(annotation()); if (at > end) throw new ClassFormatError('An attribute is longer than declared'); return out; };
  const attributes = (use: (name: string, end: number) => void) => { for (let left = u2(); left > 0; left--) { const name = utf(u2()), length = u4(); need(length); const end = at + length; use(name, end); at = end; } };

  const access = u2(), name = className(u2()), parent = u2(), superName = parent ? className(parent) : null, interfaces: string[] = [];
  for (let left = u2(); left > 0; left--) interfaces.push(className(u2()));
  const info: ClassInfo = { name, access, major, superName, interfaces, annotations: [], fields: [], methods: [], source: null };
  for (let left = u2(); left > 0; left--) { const field: Field = { access: u2(), name: utf(u2()), desc: utf(u2()), annotations: [] }; attributes((name, end) => { if (name === 'RuntimeVisibleAnnotations' || name === 'RuntimeInvisibleAnnotations') field.annotations.push(...annotations(end)); }); info.fields.push(field); }
  const dynamic: { method: Method; at: number; bootstrap: number }[] = [];
  const code = (method: Method) => {
    u2(); u2(); const length = u4(), start = at; need(length); const end = start + length;
    const places: number[] = [], tests: { call: Call; next: number; jump: number; yes: boolean }[] = [], ops = new Map<number, number>(); let pc = start, before = -1, said: string | undefined, given: Call['given'];
    const add = (call: Call) => { places.push(pc); method.calls.push(call); if (call.how === 'call') { if (said !== undefined) call.text = said; said = undefined; if (given && call.name === '<init>' && call.owner === watch) { call.given = given; given = undefined; } } else if (call.how === 'static-field') given?.push({ owner: call.owner, name: call.name }); };
    // 153 and 154 jump away on no and on yes; 165 and 166 on the same and on another object.
    const test = (call: Call, next: number, first: number) => { if (!first || next + 3 > end || data[next] !== first && data[next] !== first + 1) return; const jump = next + data.readInt16BE(next + 1); if (jump > next && jump <= end) tests.push({ call, next: next + 3, jump, yes: first === 153 ? data[next] === 154 : data[next] === 165 }); };
    const constant = (i: number) => { if (tag[i] === 8) { const text = utf(one[i]); said = text.slice(0, 200); given?.push(said); if (method.strings.length < 400) method.strings.push(text.slice(0, 400)); } else if (tag[i] === 7) { const owner = element(className(i)); if (owner) add({ owner, name: '', desc: '', how: 'type' }); } else if (tag[i] === 3) given?.push(one[i] | 0); };
    while (pc < end) {
      const op = data[pc]; ops.set(pc, before); before = pc;
      if (op === 170 || op === 171) {
        let k = pc + 1 + ((4 - (pc + 1 - start) % 4) % 4); if (k + 12 > end) throw new ClassFormatError('A switch runs past its method');
        if (op === 170) { const low = data.readInt32BE(k + 4), high = data.readInt32BE(k + 8), cases = high - low + 1; if (cases < 0 || cases > 65_536) throw new ClassFormatError('A switch has an impossible range'); k += 12 + cases * 4; }
        else { const cases = data.readInt32BE(k + 4); if (cases < 0 || cases > 65_536) throw new ClassFormatError('A switch has an impossible size'); k += 8 + cases * 8; }
        pc = k; continue;
      }
      if (op === 196) { pc += data[pc + 1] === 132 ? 6 : 4; continue; }
      if (op > 201) throw new ClassFormatError('Unknown instruction');
      const next = pc + 1 + operands[op]; if (next > end) throw new ClassFormatError('An instruction runs past its method');
      if (given && op >= 2 && op <= 8) given.push(op - 3); else if (given && op === 16) given.push(data.readInt8(pc + 1)); else if (given && op === 17) given.push(data.readInt16BE(pc + 1));
      if (op === 18) constant(data[pc + 1]); else if (op === 19 || op === 20) constant(data.readUInt16BE(pc + 1));
      else if (op >= 178 && op <= 181) { const call: Call = { ...member(data.readUInt16BE(pc + 1)), how: op < 180 ? 'static-field' : 'field' }; add(call); if (op === 178 || op === 180) test(call, next, call.desc === 'Z' ? 153 : call.desc[0] === 'L' ? 165 : 0); }
      else if (op >= 182 && op <= 185) {
        const call: Call = { ...member(data.readUInt16BE(pc + 1)), how: 'call' }; add(call);
        if (call.desc.endsWith(')Z')) test(call, next, 153);
      }
      else if (op === 186) { dynamic.push({ method, at: method.calls.length, bootstrap: one[data.readUInt16BE(pc + 1)] }); add({ owner: '', name: '', desc: '', how: 'handle' }); }
      else if (op === 187 || op === 189 || op === 192 || op === 193 || op === 197) { const owner = element(className(data.readUInt16BE(pc + 1))); if (owner) add({ owner, name: '', desc: '', how: op === 187 ? 'new' : 'type' }); if (op === 187 && watch && owner === watch) given = []; }
      pc = next;
    }
    const index = (at: number) => { const found = places.findIndex(place => place >= at); return found < 0 ? places.length : found; };
    for (const { call, next, jump, yes } of tests) {
      // What the jump leads to belongs to its answer alone only when the code in between never arrives there.
      const last = jump === end ? before : ops.get(jump) ?? -1, op = last >= next ? data[last] : 0, target = op === 167 ? last + data.readInt16BE(last + 1) : op >= 172 && op <= 177 || op === 191 ? end : op >= 153 && op <= 166 && yes ? last + data.readInt16BE(last + 1) : jump;
      const near: [number, number] = [index(next), index(jump)], far: [number, number] = target > jump ? [index(jump), index(target)] : [0, 0];
      call.branch = yes ? far : near; call.otherwise = yes ? near : far;
    }
    at = end;
    for (let left = u2(); left > 0; left--) { const from = start + u2(), to = start + u2(); u2(); const type = u2(); if (type && /^java\/lang\/(?:Throwable|Error|LinkageError|NoClassDefFoundError)$/.test(className(type))) (method.caught ??= []).push([index(from), index(to)]); }
    attributes((name, stop) => { if (name === 'LineNumberTable') { for (let left = u2(); left > 0; left--) { u2(); const line = u2(); method.line = method.line === null ? line : Math.min(method.line, line); } if (at > stop) throw new ClassFormatError('An attribute is longer than declared'); } });
  };
  for (let left = u2(); left > 0; left--) {
    const method: Method = { access: u2(), name: utf(u2()), desc: utf(u2()), annotations: [], calls: [], strings: [], line: null };
    attributes((name, end) => { if (name === 'Code') code(method); else if (name === 'RuntimeVisibleAnnotations' || name === 'RuntimeInvisibleAnnotations') method.annotations.push(...annotations(end)); });
    info.methods.push(method);
  }
  attributes((name, end) => {
    if (name === 'RuntimeVisibleAnnotations' || name === 'RuntimeInvisibleAnnotations') info.annotations.push(...annotations(end));
    else if (name === 'SourceFile') info.source = utf(u2());
    else if (name === 'BootstrapMethods') {
      const methods: Call[][] = [];
      for (let left = u2(); left > 0; left--) { u2(); const handles: Call[] = []; for (let args = u2(); args > 0; args--) { const i = u2(); if (tag[i] === 15 && one[i] >= 5) handles.push({ ...member(two[i]), how: 'handle' }); } methods.push(handles); }
      for (const use of dynamic) use.method.calls[use.at] = methods[use.bootstrap]?.[0] || use.method.calls[use.at];
    }
  });
  for (const method of info.methods) if (method.calls.some(call => call.how === 'handle' && !call.owner)) for (const call of method.calls) if (!call.owner) call.how = 'type';
  return info;
}

// ── Whole archives ──────────────────────────────────────────────────────────────────────────────────
export type ClassSet = { classes: Map<string, ClassInfo>; skipped: { name: string; reason: string }[] };
const classLimits = { member: 2 * 1024 * 1024, bytes: 160 * 1024 * 1024, classes: 30_000 } as const;
const plainName = (name: string) => name.endsWith('.class') && !name.startsWith('META-INF/') && !/(?:^|\/)(?:module|package)-info\.class$/.test(name);
/** Every class of one JAR, remembered by the JAR's bytes. `only` reads just the named classes and is not remembered. */
export async function readClasses(index: JarIndex, root: ConfinedRoot, rel: string, sha256: string, signal?: AbortSignal, only?: Set<string>): Promise<ClassSet> {
  const read = async () => await withZip(root, rel, async archive => {
    const out: { classes: ClassInfo[]; skipped: ClassSet['skipped'] } = { classes: [], skipped: [] }; let bytes = 0;
    for (const entry of archive.entries) {
      if (!plainName(entry.name) || only && !only.has(entry.name.slice(0, -6))) continue;
      if (out.classes.length >= classLimits.classes || (bytes += entry.uncompressedSize) > classLimits.bytes) { out.skipped.push({ name: entry.name, reason: 'class-limit' }); continue; }
      try { out.classes.push(parseClass(await archive.read(entry.name, classLimits.member))); }
      catch (error) { signal?.throwIfAborted(); if (!(error instanceof ZipSecurityError) && !(error instanceof ClassFormatError)) throw error; out.skipped.push({ name: entry.name, reason: error.code }); }
      if (out.classes.length % 200 === 0) { signal?.throwIfAborted(); await new Promise(resolve => setImmediate(resolve)); }
    }
    return out;
  }, signal);
  // Wide annotation numbers are the only values JSON cannot hold; they are never compared, so text is enough.
  const found = only ? await read() : await index.fact(sha256, 'classes', 4, async () => JSON.parse(JSON.stringify(await read(), (_key, value) => typeof value === 'bigint' ? value.toString() : value)) as Awaited<ReturnType<typeof read>>);
  return { classes: new Map(found.classes.map(item => [item.name, item])), skipped: found.skipped };
}
/** Which packages a JAR defines, from its directory alone, for saying who owns a class. */
export async function readPackages(index: JarIndex, root: ConfinedRoot, rel: string, sha256: string, signal?: AbortSignal): Promise<string[]> {
  return await index.fact(sha256, 'packages', 1, async () => await withZip(root, rel, async archive => [...new Set(archive.entries.filter(entry => plainName(entry.name) && entry.name.includes('/')).map(entry => entry.name.slice(0, entry.name.lastIndexOf('/'))))].sort(), signal));
}
export function noteSkipped(set: ClassSet, name: string, coverage: CoverageLog) { for (const item of set.skipped) if (item.reason === 'class-limit') coverage.omit(1, 'class-limit'); else coverage.skip(`${name}!/${item.name}`, item.reason); }

/** Finds a class by name wherever an analysis may look: its own JAR first, then the supplied ones, read only when asked for. */
export class Classpath {
  private readonly known = new Map<string, Promise<ClassInfo | null>>();
  private readonly packages = new Map<string, { root: ConfinedRoot; rel: string; sha256: string; label: string }[]>();
  private readonly index: JarIndex; private readonly signal?: AbortSignal;
  private readonly opened = new Map<string, Promise<OpenZip>>();
  readonly own: Map<string, ClassInfo>; readonly sources: string[] = [];
  constructor(index: JarIndex, own: Map<string, ClassInfo>, signal?: AbortSignal) { this.index = index; this.own = own; this.signal = signal; }
  async add(root: ConfinedRoot, rel: string, sha256: string, label: string) {
    this.sources.push(label);
    for (const name of await readPackages(this.index, root, rel, sha256, this.signal)) { const list = this.packages.get(name); if (list) list.push({ root, rel, sha256, label }); else this.packages.set(name, [{ root, rel, sha256, label }]); }
  }
  /** The JARs that define a class's package. A class named here may still be missing from them. */
  owners(name: string): string[] { return (this.packages.get(name.slice(0, name.lastIndexOf('/'))) || []).map(item => item.label); }
  find(name: string): Promise<ClassInfo | null> {
    const own = this.own.get(name); if (own) return Promise.resolve(own);
    let found = this.known.get(name);
    if (!found) this.known.set(name, found = (async () => { for (const jar of this.packages.get(name.slice(0, name.lastIndexOf('/'))) || []) { const item = await this.read(jar, name + '.class'); if (item) return item; } return null; })());
    return found;
  }
  /** Large JARs stay open between lookups: their directory alone takes longer to read than a class. */
  private async read(jar: { root: ConfinedRoot; rel: string; sha256: string }, member: string): Promise<ClassInfo | null> {
    let open = this.opened.get(jar.sha256); if (!open) this.opened.set(jar.sha256, open = openZip(jar.root, jar.rel, this.signal));
    const { archive } = await open; if (!archive.has(member)) return null;
    try { return parseClass(await archive.read(member, classLimits.member)); } catch (error) { if (error instanceof ZipSecurityError || error instanceof ClassFormatError) return null; throw error; }
  }
  /** Closes what was opened, and refuses the answers if one of the files changed meanwhile. */
  async close() { const all = [...this.opened.values()]; this.opened.clear(); for (const result of await Promise.allSettled(all.map(async open => await (await open).close()))) if (result.status === 'rejected') throw result.reason; }
  /** A member looked up through the supertypes that can be read. `complete` says whether all of them could. */
  async member(owner: string, kind: 'methods' | 'fields', test: (item: { name: string; desc: string }) => boolean): Promise<{ matches: { owner: string; name: string; desc: string; access: number }[]; complete: boolean }> {
    const queue = [owner], seen = new Set<string>(); let complete = true;
    while (queue.length) {
      const name = queue.shift()!; if (seen.has(name) || name.startsWith('java/')) continue; seen.add(name);
      const info = await this.find(name); if (!info) { complete = false; continue; }
      const matches = info[kind].filter(test); if (matches.length) return { matches: matches.map(item => ({ owner: name, name: item.name, desc: item.desc, access: item.access })), complete: true };
      if (info.superName) queue.push(info.superName); queue.push(...info.interfaces);
    }
    return { matches: [], complete };
  }
}
