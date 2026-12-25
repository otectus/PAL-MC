/**
 * Reads game logs and crash reports into launches, load tables and exception groups. The file is streamed in
 * order, every observation keeps its line and byte offset, and what was not read is part of the result. Lines
 * are only ever interpreted here: nothing in a log starts an action.
 */
import type { FileHandle } from 'node:fs/promises';
import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { ConfinedRoot, readRange, ReadRefusal, type FileIdentity } from '../reader.ts';
import { redactText } from '../redact.ts';
import type { LoaderKind } from '../types.ts';

export const logLimits = { whole: 64 * 1024 * 1024, head: 16 * 1024 * 1024, tail: 40 * 1024 * 1024, unpacked: 96 * 1024 * 1024, groups: 400, frames: 60, line: 8192 } as const;
export type Frame = { className: string; method: string; at: string; module: string | null; moduleVersion: string | null; jar: string | null; mixins: string[] };
export type Throwable = { type: string; message: string; line: number | null; frames: Frame[]; frameCount: number; truncated: boolean; /** In a list of suppressed exceptions: the cause of the one before it. */ nested?: true };
export type ExceptionGroup = { /** The mod whose loading failed with it, as the crash report says. */ modId?: string; time: string | null; line: number | null; offset: number; launch: number; level: string | null; thread: string | null; logger: string | null; summary: string; chain: Throwable[]; suppressed: Throwable[]; count: number; lastLine: number | null; signature: string };
export type LogEvent = { time: string | null; line: number | null; offset: number; launch: number; kind: LogEventKind; level: string | null; thread: string | null; text: string; ids: string[] };
export type LogEventKind = 'dependency' | 'mixin' | 'registry' | 'linkage' | 'network' | 'reload' | 'watchdog' | 'memory' | 'load' | 'crash' | 'ready' | 'exit';
/** A mod a crash report lists as not loaded, with the loader's own words. */
export type LoadFailure = { modId: string; file: string | null; version: string | null; message: string; line: number | null; group: ExceptionGroup | null };
export type Unmet = { by: string; needs: string; range: string; found: string | null; line: number | null };
export type Launch = { index: number; started: string | null; unmet: Unmet[]; line: number | null; offset: number; loader: LoaderKind; loaderVersion: string | null; mcVersion: string | null; side: 'client' | 'server' | 'unknown'; javaVersion: string | null; mods: Record<string, { version: string | null; line: number | null; file: string | null; status: string | null }>; failed: { modId: string; line: number | null; reason: string }[]; ready: boolean };
export type LogDocument = {
  file: string; kind: 'log' | 'crash_report'; size: number; mtimeMs: number; identity: { dev: string; ino: string; size: number; ctimeNs: string };
  lines: number; complete: boolean; limitations: string[]; launches: Launch[]; exceptions: ExceptionGroup[]; events: LogEvent[]; report: CrashSummary | null;
};
export type CrashSummary = { description: string | null; time: string | null; details: Record<string, string>; suspected: { modId: string; version: string | null; line: number | null }[]; failures: LoadFailure[] };
type Line = { text: string; line: number | null; offset: number };

