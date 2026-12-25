/**
 * Reads JavaScript as a syntax tree and follows the values that are written in it: constants, literal lists and
 * objects, joined text, and helper functions the script itself defines. A script is never evaluated: nothing here can
 * call Java, open a file or run a handler. Whatever depends on the game, another library or a computed value becomes
 * `Unknown`, and every effect under it is marked as conditional. Work is bounded by a step budget.
 */
import { tokenize, type Token } from '../../code-context/tokens.ts';
import type { Diagnostic } from './parse.ts';

type At = { line: number; start: number; end: number };
export type Expr = At & (
  | { k: 'lit'; v: string | number | boolean | null | undefined } | { k: 're'; source: string; flags: string } | { k: 'id'; name: string } | { k: 'tpl'; parts: (string | Expr)[] }
  | { k: 'arr'; items: Expr[] } | { k: 'obj'; props: { key: string | Expr | null; value: Expr }[] } | { k: 'mem'; obj: Expr; prop: string | Expr } | { k: 'call'; fn: Expr; args: Expr[]; made: boolean }
  | { k: 'fn'; name: string; params: Pattern[]; body: Stmt[] } | { k: 'bin'; op: string; l: Expr; r: Expr } | { k: 'un'; op: string; e: Expr } | { k: 'cond'; c: Expr; a: Expr; b: Expr }
  | { k: 'set'; op: string; target: Pattern; value: Expr } | { k: 'seq'; list: Expr[] } | { k: 'spread'; e: Expr } | { k: 'opaque' });
export type Pattern = { id: string } | { member: Expr } | { fields: { key: string; to: Pattern; init?: Expr }[]; rest?: string } | { items: (Pattern | null)[]; rest?: string } | { with: Pattern; init: Expr };
export type Stmt = At & (
  | { k: 'expr'; e: Expr } | { k: 'var'; items: { target: Pattern; init: Expr | null }[] } | { k: 'if'; c: Expr; a: Stmt[]; b: Stmt[] } | { k: 'of'; target: Pattern; over: Expr; keys: boolean; body: Stmt[] }
  | { k: 'loop'; head: Stmt[]; test: Expr | null; body: Stmt[] } | { k: 'block'; body: Stmt[] } | { k: 'fn'; name: string; fn: Expr } | { k: 'return'; e: Expr | null } | { k: 'try'; body: Stmt[]; more: Stmt[] } | { k: 'jump'; stop: boolean });
export type Script = { ok: boolean; body: Stmt[]; diagnostics: Diagnostic[] };

class SyntaxProblem extends Error { token?: Token; constructor(message: string, token?: Token) { super(message); this.token = token; } }
const binary: Record<string, number> = { '??': 1, '||': 2, '&&': 3, '|': 4, '^': 5, '&': 6, '==': 7, '!=': 7, '===': 7, '!==': 7, '<': 8, '>': 8, '<=': 8, '>=': 8, instanceof: 8, in: 8, '<<': 9, '>>': 9, '>>>': 9, '+': 10, '-': 10, '*': 11, '/': 11, '%': 11, '**': 12 };
const assigns = new Set(['=', '+=', '-=', '*=', '/=', '%=', '||=', '&&=', '??=', '|=', '&=', '**=']);
export function unescapeText(raw: string): string {
  return raw.replace(/\\(?:u\{([0-9a-f]+)\}|u([0-9a-f]{4})|x([0-9a-f]{2})|(\r\n|[\s\S]))/gi, (_all, wide, four, two, one) => {
    const hex = wide || four || two; if (hex) { const code = parseInt(hex, 16); return code <= 0x10ffff ? String.fromCodePoint(code) : ''; }
    return ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0', '\n': '', '\r\n': '' } as Record<string, string>)[one] ?? one;
  });
}

class Parser {
  text: string; t: Token[]; i = 0; diagnostics: Diagnostic[] = []; depth = 0;
  constructor(text: string, tokens: Token[]) { this.text = text; this.t = tokens; }
  /** The operator at a position, joining the ones the lexer leaves in pieces. */
  op(at = this.i): string {
    const token = this.t[at]; if (!token || token.kind !== 'punct') return token?.kind === 'id' && (token.text === 'in' || token.text === 'instanceof') ? token.text : '';
    let text = token.text, end = token.end;
    for (let n = 1; n < 4; n++) { const next = this.t[at + n]; if (!next || next.kind !== 'punct' || next.start !== end) break; const joined = text + next.text; if (!binary[joined] && !assigns.has(joined) && !['>>', '**'].includes(joined)) break; text = joined; end = next.end; }
    return text;
  }
  width(op: string) { let n = 0, length = 0; while (length < op.length) length += this.t[this.i + n++].text.length; return n; }
  is(text: string) { const token = this.t[this.i]; return !!token && token.text === text && token.kind !== 'string'; }
  take(text: string) { if (!this.is(text)) return false; this.i++; return true; }
  need(text: string) { if (!this.take(text)) throw new SyntaxProblem(`Expected "${text}"`, this.t[this.i]); }
  name() { const token = this.t[this.i]; if (token?.kind !== 'id') throw new SyntaxProblem('Expected a name', token); this.i++; return token.text; }
  at(from: number): At { const first = this.t[from] || this.t.at(-1)!, last = this.t[Math.max(from, this.i - 1)] || first; return { line: first.line, start: first.start, end: last.end }; }

