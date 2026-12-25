/**
 * MC-07: Spark profiles saved to a file. The decoder follows the field numbers of Spark's own spark_sampler.proto and
 * reads one bounded file; anything else is refused with a request for a supported export. Shares of samples stay
 * shares: nothing here turns them into ticks, frames or a graphics card's work that the profile did not record.
 */
import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { detectIn } from '../detect.ts';
import type { Context } from '../operations.ts';
import { ConfinedRoot, CoverageLog, ReadRefusal, type ReadScope } from '../reader.ts';
import { redactText } from '../redact.ts';
import { plural, Report } from '../report.ts';
import type { AnalysisReport, Span } from '../types.ts';
import { folderName, isPlatform } from '../workspace.ts';

export const profileLimits = { file: 64 * 1024 * 1024, unpacked: 192 * 1024 * 1024, nodes: 1_500_000, threads: 4000, windows: 2000, depth: 4000 } as const;
export class ProfileError extends Error { code = 'UNSUPPORTED_PROFILE'; }
const saved = 'Save one with "/spark profiler stop --save-to-file" (or "/sparkc" on a client).', broken = (why: string) => new ProfileError(`This is not a Spark profile PAL can read: ${why}. ${saved}`);

// ── Wire format ─────────────────────────────────────────────────────────────────────────────────────
type Field = { number: number; wire: number; /** Varint value, or start of the bytes. */ value: number; end: number };
class Wire {
  readonly data: Buffer; at: number; readonly end: number; readonly field: Field = { number: 0, wire: 0, value: 0, end: 0 };
  constructor(data: Buffer, at = 0, end = data.length) { this.data = data; this.at = at; this.end = end; }
  /** Values above 2^53 only occur in fields PAL does not use; negative numbers come out as signed 64-bit. */
  varint(): number {
    let low = 0, high = 0; for (let index = 0; index < 10; index++) {
      if (this.at >= this.end) throw broken('it ends in the middle of a number'); const byte = this.data[this.at++];
      if (index < 4) low |= (byte & 0x7f) << (7 * index); else if (index === 4) { low |= (byte & 0x0f) << 28; high = (byte & 0x7f) >> 4; } else high |= (byte & 0x7f) << (7 * index - 32);
      if (byte < 0x80) return (high | 0) * 4294967296 + (low >>> 0);
    } throw broken('a number is too long');
  }
  next(): Field | null {
    if (this.at >= this.end) return null; const key = this.varint(), { field } = this; field.number = Math.floor(key / 8); field.wire = key % 8; if (field.number < 1) throw broken('it has a field without a number');
    if (field.wire === 0) { field.value = this.varint(); field.end = this.at; return field; }
    const length = field.wire === 2 ? this.varint() : field.wire === 1 ? 8 : field.wire === 5 ? 4 : -1; if (length < 0 || this.at + length > this.end) throw broken(length < 0 && field.wire !== 2 ? 'it uses an unknown encoding' : 'a part is longer than the file');
    field.value = this.at; this.at += length; field.end = this.at; return field;
  }
  inside(field: Field) { return new Wire(this.data, field.value, field.end); }
  text(field: Field) { return this.data.toString('utf8', field.value, field.end); }
  double(field: Field) { return this.data.readDoubleLE(field.value); }
}
function each(wire: Wire, use: (field: Field, wire: Wire) => void) { for (let field = wire.next(); field; field = wire.next()) use(field, wire); }
const doubles = (field: Field, wire: Wire, out: number[]) => { if (field.wire === 1) out.push(wire.double(field)); else if (field.wire === 2) { if ((field.end - field.value) % 8) throw broken('a list of times has a wrong length'); for (let at = field.value; at < field.end; at += 8) out.push(wire.data.readDoubleLE(at)); } else throw broken('a time has the wrong type'); };
const ints = (field: Field, wire: Wire, out: number[]) => { if (field.wire === 0) out.push(field.value | 0); else if (field.wire === 2) { const list = wire.inside(field); while (list.at < list.end) out.push(list.varint() | 0); } else throw broken('a reference has the wrong type'); };
/** A map entry's key and the part that holds its value. */
function entry(field: Field, wire: Wire): { key: string; number: number; value: Field | null; wire: Wire } { let key = '', number = 0, value: Field | null = null; const inner = wire.inside(field); each(inner, item => { if (item.number === 1) { if (item.wire === 2) key = inner.text(item); else number = item.value; } else if (item.number === 2) value = { ...item }; }); return { key, number, value, wire: inner }; }

// ── The profile ─────────────────────────────────────────────────────────────────────────────────────
export type Rolling = { mean: number; max: number; min: number; median: number; p95: number };
export type Window = { id: number; ticks: number; tps: number; median: number; max: number; players: number; entities: number; chunks: number; duration: number };
export type Nodes = { method: Int32Array; parent: Int32Array; line: Int32Array; time: Float64Array; self: Float64Array; /** One value per window for each node, one node after the other. */ times: Float64Array; order: Int32Array };
export type Thread = { name: string; time: number; nodes: Nodes };
export type Profile = {
  side: 'server' | 'client' | 'proxy' | 'application'; platform: string; platformVersion: string; minecraft: string; spark: string; mode: 'execution' | 'allocation' | 'lock'; engine: 'java' | 'async'; interval: number; started: number; ended: number; ticks: number;
  /** Only ticks longer than this many ms were kept. */ threshold: number | null; included: number | null; players: number | null; entities: number | null; tps: number | null; mspt: { last1m: Rolling | null; last5m: Rolling | null }; gc: { name: string; total: number; average: number }[];
  cpu: string; java: string; memory: number | null; flags: string[]; settings: Record<string, string>; mods: Map<string, string>; windows: Window[]; windowIds: number[]; threads: Thread[]; methods: { owner: string; name: string; desc: string }[]; sources: Map<string, string>; methodSources: Map<string, string>;
};
function rolling(wire: Wire): Rolling { const out: Rolling = { mean: 0, max: 0, min: 0, median: 0, p95: 0 }, names = ['', 'mean', 'max', 'min', 'median', 'p95'] as const; each(wire, field => { const name = names[field.number]; if (name && field.wire === 1) out[name] = wire.double(field); }); return out; }

