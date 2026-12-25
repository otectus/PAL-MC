/**
 * One parser contract for every text format Minecraft projects and packs are configured with: strict JSON,
 * JSON5-style JSON, TOML, SNBT and Java properties.
 *
 * A malformed document gives a located diagnostic and never an empty valid value: `ok` says whether the whole
 * document was understood, and `value` holds what could be recovered from it. Nesting, token count, string
 * size and input size are bounded. Numbers wider than a double keep every digit as a bigint. Nothing is evaluated.
 */
import { createHash } from 'node:crypto';

export const PARSER_VERSION = 4;
export type Format = 'json' | 'json5' | 'toml' | 'snbt' | 'properties';
export type Diagnostic = { line: number; column: number; severity: 'error' | 'warning'; message: string };
export type Parsed<T = any> = { format: Format; ok: boolean; value: T | null; diagnostics: Diagnostic[]; lineOf(...path: (string | number)[]): number | null };
export const parseLimits = { bytes: 8 * 1024 * 1024, depth: 96, tokens: 1_000_000, string: 1024 * 1024, diagnostics: 20 } as const;

export const digestOf = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

class Problem extends Error {
  at: number;
  constructor(message: string, at: number) { super(message); this.at = at; }
}
const keyOf = (path: (string | number)[]) => path.map(part => String(part).replaceAll('\\', '\\\\').replaceAll('\u0000', '\\0')).join('\u0000');
function put(target: Record<string, any>, key: string, value: unknown) {
  if (key === '__proto__') Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  else target[key] = value;
}
const own = (target: object, key: string) => Object.prototype.hasOwnProperty.call(target, key);