  statements(until?: string): Stmt[] {
    const out: Stmt[] = [];
    while (this.i < this.t.length && !(until && this.is(until))) {
      const from = this.i;
      try { const next = this.statement(); if (next) out.push(next); }
      catch (error) {
        if (!(error instanceof SyntaxProblem)) throw error;
        const token = error.token || this.t.at(-1); if (this.diagnostics.length < 20) this.diagnostics.push({ line: token?.line || 1, column: token ? token.start - this.text.lastIndexOf('\n', token.start - 1) : 1, severity: 'error', message: error.message });
        // Go on after this statement: at the next line that is not deeper than where it began.
        this.i = Math.max(this.i, from + 1); let level = 0;
        while (this.i < this.t.length) { const { text, kind } = this.t[this.i]; if (kind === 'punct') { if ('([{'.includes(text)) level++; else if (')]}'.includes(text)) { if (!level && text === until) break; level = Math.max(0, level - 1); } else if (text === ';' && !level) { this.i++; break; } } this.i++; if (!level && this.t[this.i] && this.t[this.i].line > this.t[this.i - 1].line) break; }
      }
    }
    return out;
  }
  body(): Stmt[] { if (this.take('{')) { const out = this.statements('}'); this.need('}'); return out; } const one = this.statement(); return one ? [one] : []; }
  statement(): Stmt | null {
    const from = this.i, token = this.t[from]; if (this.take(';')) return null;
    if (++this.depth > 200) throw new Error('This script is nested too deeply');
    try {
      if (token.kind === 'punct' && token.text === '{') return { k: 'block', body: this.body(), ...this.at(from) };
      if (token.kind === 'id' && this.t[from + 1]?.text !== ':' ) switch (token.text) {
        case 'let': case 'const': case 'var': { this.i++; const items = this.declarations(); this.take(';'); return { k: 'var', items, ...this.at(from) }; }
        case 'if': { this.i++; this.need('('); const c = this.sequence(); this.need(')'); const a = this.body(), b = this.take('else') ? this.body() : []; return { k: 'if', c, a, b, ...this.at(from) }; }
        case 'for': {
          this.i++; this.take('await'); this.need('('); const start = this.i;
          if (this.is('let') || this.is('const') || this.is('var')) this.i++;
          try { const target = this.pattern(); if (this.is('of') || this.is('in')) { const keys = this.t[this.i++].text === 'in', over = this.sequence(); this.need(')'); return { k: 'of', target, over, keys, body: this.body(), ...this.at(from) }; } } catch (error) { if (!(error instanceof SyntaxProblem)) throw error; }
          this.i = start; const first = this.is(';') ? (this.i++, null) : this.statement(), test = this.is(';') ? null : this.sequence(); this.need(';'); const step = this.is(')') ? null : this.sequence(); this.need(')');
          return { k: 'loop', head: first ? [first] : [], test, body: [...this.body(), ...(step ? [{ k: 'expr' as const, e: step, line: step.line, start: step.start, end: step.end }] : [])], ...this.at(from) };
        }
        case 'while': { this.i++; this.need('('); const test = this.sequence(); this.need(')'); return { k: 'loop', head: [], test, body: this.body(), ...this.at(from) }; }
        case 'do': { this.i++; const body = this.body(); this.need('while'); this.need('('); const test = this.sequence(); this.need(')'); this.take(';'); return { k: 'loop', head: [], test, body, ...this.at(from) }; }
        case 'function': { if (this.t[from + 1]?.kind !== 'id') break; const fn = this.primary(); return { k: 'fn', name: fn.k === 'fn' ? fn.name : '', fn, ...this.at(from) }; }
        case 'async': if (this.t[from + 1]?.text === 'function') { this.i++; const fn = this.primary(); return { k: 'fn', name: fn.k === 'fn' ? fn.name : '', fn, ...this.at(from) }; } break;
        case 'return': case 'throw': { this.i++; const e = this.is(';') || this.is('}') || !this.t[this.i] || this.t[this.i].line > token.line ? null : this.sequence(); this.take(';'); return { k: 'return', e: token.text === 'return' ? e : null, ...this.at(from) }; }
        case 'break': case 'continue': { this.i++; if (this.t[this.i]?.kind === 'id' && this.t[this.i].line === token.line) this.i++; this.take(';'); return { k: 'jump', stop: token.text === 'break', ...this.at(from) }; }
        case 'try': { this.i++; const body = this.body(), more: Stmt[] = []; if (this.take('catch')) { if (this.take('(')) { this.pattern(); this.need(')'); } more.push(...this.body()); } if (this.take('finally')) more.push(...this.body()); return { k: 'try', body, more, ...this.at(from) }; }
        case 'switch': {
          this.i++; this.need('('); const c = this.sequence(); this.need(')'); this.need('{'); const cases: Stmt[] = [];
          while (this.t[this.i] && !this.is('}')) { const at = this.i; if (this.take('default')) this.need(':'); else { this.need('case'); this.sequence(); this.need(':'); } const body: Stmt[] = []; while (this.t[this.i] && !this.is('case') && !this.is('default') && !this.is('}')) { const next = this.statement(); if (next) body.push(next); } cases.push({ k: 'if', c: { k: 'opaque', ...this.at(at) }, a: body, b: [], ...this.at(at) }); }
          this.need('}'); return { k: 'block', body: [{ k: 'expr', e: c, line: c.line, start: c.start, end: c.end }, ...cases], ...this.at(from) };
        }
        case 'class': { this.i++; const name = this.t[this.i]?.kind === 'id' && !this.is('extends') ? this.name() : ''; while (this.t[this.i] && !this.is('{')) this.i++; this.skip(); return { k: 'var', items: [{ target: { id: name }, init: null }], ...this.at(from) }; }
        case 'import': case 'export': throw new SyntaxProblem('Module syntax is not read here', token);
      }
      const e = this.sequence(); this.take(';'); return { k: 'expr', e, ...this.at(from) };
    } finally { this.depth--; }
  }
  /** Moves over a bracketed part without reading it. */
  skip() { let level = 0; do { const token = this.t[this.i++]; if (!token) return; if (token.kind !== 'punct') continue; if ('([{'.includes(token.text)) level++; else if (')]}'.includes(token.text)) level--; } while (level > 0); }
  declarations() { const items: { target: Pattern; init: Expr | null }[] = []; do { const target = this.pattern(); items.push({ target, init: this.take('=') ? this.assignment() : null }); } while (this.take(',')); return items; }
  pattern(): Pattern {
    const base = this.simplePattern(); return this.op() === '=' && this.take('=') ? { with: base, init: this.assignment() } : base;
  }
  private simplePattern(): Pattern {
    if (this.take('{')) {
      const fields: { key: string; to: Pattern; init?: Expr }[] = []; let rest: string | undefined;
      while (!this.take('}')) { if (this.take('...')) rest = this.name(); else { const token = this.t[this.i]; if (!token || token.kind !== 'id' && token.kind !== 'string') throw new SyntaxProblem('Expected a name', token); this.i++; const key = token.kind === 'string' ? unescapeText(token.text.slice(1, -1)) : token.text, to = this.take(':') ? this.simplePattern() : { id: key }; fields.push({ key, to, ...(this.take('=') ? { init: this.assignment() } : {}) }); } if (!this.is('}')) this.need(','); }
      return { fields, ...(rest ? { rest } : {}) };
    }
    if (this.take('[')) { const items: (Pattern | null)[] = []; let rest: string | undefined; while (!this.take(']')) { if (this.is(',')) items.push(null); else if (this.take('...')) rest = this.name(); else items.push(this.pattern()); if (!this.is(']')) this.need(','); } return { items, ...(rest ? { rest } : {}) }; }
    return { id: this.name() };
  }
  sequence(): Expr { const from = this.i, first = this.assignment(); if (!this.is(',')) return first; const list = [first]; while (this.take(',')) list.push(this.assignment()); return { k: 'seq', list, ...this.at(from) }; }
  assignment(): Expr {
    const from = this.i; if (++this.depth > 200) throw new Error('This script is nested too deeply');
    try {
      const arrow = this.arrow(); if (arrow) return arrow;
      const left = this.conditional(), op = this.op();
      if (!assigns.has(op)) return left;
      this.i += this.width(op); const target: Pattern = left.k === 'id' ? { id: left.name } : { member: left }; return { k: 'set', op, target, value: this.assignment(), ...this.at(from) };
    } finally { this.depth--; }
  }
  arrow(): Expr | null {
    const from = this.i; if (this.is('async') && (this.t[from + 1]?.kind === 'id' || this.t[from + 1]?.text === '(') && this.t[from + 1].line === this.t[from].line && this.t[from + 1].text !== 'function') { this.i++; const inner = this.arrow(); if (inner) return inner; this.i = from; return null; }
    if (this.t[from]?.kind === 'id' && this.t[from + 1]?.text === '=>') { const params = [{ id: this.name() }]; return this.arrowBody(from, params); }
    if (!this.is('(')) return null;
    let level = 0, at = from; for (; at < this.t.length; at++) { const { text, kind } = this.t[at]; if (kind !== 'punct') continue; if ('([{'.includes(text)) level++; else if (')]}'.includes(text) && !--level) break; }
    if (this.t[at + 1]?.text !== '=>') return null;
    this.i++; return this.arrowBody(from, this.params());
  }
  params(): Pattern[] { const out: Pattern[] = []; while (!this.take(')')) { if (this.take('...')) out.push({ items: [], rest: this.name() }); else out.push(this.pattern()); if (!this.is(')')) this.need(','); } return out; }
  arrowBody(from: number, params: Pattern[]): Expr {
    this.need('=>'); if (this.is('{')) return { k: 'fn', name: '', params, body: this.body(), ...this.at(from) };
    const at = this.i, e = this.assignment(); return { k: 'fn', name: '', params, body: [{ k: 'return', e, ...this.at(at) }], ...this.at(from) };
  }
  conditional(): Expr { const from = this.i, c = this.operators(0); if (!this.is('?')) return c; this.i++; const a = this.assignment(); this.need(':'); return { k: 'cond', c, a, b: this.assignment(), ...this.at(from) }; }
  operators(level: number): Expr {
    const from = this.i; let left = this.unary();
    for (;;) { const op = this.op(), power = binary[op]; if (!power || power <= level || assigns.has(op)) return left; this.i += this.width(op); left = { k: 'bin', op, l: left, r: this.operators(op === '**' ? power - 1 : power), ...this.at(from) }; }
  }
  unary(): Expr {
    const from = this.i, token = this.t[from]; if (!token) throw new SyntaxProblem('The script ends in the middle of an expression', this.t.at(-1));
    if (token.kind === 'punct' && ['!', '-', '+', '~', '++', '--'].includes(token.text) || token.kind === 'id' && ['typeof', 'void', 'delete', 'await'].includes(token.text)) { this.i++; const e = this.unary(); return token.text === '++' || token.text === '--' ? { k: 'set', op: '++', target: e.k === 'id' ? { id: e.name } : { member: e }, value: e, ...this.at(from) } : { k: 'un', op: token.text, e, ...this.at(from) }; }
    const e = this.postfix(); if ((this.is('++') || this.is('--')) && this.t[this.i].line === this.t[this.i - 1].line) { this.i++; return { k: 'set', op: '++', target: e.k === 'id' ? { id: e.name } : { member: e }, value: e, ...this.at(from) }; } return e;
  }
  list(close: string): Expr[] { const out: Expr[] = []; while (!this.take(close)) { const from = this.i; if (close === ']' && this.is(',')) { this.i++; out.push({ k: 'lit', v: undefined, ...this.at(from) }); continue; } if (this.take('...')) out.push({ k: 'spread', e: this.assignment(), ...this.at(from) }); else out.push(this.assignment()); if (!this.is(close)) this.need(','); } return out; }
  postfix(): Expr {
    const from = this.i; let left: Expr;
    if (this.is('new')) { this.i++; if (this.take('.')) { this.name(); left = { k: 'opaque', ...this.at(from) }; } else { let fn = this.primary(); while (this.is('.') || this.is('[')) fn = this.member(fn, from); left = { k: 'call', fn, args: this.take('(') ? this.list(')') : [], made: true, ...this.at(from) }; } } else left = this.primary();
    for (;;) {
      if (this.is('.') || this.is('[')) left = this.member(left, from);
      else if (this.is('?.')) { this.i++; if (this.take('(')) left = { k: 'call', fn: left, args: this.list(')'), made: false, ...this.at(from) }; else if (this.is('[')) left = this.member(left, from); else left = { k: 'mem', obj: left, prop: this.name(), ...this.at(from) }; }
      else if (this.take('(')) left = { k: 'call', fn: left, args: this.list(')'), made: false, ...this.at(from) };
      else if (this.t[this.i]?.kind === 'string' && this.t[this.i].text[0] === '`') { this.primary(); left = { k: 'opaque', ...this.at(from) }; }
      else return left;
    }
  }
  member(obj: Expr, from: number): Expr { if (this.take('.')) return { k: 'mem', obj, prop: this.name(), ...this.at(from) }; this.need('['); const prop = this.sequence(); this.need(']'); return { k: 'mem', obj, prop: prop.k === 'lit' && (typeof prop.v === 'string' || typeof prop.v === 'number') ? String(prop.v) : prop, ...this.at(from) }; }
  primary(): Expr {
    const from = this.i, token = this.t[from]; if (!token) throw new SyntaxProblem('The script ends in the middle of an expression', this.t.at(-1)); this.i++;
    if (token.kind === 'string') { if (token.text[0] === '`') return this.template(token, from); if (token.text.length < 2 || token.text.at(-1) !== token.text[0]) throw new SyntaxProblem('Unterminated string', token); return { k: 'lit', v: unescapeText(token.text.slice(1, -1)), ...this.at(from) }; }
    if (token.kind === 'number') { const value = Number(token.text.replace(/_/g, '').replace(/n$/, '')); return { k: 'lit', v: value, ...this.at(from) }; }
    if (token.kind === 'regex') { const end = token.text.lastIndexOf('/'); return { k: 're', source: token.text.slice(1, end), flags: token.text.slice(end + 1), ...this.at(from) }; }
    if (token.kind === 'punct') {
      if (token.text === '(') { const e = this.sequence(); this.need(')'); return e; }
      if (token.text === '[') return { k: 'arr', items: this.list(']'), ...this.at(from) };
      if (token.text === '{') return this.object(from);
      throw new SyntaxProblem(`Unexpected "${token.text}"`, token);
    }
    switch (token.text) {
      case 'true': case 'false': return { k: 'lit', v: token.text === 'true', ...this.at(from) };
      case 'null': return { k: 'lit', v: null, ...this.at(from) }; case 'undefined': return { k: 'lit', v: undefined, ...this.at(from) };
      case 'function': { this.take('*'); const name = this.t[this.i]?.kind === 'id' ? this.name() : ''; this.need('('); const params = this.params(); return { k: 'fn', name, params, body: this.body(), ...this.at(from) }; }
      case 'class': while (this.t[this.i] && !this.is('{')) this.i++; this.skip(); return { k: 'opaque', ...this.at(from) };
      case 'yield': return { k: 'opaque', ...this.at(from) };
    }
    return { k: 'id', name: token.text, ...this.at(from) };
  }
  object(from: number): Expr {
    const props: { key: string | Expr | null; value: Expr }[] = [];
    while (!this.take('}')) {
      if (this.take('...')) { props.push({ key: null, value: this.assignment() }); if (!this.is('}')) this.need(','); continue; }
      const token = this.t[this.i], start = this.i; if (!token) throw new SyntaxProblem('An object is not closed', this.t[from]);
      if ((token.text === 'get' || token.text === 'set' || token.text === 'async') && token.kind === 'id' && !['(', ':', ',', '}'].includes(this.t[this.i + 1]?.text)) { this.i++; }
      let key: string | Expr; const own = this.t[this.i];
      if (this.take('[')) { key = this.assignment(); this.need(']'); } else { this.i++; key = own.kind === 'string' ? unescapeText(own.text.slice(1, -1)) : own.text; if (own.kind === 'punct' || own.kind === 'regex') throw new SyntaxProblem('Expected a property name', own); }
      if (this.take(':')) props.push({ key, value: this.assignment() });
      else if (this.take('(')) { const params = this.params(); props.push({ key, value: { k: 'fn', name: '', params, body: this.body(), ...this.at(start) } }); }
      else if (own.kind === 'id') props.push({ key, value: { k: 'id', name: own.text, ...this.at(start) } });
      else throw new SyntaxProblem('Expected ":"', this.t[this.i]);
      if (!this.is('}')) this.need(',');
    }
    return { k: 'obj', props, ...this.at(from) };
  }
  /** Reads a template literal from the text itself, because its parts may hold strings and templates of their own. */
  template(token: Token, from: number): Expr {
    const parts: (string | Expr)[] = [], { text } = this; let at = token.start + 1, plain = '';
    const closeOf = (start: number): number => { let level = 0; for (let i = start; i < text.length; i++) { const c = text[i]; if (c === '{') level++; else if (c === '}') { if (!level--) return i; } else if (c === '"' || c === "'") { while (++i < text.length && text[i] !== c) if (text[i] === '\\') i++; } else if (c === '`') i = endOf(i); } return text.length; };
    const endOf = (start: number): number => { for (let i = start + 1; i < text.length; i++) { if (text[i] === '\\') i++; else if (text[i] === '`') return i; else if (text[i] === '$' && text[i + 1] === '{') i = closeOf(i + 2); } return text.length; };
    for (; at < text.length && text[at] !== '`';) {
      if (text[at] === '\\') { plain += text.slice(at, at + 2); at += 2; continue; }
      if (text[at] === '$' && text[at + 1] === '{') {
        const end = closeOf(at + 2), inner = tokenize(text.slice(at + 2, end), 'script'), line = text.slice(0, at + 2).split('\n').length - 1; for (const item of inner) { item.line += line; item.start += at + 2; item.end += at + 2; }
        if (plain) { parts.push(unescapeText(plain)); plain = ''; } const sub = new Parser(text, inner); sub.depth = this.depth; if (inner.length) parts.push(sub.sequence()); at = end + 1; continue;
      }
      plain += text[at++];
    }
    if (at >= text.length) throw new SyntaxProblem('Unterminated template', token);
    if (plain) parts.push(unescapeText(plain)); while (this.t[this.i] && this.t[this.i].start <= at) this.i++;
    return parts.every(part => typeof part === 'string') ? { k: 'lit', v: parts.join(''), ...this.at(from) } : { k: 'tpl', parts, ...this.at(from) };
  }
}
export function parseScript(text: string): Script {
  if (text.length > 2 * 1024 * 1024) return { ok: false, body: [], diagnostics: [{ line: 1, column: 1, severity: 'error', message: 'The script is larger than the parser limit' }] };
  const parser = new Parser(text, tokenize(text, 'script'));
  try { const body = parser.statements(); return { ok: !parser.diagnostics.length, body, diagnostics: parser.diagnostics }; }
  catch (error: any) { if (error instanceof SyntaxProblem || /nested too deeply/.test(error.message) || error instanceof RangeError) return { ok: false, body: [], diagnostics: [...parser.diagnostics, { line: parser.t[parser.i]?.line || 1, column: 1, severity: 'error', message: error.message }] }; throw error; }
}

