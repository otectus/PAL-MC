/**
 * Version ranges as each loader reads them. Forge and NeoForge use Maven ranges, Fabric and Quilt use
 * SemVer predicates. A range or version this code does not understand is `unresolved`, never a guess.
 */
export type RangeCheck = 'satisfied' | 'unsatisfied' | 'unresolved';
export type RangeSyntax = 'maven' | 'semver';

// ── Maven (org.apache.maven.artifact.versioning.ComparableVersion) ──────────────────────────────────
const qualifiers = ['alpha', 'beta', 'milestone', 'rc', 'snapshot', '', 'sp'];
const aliases: Record<string, string> = { ga: '', final: '', release: '', cr: 'rc', a: 'alpha', b: 'beta', m: 'milestone' };
type Item = bigint | string | Item[];
function mavenItems(version: string): Item[] {
  const root: Item[] = [];
  let list = root, token = '';
  const text = version.toLowerCase();
  const isDigit = (char: string) => char >= '0' && char <= '9';
  const push = (value: string, beforeDigit: boolean) => {
    if (isDigit(value[0])) list.push(BigInt(value));
    else { const named = beforeDigit && value.length === 1 && 'abm'.includes(value) ? aliases[value] : value; list.push(aliases[named] !== undefined && named.length > 1 ? aliases[named] : named); }
  };
  const nested = () => { const next: Item[] = []; list.push(next); list = next; };
  for (let i = 0; i <= text.length; i++) {
    const char = text[i];
    if (char === undefined || char === '.' || char === '-') {
      if (token) push(token, false); else if (char !== undefined) list.push(0n);
      token = '';
      if (char === '-') nested();
    } else {
      if (token && isDigit(char) !== isDigit(token[0])) { push(token, isDigit(char)); token = ''; nested(); }
      token += char;
    }
  }
  const trim = (items: Item[]) => {
    for (const item of items) if (Array.isArray(item)) trim(item);
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item === 0n || item === '' || (Array.isArray(item) && !item.length)) items.splice(i, 1);
      else if (!Array.isArray(item)) break;
    }
  };
  trim(root);
  return root;
}
const rank = (value: string) => { const at = qualifiers.indexOf(value); return at < 0 ? qualifiers.length + '-' + value : String(at); };
const compareText = (a: string, b: string) => { const x = rank(a), y = rank(b); return x < y ? -1 : x > y ? 1 : 0; };
function compareItem(a: Item | undefined, b: Item | undefined): number {
  if (a === undefined) return b === undefined ? 0 : -compareItem(b, undefined);
  if (typeof a === 'bigint') return b === undefined ? (a === 0n ? 0 : 1) : typeof b === 'bigint' ? (a < b ? -1 : a > b ? 1 : 0) : 1;
  if (typeof a === 'string') return b === undefined ? compareText(a, '') : typeof b === 'string' ? compareText(a, b) : -1;
  if (b === undefined) { for (const item of a) { const order = compareItem(item, undefined); if (order) return order; } return 0; }
  if (typeof b === 'bigint') return -1;
  if (typeof b === 'string') return 1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) { const order = compareItem(a[i], b[i]); if (order) return order; }
  return 0;
}
export function compareMaven(a: string, b: string): number { return compareItem(mavenItems(a), mavenItems(b)); }

type Bounds = { low: string | null; lowOpen: boolean; high: string | null; highOpen: boolean };
export function parseMavenRange(range: string): Bounds[] | 'any' | null {
  const text = range.trim();
  if (!text || text === '*') return 'any';
  if (text.includes('${')) return null;
  if (!/[[(]/.test(text)) return /[\])\s,]/.test(text) ? null : [{ low: text, lowOpen: false, high: null, highOpen: false }];
  const out: Bounds[] = [];
  let rest = text;
  while (rest) {
    const match = /^([[(])([^\[\]()]*)([\])])\s*,?\s*/.exec(rest);
    if (!match) return null;
    const parts = match[2].split(',').map(part => part.trim());
    if (parts.length > 2 || (parts.length === 1 && (match[1] !== '[' || match[3] !== ']' || !parts[0]))) return null;
    const bounds = { low: parts[0] || null, lowOpen: match[1] === '(', high: (parts.length === 1 ? parts[0] : parts[1]) || null, highOpen: match[3] === ')' };
    if (bounds.low && bounds.high && compareMaven(bounds.low, bounds.high) > 0) return null;
    out.push(bounds); rest = rest.slice(match[0].length);
  }
  return out;
}

