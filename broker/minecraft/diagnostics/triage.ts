/** MC-06: one run of the game, read from its own files into a timeline and ranked causes. */
import { installedIds } from '../dependencies.ts';
import { detectIn } from '../detect.ts';
import { Classpath } from '../jvm-index.ts';
import { readProject } from '../modules.ts';
import type { Context } from '../operations.ts';
import { gameRootOf } from '../parity.ts';
import { ConfinedRoot, CoverageLog, ReadRefusal, type ReadScope } from '../reader.ts';
import { redactText } from '../redact.ts';
import { plural, quote, Report } from '../report.ts';
import type { AnalysisReport, Span } from '../types.ts';
import { folderName, installedView, sourceFolders, type InstalledView } from '../workspace.ts';
import { collectCauses, countOf, skippedData, type Cause, type Scene } from './causes.ts';
import { readLogDocument, type Launch, type LogDocument, type LogEventKind } from './ingest.ts';

export type RunFile = { path: string; kind: 'log' | 'debug' | 'crash_report' | 'java_crash'; size: number; at: number };
/** The files a game leaves about its runs, newest first. */
export async function listRuns(root: ConfinedRoot, game: string, coverage: CoverageLog, signal?: AbortSignal): Promise<RunFile[]> {
  const at = (name: string) => game ? game + '/' + name : name, out: RunFile[] = [];
  root.ask(at('logs'), at('crash-reports'));
  const look = async (folder: string, kindOf: (name: string) => RunFile['kind'] | null) => {
    let listed; try { listed = await root.list(folder, signal, 4000); } catch (error) { if (!(error instanceof ReadRefusal)) throw error; if (error.code !== 'missing' && error.code !== 'not-a-folder') coverage.failed(folder, error); return; }
    if (listed.truncated) coverage.omit(1, 'folder-too-large');
    for (const entry of listed.entries) { const kind = entry.kind === 'file' && kindOf(entry.name); if (kind) try { const { identity } = await root.identify(entry.path, signal); out.push({ path: entry.path, kind, size: identity.size, at: identity.mtimeMs }); } catch (error) { if (!(error instanceof ReadRefusal)) throw error; coverage.failed(entry.path, error); } }
  };
  await look(at('logs'), name => /^debug(?:-\d+)?\.log(?:\.gz)?$/.test(name) ? 'debug' : /^(?:latest\.log|\d{4}-\d\d-\d\d-\d+\.log\.gz)$/.test(name) ? 'log' : null);
  await look(at('crash-reports'), name => /^crash-.*\.txt$/.test(name) ? 'crash_report' : null);
  await look(game, name => /^hs_err_pid\d+\.log$/.test(name) ? 'java_crash' : null);
  return out.sort((a, b) => b.at - a.at);
}

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** When a launch began, from its first time stamp. A stamp without a date belongs to the last day before the file was finished. */
export function startOf(launch: Pick<Launch, 'started'>, finished: number): number | null {
  const full = /^(\d{1,2})([A-Z][a-z]{2})(\d{4}) (\d\d):(\d\d):(\d\d)/.exec(launch.started || ''); if (full && months.includes(full[2])) return new Date(+full[3], months.indexOf(full[2]), +full[1], +full[4], +full[5], +full[6]).getTime();
  const clock = /^(\d\d):(\d\d):(\d\d)/.exec(launch.started || ''); if (!clock) return null; const day = new Date(finished); day.setHours(+clock[1], +clock[2], +clock[3], 0); return day.getTime() > finished + 1000 ? day.getTime() - 86_400_000 : day.getTime();
}