/** Shared cursor: position, limits, line lookup, and the lines each value was found on. */
class Reader {
  text: string; pos = 0; tokens = 0; diagnostics: Diagnostic[] = []; lines = new Map<string, number>(); path: (string | number)[] = [];
  private starts?: number[];
  constructor(text: string) { this.text = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text; }
  place(at: number) {
    if (!this.starts) { this.starts = [0]; for (let i = this.text.indexOf('\n'); i >= 0; i = this.text.indexOf('\n', i + 1)) this.starts.push(i + 1); }
    let low = 0, high = this.starts.length - 1;
    while (low < high) { const middle = (low + high + 1) >> 1; if (this.starts[middle] <= at) low = middle; else high = middle - 1; }
    return { line: low + 1, column: at - this.starts[low] + 1 };
  }
  note(message: string, at: number, severity: 'error' | 'warning' = 'error') { if (this.diagnostics.length < parseLimits.diagnostics) this.diagnostics.push({ ...this.place(at), severity, message }); }
  mark(at: number) { this.lines.set(keyOf(this.path), this.place(at).line); }
  token() { if (++this.tokens > parseLimits.tokens) throw new Problem('The document has too many values', this.pos); if (this.path.length > parseLimits.depth) throw new Problem('The document is nested too deeply', this.pos); }
  fail(message: string, at = this.pos): never { throw new Problem(message, at); }
  finish<T>(format: Format, run: () => T): Parsed<T> {
    let value: T | null = null, ok = true;
    if (this.text.length > parseLimits.bytes) { this.note('The document is larger than the parser limit', 0); ok = false; }
    else try { value = run(); } catch (error) {
      if (!(error instanceof Problem) && !(error instanceof RangeError)) throw error;
      this.note(error.message, error instanceof Problem ? error.at : this.pos); ok = false; value = null;
    }
    if (this.diagnostics.some(item => item.severity === 'error')) ok = false;
    const lines = this.lines;
    return { format, ok, value, diagnostics: this.diagnostics, lineOf: (...path) => lines.get(keyOf(path)) ?? null };
  }
  quoted(quote: string, simple = false): string {
    const from = this.pos; this.pos++;
    let out = '';
    for (;;) {
      if (this.pos >= this.text.length) this.fail('Unterminated string', from);
      const char = this.text[this.pos];
      if (char === quote) { this.pos++; return out; }
      if (char === '\n' && !simple) this.fail('Unterminated string', from);
      if (char === '\\') {
        const next = this.text[this.pos + 1]; this.pos += 2;
        if (next === 'u' || next === 'U' || next === 'x') {
          const size = next === 'u' ? 4 : next === 'U' ? 8 : 2, hex = this.text.slice(this.pos, this.pos + size);
          if (hex.length !== size || !/^[0-9a-f]+$/i.test(hex) || parseInt(hex, 16) > 0x10ffff) this.fail('Invalid character escape');
          out += size === 4 ? String.fromCharCode(parseInt(hex, 16)) : String.fromCodePoint(parseInt(hex, 16)); this.pos += size;
        } else if (next === '\n') { /* a continued line */ }
        else { const plain = ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', e: '\u001b', '0': '\0' } as Record<string, string>)[next]; if (next === undefined) this.fail('Unterminated string', from); out += plain ?? next; }
      } else { out += char; this.pos++; }
      if (out.length > parseLimits.string) this.fail('A string is longer than the parser limit', from);
    }
  }
}

// ── JSON ────────────────────────────────────────────────────────────────────────────────────────────
class Json extends Reader {
  relaxed: boolean;
  constructor(text: string, relaxed: boolean) { super(text); this.relaxed = relaxed; }
  space() {
    for (;;) {
      const char = this.text[this.pos];
      if (char === ' ' || char === '\n' || char === '\r' || char === '\t' || (this.relaxed && char !== undefined && /\s/.test(char))) this.pos++;
      else if (char === '/' && this.relaxed && this.text[this.pos + 1] === '/') { const end = this.text.indexOf('\n', this.pos); this.pos = end < 0 ? this.text.length : end; }
      else if (char === '/' && this.relaxed && this.text[this.pos + 1] === '*') { const end = this.text.indexOf('*/', this.pos + 2); if (end < 0) this.fail('Unterminated comment'); this.pos = end + 2; }
      else return;
    }
  }
  string(): string {
    const char = this.text[this.pos];
    if (char === "'" && this.relaxed) return this.quoted("'");
    if (this.relaxed) return this.quoted('"');
    const from = this.pos;
    for (this.pos++; this.pos < this.text.length; this.pos++) {
      const next = this.text.charCodeAt(this.pos);
      if (next === 92) { this.pos++; continue; }
      if (next < 32) this.fail('Unterminated string', from);
      if (next === 34) { this.pos++; try { return JSON.parse(this.text.slice(from, this.pos)); } catch { this.fail('Invalid string', from); } }
    }
    this.fail('Unterminated string', from);
  }
  value(): any {
    this.token(); this.space(); this.mark(this.pos);
    const char = this.text[this.pos];
    if (char === '{') {
      const out: Record<string, any> = {}; this.pos++;
      for (let first = true; ; first = false) {
        this.space();
        if (this.text[this.pos] === '}' && (first || this.relaxed)) { this.pos++; return out; }
        const at = this.pos, next = this.text[at];
        let key: string;
        if (next === '"' || (next === "'" && this.relaxed)) key = this.string();
        else { const bare = this.relaxed ? /^[\p{L}$_][\p{L}\p{N}$_.-]*/u.exec(this.text.slice(at, at + 256)) : null; if (!bare) this.fail(next === undefined ? 'The document ends inside an object' : 'Expected a quoted key'); key = bare[0]; this.pos += key.length; }
        this.space(); if (this.text[this.pos] !== ':') this.fail(`Expected ":" after "${key.slice(0, 60)}"`);
        this.pos++; this.path.push(key);
        if (own(out, key)) this.note(`Duplicate key "${key.slice(0, 80)}"`, at, 'warning');
        put(out, key, this.value()); this.path.pop(); this.space();
        if (this.text[this.pos] === ',') { this.pos++; continue; }
        if (this.text[this.pos] === '}') { this.pos++; return out; }
        this.fail('Expected "," or "}"');
      }
    }
    if (char === '[') {
      const out: any[] = []; this.pos++;
      for (;;) {
        this.space();
        if (this.text[this.pos] === ']' && (!out.length || this.relaxed)) { this.pos++; return out; }
        this.path.push(out.length); out.push(this.value()); this.path.pop(); this.space();
        if (this.text[this.pos] === ',') { this.pos++; continue; }
        if (this.text[this.pos] === ']') { this.pos++; return out; }
        this.fail('Expected "," or "]"');
      }
    }
    if (char === '"' || (char === "'" && this.relaxed)) return this.string();
    const rest = this.text.slice(this.pos, this.pos + 400), word = /^(?:true|false|null)(?![\p{L}\p{N}_$])/u.exec(rest);
    if (word) { this.pos += word[0].length; return word[0] === 'null' ? null : word[0] === 'true'; }
    const number = (this.relaxed ? /^[+-]?(?:0x[0-9a-f]+|Infinity|NaN|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/i : /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/).exec(rest);
    if (!number) this.fail(char === undefined ? 'The document ends where a value was expected' : `Unexpected "${char}"`);
    this.pos += number[0].length;
    const sign = number[0][0] === '-' ? -1 : 1, plain = number[0].replace(/^[+-]/, '');
    const value = sign * Number(plain);
    return /^\d+$/.test(plain) && !Number.isSafeInteger(value) ? BigInt(plain) * BigInt(sign) : value;
  }
  document() { const value = this.value(); this.space(); if (this.pos < this.text.length) this.fail('Unexpected text after the end of the document'); return value; }
}
export function parseJson(text: string): Parsed { const reader = new Json(text, false); return reader.finish('json', () => reader.document()); }
/** JSON with comments, trailing commas, single quotes and bare keys, for consumers that read it that way. */
export function parseJson5(text: string): Parsed { const reader = new Json(text, true); return reader.finish('json5', () => reader.document()); }
/** Strict JSON, or JSON5 with `relaxed` set when only that dialect accepts the document. */
export function parseJsonAny(text: string): Parsed & { relaxed: boolean } {
  const strict = parseJson(text);
  if (strict.ok) return { ...strict, relaxed: false };
  const relaxed = parseJson5(text);
  return relaxed.ok ? { ...relaxed, relaxed: true } : { ...strict, relaxed: false };
}

// ── TOML ────────────────────────────────────────────────────────────────────────────────────────────
class Toml extends Reader {
  root: Record<string, any> = {}; private defined = new Set<string>(); private inline = new WeakSet<object>();
  blank(lines: boolean) {
    for (;;) {
      const char = this.text[this.pos];
      if (char === ' ' || char === '\t' || char === '\r' || (lines && char === '\n')) this.pos++;
      else if (char === '#') { const end = this.text.indexOf('\n', this.pos); this.pos = end < 0 ? this.text.length : end; }
      else return;
    }
  }
  key(): string[] {
    const parts: string[] = [];
    for (;;) {
      this.blank(false);
      const char = this.text[this.pos];
      if (char === '"') parts.push(this.quoted('"')); else if (char === "'") parts.push(this.literal());
      else { const bare = /^[\p{L}\p{N}_$-]+(?:\{[^}\n]*\})?/u.exec(this.text.slice(this.pos, this.pos + 256)); if (!bare) this.fail('Expected a key'); parts.push(bare[0]); this.pos += bare[0].length; }
      this.blank(false);
      if (this.text[this.pos] !== '.') return parts;
      this.pos++;
    }
  }
  literal() { const end = this.text.indexOf("'", this.pos + 1), line = this.text.indexOf('\n', this.pos); if (end < 0 || (line >= 0 && line < end)) this.fail('Unterminated string'); const value = this.text.slice(this.pos + 1, end); this.pos = end + 1; return value; }
  multi(quote: string) {
    const from = this.pos, fence = quote.repeat(3); this.pos += 3;
    if (this.text[this.pos] === '\r') this.pos++; if (this.text[this.pos] === '\n') this.pos++;
    if (quote === "'") { const end = this.text.indexOf(fence, this.pos); if (end < 0) this.fail('Unterminated multi-line string', from); const value = this.text.slice(this.pos, end); this.pos = end + 3; return value; }
    let end = this.pos;
    for (;; end++) { if (end >= this.text.length) this.fail('Unterminated multi-line string', from); if (this.text[end] === '\\') { end++; continue; } if (this.text.startsWith(fence, end)) break; }
    while (this.text[end + 3] === '"') end++;
    const inner = new Reader('"' + this.text.slice(this.pos, end).replace(/\\\s*\n\s*/g, '').replaceAll('"', '\\"').replaceAll('\\\\"', '\\"') + '"');
    this.pos = end + 3;
    try { return inner.quoted('"', true); } catch (error: any) { this.fail(error.message, from); }
  }
  value(): any {
    this.token(); this.mark(this.pos);
    const char = this.text[this.pos], from = this.pos;
    if (char === '"') return this.text.startsWith('"""', this.pos) ? this.multi('"') : this.quoted('"');
    if (char === "'") return this.text.startsWith("'''", this.pos) ? this.multi("'") : this.literal();
    if (char === '[') {
      const out: any[] = []; this.pos++;
      for (;;) {
        this.blank(true);
        if (this.text[this.pos] === ']') { this.pos++; return out; }
        if (this.pos >= this.text.length) this.fail('Unterminated array', from);
        this.path.push(out.length); out.push(this.value()); this.path.pop(); this.blank(true);
        if (this.text[this.pos] === ',') this.pos++; else if (this.text[this.pos] !== ']') this.fail('Expected "," or "]"');
      }
    }
    if (char === '{') {
      const out: Record<string, any> = {}; this.pos++;
      for (;;) {
        this.blank(true);
        if (this.text[this.pos] === '}') { this.pos++; this.inline.add(out); return out; }
        this.assign(out); this.blank(true);
        if (this.text[this.pos] === ',') this.pos++; else if (this.text[this.pos] !== '}') this.fail('Expected "," or "}"', this.pos < this.text.length ? this.pos : from);
      }
    }
    const raw = /^(?:\$\{[^}\n]*\}[^,\]}\s#]*|[^,\]}#\r\n]+)/.exec(this.text.slice(this.pos, this.pos + 400))?.[0].trim() || '';
    if (!raw) this.fail('Expected a value');
    this.pos += this.text.slice(this.pos).indexOf(raw) + raw.length;
    if (raw === 'true' || raw === 'false') return raw === 'true';
    if (/^[+-]?(?:inf|nan)$/.test(raw)) return raw.includes('nan') ? NaN : raw[0] === '-' ? -Infinity : Infinity;
    if (/^[+-]?\d[\d_]*$/.test(raw)) { const digits = raw.replaceAll('_', ''), number = Number(digits); return Number.isSafeInteger(number) ? number : BigInt(digits.replace(/^\+/, '')); }
    if (/^0[xob][\da-f_]+$/i.test(raw)) return Number(raw.replaceAll('_', ''));
    if (/^[+-]?(?:\d[\d_]*)(?:\.\d[\d_]*)?(?:e[+-]?\d+)?$/i.test(raw)) return Number(raw.replaceAll('_', ''));
    if (/^\d{4}-\d\d-\d\d|^\d\d:\d\d:\d\d/.test(raw)) return raw;
    // A build template, filled in when the file is packaged.
    if (raw.includes('${')) return raw;
    this.fail(`"${raw.slice(0, 60)}" is not a TOML value`, from);
  }
  assign(table: Record<string, any>) {
    const at = this.pos, parts = this.key(), depth = this.path.length;
    if (this.text[this.pos] !== '=') this.fail('Expected "="'); this.pos++; this.blank(false);
    let target = table;
    for (const part of parts.slice(0, -1)) {
      if (!own(target, part)) put(target, part, {});
      if (!target[part] || typeof target[part] !== 'object' || Array.isArray(target[part])) this.fail(`"${part}" is not a table`, at);
      target = target[part]; this.path.push(part);
    }
    const name = parts.at(-1)!; this.path.push(name);
    if (own(target, name)) this.note(`"${name}" is set twice`, at);
    try { put(target, name, this.value()); } finally { this.path.length = depth; }
  }
  document() {
    let table = this.root;
    for (;;) {
      this.blank(true);
      if (this.pos >= this.text.length) return this.root;
      const at = this.pos;
      try {
        if (this.text[at] === '[') {
          const array = this.text[at + 1] === '['; this.pos += array ? 2 : 1;
          const parts = this.key(), close = array ? ']]' : ']';
          if (!this.text.startsWith(close, this.pos)) this.fail(`Expected "${close}"`); this.pos += close.length;
          let target: any = this.root; const path: (string | number)[] = [];
          parts.forEach((part, index) => {
            const last = index === parts.length - 1; path.push(part);
            if (last && array) {
              if (!own(target, part)) put(target, part, []);
              if (!Array.isArray(target[part])) this.fail(`"${part}" is not an array of tables`, at);
              path.push(target[part].length); target[part].push({}); target = target[part].at(-1);
            } else {
              if (!own(target, part)) put(target, part, {});
              target = target[part];
              if (Array.isArray(target)) { path.push(target.length - 1); target = target.at(-1); }
              if (!target || typeof target !== 'object') this.fail(`"${part}" is not a table`, at);
            }
          });
          if (!array) { const id = keyOf(path); if (this.defined.has(id)) this.note(`Table [${parts.join('.')}] is defined twice`, at); this.defined.add(id); }
          table = target; this.path = path; this.mark(at);
        } else this.assign(table);
        this.blank(false);
        if (this.pos < this.text.length && this.text[this.pos] !== '\n') this.fail('Unexpected text after a value');
      } catch (error) {
        if (!(error instanceof Problem)) throw error;
        if (this.tokens > parseLimits.tokens) throw error;
        // Keep what is readable: skip this line, say where it was, and never report the document as valid.
        this.note(error.message, error.at);
        const end = this.text.indexOf('\n', Math.max(at, this.pos)); this.pos = end < 0 ? this.text.length : end + 1;
      }
    }
  }
}
export function parseToml(text: string): Parsed<Record<string, any>> {
  const reader = new Toml(text);
  return reader.finish('toml', () => reader.document());
}