// ── SemVer predicates (Fabric loader) ───────────────────────────────────────────────────────────────
type SemVer = { parts: number[]; pre: string[] | null; wildcard: boolean };
function semver(text: string): SemVer | null {
  const match = /^(\d+|[xX*])((?:\.(?:\d+|[xX*]))*)(?:-([0-9A-Za-z.-]*))?(?:\+[0-9A-Za-z.+-]*)?$/.exec(text.trim());
  if (!match) return null;
  const raw = (match[1] + match[2]).split('.'), wild = raw.findIndex(part => /^[xX*]$/.test(part));
  return { parts: (wild < 0 ? raw : raw.slice(0, wild)).map(Number), pre: match[3] === undefined ? null : match[3].split('.').filter(Boolean), wildcard: wild >= 0 };
}
function compareSem(a: SemVer, b: SemVer): number {
  for (let i = 0; i < Math.max(a.parts.length, b.parts.length); i++) { const order = (a.parts[i] || 0) - (b.parts[i] || 0); if (order) return Math.sign(order); }
  if (!a.pre || !b.pre) return a.pre ? -1 : b.pre ? 1 : 0;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i];
    if (x === undefined || y === undefined) return x === undefined ? (y === undefined ? 0 : -1) : 1;
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    if (xn && yn ? Number(x) !== Number(y) : x !== y) return xn && yn ? Math.sign(Number(x) - Number(y)) : xn ? -1 : yn ? 1 : x < y ? -1 : 1;
  }
  return 0;
}
function semTest(version: SemVer, predicate: string): boolean | null {
  const match = /^(>=|<=|>|<|=|~|\^)?\s*(.+)$/.exec(predicate); if (!match) return null;
  if (match[2] === '*') return true;
  const bound = semver(match[2]); if (!bound) return null;
  const order = compareSem(version, bound), below = (index: number) => { const parts = bound.parts.slice(0, index + 1); while (parts.length <= index) parts.push(0); parts[index]++; return compareSem(version, { parts, pre: [], wildcard: false }) < 0; };
  switch (match[1]) {
    case '>=': return order >= 0;
    case '<=': return order <= 0;
    case '>': return order > 0;
    case '<': return order < 0;
    case '~': return order >= 0 && below(1);
    case '^': return order >= 0 && below(0);
    default: return bound.wildcard ? !bound.parts.length || (compareSem(version, { ...bound, pre: [] }) >= 0 && below(bound.parts.length - 1)) : order === 0;
  }
}

/** Whether a version meets a range. `range` may list alternatives, as Fabric descriptors do. */
export function checkRange(version: string | null | undefined, range: string | string[] | null | undefined, syntax: RangeSyntax): RangeCheck {
  const ranges = Array.isArray(range) ? range : [range ?? ''];
  if (syntax === 'maven') {
    const parsed = ranges.map(parseMavenRange);
    if (parsed.includes('any')) return 'satisfied';
    if (!version || version.includes('${') || parsed.includes(null)) return 'unresolved';
    return (parsed as Bounds[][]).flat().some(bound => (!bound.low || (order => bound.lowOpen ? order > 0 : order >= 0)(compareMaven(version, bound.low))) && (!bound.high || (order => bound.highOpen ? order < 0 : order <= 0)(compareMaven(version, bound.high)))) ? 'satisfied' : 'unsatisfied';
  }
  if (ranges.some(text => !text || text.trim() === '*')) return 'satisfied';
  const parsed = version && !version.includes('${') ? semver(version) : null;
  if (!parsed || parsed.wildcard) return 'unresolved';
  let unresolved = false;
  for (const text of ranges) {
    const results = text!.trim().replace(/(>=|<=|>|<|=|~|\^)\s+/g, '$1').split(/\s+/).map(predicate => semTest(parsed, predicate));
    if (results.includes(null)) { unresolved = true; continue; }
    if (results.every(Boolean)) return 'satisfied';
  }
  return unresolved ? 'unresolved' : 'unsatisfied';
}
export const rangeSyntaxFor = (loader: string): RangeSyntax => loader === 'fabric' || loader === 'quilt' ? 'semver' : 'maven';