const unfinished = 'The last line has no end, so the file may still be written to';
/** Streams a file as lines in batches. A file over the limit yields its start and end, and says so. */
async function* logLines(handle: FileHandle, identity: FileIdentity, gz: boolean, note: (text: string) => void, signal?: AbortSignal): AsyncGenerator<Line[]> {
  let source: Buffer | null = null, size = identity.size;
  if (gz) {
    if (size > 32 * 1024 * 1024) throw new ReadRefusal('too-large', '');
    try { source = await promisify(gunzip)(await readRange(handle, 0, size, signal), { maxOutputLength: logLimits.unpacked }); } catch (error: any) { signal?.throwIfAborted(); throw error instanceof ReadRefusal ? error : new ReadRefusal('unreadable', '', error?.code === 'ERR_BUFFER_TOO_LARGE' ? 'The compressed log is larger than the inspection limit' : 'The compressed log is damaged'); }
    size = source.length;
  }
  const ranges: [number, number][] = size <= logLimits.whole ? [[0, size]] : [[0, logLimits.head], [size - logLimits.tail, size]];
  if (ranges.length > 1) note(`${Math.round((size - logLimits.head - logLimits.tail) / 1024 / 1024)} MiB in the middle of the file were not read`);
  let line: number | null = 1, replaced = 0;
  for (const [index, [from, to]] of ranges.entries()) {
    if (index) line = null;
    let carry = Buffer.alloc(0), base = from, skipping = index > 0;
    for (let position = from; position < to;) {
      signal?.throwIfAborted();
      const length = Math.min(1024 * 1024, to - position), chunk: Buffer = source ? source.subarray(position, position + length) : await readRange(handle, position, length, signal);
      const data: Buffer = carry.length ? Buffer.concat([carry, chunk]) : chunk, batch: Line[] = [];
      let start = 0;
      for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
        if (skipping) skipping = false;
        else {
          const text = data.subarray(start, Math.min(end, start + logLimits.line)).toString('utf8').replace(/\r$/, '');
          if (text.includes('\ufffd')) replaced++;
          batch.push({ text, line, offset: base + start });
        }
        if (line !== null) line++; start = end + 1;
      }
      carry = Buffer.from(data.subarray(start)); base += start; position += length;
      // A single line without an end is kept only up to the line limit.
      if (carry.length > 1024 * 1024) { batch.push({ text: carry.subarray(0, logLimits.line).toString('utf8'), line, offset: base }); base += carry.length; carry = Buffer.alloc(0); skipping = true; }
      yield batch;
      await new Promise(resolve => setImmediate(resolve));
    }
    if (carry.length) { yield [{ text: carry.subarray(0, logLimits.line).toString('utf8'), line, offset: base }]; if (index === ranges.length - 1) note(unfinished); }
  }
  if (replaced) note(`${replaced} line${replaced === 1 ? '' : 's'} contained bytes that are not valid text`);
}