// ---------- values ----------
/** Something the script does not say by itself. `text` is the source it came from. */
export class Unknown { readonly text: string; constructor(text: string) { this.text = text.replace(/\s+/g, ' ').slice(0, 120); } }
export class Pattern_ { readonly source: string; readonly flags: string; constructor(source: string, flags: string) { this.source = source; this.flags = flags; } }
export class Closure { readonly fn: Extract<Expr, { k: 'fn' }>; readonly scope: Scope; readonly file: string; constructor(fn: Extract<Expr, { k: 'fn' }>, scope: Scope, file: string) { this.fn = fn; this.scope = scope; this.file = file; } }
/** A plain object. `open` means that parts of it could not be read. */
export class Bag { readonly props = new Map<string, Value>(); open = false; }
/** An object the host gives meaning to, such as an event. */
export class Host { readonly kind: string; readonly data: any; constructor(kind: string, data: any = {}) { this.kind = kind; this.data = data; } }
export type Value = string | number | boolean | null | undefined | Value[] | Bag | Closure | Unknown | Pattern_ | Host;
export class Scope {
  readonly vars = new Map<string, Value>(); readonly parent: Scope | null; constructor(parent: Scope | null = null) { this.parent = parent; }
  find(name: string): Scope | null { for (let at: Scope | null = this; at; at = at.parent) if (at.vars.has(name)) return at; return null; }
}
export type Site = { file: string; line: number; when: string[] };
export type Hosting = {
  /** The value of a name the script does not define itself. */
  global(name: string): Value | undefined;
  /** A member read or a call on anything the evaluator has no meaning for. Return undefined to leave it unknown. */
  member(object: Value, name: string, path: string): Value | undefined;
  call(object: Value, name: string, args: Value[], site: Site, run: (fn: Value, args: Value[], why?: string) => Value, path: string): Value | undefined;
};
/** How a block ended early: with a value, or by leaving a loop or one turn of it. */
class Return { readonly value: Value; readonly jump: '' | 'break' | 'continue'; constructor(value: Value, jump: '' | 'break' | 'continue' = '') { this.value = value; this.jump = jump; } }
export class BudgetSpent extends Error {}