export type TriageInput = { target: ReadScope; mod?: ReadScope; file?: string; launch?: number; gameRoot?: string };
const stageOf: Partial<Record<LogEventKind, string>> = { dependency: 'Dependency', mixin: 'Mixin', registry: 'Registry', linkage: 'Missing code', network: 'Network', reload: 'Data', watchdog: 'Stall', memory: 'Memory', load: 'Loading', crash: 'Crash', ready: 'Ready', exit: 'Stopped' };
/** Every start prints these. */
const harmless = /is missing mods\.toml file|you can ignore this message/;
export async function triageRun(context: Context, input: TriageInput): Promise<AnalysisReport> {
  const { index, signal, open } = context, report = new Report('mc_triage_run'), coverage = new CoverageLog(), root = await open(input.target), label = folderName(root.path), alone = root.isFile;
  const identity = alone ? null : await detectIn(root, signal);
  let game = ''; if (identity) if (input.gameRoot !== undefined || identity.kind === 'modpack_instance') game = await gameRootOf(root, identity, input.gameRoot, signal); else for (const place of ['run', 'runs/client', 'runs/server']) if (await root.isFolder(place + '/logs', signal) || await root.isFolder(place + '/crash-reports', signal)) { game = place; break; }
  const files = alone ? [] : await listRuns(root, game, coverage, signal), inside = (name: string) => game && !files.some(file => file.path === name) ? game + '/' + name : name;
  const done = (verdict: string, summary: string) => report.finish({ targets: [{ role: 'instance', label }], verdict, summary, coverage: coverage.value, confidence: 'unknown' });

  // Which file. Only one asked for by name is read when it is not the newest run.
  let chosen: string, asked = alone || input.file !== undefined; const byKind = (kind: RunFile['kind']) => files.filter(file => file.kind === kind), latest = files.find(file => /(?:^|\/)latest\.log$/.test(file.path));
  if (alone) chosen = ''; else if (input.file !== undefined) { chosen = inside(input.file); if (!/\.(?:log|txt)(?:\.gz)?$/i.test(chosen)) throw Object.assign(new Error('Choose a log or a crash report.'), { code: 'INVALID_ARGUMENTS' }); }
  else { const newest = latest || byKind('log')[0] || byKind('crash_report')[0]; if (!newest) { report.limit(`${label} has no logs or crash reports.`); report.next('Start the game once, or name a log file.'); return done('nothing_to_read', `No log or crash report was found in ${label}.`); } chosen = newest.path; }
  const name = (path: string) => path || label, read = async (path: string) => { coverage.seen(); const { document } = await readLogDocument(root, path, { signal }); coverage.read(); for (const text of document.limitations) report.limit(`${name(path)}: ${text}.`); return document; };
  let main: LogDocument; try { main = await read(chosen); } catch (error) { if (!(error instanceof ReadRefusal)) throw error; coverage.failed(name(chosen), error); report.limit(`${name(chosen)} could not be read: ${error.message}`); return done('unreadable', `${name(chosen)} could not be read.`); }
  if (input.launch !== undefined && !main.launches[input.launch]) throw Object.assign(new Error(`${name(chosen)} has ${plural(main.launches.length, 'launch', 'launches')}, numbered from 0.`), { code: 'INVALID_ARGUMENTS' });
  const launch = main.launches[input.launch ?? main.launches.length - 1] as Launch | undefined; if (!launch) { report.limit(`${name(chosen)} is empty.`); return done('nothing_to_read', `${name(chosen)} is empty.`); }

  // The crash report of the same launch, when the log is what was read.
  const start = startOf(launch, main.mtimeMs), next = main.launches[launch.index + 1], end = next ? startOf(next, main.mtimeMs) ?? main.mtimeMs : main.mtimeMs; let crash: LogDocument | null = null, other: RunFile | null = null;
  if (main.kind === 'log' && !alone && !/debug/.test(chosen)) for (const item of byKind('crash_report').slice(0, 1).concat(byKind('crash_report').slice(1).filter(file => start !== null && file.at >= start && file.at <= end + 60_000).slice(0, 1))) {
    if (start !== null && item.at >= start - 1000 && item.at <= end + 60_000) { crash ??= await read(item.path).catch(error => { if (!(error instanceof ReadRefusal)) throw error; coverage.failed(item.path, error); return null; }); } else if (!crash) other = item;
  }
  if (other && !crash) report.limit(`${other.path} belongs to ${start !== null && other.at < start ? 'an earlier' : 'another'} launch and was not used as evidence for this one.`);

  // What is installed now, and whether that is still what ran.
  let pack: InstalledView | null = null, classpath: Classpath | null = null; const ran = crash || main, finished = Math.max(main.mtimeMs, crash?.mtimeMs || 0);
  if (identity?.kind === 'modpack_instance') try { pack = await installedView(index, root, { gameRoot: input.gameRoot }, coverage, signal); } catch (error: any) { signal.throwIfAborted(); if (!error?.code) throw error; report.limit(`The installed mods could not be read: ${error.message}`); }
  if (pack) { classpath = new Classpath(index, new Map(), signal); for (const jar of pack.jars) try { await classpath.add(pack.root, jar.rel, jar.meta.sha256, jar.meta.primaryModId || jar.meta.fileName); } catch (error) { coverage.failed(jar.rel, error); } }
  else report.limit('No installed mods were found beside this file, so its statements were not compared with real files.');
  const installed = pack && installedIds(pack), loaded = { ...launch.mods, ...ran.launches[0] && crash ? crash.launches[0].mods : {} }, changed = pack ? pack.jars.filter(jar => jar.meta.mtimeMs > finished + 1000).map(jar => jar.meta.fileName) : [];
  const moved = installed ? Object.entries(loaded).flatMap(([id, item]) => { const copies = installed.get(id)?.filter(copy => !copy.embedded && copy.version) || [], now = copies[0]; return now?.version && item.version && !copies.some(copy => copy.version === item.version) ? [[id, item.version, now.version, item.line] as const] : []; }) : [];
  if (changed.length) report.limit(`${plural(changed.length, 'mod file')} changed after this run (${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ', …' : ''}), so a new run may behave differently.`);

  try {
    const scene = (document: LogDocument, of: Launch): Scene => ({ index, signal, document, launch: { ...of, loader: of.loader === 'unknown' ? launch.loader : of.loader, mcVersion: of.mcVersion || launch.mcVersion, mods: loaded }, pack, installed, classpath });
    const found: { cause: Cause; document: LogDocument }[] = []; if (crash) for (const cause of await collectCauses(scene(crash, crash.launches[0]))) found.push({ cause, document: crash });
    for (const cause of await collectCauses(scene(main, launch))) { const same = found.find(item => item.cause.title === cause.title || item.cause.kind === cause.kind && item.cause.line !== null && item.document !== main && main.exceptions.some(group => crash!.exceptions.some(twin => twin.signature.split('\n')[0] === group.signature.split('\n')[0] && twin.chain.at(-1)!.message === group.chain.at(-1)!.message && group.chain.some(part => part.line === cause.line)))); if (same) { same.cause.fatal ||= cause.fatal; continue; } found.push({ cause: crash ? { ...cause, fatal: cause.fatal && cause.kind === 'dependency' } : cause, document: main }); }
    const java = !alone && byKind('java_crash').find(file => start !== null && file.at >= start && file.at <= end + 120_000); if (java) { const native = await nativeCrash(root, java, signal); if (native) found.unshift({ cause: native, document: { ...main, file: java.path } }); }
    const fatal = found.filter(item => item.cause.fatal), mild = found.filter(item => !item.cause.fatal), sources = input.mod ? await projectSources(await open(input.mod), signal) : null;
    for (const [list, severity] of [[fatal.slice(0, 40), 'error'], [mild.slice(0, 60), 'warning']] as const) for (const { cause, document } of list) {
      const spans: Span[] = [{ target: label, path: name(document.file), ...(cause.line !== null ? { line: cause.line } : {}) }, ...cause.spans]; if (sources) spans.push(...await sources.spans(cause));
      report.add({ rule: cause.rule, severity, confidence: cause.confidence, title: quote(cause.title, 300) + countOf(cause.count), detail: [...cause.detail, ...cause.against.map(text => 'Against this: ' + text)].join(' ') || undefined, evidence: spans, next: cause.next || undefined, subject: cause.kind + ':' + cause.title });
    }
    if (mild.length > 60) report.limit(`${mild.length - 60} further problems that did not end the run were left out.`);
    for (const item of skippedData(main, launch).slice(0, 20)) report.add({ rule: 'data-skipped', severity: 'info', confidence: 'verified', title: `${item.space === 'unknown' ? 'Data files' : item.space}: ${plural(item.count, 'file')} skipped while loading data`, detail: quote(item.text, 240), evidence: [{ target: label, path: name(main.file), ...(item.line !== null ? { line: item.line } : {}) }], subject: 'data:' + item.space });

    const known = (value: string | null | undefined) => value || null, rows: [number, (string | number | null)[]][] = [];
    if (launch.line !== null) rows.push([launch.line, [launch.started, 'Start', [launch.loader !== 'unknown' && launch.loader, launch.loaderVersion, launch.mcVersion && 'Minecraft ' + launch.mcVersion, launch.side !== 'unknown' && launch.side].filter(Boolean).join(' '), launch.line]]);
    const seen = new Map<string, number>(); for (const event of main.events) if (event.launch === launch.index && event.line !== null && stageOf[event.kind] && !harmless.test(event.text)) { const times = (seen.get(event.kind) || 0) + 1; seen.set(event.kind, times); if (times <= 8) rows.push([event.line, [event.time, stageOf[event.kind]!, event.text, event.line]]); }
    for (const [kind, times] of seen) if (times > 8) report.limit(`The timeline shows 8 of ${times} ${stageOf[kind as LogEventKind]!.toLowerCase()} lines.`);
    report.table('timeline', 'Timeline', ['Time', 'What', 'Text', 'Line'], rows.sort((a, b) => a[0] - b[0]).slice(0, 120).map(([, row]) => row));
    report.table('causes', 'Causes in order', ['Rank', 'Ended the run', 'Kind', 'Mod', 'How it was tied to the mod', 'What', 'File', 'Line'], [...fatal, ...mild].slice(0, 100).map(({ cause, document }, at) => [at + 1, cause.fatal ? 'yes' : 'no', cause.kind, cause.mods.join(', ') || null, { named: 'named by the loader', frame: 'its code is on the stack', mixin: 'its mixin is involved', hint: 'only a hint', none: null }[cause.basis], cause.title, name(document.file), cause.line]));
    report.table('launches', 'Launches in this file', ['Number', 'Started', 'Line', 'Loader', 'Minecraft', 'Side', 'Reached the game', 'Read'], main.launches.map(item => [item.index, item.started, item.line, [item.loader, item.loaderVersion].filter(Boolean).join(' '), item.mcVersion, item.side, item.ready ? 'yes' : 'no', item === launch ? 'yes' : 'no']));
    report.table('versions', 'Mods that changed since', ['Mod', 'In this run', 'Installed now', 'Line'], moved.slice(0, 200).map(row => [...row]));
    report.table('files', 'Logs and crash reports', ['File', 'Kind', 'Size', 'Written', 'Used'], files.slice(0, 60).map(file => [file.path, file.kind.replace('_', ' '), file.size, new Date(file.at).toISOString(), file.path === main.file || file.path === crash?.file ? 'yes' : 'no']));
    if (files.some(file => file.kind === 'debug') && !/debug/.test(chosen)) report.limit('debug.log exists and was not read. Name it as the file to read it.');
    const first = fatal[0]?.cause, stopped = !!first || !!crash || main.kind === 'crash_report' || main.events.some(event => event.launch === launch.index && event.kind === 'crash');
    if (first?.next) report.next(first.next); if (moved.length || changed.length) report.next('Start the instance once more, so the log describes the files installed now.'); if (first && !input.mod) report.next('Name the mod’s project to link its stack frames to source lines.');
    report.data = { file: name(main.file), report: crash?.file || (main.kind === 'crash_report' ? name(main.file) : null), launch: launch.index, startedAt: start, finishedAt: finished, loader: known(launch.loader === 'unknown' ? ran.launches[0]?.loader : launch.loader), mcVersion: known(launch.mcVersion || ran.launches[0]?.mcVersion || pack?.mcVersion), ready: launch.ready, stale: moved.length > 0 || changed.length > 0, details: (crash || main).report?.details || {}, asked };
    const place = crash ? `${name(main.file)} and ${name(crash.file)}` : name(main.file), rivals = fatal.length - 1;
    return report.finish({ targets: [{ role: 'instance', label }, ...(input.mod ? [{ role: 'project', label: folderName(input.mod.path) }] : [])], coverage: coverage.value, verdict: first ? first.confidence === 'possible' ? 'cause_unclear' : 'cause_found' : stopped ? 'cause_unclear' : 'no_failure', confidence: moved.length || changed.length ? 'partial' : undefined,
      summary: first ? `${quote(first.title, 260)}.${rivals > 0 ? ` ${plural(rivals, 'other possible cause')} also stopped this run.` : ''} From ${place}.` : stopped ? `This run ended early, and ${place} does not say why.` : `This run shows no crash${launch.ready ? ' and reached the game' : ''}${mild.length ? `; ${plural(mild.length, 'problem')} did not stop it` : ''}. From ${place}.` });
  } finally { await classpath?.close(); }
}

