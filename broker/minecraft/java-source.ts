/**
 * Java and Kotlin source read as tokens: types, methods, constants and calls. It is not a compiler. Whatever needs type
 * inference, overload resolution or running the build stays unresolved, and the callers say so.
 */
import { closing, tokenize, type Token } from '../code-context/tokens.ts';
import { ReadRefusal, type ConfinedRoot, type CoverageLog } from './reader.ts';

export type Param = { type: string; name: string };
export type Range = [from: number, to: number];
export type SourceAnnotation = { name: string; args: Range | null; line: number };
export type SourceMethod = { file: SourceFile; type: string; name: string; params: Param[]; body: Range; line: number; annotations: SourceAnnotation[]; head: Range };
export type SourceType = { file: SourceFile; name: string; line: number; annotations: SourceAnnotation[]; supers: string[]; body: Range; record: Param[] };
export type SourceFile = { path: string; tokens: Token[]; kotlin: boolean; imports: Map<string, string>; methods: SourceMethod[]; types: SourceType[]; client: boolean };
export type Call = { name: string; receiver: string; args: Range[]; at: number; end: number; line: number };

const control = new Set(['if', 'for', 'while', 'switch', 'catch', 'synchronized', 'try', 'else', 'do', 'when', 'return', 'finally', 'init']);
const typeWords = new Set(['class', 'interface', 'enum', 'record', 'object']);
export const unquote = (text: string) => text.startsWith('"""') ? text.slice(3, -3) : text.slice(1, -1).replace(/\\(["'\\])/g, '$1');
const textOf = (tokens: Token[], [from, to]: Range) => tokens.slice(from, to + 1).map(token => token.text).join('');

/** Splits what is inside brackets at its top-level commas. Generic arguments count as brackets. */
export function split(tokens: Token[], from: number, to: number): Range[] {
  const out: Range[] = []; let start = from, angle = 0;
  for (let i = from; i <= to; i++) {
    const { kind, text } = tokens[i]; if (kind !== 'punct') continue;
    if (text === '(' || text === '[' || text === '{') { i = Math.min(closing(tokens, i), to); continue; }
    // A type argument list follows a name and holds only names, dots, commas and wildcards.
    if (text === '<' && tokens[i - 1]?.kind === 'id') { let k = i + 1, depth = 1; while (k <= to && depth && (tokens[k].kind === 'id' || /^(?:[<>.,?&]|\[|\]|\.\.\.)$/.test(tokens[k].text))) { if (tokens[k].text === '<') depth++; else if (tokens[k].text === '>') depth--; k++; } if (!depth) { i = k - 1; continue; } }
    if (text === ',' && !angle) { if (i > start) out.push([start, i - 1]); start = i + 1; }
  }
  if (to >= start) out.push([start, to]); return out;
}
function readAnnotations(tokens: Token[], from: number, to: number): SourceAnnotation[] {
  const out: SourceAnnotation[] = [];
  for (let i = from; i <= to; i++) if (tokens[i].text === '@' && tokens[i + 1]?.kind === 'id' && tokens[i + 1].text !== 'interface') {
    let k = i + 1, name = tokens[k].text; while (tokens[k + 1]?.text === '.' && tokens[k + 2]?.kind === 'id') { k += 2; name += '.' + tokens[k].text; }
    let args: Range | null = null; if (tokens[k + 1]?.text === '(') { const end = closing(tokens, k + 1); args = [k + 2, end - 1]; k = end; } out.push({ name, args, line: tokens[i].line }); i = k;
  }
  return out;
}
function readParams(tokens: Token[], from: number, to: number, kotlin: boolean): Param[] {
  return split(tokens, from, to).flatMap(([a, b]) => {
    let at = a; while (at <= b) { if (tokens[at].text === '@') { at += 2; if (tokens[at]?.text === '(') at = closing(tokens, at) + 1; } else if (['final', 'val', 'var', 'private', 'vararg', 'public'].includes(tokens[at].text)) at++; else break; }
    if (kotlin) { const colon = tokens.findIndex((token, i) => i > at && i <= b && token.text === ':'); if (colon < 0) return []; let end = b; for (let i = colon; i <= b; i++) if (tokens[i].text === '=') { end = i - 1; break; } return [{ name: tokens[at].text, type: textOf(tokens, [colon + 1, end]) }]; }
    return b > at && tokens[b].kind === 'id' ? [{ name: tokens[b].text, type: textOf(tokens, [at, b - 1]) }] : [];
  });
}

export function readSource(path: string, text: string): SourceFile {
  const tokens = tokenize(text, 'jvm'), kotlin = path.endsWith('.kt'), file: SourceFile = { path, tokens, kotlin, imports: new Map(), methods: [], types: [], client: /(?:^|\/)client\//.test(path) };
  const scope = (from: number, to: number, type: string) => {
    let start = from;
    for (let i = from; i <= to; i++) {
      const token = tokens[i], next = tokens[i + 1];
      if (!type && token.text === 'import' && token.kind === 'id') { const parts: string[] = []; let k = i + 1; for (; k <= to && tokens[k].line === token.line && tokens[k].text !== ';'; k++) if (tokens[k].kind === 'id' && tokens[k].text !== 'static') parts.push(tokens[k].text); if (parts.length) file.imports.set(parts.at(-1)!, parts.join('.')); i = tokens[k]?.text === ';' ? k : k - 1; start = i + 1; continue; }
      if (token.kind === 'id' && typeWords.has(token.text) && next?.kind === 'id' && !(token.text === 'record' && !['(', '<'].includes(tokens[i + 2]?.text)) && tokens[i - 1]?.text !== '.') {
        let k = i + 2, record: Param[] = []; const supers: string[] = []; let base = false;
        for (; k <= to && tokens[k].text !== '{' && tokens[k].text !== ';'; k++) {
          if (tokens[k].text === '(') { const end = closing(tokens, k); if (!base) record = readParams(tokens, k + 1, end - 1, kotlin); k = end; continue; }
          if (['extends', 'implements'].includes(tokens[k].text) || kotlin && tokens[k].text === ':') { base = true; continue; }
          if (base && tokens[k].kind === 'id' && tokens[k - 1].text !== '<') supers.push(tokens[k].text);
          if (kotlin && !base && tokens[k].line !== tokens[k - 1].line && tokens[k].kind === 'id') break;
        }
        const open = tokens[k]?.text === '{', end = open ? closing(tokens, k) : Math.min(k, to), name = type ? type + '.' + next.text : next.text;
        file.types.push({ file, name, line: token.line, annotations: readAnnotations(tokens, start, i), supers, body: open ? [k + 1, end - 1] : [end, end - 1], record });
        if (open) scope(k + 1, end - 1, name); i = open ? end : k - (tokens[k]?.text === ';' ? 0 : 1); start = i + 1; continue;
      }
      if (kotlin && token.text === 'companion' && token.kind === 'id') { let k = i + 1; while (k <= to && tokens[k].text !== '{') k++; const end = closing(tokens, k); scope(k + 1, end - 1, type); i = end; start = i + 1; continue; }
      if (type && token.text === '(' && tokens[i - 1]?.kind === 'id' && !control.has(tokens[i - 1].text) && tokens[i - 2]?.text !== '.' && tokens[i - 2]?.text !== 'new' && tokens[i - 2]?.text !== '@' && !tokens.slice(start, i).some(item => item.text === '=')) {
        const end = closing(tokens, i); let k = end + 1; while (k <= to && !['{', ';', '='].includes(tokens[k].text) && !(kotlin && tokens[k].line !== tokens[end].line && tokens[k].text !== ':')) k++;
        const last = tokens[k]?.text === '{' ? closing(tokens, k) : tokens[k]?.text === '=' && kotlin ? (() => { let e = k + 1; while (e <= to) { if (['(', '{', '['].includes(tokens[e].text)) e = closing(tokens, e); if (tokens[e + 1]?.line !== tokens[e].line && !['.', '?.'].includes(tokens[e + 1]?.text)) break; e++; } return Math.min(e, to); })() : -1;
        if (last > 0) file.methods.push({ file, type, name: tokens[i - 1].text, params: readParams(tokens, i + 1, end - 1, kotlin), body: [k + 1, tokens[k].text === '{' ? last - 1 : last], line: tokens[i - 1].line, annotations: readAnnotations(tokens, start, i - 1), head: [start, i - 1] });
        i = last > 0 ? last : k; start = i + 1; continue;
      }
      if (token.text === '(' || token.text === '[') { i = closing(tokens, i); continue; }
      if (token.text === '{') { const initializer = type && (i === start || tokens[i - 1].text === 'static' || tokens[i - 1].text === 'init'), end = closing(tokens, i); if (initializer) file.methods.push({ file, type, name: '<clinit>', params: [], body: [i + 1, end - 1], line: token.line, annotations: [], head: [start, i] }); i = end; if (initializer) start = i + 1; continue; }
      if (token.text === ';' || token.text === '}') start = i + 1;
    }
  };
  scope(0, tokens.length - 1, '');
  return file;
}
/** Every call in a range, in order, including the ones inside arguments and lambdas. */
export function callsIn(file: SourceFile, [from, to]: Range): Call[] {
  const { tokens } = file, out: Call[] = [];
  for (let i = from; i <= to; i++) {
    if (tokens[i].kind !== 'id' || control.has(tokens[i].text)) continue;
    // Type arguments may stand between the name and its bracket.
    let open = i + 1; if (tokens[open]?.text === '<') { let depth = 0, k = open; for (; k <= to; k++) { if (tokens[k].text === '<') depth++; else if (tokens[k].text === '>' && !--depth) break; else if (tokens[k].kind !== 'id' && !/^[.,?&[\]]$/.test(tokens[k].text)) break; } if (depth) continue; open = k + 1; }
    if (tokens[open]?.text !== '(') continue;
    const end = closing(tokens, open); let k = i - 1; const chain: string[] = [];
    while (k >= from && ['.', '?.', '::'].includes(tokens[k].text) && chain.length < 12) {
      let left = k - 1; if ([')', ']'].includes(tokens[left]?.text)) { let depth = 0; while (left >= from) { const { text } = tokens[left]; if (text === ')' || text === ']') depth++; else if ((text === '(' || text === '[') && !--depth) break; left--; } chain.unshift('()'); left--; if (tokens[left]?.text === '>') { while (left > from && tokens[left].text !== '<') left--; left--; } }
      if (tokens[left]?.kind === 'id' || tokens[left]?.kind === 'string') { chain.unshift(tokens[left].text); k = left - 1; } else break;
    }
    if (tokens[k]?.text === 'new') chain.unshift('new');
    out.push({ name: tokens[i].text, receiver: chain.join('.').replaceAll('.()', '()'), args: split(tokens, open + 1, end - 1), at: i, end, line: tokens[i].line });
  }
  return out;
}

/** Other classes' constants are only recognised by the usual spelling, so a local variable never takes their value. */
const constantName = /^[A-Z][A-Z0-9_]*$/;
export type Source = { files: SourceFile[]; methods: Map<string, SourceMethod[]>; types: Map<string, SourceType>; constants: Map<string, string | null> };
export const sourceLimits = { files: 8000, bytes: 1024 * 1024, total: 96 * 1024 * 1024 } as const;
export async function readSources(root: ConfinedRoot, folders: string[], coverage: CoverageLog, signal?: AbortSignal): Promise<Source> {
  const files: SourceFile[] = [], queue = [...folders]; let seen = 0, bytes = 0;
  while (queue.length) {
    const folder = queue.shift()!; let listed; try { listed = await root.list(folder, signal); } catch (error) { if (error instanceof ReadRefusal && error.code === 'missing') continue; coverage.failed(folder, error); continue; }
    if (listed.truncated) coverage.omit(1, 'folder-limit');
    for (const entry of listed.entries) {
      if (entry.kind === 'folder') { if (!entry.name.startsWith('.')) queue.push(entry.path); continue; }
      if (!/\.(?:java|kt)$/.test(entry.name) || /^(?:package|module)-info\.java$/.test(entry.name)) continue; coverage.seen();
      if (++seen > sourceLimits.files || bytes > sourceLimits.total) { coverage.omit(1, 'source-file-limit'); continue; }
      try { const text = await root.text(entry.path, sourceLimits.bytes, signal); bytes += text.length; files.push(readSource(entry.path, text)); coverage.read(); } catch (error) { coverage.failed(entry.path, error); }
      if (seen % 50 === 0) { signal?.throwIfAborted(); await new Promise(resolve => setImmediate(resolve)); }
    }
  }
  return indexSource(files);
}
export function indexSource(files: SourceFile[]): Source {
  const methods = new Map<string, SourceMethod[]>(), types = new Map<string, SourceType>(), constants = new Map<string, string | null>();
  for (const file of files) {
    for (const type of file.types) { const short = type.name.split('.').at(-1)!; if (!types.has(type.name)) types.set(type.name, type); if (!types.has(short)) types.set(short, type); }
    for (const method of file.methods) { const list = methods.get(method.name); if (list) list.push(method); else methods.set(method.name, [method]); }
    // String constants, by class and by bare name. One name with two values has no value.
    const { tokens } = file;
    for (const type of file.types) for (let i = type.body[0]; i <= type.body[1]; i++) if (tokens[i].text === '=' && tokens[i + 1]?.kind === 'string' && [';', ')', ','].concat(file.kotlin ? [tokens[i + 2]?.text] : []).includes(tokens[i + 2]?.text) && tokens[i - 1]?.kind === 'id' && (tokens[i - 2]?.text === 'String' && (constantName.test(tokens[i - 1].text) || tokens[i - 3]?.text === 'final') || file.kotlin && tokens[i - 2]?.text === 'val')) {
      const value = unquote(tokens[i + 1].text), name = tokens[i - 1].text, short = type.name.split('.').at(-1)!;
      constants.set(`${short}.${name}`, value); constants.set(name, constants.has(name) && constants.get(name) !== value ? null : value);
    }
  }
  return { files, methods, types, constants };
}
/** The text an expression stands for: a literal, a known constant or a sum of them. Null when it is computed. */
export function textValue(source: Source, file: SourceFile, range: Range | undefined, type = ''): string | null {
  if (!range) return null; const { tokens } = file; let out = '', expect = true;
  for (let i = range[0]; i <= range[1]; i++) {
    const token = tokens[i];
    if (!expect) { if (token.text !== '+') return null; expect = true; continue; }
    if (token.kind === 'string' && token.text[0] !== "'") { if (file.kotlin && token.text.includes('$')) return null; out += unquote(token.text); expect = false; continue; }
    if (token.kind !== 'id') return null;
    let owner = '', name = token.text; while (tokens[i + 1]?.text === '.' && tokens[i + 2]?.kind === 'id' && i + 2 <= range[1]) { owner = name; name = tokens[i + 2].text; i += 2; }
    const value = owner ? source.constants.get(`${owner}.${name}`) : source.constants.get(`${type.split('.').at(-1)}.${name}`) ?? (constantName.test(name) ? source.constants.get(name) : null); if (typeof value !== 'string') return null; out += value; expect = false;
  }
  return expect ? null : out;
}
/** The last word of a plain expression such as `Msg.class`, `Msg::handle` or `this::onTick`. */
export function names(file: SourceFile, range: Range | undefined): string[] { return range ? file.tokens.slice(range[0], range[1] + 1).filter(token => token.kind === 'id').map(token => token.text) : []; }
/** The declared type of a name as this method sees it: a parameter, a local variable or a field of its class. */
export function typeOf(method: SourceMethod, name: string): string | null {
  const param = method.params.find(item => item.name === name); if (param) return param.type;
  const { tokens } = method.file, look = (from: number, to: number) => { for (let i = from; i <= to; i++) if (tokens[i].text === name && tokens[i].kind === 'id') { if (method.file.kotlin && tokens[i + 1]?.text === ':' && tokens[i + 2]?.kind === 'id') return tokens[i + 2].text; const before = tokens[i - 1]; if (before?.kind === 'id' && !['return', 'new', 'throw', 'final', 'var', 'val', 'instanceof'].includes(before.text) && ['=', ';', ':', ',', ')'].includes(tokens[i + 1]?.text) || before?.text === '>' && tokens[i - 2]?.kind === 'id') return before.kind === 'id' ? before.text : 'generic'; if (before?.kind === 'id' && before.text === 'instanceof') return null; } return null; };
  const type = method.file.types.find(item => item.name === method.type) || null; return look(...method.body) || (type ? look(type.body[0], type.body[1]) : null);
}