export function decodeProfile(data: Buffer): Profile {
  if (data.length < 16) throw broken('it is too short'); const profile: Profile = { side: 'server', platform: '', platformVersion: '', minecraft: '', spark: '', mode: 'execution', engine: 'java', interval: 0, started: 0, ended: 0, ticks: 0, threshold: null, included: null, players: null, entities: null, tps: null, mspt: { last1m: null, last5m: null }, gc: [], cpu: '', java: '', memory: null, flags: [], settings: {}, mods: new Map(), windows: [], windowIds: [], threads: [], methods: [], sources: new Map(), methodSources: new Map() };
  const known = new Map<string, number>(), root = new Wire(data), threads: Wire[] = []; let described = false, total = 0;
  each(root, field => {
    if (field.wire !== 2 && field.number !== 6) throw broken('its outline is unknown');
    if (field.number === 1) { described = metadata(root.inside(field), profile); if (!described) throw broken('it does not say which program it came from'); }
    else if (field.number === 2) { if (threads.length >= profileLimits.threads) throw broken('it has too many threads'); threads.push(root.inside(field)); }
    else if (field.number === 3 || field.number === 4) { const item = entry(field, root); if (item.value) (field.number === 3 ? profile.sources : profile.methodSources).set(item.key, item.wire.text(item.value)); }
    else if (field.number === 6) { ints(field, root, profile.windowIds); if (profile.windowIds.length > profileLimits.windows) throw broken('it has too many time windows'); }
    else if (field.number === 7) { const item = entry(field, root); if (item.value) profile.windows.push(windowOf(item.number | 0, item.wire.inside(item.value))); }
  });
  if (!described) throw broken('it has no description'); if (!threads.length) throw broken('it holds no threads; a health report or a heap summary is another kind of file');
  profile.windows.sort((a, b) => a.id - b.id); const width = Math.max(1, profile.windowIds.length);
  for (const wire of threads) { const thread = threadOf(wire, width, known, profile.methods, count => { if ((total += count) > profileLimits.nodes) throw broken('its call tree is over the inspection limit'); }); if (thread.time > 0) profile.threads.push(thread); }
  profile.threads.sort((a, b) => b.time - a.time); return profile;
}
function windowOf(id: number, wire: Wire): Window { const out: Window = { id, ticks: 0, tps: 0, median: 0, max: 0, players: 0, entities: 0, chunks: 0, duration: 0 }; each(wire, field => { const { number } = field; if (field.wire === 0) { const value = field.value | 0; if (number === 1) out.ticks = value; else if (number === 7) out.players = value; else if (number === 8) out.entities = value; else if (number === 10) out.chunks = value; else if (number === 13) out.duration = value; } else if (field.wire === 1) { const value = wire.double(field); if (number === 4) out.tps = value; else if (number === 5) out.median = value; else if (number === 6) out.max = value; } }); return out; }
/** Settings that change how much work a tick or a frame has. Everything else in the server's files stays unread. */
const settingNames = ['view-distance', 'simulation-distance', 'max-players', 'max-tick-time', 'entity-broadcast-range-percentage', 'sync-chunk-writes', 'network-compression-threshold'];
function metadata(wire: Wire, profile: Profile): boolean {
  let found = false; const sub = (parent: Wire, field: Field, use: (field: Field, wire: Wire) => void) => each(parent.inside(field), use);
  each(wire, field => {
    const { number, value } = field;
    if (field.wire === 0) { if (number === 2) profile.started = value; else if (number === 3) profile.interval = value; else if (number === 11) profile.ended = value; else if (number === 12) profile.ticks = value; else if (number === 15) { const mode = (['execution', 'allocation', 'lock'] as const)[value]; if (!mode) throw broken('it records something PAL does not know'); profile.mode = mode; } else if (number === 16) profile.engine = value === 1 ? 'async' : 'java'; return; }
    if (field.wire !== 2) return;
    if (number === 5) { let type = 0, limit = 0, included = 0; sub(wire, field, item => { if (item.wire !== 0) return; if (item.number === 1) type = item.value; else if (item.number === 3) limit = item.value; else if (item.number === 4) included = item.value; }); if (type === 1) { profile.threshold = limit / 1000; profile.included = included; } }
    else if (number === 7) { found = true; sub(wire, field, (item, inner) => { if (item.wire === 0 && item.number === 1) profile.side = (['server', 'client', 'proxy', 'application'] as const)[item.value] || 'application'; else if (item.wire === 2) { const text = inner.text(item).slice(0, 80); if (item.number === 2) profile.platform = text; else if (item.number === 3) profile.platformVersion = text; else if (item.number === 4) profile.minecraft = text; else if (item.number === 9) profile.spark = text; } }); }
    else if (number === 8) sub(wire, field, (item, inner) => {
      if (item.number === 7 && item.wire === 0) profile.players = item.value; else if (item.wire !== 2) return;
      else if (item.number === 2) { const gc = entry(item, inner); if (gc.value) { let total = 0, average = 0; sub(gc.wire, gc.value, (part, box) => { if (part.number === 1 && part.wire === 0) total = part.value; else if (part.number === 2 && part.wire === 1) average = box.double(part); }); profile.gc.push({ name: gc.key.slice(0, 60), total, average }); } }
      else if (item.number === 4) sub(inner, item, (part, box) => { if (part.number === 2 && part.wire === 1) profile.tps = box.double(part); }); else if (item.number === 5) sub(inner, item, (part, box) => { if (part.wire === 2 && part.number === 1) profile.mspt.last1m = rolling(box.inside(part)); else if (part.wire === 2 && part.number === 2) profile.mspt.last5m = rolling(box.inside(part)); });
      else if (item.number === 8) sub(inner, item, part => { if (part.number === 1 && part.wire === 0) profile.entities = part.value; });
    });
    else if (number === 9) sub(wire, field, (item, inner) => { if (item.wire !== 2) return;
      if (item.number === 1) sub(inner, item, (part, box) => { if (part.number === 4 && part.wire === 2) profile.cpu = box.text(part).trim().slice(0, 100); }); else if (item.number === 2) sub(inner, item, (part, box) => { if (part.number === 1 && part.wire === 2) sub(box, part, pool => { if (pool.number === 2 && pool.wire === 0) profile.memory = pool.value; }); });
      // Launch arguments can hold paths and tokens; only memory and collector options are kept.
      else if (item.number === 6) sub(inner, item, (part, box) => { if (part.wire !== 2) return; if (part.number === 2) profile.java = box.text(part).slice(0, 40); else if (part.number === 4) profile.flags = (box.text(part).match(/(?<=^|\s)-(?:Xm[xsn]\w+|XX:[+-]?[\w]+(?:=\w+)?)(?=\s|$)/g) || []).sort(); }); });
    else if (number === 10) { const item = entry(field, wire); if (item.value) try { const settings = JSON.parse(item.wire.text(item.value)); if (settings && typeof settings === 'object') for (const name of settingNames) if (['string', 'number', 'boolean'].includes(typeof settings[name])) profile.settings[name] = String(settings[name]).slice(0, 40); } catch { /* Not JSON: nothing to compare. */ } }
    else if (number === 13) { const item = entry(field, wire); let version = ''; if (item.value) sub(item.wire, item.value, (part, box) => { if (part.number === 2 && part.wire === 2) version = box.text(part).slice(0, 80); }); if (item.key && profile.mods.size < 5000) profile.mods.set(item.key.slice(0, 128), version); }
  });
  return found;
}
function threadOf(wire: Wire, width: number, known: Map<string, number>, methods: Profile['methods'], charge: (count: number) => void): Thread {
  let name = ''; const own: number[] = [], roots: number[] = [], method: number[] = [], line: number[] = [], times: number[] = [], refs: number[] = [], from: number[] = [0];
  each(wire, field => {
    if (field.number === 1 && field.wire === 2) name = redactText(wire.text(field), 100); else if (field.number === 4) doubles(field, wire, own); else if (field.number === 5) ints(field, wire, roots); else if (field.number === 2) throw broken('it was written by a Spark version from before 1.9'); else if (field.number === 3 && field.wire === 2) {
      charge(1); let owner = '', called = '', desc = '', at = 0; const node = wire.inside(field), start = times.length;
      each(node, item => { if (item.number === 3 && item.wire === 2) owner = node.text(item); else if (item.number === 4 && item.wire === 2) called = node.text(item); else if (item.number === 7 && item.wire === 2) desc = node.text(item); else if (item.number === 6 && item.wire === 0) at = item.value | 0; else if (item.number === 8) doubles(item, node, times); else if (item.number === 9) ints(item, node, refs); else if (item.number === 1 || item.number === 2) throw broken('it was written by a Spark version from before 1.9'); });
      if (times.length - start > width) throw broken('a call has more times than there are time windows'); while (times.length - start < width) times.push(0);
      owner = owner.replace(/\$\$Lambda[$\/.\w]*$/, '$$$$Lambda'); const key = owner + '\0' + called + '\0' + desc; let id = known.get(key); if (id === undefined) { known.set(key, id = methods.length); methods.push({ owner: owner.slice(0, 300), name: called.slice(0, 200), desc: desc.slice(0, 400) }); } method.push(id); line.push(at); from.push(refs.length);
    }
  });
  const count = method.length, parent = new Int32Array(count).fill(-2), order = new Int32Array(count), depth = new Int32Array(count); let filled = 0;
  const claim = (child: number, above: number) => { if (child < 0 || child >= count) throw broken('a call refers to one that does not exist'); if (parent[child] !== -2) throw broken('a call has two callers'); parent[child] = above; order[filled++] = child; if (above >= 0 && (depth[child] = depth[above] + 1) > profileLimits.depth) throw broken('its call tree is too deep'); };
  for (const child of roots) claim(child, -1); for (let at = 0; at < filled; at++) { const node = order[at]; for (let ref = from[node]; ref < from[node + 1]; ref++) claim(refs[ref], node); }
  // Every call has one caller, so whatever was not reached from the top forms a loop.
  if (filled < count) throw broken('its call tree has parts that nothing calls');
  const time = new Float64Array(count), self = new Float64Array(count), all = Float64Array.from(times); for (let node = 0; node < count; node++) { let sum = 0; for (let at = 0; at < width; at++) { const value = all[node * width + at]; if (!Number.isFinite(value) || value < 0) throw broken('it has an impossible time'); sum += value; } time[node] = self[node] = sum; }
  for (let node = 0; node < count; node++) if (parent[node] >= 0) self[parent[node]] -= time[node]; for (let node = 0; node < count; node++) if (self[node] < 0) self[node] = 0;
  let sum = 0; for (const child of roots) sum += time[child]; return { name, time: Math.max(sum, own.reduce((a, b) => a + b, 0)), nodes: { method: Int32Array.from(method), parent, line: Int32Array.from(line), time, self, times: all, order } };
}