/** The head of a Java crash file: which native library failed. */
async function nativeCrash(root: ConfinedRoot, file: RunFile, signal: AbortSignal): Promise<Cause | null> {
  const text = await root.optional(file.path, 4 * 1024 * 1024, signal); if (!text) return null; const lines = text.split('\n', 60), what = lines.map(line => /^#\s+(SIG\w+|EXCEPTION_\w+|Internal Error|There is insufficient memory)[^\n]*/.exec(line)?.[1]).find(Boolean), at = lines.findIndex(line => /Problematic frame/.test(line)), frame = at >= 0 ? redactText(lines[at + 1].replace(/^#\s*/, ''), 200) : null, library = frame && /\[([^\]+]+)/.exec(frame)?.[1];
  const graphics = library && /nvoglv|atio|amdvlk|ig\d|libGLX|libnvidia|radeonsi|libgallium/i.test(library);
  return { kind: 'native', rule: 'java-crashed', fatal: true, mods: [], basis: 'none', confidence: frame ? 'likely' : 'possible', title: /insufficient memory/.test(what || '') ? 'Java could not get memory from the computer' : `Java itself crashed${library ? ` in ${library}` : ''}`, detail: [what, frame, graphics && 'That library belongs to the graphics driver.'].filter((item): item is string => !!item), against: [], next: graphics ? 'Try the same steps with another driver version and without shaders.' : 'Try the same steps with another Java build of the same version.', line: at >= 0 ? at + 2 : 1, count: 1, frames: [], spans: [] };
}
/** Links stack frames of the user's own mod to the lines of their project. */
async function projectSources(root: ConfinedRoot, signal: AbortSignal) {
  const project = await readProject(root, { signal }), folders = sourceFolders(project.modules), known = new Map<string, string | null>();
  const locate = async (className: string, file: string) => { const key = className.replace(/\$.*$/, ''); if (!known.has(key)) { let found: string | null = null; const parts = key.split('.').slice(0, -1).join('/'); for (const folder of folders) { const path = `${folder}/${parts ? parts + '/' : ''}${file}`; if (await root.kind(path, signal) === 'file') { found = path; break; } } known.set(key, found); } return known.get(key)!; };
  return { spans: async (cause: Cause): Promise<Span[]> => { const out: Span[] = []; for (const frame of cause.frames.slice(0, 6)) { const at = /^([\w$-]+\.(?:java|kt)):(\d+)/.exec(frame.at), path = at && await locate(frame.className, at[1]); if (path) out.push({ target: folderName(root.path), path, line: Number(at![2]), member: `${frame.className}.${frame.method}` }); } return out; } };
}