export class Follower {
  steps = 0; readonly limit: number; private readonly host: Hosting; private when: string[] = []; private calls = 0; private file = ''; private source = ''; readonly sources = new Map<string, string>();
  constructor(host: Hosting, limit = 400_000) { this.host = host; this.limit = limit; }
  run(file: string, text: string, script: Script, scope: Scope) { this.sources.set(file, text); this.file = file; this.source = text; this.when = []; this.calls = 0; this.hoist(script.body, scope); for (const stmt of script.body) this.statement(stmt, scope); }
  private tick() { if (++this.steps > this.limit) throw new BudgetSpent('The scripts do more than PAL follows'); }
  private quote(at: At) { return this.source.slice(at.start, Math.min(at.end, at.start + 160)); }
  private hoist(body: Stmt[], scope: Scope) { for (const stmt of body) if (stmt.k === 'fn' && stmt.fn.k === 'fn') scope.vars.set(stmt.name, new Closure(stmt.fn, scope, this.file)); }
  private under<T>(why: string | null, work: () => T): T { const before = this.when.length; if (why !== null) this.when.push(why.replace(/\s+/g, ' ').slice(0, 120)); try { return work(); } finally { this.when.length = before; } }
  private block(body: Stmt[], parent: Scope): Return | null { const scope = new Scope(parent); this.hoist(body, scope); for (const stmt of body) { const done = this.statement(stmt, scope); if (done) return done; } return null; }
  /** Names a part of the script assigns, which are no longer known after it may or may not have run. */
  private forget(node: unknown, scope: Scope) {
    const visit = (value: any) => { if (!value || typeof value !== 'object') return; if (Array.isArray(value)) { for (const item of value) visit(item); return; } if (value.k === 'set') { const id = value.target.id ?? (value.target.member?.k === 'mem' ? rootName(value.target.member) : ''); const at = id && scope.find(id); if (at) at.vars.set(id, new Unknown(id)); } for (const key of Object.keys(value)) if (key !== 'target' || value.k !== 'set') visit(value[key]); };
    visit(node);
  }
  private statement(stmt: Stmt, scope: Scope): Return | null {
    this.tick();
    switch (stmt.k) {
      case 'expr': this.value(stmt.e, scope); return null;
      case 'var': for (const item of stmt.items) this.bind(item.target, item.init ? this.value(item.init, scope) : undefined, scope, true); return null;
      case 'fn': return null;
      case 'return': return new Return(stmt.e ? this.value(stmt.e, scope) : undefined);
      case 'block': return this.block(stmt.body, scope);
      case 'try': { const done = this.block(stmt.body, scope); this.under('after an error', () => this.block(stmt.more, scope)); return done; }
      case 'if': {
        const c = truth(this.value(stmt.c, scope)); if (c !== null) return this.block(c ? stmt.a : stmt.b, scope);
        const text = stmt.c.k === 'opaque' ? 'a switch case' : this.quote(stmt.c), a = this.under(text, () => this.block(stmt.a, scope)), b = stmt.b.length ? this.under(`not (${text})`, () => this.block(stmt.b, scope)) : null; this.forget([stmt.a, stmt.b], scope);
        // A branch that leaves early makes everything after it conditional.
        if (a && b) return new Return(a.value === b.value ? a.value : new Unknown(text), a.jump === b.jump ? a.jump : ''); if (a || b) this.when.push((a ? `not (${text})` : text).replace(/\s+/g, ' ').slice(0, 120)); return null;
      }
      case 'of': {
        const over = this.value(stmt.over, scope), list = listOf(over, stmt.keys);
        if (list && list.length <= 2000) { const before = this.when.length; for (const item of list) { const inner = new Scope(scope); this.bind(stmt.target, item, inner, true); const done = this.block(stmt.body, inner); this.when.length = before; if (done?.jump === 'break') break; if (done && !done.jump) return done; } return null; }
        const inner = new Scope(scope); this.bind(stmt.target, new Unknown('each of ' + this.quote(stmt.over)), inner, true); this.forget(stmt.body, scope); this.under('for each of ' + this.quote(stmt.over), () => this.block(stmt.body, inner)); return null;
      }
      case 'loop': { const inner = new Scope(scope); for (const item of stmt.head) this.statement(item, inner); this.forget(stmt.body, inner); this.under('in a loop', () => this.block(stmt.body, inner)); return null; }
      case 'jump': return new Return(undefined, stmt.stop ? 'break' : 'continue');
    }
  }
  private bind(target: Pattern, value: Value, scope: Scope, fresh: boolean): void {
    if ('id' in target) { const at = fresh ? scope : scope.find(target.id); if (at) at.vars.set(target.id, value); else { let top = scope; while (top.parent) top = top.parent; top.vars.set(target.id, value); } return; }
    if ('with' in target) return this.bind(target.with, value === undefined ? this.value(target.init, scope) : value, scope, fresh);
    if ('fields' in target) { for (const field of target.fields) { let item = this.member(value, field.key, field.key); if (item === undefined && field.init) item = this.value(field.init, scope); this.bind(field.to, item, scope, fresh); } if (target.rest) this.bind({ id: target.rest }, new Unknown(target.rest), scope, fresh); return; }
    if ('items' in target) { target.items.forEach((item, index) => { if (item) this.bind(item, Array.isArray(value) ? value[index] : new Unknown('an item'), scope, fresh); }); if (target.rest) this.bind({ id: target.rest }, Array.isArray(value) ? value.slice(target.items.length) : new Unknown(target.rest), scope, fresh); return; }
    if (target.member.k !== 'mem') return; const object = this.value(target.member.obj, scope), prop = target.member.prop, key = typeof prop === 'string' ? prop : this.value(prop, scope);
    const settled = !this.when.length;
    if (object instanceof Bag) { if (typeof key === 'string' || typeof key === 'number') object.props.set(String(key), settled || object.props.get(String(key)) === undefined ? value : new Unknown(String(key))); else object.open = true; }
    else if (Array.isArray(object) && typeof key === 'number' && Number.isInteger(key) && key >= 0 && key < 5000) object[key] = settled ? value : new Unknown('an item');
  }
  private member(object: Value, name: string, path: string): Value {
    if (object instanceof Bag) { if (object.props.has(name)) return object.props.get(name); const given = this.host.member(object, name, path); return given !== undefined ? given : object.open ? new Unknown(path) : undefined; }
    if (typeof object === 'string') { if (name === 'length') return object.length; if (/^\d+$/.test(name)) return object[Number(name)]; }
    if (Array.isArray(object)) { if (name === 'length') return object.length; if (/^\d+$/.test(name)) return object[Number(name)]; }
    const given = this.host.member(object, name, path); return given !== undefined ? given : new Unknown(path);
  }
  /** Calls a function the script defined, or one that was handed to it. */
  apply(fn: Value, args: Value[], why: string | null = null): Value {
    if (!(fn instanceof Closure)) return new Unknown('a call');
    if (this.calls >= 40) return new Unknown('a deeply nested call');
    const scope = new Scope(fn.scope); fn.fn.params.forEach((param, index) => { if ('items' in param && param.rest && !param.items.length) this.bind({ id: param.rest }, args.slice(index), scope, true); else this.bind(param, args[index], scope, true); });
    // An early return under an unknown condition only makes the rest of this function conditional.
    const [file, source, depth] = [this.file, this.source, this.when.length]; this.file = fn.file; this.source = this.sources.get(fn.file) || ''; this.calls++;
    try { return this.under(why, () => { const inner = this.when.length; this.hoist(fn.fn.body, scope); for (const stmt of fn.fn.body) { const done = this.statement(stmt, scope); if (done) return this.when.length > inner ? new Unknown('a value that depends on a condition') : done.value; } return undefined; }); }
    finally { this.calls--; this.file = file; this.source = source; this.when.length = depth; }
  }
  private value(e: Expr, scope: Scope): Value {
    this.tick();
    switch (e.k) {
      case 'lit': return e.v;
      case 're': return new Pattern_(e.source, e.flags);
      case 'opaque': return new Unknown(this.quote(e));
      case 'id': { const at = scope.find(e.name); if (at) return at.vars.get(e.name); const given = this.host.global(e.name); return given !== undefined ? given : new Unknown(e.name); }
      case 'tpl': { const parts = e.parts.map(part => typeof part === 'string' ? part : this.value(part, scope)); return parts.every(plainText) ? parts.map(String).join('') : new Unknown(parts.map(part => plainText(part) ? String(part) : '…').join('')); }
      case 'arr': { const out: Value[] = []; for (const item of e.items) if (item.k === 'spread') { const list = this.value(item.e, scope); if (Array.isArray(list)) out.push(...list); else out.push(new Unknown('...' + this.quote(item.e))); } else out.push(this.value(item, scope)); return out; }
      case 'obj': { const bag = new Bag(); for (const { key, value } of e.props) { if (key === null) { const from = this.value(value, scope); if (from instanceof Bag) { for (const [name, item] of from.props) bag.props.set(name, item); if (from.open) bag.open = true; } else bag.open = true; continue; } const name = typeof key === 'string' ? key : this.value(key, scope), item = this.value(value, scope); if (plainText(name)) bag.props.set(String(name), item); else bag.open = true; } return bag; }
      case 'mem': { const object = this.value(e.obj, scope), prop = typeof e.prop === 'string' ? e.prop : this.value(e.prop, scope); return plainText(prop) ? this.member(object, String(prop), pathOf(e)) : new Unknown(this.quote(e)); }
      case 'fn': return new Closure(e, scope, this.file);
      case 'spread': return this.value(e.e, scope);
      case 'seq': { let last: Value; for (const item of e.list) last = this.value(item, scope); return last; }
      case 'cond': { const c = truth(this.value(e.c, scope)); if (c !== null) return this.value(c ? e.a : e.b, scope); const text = this.quote(e.c), a = this.under(text, () => this.value(e.a, scope)), b = this.under(`not (${text})`, () => this.value(e.b, scope)); return a === b ? a : new Unknown(this.quote(e)); }
      case 'un': { const value = this.value(e.e, scope); if (e.op === '!') { const known = truth(value); return known === null ? new Unknown(this.quote(e)) : !known; } if (e.op === 'typeof') return value === undefined ? 'undefined' : typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? typeof value : value instanceof Closure ? 'function' : value === null || Array.isArray(value) || value instanceof Bag ? 'object' : new Unknown(this.quote(e)); if (typeof value === 'number') return e.op === '-' ? -value : e.op === '+' ? value : e.op === '~' ? ~value : undefined; return new Unknown(this.quote(e)); }
      case 'bin': {
        const l = this.value(e.l, scope);
        if (e.op === '&&' || e.op === '||' || e.op === '??') { const known = e.op === '??' ? l instanceof Unknown ? null : l === null || l === undefined ? false : true : truth(l); if (known !== null) return e.op === '&&' ? known ? this.value(e.r, scope) : l : known ? l : this.value(e.r, scope); const text = this.quote(e.l), r = this.under(e.op === '&&' ? text : `not (${text})`, () => this.value(e.r, scope)); return truth(r) === (e.op === '||') ? r : new Unknown(this.quote(e)); }
        const r = this.value(e.r, scope); if (e.op === '+' && (typeof l === 'string' || typeof r === 'string') && (l instanceof Unknown || r instanceof Unknown)) return new Unknown((plainText(l) ? String(l) : '…') + (plainText(r) ? String(r) : '…'));
        return comparable(l) && comparable(r) ? operate(e.op, l as any, r as any) ?? new Unknown(this.quote(e)) : new Unknown(this.quote(e));
      }
      case 'set': {
        if (e.op === '++') { this.bind(e.target, new Unknown(this.quote(e)), scope, false); return new Unknown(this.quote(e)); }
        let value = this.value(e.value, scope); if (e.op !== '=') { const old = 'id' in e.target ? scope.find(e.target.id)?.vars.get(e.target.id) : new Unknown('a value'); value = comparable(old) && comparable(value) ? operate(e.op.slice(0, -1), old as any, value as any) ?? new Unknown(this.quote(e)) : new Unknown(this.quote(e)); }
        // Under a condition the value is only known until the branch ends.
        this.bind(e.target, value, scope, false); return value;
      }
      case 'call': return this.call(e, scope);
    }
  }
  private call(e: Extract<Expr, { k: 'call' }>, scope: Scope): Value {
    const site = (): Site => ({ file: this.file, line: e.fn.k === 'mem' ? lineOf(this.source, e.fn, e.line) : e.line, when: [...this.when] }), args: Value[] = [], run = (fn: Value, given: Value[], why?: string) => this.apply(fn, given, why ?? null);
    const read = () => { for (const arg of e.args) if (arg.k === 'spread') { const list = this.value(arg.e, scope); if (Array.isArray(list)) args.push(...list); else args.push(new Unknown('...' + this.quote(arg.e))); } else args.push(this.value(arg, scope)); };
    if (e.fn.k === 'mem') {
      const object = this.value(e.fn.obj, scope), prop = typeof e.fn.prop === 'string' ? e.fn.prop : this.value(e.fn.prop, scope); read(); const name = plainText(prop) ? String(prop) : '', path = pathOf(e.fn);
      const own = object instanceof Bag ? object.props.get(name) : undefined; if (own instanceof Closure) return this.apply(own, args);
      const given = name ? builtin(object, name, args, (fn, list) => this.apply(fn, list)) : undefined; if (given !== undefined) return given.value;
      const hosted = name ? this.host.call(object, name, args, site(), run, path) : undefined; if (hosted !== undefined) return hosted;
      this.unknownCall(args, `${path || this.quote(e.fn)}(…)`); return new Unknown(this.quote(e));
    }
    const fn = this.value(e.fn, scope); read(); if (fn instanceof Closure) return e.made ? new Unknown(this.quote(e)) : this.apply(fn, args);
    const name = e.fn.k === 'id' ? e.fn.name : '', hosted = name && !scope.find(name) ? this.host.call(undefined, name, args, site(), run, name) : undefined; if (hosted !== undefined) return hosted;
    this.unknownCall(args, `${name || 'a value'}(…)`); return new Unknown(this.quote(e));
  }
  /** Functions handed to something unknown may run any number of times, or never. */
  private unknownCall(args: Value[], why: string) { for (const arg of args) if (arg instanceof Closure) { this.forget(arg.fn.body, arg.scope); this.apply(arg, arg.fn.params.map(() => new Unknown('a value from ' + why)), 'inside ' + why); } }
}
const rootName = (e: Expr): string => e.k === 'id' ? e.name : e.k === 'mem' ? rootName(e.obj) : '';
const pathOf = (e: Expr): string => e.k === 'id' ? e.name : e.k === 'mem' ? `${pathOf(e.obj) || '…'}.${typeof e.prop === 'string' ? e.prop : '[…]'}` : '';
/** A chained call sits on the line of its own name, not where the chain began. */
const lineOf = (source: string, e: Extract<Expr, { k: 'mem' }>, first: number) => { let line = first; for (let i = e.start; i < e.end; i++) if (source.charCodeAt(i) === 10) line++; return line; };
const plainText = (value: unknown): value is string | number | boolean => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
const comparable = (value: unknown) => value === null || value === undefined || plainText(value);
export const truth = (value: Value): boolean | null => value instanceof Unknown ? null : value instanceof Host ? true : !!value;
export function listOf(value: Value, keys = false): Value[] | null { if (Array.isArray(value)) return keys ? value.map((_item, index) => String(index)) : value; if (value instanceof Bag && keys && !value.open) return [...value.props.keys()]; return null; }
function operate(op: string, l: any, r: any): Value {
  switch (op) {
    case '+': return l + r; case '-': return l - r; case '*': return l * r; case '/': return l / r; case '%': return l % r; case '**': return l ** r;
    case '==': case '===': return l === r; case '!=': case '!==': return l !== r; case '<': return l < r; case '>': return l > r; case '<=': return l <= r; case '>=': return l >= r;
  }
  return undefined;
}
/** The few list, text and object helpers whose result follows from their input alone. */
function builtin(object: Value, name: string, args: Value[], call: (fn: Value, args: Value[]) => Value): { value: Value } | undefined {
  const fn = args[0] instanceof Closure ? args[0] : null, known = args.every(comparable);
  if (Array.isArray(object)) {
    if (object.length > 5000) return undefined;
    if (fn) switch (name) {
      case 'forEach': object.forEach((item, index) => call(fn, [item, index, object])); return { value: null };
      case 'map': return { value: object.map((item, index) => call(fn, [item, index, object])) };
      case 'flatMap': return { value: object.flatMap((item, index): Value[] => { const value = call(fn, [item, index, object]); return Array.isArray(value) ? value : [value]; }) };
      case 'filter': { const kept = object.map((item, index) => truth(call(fn, [item, index, object]))); return { value: kept.includes(null) ? new Unknown('a filtered list') : object.filter((_item, index) => kept[index]) }; }
      default: return undefined;
    }
    switch (name) {
      case 'push': object.push(...args); return { value: object.length };
      case 'concat': return { value: args.reduce<Value[]>((list, item) => list.concat(Array.isArray(item) ? item : [item]), object) };
      case 'includes': return known && object.every(comparable) ? { value: object.includes(args[0]) } : undefined;
      case 'indexOf': return known && object.every(comparable) ? { value: object.indexOf(args[0]) } : undefined;
      case 'join': return known && object.every(plainText) ? { value: object.join(args[0] === undefined ? ',' : String(args[0])) } : undefined;
      case 'slice': return known ? { value: object.slice(args[0] as number, args[1] as number) } : undefined;
      case 'reverse': return { value: [...object].reverse() }; case 'flat': return { value: object.flat() as Value[] };
    }
    return undefined;
  }
  if (typeof object === 'string' && known) {
    const [a, b] = args as any[];
    switch (name) {
      case 'split': return typeof a === 'string' ? { value: object.split(a) } : undefined; case 'replace': case 'replaceAll': return typeof a === 'string' && typeof b === 'string' ? { value: name === 'replace' ? object.replace(a, () => b) : object.replaceAll(a, () => b) } : undefined;
      case 'toLowerCase': return { value: object.toLowerCase() }; case 'toUpperCase': return { value: object.toUpperCase() }; case 'trim': return { value: object.trim() }; case 'toString': return { value: object };
      case 'startsWith': return { value: object.startsWith(a) }; case 'endsWith': return { value: object.endsWith(a) }; case 'includes': return { value: object.includes(a) }; case 'indexOf': return { value: object.indexOf(a) };
      case 'slice': return { value: object.slice(a, b) }; case 'substring': return { value: object.substring(a, b) }; case 'concat': return { value: object.concat(...args as string[]) }; case 'charAt': return { value: object.charAt(a) };
      case 'repeat': return typeof a === 'number' && a >= 0 && a * object.length < 10_000 ? { value: object.repeat(a) } : undefined;
    }
    return undefined;
  }
  if (typeof object === 'number' && known && name === 'toString') return { value: String(object) };
  if (object instanceof Host && object.kind === 'Object') {
    const [first] = args; if (name === 'assign' && first instanceof Bag) { for (const from of args.slice(1)) if (from instanceof Bag) { for (const [key, value] of from.props) first.props.set(key, value); if (from.open) first.open = true; } else if (from !== undefined && from !== null) first.open = true; return { value: first }; }
    if (!(first instanceof Bag) || first.open) return undefined;
    if (name === 'keys') return { value: [...first.props.keys()] }; if (name === 'values') return { value: [...first.props.values()] }; if (name === 'entries') return { value: [...first.props].map(([key, value]): Value => [key, value]) };
  }
  return undefined;
}