// ── What a thread spent its time on ─────────────────────────────────────────────────────────────────
/** Work the game itself is known by. Class names are official ones on every loader but Fabric, where these rows stay empty. */
const kinds: [string, RegExp][] = [
  ['Pathfinding', /^net\.minecraft\.world\.(?:level\.pathfinder|entity\.ai\.navigation)\./], ['Entity AI', /^net\.minecraft\.world\.entity\.(?:ai|schedule)\./], ['Block entities', /^net\.minecraft\.world\.level\.(?:block\.entity\.|chunk\.LevelChunk\$(?:Bound|Rebind)\w*Ticking)/],
  ['World generation', /^net\.minecraft\.(?:world\.level\.(?:levelgen|biome)|data\.worldgen|world\.level\.chunk\.(?:ChunkGenerator|ChunkStatus|status))/], ['Chunk files', /^net\.minecraft\.(?:world\.level\.chunk\.storage|util\.worldupdate|util\.datafix)/], ['Lighting', /^net\.minecraft\.(?:world\.level\.lighting|server\.level\.ThreadedLevelLightEngine)/], ['Chunk loading and tracking', /^net\.minecraft\.server\.level\.(?:ServerChunkCache|ChunkMap|DistanceManager|ChunkHolder|PlayerMap)/],
  ['Scheduled and random ticks', /^net\.minecraft\.world\.ticks\./], ['Resource reload', /^net\.minecraft\.(?:server\.packs\.resources|client\.resources)\./], ['Recipes', /^net\.minecraft\.world\.item\.crafting\./], ['Disk', /^(?:sun\.nio\.ch\.(?:FileDispatcher|FileChannel|Unix\w*File)|java\.io\.(?:FileIn|FileOut|RandomAccess|FileDescriptor))/], ['Locks', /^java\.util\.concurrent\.locks\./], ['Network', /^(?:net\.minecraft\.network|io\.netty)\./], ['Entities', /^net\.minecraft\.(?:world\.entity|server\.level\.ServerPlayer|world\.level\.entity)\b/], ['Rendering', /^(?:net\.minecraft\.client\.renderer|com\.mojang\.blaze3d|org\.lwjgl)\./], ['Interface', /^net\.minecraft\.client\.gui\./],
];
export const waits = (owner: string, name: string) => owner === 'java.util.concurrent.locks.LockSupport' && name.startsWith('park') || /^(?:jdk\.internal\.misc|sun\.misc)\.Unsafe$/.test(owner) && name === 'park' || owner === 'java.lang.Thread' && /^(?:sleep|onSpinWait|yield)/.test(name) || owner === 'java.lang.Object' && /^wait/.test(name) || owner === 'native' && /(?:pthread_cond_(?:timed)?wait|futex|epoll_wait|__poll|clock_nanosleep)/.test(name);
export type Hot = { method: number; inclusive: number; self: number; calls: number };
export type Digest = { thread: Thread; /** Time each call spent working rather than waiting. */ busy: Float64Array; active: number; waiting: number; methods: Map<number, Hot>; kinds: Map<string, number>; /** Time in a mod's own code, and in everything its code called. */ mods: Map<string, { own: number; caused: number }>; gc: number };
export function digest(profile: Profile, thread: Thread, windows?: Set<number>): Digest {
  const { nodes } = thread, count = nodes.method.length, width = Math.max(1, profile.windowIds.length), { methods } = profile, waiting = new Uint8Array(count), kind = new Int8Array(count).fill(-1), blame = new Int32Array(count).fill(-1), names: string[] = [], ids = new Map<string, number>();
  const traits = methods.map(({ owner, name, desc }) => { const from = profile.methodSources.get(`${owner};${name};${desc}`) || profile.sources.get(owner), mod = from && !['minecraft', 'forge', 'neoforge', 'java', 'fabricloader'].includes(from.toLowerCase()) ? from : null; let id = -1; if (mod) { id = ids.get(mod) ?? -1; if (id < 0) { ids.set(mod, id = names.length); names.push(mod); } } return { wait: waits(owner, name), kind: kinds.findIndex(([, pattern]) => pattern.test(owner)), mod: id }; });
  const timeIn = (node: number) => { let sum = 0; for (let at = 0; at < width; at++) if (windows!.has(at)) sum += nodes.times[node * width + at]; return sum; };
  const time = windows ? Float64Array.from({ length: count }, (_, node) => timeIn(node)) : nodes.time, self = windows ? Float64Array.from(time) : nodes.self; if (windows) for (let node = 0; node < count; node++) if (nodes.parent[node] >= 0) self[nodes.parent[node]] -= time[node];
  const out: Digest = { thread, busy: new Float64Array(count), active: 0, waiting: 0, methods: new Map(), kinds: new Map(), mods: new Map(), gc: 0 }, add = (map: Map<string, number>, key: string, value: number) => map.set(key, (map.get(key) || 0) + value);
  // Callers come before what they call, so everything a call inherits is known when it is reached.
  for (let at = 0; at < count; at++) {
    const node = nodes.order[at], up = nodes.parent[node], id = nodes.method[node], trait = traits[id], used = Math.max(0, self[node]);
    waiting[node] = trait.wait || up >= 0 && waiting[up] ? 1 : 0; kind[node] = trait.kind >= 0 ? trait.kind : up >= 0 ? kind[up] : -1; blame[node] = trait.mod >= 0 ? trait.mod : up >= 0 ? blame[up] : -1;
    if (waiting[node]) out.waiting += used; else { out.active += used; out.busy[node] = used; if (kind[node] >= 0) add(out.kinds, kinds[kind[node]][0], used); if (blame[node] >= 0) { const name = names[blame[node]], item = out.mods.get(name) || { own: 0, caused: 0 }; item.caused += used; if (trait.mod >= 0) item.own += used; out.mods.set(name, item); } if (methods[id].owner === 'native' && /GC|gc|Concurrent|Shenandoah|ZGen/.test(methods[id].name)) out.gc += used; }
  }
  for (let at = count - 1; at >= 0; at--) { const node = nodes.order[at], up = nodes.parent[node]; if (up >= 0) out.busy[up] += out.busy[node]; }
  // A method that calls itself counts once: only its outermost call adds to the inclusive time.
  for (let node = 0; node < count; node++) {
    const id = nodes.method[node]; let nested = false; for (let caller = nodes.parent[node]; caller >= 0; caller = nodes.parent[caller]) if (nodes.method[caller] === id) { nested = true; break; }
    let hot = out.methods.get(id); if (!hot) out.methods.set(id, hot = { method: id, inclusive: 0, self: 0, calls: 0 }); if (!nested) hot.inclusive += out.busy[node]; if (!waiting[node]) hot.self += Math.max(0, self[node]); hot.calls++;
  }
  return out;
}
export const serverThread = /^Server thread/, clientThread = /^(?:Render thread|Client thread)/, share = (part: number, whole: number) => whole > 0 ? part / whole * 100 : 0;
const ms = (value: number) => value >= 100 ? value.toFixed(0) : value.toFixed(1), percent = (value: number) => value.toFixed(value < 10 ? 1 : 0) + '%', title = (profile: Profile, id: number) => { const { owner, name } = profile.methods[id]; return `${owner.split('.').at(-1)}.${name}`; };
const seconds = (profile: Profile) => { const windows = profile.windows.reduce((sum, item) => sum + item.duration, 0); return Math.max(0, (profile.ended > profile.started ? profile.ended - profile.started : windows) / 1000); };
/** The call path with the most time, down to where it spreads out. */
export function costliestPath(profile: Profile, { thread: { nodes }, busy }: Digest): { text: string[]; time: number } {
  const below = new Map<number, number[]>(); for (let node = 0; node < nodes.parent.length; node++) { const list = below.get(nodes.parent[node]); if (list) list.push(node); else below.set(nodes.parent[node], [node]); }
  let node = -1; const text: string[] = []; let time = 0; for (let step = 0; step < 200; step++) { const next = (below.get(node) || []).sort((a, b) => busy[b] - busy[a])[0]; if (next === undefined || busy[next] <= 0 || time && busy[next] < time * 0.35) break; time = busy[next]; node = next; text.push(title(profile, nodes.method[next])); } return { text, time };
}