// ── SNBT ────────────────────────────────────────────────────────────────────────────────────────────
class Snbt extends Reader {
  space() {
    for (;;) {
      const char = this.text[this.pos];
      if (char !== undefined && /\s/.test(char)) this.pos++;
      else if (char === '#' || (char === '/' && this.text[this.pos + 1] === '/')) { const end = this.text.indexOf('\n', this.pos); this.pos = end < 0 ? this.text.length : end; }
      else return;
    }
  }
  value(): any {
    this.token(); this.space(); this.mark(this.pos);
    const char = this.text[this.pos], from = this.pos;
    if (char === '{') {
      const out: Record<string, any> = {}; this.pos++;
      for (;;) {
        this.space();
        if (this.text[this.pos] === '}') { this.pos++; return out; }
        if (this.pos >= this.text.length) this.fail('Unterminated compound', from);
        const at = this.pos, next = this.text[at];
        let key: string;
        if (next === '"' || next === "'") key = this.quoted(next); else { const bare = /^[A-Za-z0-9_.+\-/:]+?(?=\s*:(?![A-Za-z0-9_]*:))|^[A-Za-z0-9_.+-]+/.exec(this.text.slice(at, at + 256)); if (!bare) this.fail('Expected a key'); key = bare[0]; this.pos += key.length; }
        this.space(); if (this.text[this.pos] !== ':') this.fail(`Expected ":" after "${key.slice(0, 60)}"`);
        this.pos++; this.path.push(key);
        if (own(out, key)) this.note(`Duplicate key "${key.slice(0, 80)}"`, at, 'warning');
        put(out, key, this.value()); this.path.pop(); this.separator('}');
      }
    }
    if (char === '[') {
      this.pos++;
      const typed = /^\s*([BIL])\s*;/.exec(this.text.slice(this.pos, this.pos + 16)); if (typed) this.pos += typed[0].length;
      const out: any[] = [];
      for (;;) {
        this.space();
        if (this.text[this.pos] === ']') { this.pos++; return out; }
        if (this.pos >= this.text.length) this.fail('Unterminated list', from);
        this.path.push(out.length); const item = this.value(); this.path.pop();
        if (typed && typeof item !== 'number' && typeof item !== 'bigint' && typeof item !== 'boolean') this.fail('A typed array holds something that is not a whole number', from);
        out.push(typed?.[1] === 'L' && typeof item === 'number' ? BigInt(item) : item); this.separator(']');
      }
    }
    if (char === '"' || char === "'") return this.quoted(char);
    const raw = /^[A-Za-z0-9_.+\-]+/.exec(this.text.slice(this.pos, this.pos + 512))?.[0];
    if (!raw) this.fail(char === undefined ? 'The document ends where a value was expected' : `Unexpected "${char}"`);
    this.pos += raw.length;
    if (raw === 'true' || raw === 'false') return raw === 'true';
    const whole = /^([+-]?\d+)([bBsSlL]?)$/.exec(raw);
    if (whole) { const number = Number(whole[1]); return /l/i.test(whole[2]) || !Number.isSafeInteger(number) ? BigInt(whole[1].replace(/^\+/, '')) : number; }
    const decimal = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)[fFdD]?$/.exec(raw);
    return decimal ? Number(decimal[1]) : raw;
  }
  // FTB files separate entries with line ends; vanilla SNBT uses commas.
  separator(close: string) {
    const from = this.pos; this.space();
    if (this.text[this.pos] === ',') this.pos++;
    else if (this.text[this.pos] !== close && !this.text.slice(from, this.pos).includes('\n')) this.fail(`Expected "," or "${close}"`);
  }
  document() { const value = this.value(); this.space(); if (this.pos < this.text.length) this.fail('Unexpected text after the end of the document'); return value; }
}
export function parseSnbt(text: string): Parsed { const reader = new Snbt(text); return reader.finish('snbt', () => reader.document()); }