const header = /^\[([^\]]{4,40})\]\s*\[([^\]/]*(?:\/[^\]/]*)*?)\/([A-Z]+)\](?:\s*\[([^\]]*)\])?\s*:?\s?(.*)$/, bareHeader = /^\[([^\]/]+)\/([A-Z]+)\](?:\s*\[([^\]]*)\])?\s*:?\s?(.*)$/;
const throwable = /^(\s*)(?:(Caused by|Suppressed)(?: \d+)?: |Exception message: )?((?:[A-Za-z_$][\w$]*\.)+[\w$]*(?:Exception|Error|Throwable|Failure|Crash|Death|Interrupt)[\w$]*)(?::\s?(.*))?$/;
const frameLine = /^\s*at ((?:(?:LAYER )?[^\s(]*\/)?)([\w$.<>]+)\.([\w$<>-]+)\(([^)]*)\)(.*)$/;
export function parseFrame(text: string): Frame | null {
  const match = frameLine.exec(text); if (!match) return null;
  // "TRANSFORMER/runic@1.2.0/com.example.Thing" names the module, which is the mod that owns the class.
  const owner = /([A-Za-z][\w.-]*)@([^/]*)\/$/.exec(match[1]), jar = /~?\[([^\]!%]+?\.jar)[^\]]*\]/.exec(match[5]);
  const mixins = [...match[5].matchAll(/pl:mixin:APP:([\w.\-$]+\.json):([\w.$]+)/g)].map(item => item[1] + ':' + item[2]);
  return { className: match[2], method: match[3], at: match[4].slice(0, 120), module: owner?.[1] || null, moduleVersion: owner?.[2] || null, jar: jar?.[1] || null, mixins };
}
const eventKinds: [LogEventKind, RegExp][] = [
  ['dependency', /Missing or unsupported mandatory dependencies|Mod ID: '|Could not resolve dependencies|Incompatible mods? (?:found|set)|requires (?:version |any version of|\{?[\w-]+\}?.*? or (?:above|later))|Missing mods?:|Duplicate mods? found|Mod resolution (?:failed|encountered)|\brequires\b.*\bmissing\b|Currently, .* is (?:not installed|missing)|depends on .*(?:missing|not (?:installed|present|found))|\b(?:is|was) missing\b|\bnot installed\b/i],
  ['mixin', /Mixin apply (?:for mod \S+ )?failed|MixinApplyError|InjectionError|InvalidInjectionException|MixinTransformerError|MixinPreProcessorException|Critical injection failure|@Mixin target .* was not found|Error loading class: .*mixin|refmap/i],
  ['memory', /OutOfMemoryError|Java heap space|GC overhead limit|unable to create (?:new )?native thread/i],
  ['watchdog', /A single server tick took|ServerHangWatchdog|Watching Server|Considering it to be crashed/i],
  ['registry', /Registry (?:Object not present|is already frozen|remapping failed)|Missing registry|Unbound values in registry|Failed to (?:load|parse) registr|duplicate (?:id|registration)|Registration of .* failed/i],
  ['linkage', /NoClassDefFoundError|ClassNotFoundException|NoSuchMethodError|NoSuchFieldError|AbstractMethodError|IncompatibleClassChangeError|IllegalAccessError|invalid dist (?:CLIENT|DEDICATED_SERVER)/],
  ['network', /DecoderException|EncoderException|Failed to (?:decode|encode) packet|Payload .* (?:may not be sent|is unknown)|unregistered (?:channel|payload)|Badly compressed packet|Failed to synchronize registry|Incompatible (?:client|server)/i],
  ['reload', /Couldn't (?:parse|load) (?:data file|element|tag|advancements?|loot|recipe|function)|Parsing error loading (?:recipe|loot|advancement)|Failed to reload data packs|Couldn't load tag|Failed to load (?:model|texture|datapack)|Unknown (?:registry key|recipe serializer)/i],
  ['crash', /---- Minecraft Crash Report ----|Preparing crash report|This crash report has been saved to|Encountered an unexpected exception|Game crashed! Crash report saved to|Failed to start the minecraft server|Unreported exception thrown/i],
  ['ready', /Done \([\d.,]+s\)!|Sound engine started|Created: \d+x\d+x\d+ minecraft:textures\/atlas\/blocks|Backend library: LWJGL/],
  ['exit', /^Stopping!|Stopping (?:the )?server|Process exited/i],
];
const bad = /\b(?:missing|not (?:installed|found|present|loaded)|fail(?:ed|ure|s)?|could ?n[o']t|cannot|unable|unsupported|incompatible|requires?|error|exception|crash(?:ed)?|disabled|conflict|duplicate|\[MISSING\])\b/i;
const token = (id: string) => new RegExp(`(?<![A-Za-z0-9_.-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-]|\\.\\w)`, 'i');
const newLaunch = (index: number, at: Line): Launch => ({ index, started: null, unmet: [], line: at.line, offset: at.offset, loader: 'unknown', loaderVersion: null, mcVersion: null, side: 'unknown', javaVersion: null, mods: {}, failed: [], ready: false });

export class LogParser {
  readonly launches: Launch[] = []; readonly exceptions: ExceptionGroup[] = []; readonly events: LogEvent[] = [];
  readonly report: CrashSummary = { description: null, time: null, details: {}, suspected: [], failures: [] };
  readonly mentions: { modId: string; line: number | null; offset: number; launch: number; negative: boolean; version: string | null }[] = [];
  readonly omitted = { exceptions: 0, events: 0 };
  crashReport = false; lines = 0;
  private readonly watch: { id: string; pattern: RegExp; version: RegExp }[];
  private time: string | null = null; private failure: LoadFailure | null = null; private wording = false; private suspects = false; private level: string | null = null; private thread: string | null = null; private logger: string | null = null;
  private open: ExceptionGroup | null = null; private current: Throwable | null = null; private indent = 0; private list = false; private summary = ''; private readonly seen = new Map<string, ExceptionGroup>();
  constructor(watch: string[] = []) { this.watch = watch.map(id => ({ id, pattern: token(id), version: new RegExp(`(?<![\\w.-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:@|[:\\s/-]+(?:version\\s+)?)v?(\\d+\\.\\d+[\\w.+-]*)`, 'i') })); }

  private get launch() { return this.launches[this.launches.length - 1]; }
  feed(batch: Line[]) { for (const line of batch) this.one(line); }
  finish() { this.close(); }

  private one(at: Line) {
    this.lines++;
    if (!this.launch) this.launches.push(newLaunch(0, at));
    const match = header.exec(at.text), bare = match ? null : bareHeader.exec(at.text), text = match ? match[5] : bare ? bare[4] : at.text;
    if (match || bare) {
      this.close(); this.list = false;
      this.time = match ? match[1].slice(0, 40) : null; if (this.launch.started === null) this.launch.started = this.time; this.thread = match ? match[2] : bare![1]; this.level = match ? match[3] : bare![2]; this.logger = (match ? match[4] : bare![3]) || null; this.summary = text;
      this.boundary(text, at);
    } else if (this.continuation(at)) return;
    this.interpret(text, at, !!(match || bare));
  }
  private boundary(text: string, at: Line) {
    const start = /ModLauncher running: args \[(.*)|^Loading Minecraft (\S+) with (Fabric|Quilt) Loader (\S+)|^Starting FancyModLoader version (\S+)/.exec(text);
    if (!start) return;
    if (this.launch.line !== at.line || Object.keys(this.launch.mods).length) { if (this.launch.loader !== 'unknown' || Object.keys(this.launch.mods).length || this.events.length || this.mentions.length || this.lines > 3) this.launches.push(newLaunch(this.launches.length, at)); }
    const launch = this.launch;
    if (start[2]) { launch.mcVersion = start[2]; launch.loader = start[3].toLowerCase() as LoaderKind; launch.loaderVersion = start[4]; }
    else if (start[5]) { launch.loader = 'neoforge'; launch.loaderVersion = null; }
    else {
      const args = start[1].split(/,\s*/), value = (name: string) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1]?.replace(/\]$/, '') || null : null; }, target = value('--launchTarget') || '';
      const neo = value('--fml.neoForgeVersion'), forge = value('--fml.forgeVersion');
      launch.loader = neo ? 'neoforge' : forge ? 'forge' : 'unknown'; launch.loaderVersion = neo || forge; launch.mcVersion = value('--fml.mcVersion');
      launch.side = /server/i.test(target) ? 'server' : /client/i.test(target) ? 'client' : 'unknown';
    }
  }
  /** The parts of a crash report: suspected mods, and mods whose loading failed. True when the line needs no further reading. */
  private section(text: string, at: Line): boolean {
    const title = /^-- (.+) --\s*$/.exec(text);
    if (title) {
      const mod = /^(?:MOD|Mod loading (?:issue|error)(?: for)?:?) ([\w.-]+)$/i.exec(title[1]); this.wording = false; this.suspects = false;
      this.failure = mod && this.report.failures.length < 200 ? { modId: mod[1].toLowerCase(), file: null, version: null, message: '', line: at.line, group: null } : null; if (this.failure) this.report.failures.push(this.failure); return true;
    }
    if (/^Suspected Mods?:/.test(text)) { this.suspects = true; return true; }
    if (this.suspects) { const found = /^\t[^\t].*\(([a-z][\w-]*)\), Version: (\S+)/.exec(text); if (found) { if (this.report.suspected.length < 20) this.report.suspected.push({ modId: found[1], version: found[2], line: at.line }); return true; } if (/^\t\t/.test(text)) return true; this.suspects = false; }
    const { failure } = this; if (!failure) return false; const field = /^\t([A-Z][\w ]+): ?(.*)$/.exec(text);
    if (field) { this.wording = field[1] === 'Failure message'; const name = field[1].toLowerCase(), value = field[2].trim(); if (name === 'mod file') failure.file = value.split(/[\\/]/).at(-1)!.slice(0, 200) || null; else if (name === 'mod version') failure.version = value.slice(0, 80) || null; else if (this.wording) failure.message = redactText(value, 400); return name !== 'exception message'; }
    if (this.wording && text.trim() && failure.message.length < 900) { failure.message += '\n' + redactText(text.trim(), 300); return true; } return false;
  }
  private load(id: string, version: string | null, at: Line, file: string | null = null, status: string | null = null) {
    const mods = this.launch.mods, name = id.toLowerCase(); if (Object.keys(mods).length > 4000) return;
    if (!Object.hasOwn(mods, name) || (!mods[name].version && version)) mods[name] = { version: version && /[$<]/.test(version) ? null : version, line: at.line, file, status };
  }
  private interpret(text: string, at: Line, headed: boolean) {
    const launch = this.launch;
    const java = /\bjava version (\d[\w.+-]*)/i.exec(text) || /^\s*Java Version: (\d[\w.+-]*)/.exec(text); if (java) launch.javaVersion ??= java[1];
    if (/Starting minecraft server version (\S+)/i.test(text)) { launch.mcVersion ??= /version (\S+)/i.exec(text)![1]; if (/DEDICATED|Starting minecraft server/i.test(text) && launch.side === 'unknown') launch.side = 'server'; }
    if (this.thread && /^(?:Render thread|Client thread)$/.test(this.thread) && launch.side === 'unknown') launch.side = 'client';
    // Load tables: Fabric's list, FML's discovery lines, and the mod table of a crash report.
    if (/Loading \d+ mods?:/.test(text)) { this.list = true; for (const item of text.replace(/^.*?mods?:/, '').split(',')) { const found = /^\s*([a-z][\w-]*)[@ ]([\w.+-]+)\s*$/.exec(item); if (found) this.load(found[1], found[2], at); } return; }
    if (this.list && !headed) { const item = /^[\s|\\-]+([a-z][\w-]*)(?: ([^\s]+))?(?: via .*)?$/.exec(text); if (item) { this.load(item[1], item[2] || null, at); return; } this.list = false; }
    const found = /Found valid mod file (\S+) with \{([^}]*)\} mods - versions \{([^}]*)\}/.exec(text);
    if (found) { const ids = found[2].split(','), versions = found[3].split(','); ids.forEach((id, index) => { if (id.trim()) this.load(id.trim(), versions[index]?.trim() || null, at, found[1]); }); return; }
    const loaded = /\bLoaded mod (?:file )?['"{]?([a-z][\w-]*)['"}]?(?:@| version |:\s?|\s+)v?(\d[\w.+-]*)/.exec(text); if (loaded && !bad.test(text)) this.load(loaded[1], loaded[2], at);
    const row = /^\s*\|?\s*([^|]+?\.jar)\s*\|([^|]+)\|\s*([a-z][\w-]*)\s*\|\s*([^|]+?)\s*\|\s*([A-Za-z_]+)?/.exec(text); if (row) { this.load(row[3], row[4], at, row[1].trim(), row[5] || null); return; }
    // FML prints one line per unmet dependency.
    const unmet = /Mod ID: '([^']+)', Requested by: '([^']+)', Expected range: '([^']*)', Actual version: '([^']*)'/.exec(text);
    if (unmet) { launch.unmet.push({ by: unmet[2].toLowerCase(), needs: unmet[1].toLowerCase(), range: unmet[3], found: /MISSING|null/i.test(unmet[4]) ? null : unmet[4], line: at.line }); launch.failed.push({ modId: unmet[2].toLowerCase(), line: at.line, reason: `needs ${unmet[1]} ${unmet[3]}, found ${unmet[4]}` }); }
    if (/---- Minecraft Crash Report ----/.test(text)) this.crashReport = true;
    if (this.crashReport && !headed) {
      if (this.section(text, at)) return;
      const field = /^(?:\t| {0,4})?([A-Z][\w ()/.-]{2,40}): (.*)$/.exec(text);
      if (field) { if (field[1] === 'Description') this.report.description = redactText(field[2], 200); else if (field[1] === 'Time') this.report.time = field[2].slice(0, 40);
        else if (['Minecraft Version', 'Java Version', 'Memory', 'JVM Flags', 'ModLauncher', 'FML', 'Forge', 'NeoForge', 'Type', 'Entity Type', 'Block location', 'Is Modded', 'CPUs', 'Graphics card #0 name', 'Processor Name'].includes(field[1])) this.report.details[field[1]] = redactText(field[2], 160);
        if (field[1] === 'Minecraft Version') launch.mcVersion ??= field[2].trim(); if (field[1] === 'Type') launch.side = /server/i.test(field[2]) && !/client/i.test(field[2]) ? 'server' : 'client';
        if (field[1] === 'FML' || field[1] === 'Forge') { const version = /(\d+\.\d+[\w.]*)/.exec(field[2]); if (version && launch.loader === 'unknown' && field[1] === 'Forge') { launch.loader = 'forge'; launch.loaderVersion = version[1]; } } if (field[1] === 'NeoForge') { launch.loader = 'neoforge'; launch.loaderVersion = field[2].trim().slice(0, 40); } }
    }
    for (const item of this.watch) if (item.pattern.test(text)) {
      const negative = bad.test(text), version = item.version.exec(text)?.[1] || null;
      if (this.mentions.length < 400) this.mentions.push({ modId: item.id, line: at.line, offset: at.offset, launch: launch.index, negative, version });
      if (negative && launch.failed.length < 200 && !unmet) launch.failed.push({ modId: item.id.toLowerCase(), line: at.line, reason: redactText(text, 200) });
    }
    if (/\[CHAT\]|<[A-Za-z0-9_]{3,16}> /.test(text)) return;
    for (const [kind, pattern] of eventKinds) if (pattern.test(text)) {
      if (kind === 'ready' && !this.crashReport) launch.ready = true;
      if (kind === 'reload' && this.level === 'INFO') break;
      if (this.events.length >= 2000) this.omitted.events++;
      else this.events.push({ time: this.time, line: at.line, offset: at.offset, launch: launch.index, kind, level: this.level, thread: this.thread && redactText(this.thread, 60), text: redactText(text, 300), ids: ids(text) });
      break;
    }
  }
  /** Exception text that belongs to the header line before it. Returns true when the line was used up. */
  private continuation(at: Line): boolean {
    // The words of a loading failure repeat the exception that follows them.
    if (this.wording && /^\t\t/.test(at.text)) return false;
    if (this.crashReport && this.current && (!at.text.trim() || /^-{2,}|^A detailed walkthrough/.test(at.text))) { this.close(); return false; }
    const frame = this.current ? parseFrame(at.text) : null;
    if (frame) { this.current!.frameCount++; if (this.current!.frames.length < logLimits.frames) this.current!.frames.push(frame); return true; }
    const more = this.current && /^\s*\.\.\. (\d+) more/.exec(at.text); if (more) { this.current!.frameCount += Number(more[1]); return true; }
    const start = throwable.exec(at.text);
    if (!start) { if (this.current && at.text.trim() && !this.current.frames.length && this.current.message.length < 1500 && !/^(?:-- |A detailed walkthrough|Stacktrace:)/.test(at.text)) { this.current.message += '\n' + redactText(at.text, 300); return !/requires|missing/i.test(at.text); } if (at.text.trim() && this.current?.frames.length) this.close(); return false; }
    const item: Throwable = { type: start[3], message: redactText(start[4] || '', 600), line: at.line, frames: [], frameCount: 0, truncated: false };
    if (start[2] && this.open) { if (start[2] === 'Suppressed') { this.open.suppressed.push(item); this.indent = start[1].length; } else if (start[1].length && start[1].length >= this.indent && this.open.suppressed.length) { item.nested = true; this.open.suppressed.push(item); } else this.open.chain.push(item); }
    else if (this.failure?.group) { this.close(); this.open = this.failure.group; this.open.chain.push(item); }
    else { this.close(); this.open = { ...(this.failure ? { modId: this.failure.modId } : {}), time: this.time, line: at.line, offset: at.offset, launch: this.launch.index, level: this.level, thread: this.thread && redactText(this.thread, 60), logger: this.logger && redactText(this.logger, 120), summary: redactText(this.summary, 240), chain: [item], suppressed: [], count: 1, lastLine: at.line, signature: '' }; }
    if (this.failure) this.failure.group = this.open;
    this.current = item;
    this.interpret(at.text.trim(), at, false);
    return true;
  }
  private close() {
    const group = this.open; this.open = null; this.current = null; this.indent = 0;
    if (!group) return; const again = this.exceptions.includes(group);
    group.signature = group.chain.map(item => item.type + '|' + item.frames.slice(0, 5).map(frame => frame.className + '.' + frame.method).join('>')).join('\n') + '\n' + group.launch;
    const same = this.seen.get(group.signature); if (again || same === group) { this.seen.set(group.signature, group); return; }
    if (same) { same.count++; same.lastLine = group.line; return; }
    if (this.exceptions.length >= logLimits.groups) { this.omitted.exceptions++; return; }
    this.seen.set(group.signature, group); this.exceptions.push(group);
  }
}
function ids(text: string): string[] {
  const out = new Set<string>();
  for (const match of text.matchAll(/(?:Mod ID: '|Requested by: '|from mod |mod ['"{]|for mod |Mod )([a-z][a-z0-9_-]{1,63})\b/g)) out.add(match[1]);
  return [...out].slice(0, 12);
}

/** Parses one log or crash report below a confined root. A file that changes while it is read is refused. */
export async function readLogDocument(root: ConfinedRoot, rel: string, options: { watch?: string[]; signal?: AbortSignal } = {}): Promise<{ document: LogDocument; parser: LogParser }> {
  const { signal } = options;
  // A live log grows while it is read, so the first length is a snapshot and only a shorter or replaced file is an error.
  const found = await root.locate(rel, signal);
  try {
    if (found.kind !== 'file') throw new ReadRefusal('not-a-file', rel);
    const limitations: string[] = [], note = (text: string) => { if (!limitations.includes(text)) limitations.push(text); }, parser = new LogParser(options.watch);
    root.budget.charge(Math.min(found.identity.size, logLimits.whole), rel);
    for await (const batch of logLines(found.handle, found.identity, rel.endsWith('.gz'), note, signal)) parser.feed(batch);
    parser.finish();
    const now = await root.identify(rel, signal).catch(error => { signal?.throwIfAborted(); return null; });
    if (!now || now.identity.ino !== found.identity.ino) note('The file was rotated or replaced while it was being read');
    else if (now.identity.size > found.identity.size) note('The file grew while it was being read; newer lines are not included');
    else if (now.identity.size < found.identity.size) throw new ReadRefusal('changed', rel);
    const last = parser.exceptions.at(-1); if (last && !last.chain.at(-1)!.frames.length && !/ModLoadingCrashException|LoadingFailedException/.test(last.chain.at(-1)!.type)) note('The last exception has no stack trace, so its cause may be cut off');
    if (parser.omitted.exceptions) note(`${parser.omitted.exceptions} further distinct exceptions were not kept`); if (parser.omitted.events) note(`${parser.omitted.events} further events were not kept`);
    // A crash report normally ends without a line break; only a log that still grows does the same.
    const { dev, ino, size, ctimeNs } = found.identity; if (parser.crashReport && limitations.includes(unfinished)) limitations.splice(limitations.indexOf(unfinished), 1);
    return { parser, document: { file: rel, kind: parser.crashReport && /crash-/.test(rel) ? 'crash_report' : 'log', size: found.identity.size, mtimeMs: found.identity.mtimeMs, identity: { dev, ino, size, ctimeNs }, lines: parser.lines, complete: !limitations.length, limitations, launches: parser.launches, exceptions: parser.exceptions, events: parser.events, report: parser.crashReport ? parser.report : null } };
  } finally { await found.handle.close(); }
}