// ── Reading and comparing ───────────────────────────────────────────────────────────────────────────
export type ProfileInput = { target: ReadScope; file?: string; other?: ReadScope; otherFile?: string; thread?: string; drill?: string };
type Read = { profile: Profile; file: string; label: string };
async function readOne(root: ConfinedRoot, file: string | undefined, coverage: CoverageLog, signal: AbortSignal): Promise<Read> {
  const label = folderName(root.path); let rel = root.isFile ? '' : file;
  if (rel === undefined) {
    const identity = await detectIn(root, signal), games = [...new Set([identity.gameRoot || '', ...identity.gameRootChoices || [], 'run'])], found: { path: string; at: number }[] = [];
    for (const game of games) for (const folder of ['config/spark', 'spark', '']) { const path = [game, folder].filter(Boolean).join('/'); try { for (const item of (await root.list(path, signal, 2000)).entries) if (item.kind === 'file' && /\.sparkprofile$/i.test(item.name)) found.push({ path: item.path, at: (await root.identify(item.path, signal)).identity.mtimeMs }); } catch (error) { if (!(error instanceof ReadRefusal)) throw error; } }
    const newest = found.sort((a, b) => b.at - a.at)[0]; if (!newest) throw Object.assign(new Error(`${label} has no saved Spark profile. ${saved}`), { code: 'NO_PROFILE' }); rel = newest.path;
  }
  coverage.seen(); let { data } = await root.bytes(rel, profileLimits.file, signal); if (data[0] === 0x1f && data[1] === 0x8b) try { data = await promisify(gunzip)(data, { maxOutputLength: profileLimits.unpacked }); } catch { throw broken('it is compressed and damaged or too large'); }
  signal.throwIfAborted(); const profile = decodeProfile(data); coverage.read(); return { profile, file: rel || label, label };
}
const threadsOf = (profile: Profile, wanted?: string) => { if (wanted) { const found = profile.threads.filter(thread => thread.name.toLowerCase().includes(wanted.toLowerCase())); if (!found.length) throw Object.assign(new Error(`No thread is named ${wanted}. The largest are ${profile.threads.slice(0, 8).map(item => item.name).join(', ')}.`), { code: 'INVALID_ARGUMENTS' }); return found.slice(0, 2); } const main = profile.threads.filter(thread => serverThread.test(thread.name) || clientThread.test(thread.name)); return main.length ? main.sort((a, b) => Number(serverThread.test(b.name)) - Number(serverThread.test(a.name))).slice(0, 3) : profile.threads.slice(0, 1); };