// ── Java properties ─────────────────────────────────────────────────────────────────────────────────
export function parseProperties(text: string): Parsed<Record<string, string>> {
  const reader = new Reader(text);
  return reader.finish('properties', () => {
    const out: Record<string, string> = {}, lines = reader.text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      const first = index; let line = lines[index].trimStart();
      if (!line || line[0] === '#' || line[0] === '!') continue;
      while (/(?:^|[^\\])(?:\\\\)*\\$/.test(line) && index + 1 < lines.length) line = line.slice(0, -1) + lines[++index].trimStart();
      let split = 0;
      while (split < line.length && !'=: \t'.includes(line[split])) split += line[split] === '\\' ? 2 : 1;
      const unescape = (value: string) => value.replace(/\\(u[0-9a-f]{4}|.)/gi, (_all, code: string) => code[0] === 'u' && code.length === 5 ? String.fromCharCode(parseInt(code.slice(1), 16)) : ({ n: '\n', t: '\t', r: '\r', f: '\f' } as Record<string, string>)[code] ?? code);
      const key = unescape(line.slice(0, split));
      if (!key) continue;
      reader.token();
      if (own(out, key)) reader.diagnostics.push({ line: first + 1, column: 1, severity: 'warning', message: `"${key.slice(0, 80)}" is set twice` });
      put(out, key, unescape(line.slice(split).replace(/^\s*[=:]?\s*/, '')).trimEnd());
      reader.lines.set(keyOf([key]), first + 1);
    }
    return out;
  });
}
/** Values that survive JSON: wide integers become decimal strings. */
export function plain(value: any): any {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object') { const out: Record<string, any> = {}; for (const key of Object.keys(value)) put(out, key, plain(value[key])); return out; }
  return value;
}