export async function compareProfiles(context: Context, input: ProfileInput): Promise<AnalysisReport> {
  const { signal, open } = context, report = new Report('mc_compare_profiles'), coverage = new CoverageLog(), root = await open(input.target), first = await readOne(root, input.file, coverage, signal);
  const second = input.other || input.otherFile !== undefined ? await readOne(input.other ? await open(input.other) : root, input.otherFile, coverage, signal) : null, span = (read: Read): Span => ({ target: read.label, path: read.file });
  const sides = second ? [['Before', first], ['After', second]] as const : [['Profile', first]] as const;
  report.table('capture', 'What was recorded', ['', ...sides.map(([name]) => name)], [
    ['File', ...sides.map(([, read]) => read.file)], ...([['Side', p => p.side], ['Game', p => `${p.platform} ${p.platformVersion}, Minecraft ${p.minecraft}`], ['Records', p => p.mode === 'execution' ? `time, every ${p.interval / 1000} ms` : p.mode === 'allocation' ? 'memory requests' : 'waiting for locks'], ['Engine', p => p.engine], ['Length', p => `${seconds(p).toFixed(0)} s`], ['Ticks', p => p.ticks || null], ['Only ticks over', p => p.threshold === null ? null : `${p.threshold} ms (${p.included} kept)`], ['Players', p => p.players], ['Entities', p => p.entities ?? p.windows.at(-1)?.entities ?? null], ['TPS', p => p.tps?.toFixed(1)], ['Tick ms, median', p => p.mspt.last5m && ms(p.mspt.last5m.median)], ['Tick ms, 95th percentile', p => p.mspt.last5m && ms(p.mspt.last5m.p95)], ['Tick ms, longest', p => p.mspt.last5m && ms(p.mspt.last5m.max)], ['Processor', p => p.cpu], ['Java', p => p.java], ['Memory options', p => p.flags.join(' ')], ...settingNames.map(name => [name, (p: Profile) => p.settings[name]] as const)] as [string, (profile: Profile) => string | number | null | undefined][]).map(([name, value]) => [name, ...sides.map(([, read]) => value(read.profile))]).filter(row => row.slice(1).some(cell => cell !== null && cell !== undefined && cell !== '')),
  ]);
  const digests = sides.map(([, read]) => threadsOf(read.profile, input.thread).map(thread => digest(read.profile, thread)));
  for (const [at, [name, read]] of sides.entries()) limitsOf(report, read.profile, second ? name + ': ' : '', digests[at]);
  report.limit('A share says how often a method was seen, not how long one call took.'); report.limit('Java code on the render thread does not show how busy the graphics card is or how many frames were drawn.');
  const { profile } = first, main = digests[0][0]; report.data = { profiles: sides.map(([, read]) => ({ file: read.file, side: read.profile.side, mode: read.profile.mode, startedAt: read.profile.started || null, seconds: seconds(read.profile), ticks: read.profile.ticks, mspt: read.profile.mspt, threshold: read.profile.threshold, threads: read.profile.threads.slice(0, 12).map(thread => ({ name: thread.name, time: thread.time })) })) };
  const drill = (read: Read, list: Digest[]) => { if (!input.drill) return; const wanted = input.drill.toLowerCase(), rows: (string | number)[][] = []; for (const item of list) { const { nodes } = item.thread; for (const node of nodes.order) if (title(read.profile, nodes.method[node]).toLowerCase().includes(wanted) || read.profile.methods[nodes.method[node]].owner.toLowerCase().includes(wanted)) { let covered = false; for (let up = nodes.parent[node]; up >= 0; up = nodes.parent[up]) if (nodes.method[up] === nodes.method[node]) covered = true; if (covered) continue; const path: string[] = []; for (let up = node; up >= 0 && path.length < 14; up = nodes.parent[up]) path.unshift(title(read.profile, nodes.method[up])); rows.push([item.thread.name, ms(item.busy[node]), ms(nodes.self[node]), path.join(' › ')]); } } rows.sort((a, b) => Number(b[1]) - Number(a[1])); report.table('drill', `Calls of ${input.drill}`, ['Thread', 'ms', 'Own ms', 'Called through'], rows.slice(0, 60)); if (!rows.length) report.limit(`No call matches ${input.drill}.`); };

  if (!second) {
    describe(report, first, digests[0], span(first)); drill(first, digests[0]); const active = share(main.active, main.active + main.waiting), top = [...main.mods].sort((a, b) => b[1].caused - a[1].caused)[0], idle = active < 5;
    report.next('Record a second profile of the same place and length after one reversible change, and compare the two.'); if (profile.threshold === null && profile.mspt.last5m && profile.mspt.last5m.max > 100) report.next('Record one with --only-ticks-over 60 to see only the long ticks.');
    return report.finish({ targets: [{ role: 'profile', label: first.label }], coverage: coverage.value, verdict: idle ? 'idle' : profile.mspt.last5m && profile.side === 'server' && profile.mspt.last5m.median > 50 ? 'overloaded' : profile.mspt.last5m && profile.mspt.last5m.max > 100 ? 'spikes' : 'measured', confidence: 'partial', summary: `${main.thread.name} was busy ${percent(active)} of ${seconds(profile).toFixed(0)} s${profile.mspt.last5m ? `; ticks took ${ms(profile.mspt.last5m.median)} ms in the middle and ${ms(profile.mspt.last5m.max)} ms at most` : ''}${top && !idle ? `. The largest mod share is ${top[0]} with ${percent(share(top[1].caused, main.active))}` : ''}.` });
  }

  // Two profiles: what differs besides the change is said before any number.
  const other = second.profile, twin = digests[1].find(item => item.thread.name === main.thread.name) || null, problems: string[] = [], reasons: string[] = [], differ = (a: number | null | undefined, b: number | null | undefined, by: number) => a != null && b != null && Math.max(a, b) > 0 && Math.abs(a - b) / Math.max(a, b) > by;
  if (profile.mode !== other.mode) problems.push(`one records ${profile.mode}, the other ${other.mode}`); if (profile.side !== other.side) problems.push(`one is from a ${profile.side}, the other from a ${other.side}`); if (profile.minecraft !== other.minecraft) problems.push('the game versions differ'); if (profile.threshold !== other.threshold) problems.push('only one of them, or each in another way, left out short ticks'); if (!twin) problems.push(`${main.thread.name} is only in the first`);
  if (profile.platformVersion !== other.platformVersion) reasons.push(`loader ${profile.platformVersion} and ${other.platformVersion}`); if (profile.cpu !== other.cpu) reasons.push('another processor'); if (profile.java !== other.java) reasons.push(`Java ${profile.java} and ${other.java}`); if (profile.flags.join() !== other.flags.join()) reasons.push('other memory options'); if (differ(seconds(profile), seconds(other), 0.34)) reasons.push(`${seconds(profile).toFixed(0)} s and ${seconds(other).toFixed(0)} s recorded`); if (profile.players !== other.players) reasons.push(`${profile.players ?? '?'} and ${other.players ?? '?'} players`);
  if (differ(profile.entities ?? profile.windows.at(-1)?.entities, other.entities ?? other.windows.at(-1)?.entities, 0.2)) reasons.push(`${profile.entities ?? profile.windows.at(-1)?.entities} and ${other.entities ?? other.windows.at(-1)?.entities} entities`); if (differ(profile.windows.at(-1)?.chunks, other.windows.at(-1)?.chunks, 0.2)) reasons.push('another number of loaded chunks'); if (profile.engine !== other.engine || profile.interval !== other.interval) reasons.push('another sampler or interval');
  for (const name of settingNames) if ((profile.settings[name] ?? '') !== (other.settings[name] ?? '')) reasons.push(`${name} ${profile.settings[name] ?? 'not set'} and ${other.settings[name] ?? 'not set'}`);
  const changed = [...new Set([...profile.mods.keys(), ...other.mods.keys()])].filter(id => profile.mods.get(id) !== other.mods.get(id)).sort(); report.table('mods', 'Mods that differ', ['Mod', 'Before', 'After'], changed.slice(0, 300).map(id => [id, profile.mods.get(id) ?? 'not there', other.mods.get(id) ?? 'not there'])); if (changed.length > 1) reasons.push(plural(changed.length, 'different mod')); if (!changed.length && profile.mods.size) report.limit('Both runs name the same mods and versions. A rebuilt file with the same version cannot be told apart here.');
  for (const text of problems) report.add({ rule: 'not-comparable', severity: 'error', confidence: 'verified', title: `The profiles cannot be compared: ${text}`, evidence: [span(first), span(second)], next: 'Record both in the same way.' }); if (reasons.length) report.add({ rule: 'other-differences', severity: 'warning', confidence: 'verified', title: `${plural(reasons.length, 'other difference')} may explain part of the result`, detail: reasons.slice(0, 16).join('; ') + '.', evidence: [span(first), span(second)], next: 'Repeat the later profile with only the one change.' });
  // Times per tick when both counted every tick; otherwise only shares can be set side by side.
  const per = (read: Read) => read.profile.threshold === null && read.profile.ticks > 0 && serverThread.test(main.thread.name) && read.profile.mode === 'execution' ? read.profile.ticks : 0, absolute = per(first) > 0 && per(second) > 0, unit = absolute ? 'ms per tick' : '% of active time';
  let verdict = 'not_comparable', headline = `${folderName(first.file)} and ${folderName(second.file)} were recorded in different ways, so no result is given.`;
  if (twin && !problems.length) {
    const measure = (value: number, item: Digest, read: Read) => absolute ? value / per(read) : share(value, item.active), before = (value: number) => measure(value, main, first), after = (value: number) => measure(value, twin, second), show = (value: number) => absolute ? value.toFixed(3) : value.toFixed(2);
    const byName = (read: Read, item: Digest) => new Map([...item.methods.values()].map(hot => { const { owner, name, desc } = read.profile.methods[hot.method]; return [`${owner}.${name}${desc}`, hot]; })), a = byName(first, main), b = byName(second, twin), rows = [...new Set([...a.keys(), ...b.keys()])].map(key => { const old = before(a.get(key)?.inclusive || 0), now = after(b.get(key)?.inclusive || 0); return { key: key.replace(/\(.*$/, ''), old, now, self: [before(a.get(key)?.self || 0), after(b.get(key)?.self || 0)] }; }).filter(row => !waits(row.key.slice(0, row.key.lastIndexOf('.')), row.key.slice(row.key.lastIndexOf('.') + 1)));
    report.table('methods', `Methods that changed most on ${main.thread.name} (${unit})`, ['Method', 'Before', 'After', 'Change', 'Own before', 'Own after'], rows.sort((x, y) => Math.abs(y.now - y.old) - Math.abs(x.now - x.old)).slice(0, 80).map(row => [row.key, show(row.old), show(row.now), (row.now > row.old ? '+' : '') + show(row.now - row.old), show(row.self[0]), show(row.self[1])]));
    const mods = [...new Set([...main.mods.keys(), ...twin.mods.keys()])].map(id => ({ id, old: before(main.mods.get(id)?.caused || 0), now: after(twin.mods.get(id)?.caused || 0) })).sort((x, y) => Math.abs(y.now - y.old) - Math.abs(x.now - x.old)); report.table('byMod', `By mod on ${main.thread.name} (${unit})`, ['Mod', 'Before', 'After', 'Change'], mods.slice(0, 60).map(row => [row.id, show(row.old), show(row.now), (row.now > row.old ? '+' : '') + show(row.now - row.old)]));
    const kindNames = [...new Set([...main.kinds.keys(), ...twin.kinds.keys()])]; report.table('kinds', `By kind of work (${unit})`, ['Work', 'Before', 'After'], kindNames.map(name => [name, before(main.kinds.get(name) || 0), after(twin.kinds.get(name) || 0)] as const).sort((x, y) => Math.max(y[1], y[2]) - Math.max(x[1], x[2])).map(([name, old, now]) => [name, show(old), show(now)]));
    const middle = profile.mspt.last5m && other.mspt.last5m ? [profile.mspt.last5m, other.mspt.last5m] as const : null, load = [absolute ? main.active / per(first) : share(main.active, main.active + main.waiting), absolute ? twin.active / per(second) : share(twin.active, twin.active + twin.waiting)], drop = (x: number, y: number) => x > 0 ? (y - x) / x : 0, moves = [drop(load[0], load[1]), ...(middle ? [drop(middle[0].median, middle[1].median)] : [])];
    verdict = moves.every(move => move < -0.1) ? 'faster' : moves.every(move => move > 0.1) ? 'slower' : 'no_clear_change'; const signed = (value: number) => `${value > 0 ? '+' : ''}${(value * 100).toFixed(0)}%`;
    headline = `${{ faster: 'Less', slower: 'More', no_clear_change: 'About the same' }[verdict]} work on ${main.thread.name}: ${load.map(value => absolute ? value.toFixed(2) + ' ms per tick' : percent(value) + ' busy').join(' before, ')} after (${signed(moves[0])})${middle ? `; median tick ${ms(middle[0].median)} and ${ms(middle[1].median)} ms, 95th percentile ${ms(middle[0].p95)} and ${ms(middle[1].p95)} ms` : ''}.`;
    if (reasons.length) report.limit('With other differences between the two runs, the change is not proven to come from the mod.'); if (middle) report.limit('Spark keeps the tick times of the last five minutes before the end, which can include time outside the recording.');
    for (const row of mods.slice(0, 6)) if (Math.abs(row.now - row.old) >= (absolute ? 0.25 : 2)) report.add({ rule: row.now > row.old ? 'mod-costs-more' : 'mod-costs-less', severity: row.now > row.old ? 'warning' : 'info', confidence: reasons.length ? 'possible' : 'likely', title: `${row.id}: ${show(row.old)} before and ${show(row.now)} ${unit} after`, evidence: [span(first), span(second)] });
  }
  drill(second, digests[1]); report.next('Repeat both recordings once. A difference that stays is more than chance.');
  return report.finish({ targets: [{ role: 'before', label: first.label }, { role: 'after', label: second.label }], coverage: coverage.value, verdict, confidence: verdict === 'not_comparable' ? 'unknown' : 'partial', summary: headline });
}

function limitsOf(report: Report, profile: Profile, prefix: string, digests: Digest[]) {
  if (profile.threshold !== null) { report.limit(`${prefix}Only ticks over ${profile.threshold} ms were kept (${profile.included} of ${profile.ticks}), so this shows what long ticks do, not how common they are.`); const median = profile.mspt.last5m?.median; if (median && median < profile.threshold / 2 && profile.included! > profile.ticks * 0.1) report.limit(`${prefix}Most ticks took about ${ms(median)} ms, yet many passed the filter. Spark measures a tick here with its pause, so normal ticks are among them.`); }
  if (!profile.mspt.last5m) report.limit(`${prefix}No tick times were recorded, so nothing is said about long ticks.`); else report.limit(`${prefix}The file holds the median, the 95th percentile and the longest tick. The 99th percentile is not recorded.`);
  if (profile.mode !== 'execution') report.limit(`${prefix}This profile counts ${profile.mode === 'allocation' ? 'memory requests, not time' : 'waiting for locks, not work'}.`); if (seconds(profile) < 20) report.limit(`${prefix}It is shorter than 20 seconds, so chance has a large part in every share.`);
  if (!profile.sources.size) report.limit(`${prefix}The file does not say which mod a class belongs to.`); if (profile.side === 'client' && !digests.some(item => serverThread.test(item.thread.name)) && profile.threads.some(thread => clientThread.test(thread.name))) report.limit(`${prefix}Only the client was recorded; the server’s part is not in it.`);
  const samples = profile.interval > 0 && profile.mode === 'execution' ? digests[0].active / (profile.interval / 1000) : Infinity; if (samples < 500) report.limit(`${prefix}Only about ${Math.round(samples)} samples show active work.`);
}
function describe(report: Report, read: Read, digests: Digest[], evidence: Span) {
  const { profile } = read, whole = profile.threads.reduce((sum, thread) => sum + thread.time, 0);
  report.table('threads', 'Threads', ['Thread', 'Recorded ms', 'Active', 'Share of all threads'], profile.threads.slice(0, 40).map((thread, at) => { const item = digests.find(found => found.thread === thread) || (at < 12 ? digest(profile, thread) : null); return [thread.name, ms(thread.time), item && percent(share(item.active, item.active + item.waiting)), percent(share(thread.time, whole))]; }));
  for (const item of digests) {
    const { thread } = item, name = thread.name, id = digests.length > 1 ? ' on ' + name : '', part = (value: number) => percent(share(value, item.active)), sure = item.active > 0; if (!sure) continue;
    const hot = [...item.methods.values()].filter(row => !waits(profile.methods[row.method].owner, profile.methods[row.method].name)), mod = (row: Hot) => { const { owner, name: called, desc } = profile.methods[row.method]; return profile.methodSources.get(`${owner};${called};${desc}`) || profile.sources.get(owner) || (isPlatform(owner.replaceAll('.', '/')) ? 'the game or a library' : null); };
    report.table('self:' + name, `Methods with the most time of their own${id}`, ['Method', 'Own ms', 'Share', 'With what it calls, ms', 'From'], hot.toSorted((a, b) => b.self - a.self).filter(row => row.self > 0).slice(0, 40).map(row => [`${profile.methods[row.method].owner}.${profile.methods[row.method].name}`, ms(row.self), part(row.self), ms(row.inclusive), mod(row)]));
    report.table('kinds:' + name, `Kinds of work${id}`, ['Work', 'ms', 'Share of active time'], [...item.kinds].sort((a, b) => b[1] - a[1]).map(([kind, value]) => [kind, ms(value), part(value)]));
    const mods = [...item.mods].sort((a, b) => b[1].caused - a[1].caused); report.table('mods:' + name, `Mods${id}`, ['Mod', 'Own code, ms', 'With what it calls, ms', 'Share of active time'], mods.slice(0, 80).map(([mod, value]) => [mod, ms(value.own), ms(value.caused), part(value.caused)]));
    const path = costliestPath(profile, item); if (path.text.length) report.table('path:' + name, `Costliest call path${id}`, ['Step', 'Method'], path.text.slice(0, 80).map((text, at) => [at + 1, text]));
    for (const [mod, value] of mods.slice(0, 5)) if (share(value.caused, item.active) >= 5) { const best = hot.filter(row => profile.sources.get(profile.methods[row.method].owner) === mod).sort((a, b) => b.inclusive - a.inclusive)[0]; report.add({ rule: 'mod-share', severity: share(value.caused, item.active) >= 25 ? 'warning' : 'info', confidence: 'likely', title: `${mod} accounts for ${part(value.caused)} of the active time on ${name}`, detail: `${ms(value.own)} ms in its own code, ${ms(value.caused)} ms with the game code it called.${best ? ` Its largest entry is ${title(profile, best.method)} with ${ms(best.inclusive)} ms.` : ''}`, evidence: [evidence], next: `Look at the calls of ${best ? title(profile, best.method) : mod} with drill.` }); }
    for (const [kind, value] of [...item.kinds].sort((a, b) => b[1] - a[1]).slice(0, 3)) if (share(value, item.active) >= 20) report.add({ rule: 'work-share', severity: 'info', confidence: 'likely', title: `${kind} takes ${part(value)} of the active time on ${name}`, evidence: [evidence] }); if (share(item.gc, item.active) >= 5) report.add({ rule: 'garbage-collection', severity: 'warning', confidence: 'possible', title: `Memory clean-up shows in ${part(item.gc)} of the samples on ${name}`, evidence: [evidence] });
  }
  const { windows, windowIds } = profile, server = digests.find(item => serverThread.test(item.thread.name)); report.table('windows', 'Minute by minute', ['Window', 'Ticks', 'TPS', 'Median tick ms', 'Longest tick ms', 'Entities', 'Chunks'], windows.map((item, at) => [at + 1, item.ticks, item.tps.toFixed(1), ms(item.median), ms(item.max), item.entities, item.chunks]));
  // The minutes with the longest ticks against the calm ones, when there are both.
  if (server && windows.length >= 3) { const middle = windows.map(item => item.max).sort((a, b) => a - b)[Math.floor(windows.length / 2)], bad = windows.filter(item => item.max > Math.max(50, middle * 2)), of = (list: Window[]) => new Set(list.map(item => windowIds.indexOf(item.id)).filter(at => at >= 0)); if (bad.length && bad.length < windows.length) { const slow = digest(profile, server.thread, of(bad)), calm = digest(profile, server.thread, of(windows.filter(item => !bad.includes(item)))), rows = [...slow.methods.values()].map(row => ({ row, slow: share(row.inclusive, slow.active), calm: share(calm.methods.get(row.method)?.inclusive || 0, calm.active) })).filter(item => item.slow - item.calm >= 2 && !waits(profile.methods[item.row.method].owner, profile.methods[item.row.method].name)).sort((a, b) => b.slow - b.calm - a.slow + a.calm); report.table('spikes', 'What minutes with long ticks have more of (share of active time)', ['Method', 'Minutes with long ticks', 'Other minutes'], rows.slice(0, 40).map(item => [`${profile.methods[item.row.method].owner}.${profile.methods[item.row.method].name}`, percent(item.slow), percent(item.calm)])); report.limit('A minute with one long tick also holds about 1200 normal ones, so the comparison only points a direction.'); } }
}
