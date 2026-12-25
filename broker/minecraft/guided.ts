/**
 * The five starting questions of Minecraft work, each answered from one or two deeper analyses.
 *
 * A question adds no evidence of its own: it runs the analyses, keeps their full reports, and puts together a short
 * answer with a few ranked blockers and one next check. It says “yes” only where every part of the answer was shown,
 * and names what is still open otherwise. Nothing here builds, writes or publishes.
 */
import { z } from 'zod';
import type { TargetAccess } from './access.ts';
import type { Coverage } from './reader.ts';
import { plural, quote, Report } from './report.ts';
import { editionName, type ReleaseEdition } from './release/manifest.ts';
import type { AnalysisReport, Finding, ParityReport, Span } from './types.ts';
import type { MatrixRow } from './dependencies.ts';

export type GuidedStep = { tool: string; title: string; verdict: string; summary: string; reportId: string };
/** Runs one listed operation on targets that are already authorized, and keeps its full report. */
export type StepRunner = (name: string, targets: Record<string, TargetAccess>, args: Record<string, unknown>) => Promise<{ title: string; payload: any; reportId: string }>;
type Targets = Record<string, TargetAccess>;

/** How many findings of an analysis the short answer repeats. The rest stay in the kept report. */
const repeated = 6;
const rank = { error: 0, warning: 1, info: 2 } as const, certainty = { verified: 0, likely: 1, possible: 2 } as const, label = (access: TargetAccess) => access.scope.path.split('/').at(-1) || access.scope.path;

class Answer {
  readonly report: Report; readonly steps: GuidedStep[] = []; private coverage: Coverage | undefined; private partial = false;
  private readonly run: StepRunner; private readonly targets: Targets;
  constructor(operation: string, targets: Targets, run: StepRunner) { this.report = new Report(operation); this.run = run; this.targets = targets; }
  async step<T = AnalysisReport>(name: string, targets: Targets, args: Record<string, unknown>): Promise<T> {
    const given = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined)), { title, payload, reportId } = await this.run(name, targets, given);
    this.steps.push({ tool: name, title, verdict: String(payload.verdict || ''), summary: quote(String(payload.summary || ''), 500), reportId });
    if (payload.confidence !== 'verified') this.partial = true; if (payload.coverage && (!this.coverage || !payload.coverage.complete)) this.coverage = payload.coverage; return payload;
  }
  /** Repeats the findings that weigh most, so the answer can be read on its own. */
  repeat(from: AnalysisReport, wanted: (finding: Finding) => boolean = finding => finding.severity !== 'info', most = repeated) {
    const list = from.findings.filter(wanted).sort((a, b) => rank[a.severity] - rank[b.severity] || certainty[a.confidence] - certainty[b.confidence]);
    for (const { fingerprint: _own, ...finding } of list.slice(0, most)) this.report.add(finding); if (list.length > most) this.report.limit(`${plural(list.length - most, 'further point')} ${list.length - most === 1 ? 'is' : 'are'} in the full report of “${this.steps.at(-1)!.title}”.`); return list.length;
  }
  /** Where a limitation of a step matters for the answer, it is said here too. */
  limits(from: { limitations?: string[] }, most = 4) { for (const text of (from.limitations || []).slice(0, most)) this.report.limit(text); }
  finish(verdict: string, summary: string, data: Record<string, unknown> = {}): AnalysisReport {
    this.report.data = { ...data, steps: this.steps, observed: { at: Date.now(), targets: Object.entries(this.targets).map(([role, access]) => ({ role, label: label(access) })) } };
    return this.report.finish({ targets: Object.entries(this.targets).map(([role, access]) => ({ role: role === 'mod' ? 'project' : role === 'pack' || role === 'target' ? 'instance' : role, label: label(access) })), verdict, summary, coverage: this.coverage, ...(this.partial ? { confidence: 'partial' as const } : {}) });
  }
}

// ---------- “Is my fix actually installed?” ----------
export async function askInstalled(run: StepRunner, targets: Targets, args: any): Promise<AnalysisReport> {
  const answer = new Answer('mc_ask_installed', targets, run), { report } = answer, { modId, module, loader, gameRoot } = args, parity = await answer.step<ParityReport>('mc_check_parity', { mod: targets.mod, pack: targets.pack }, { modId, module, loader, gameRoot });
  const checks = parity.checks!, installed = parity.installedArtifacts, built = parity.builtArtifacts[0], wanted: string | null = modId || parity.modId, pack = label(targets.pack), project = label(targets.mod);
  const at = (path: string, root: TargetAccess) => path.startsWith(root.scope.path + '/') ? path.slice(root.scope.path.length + 1) : path.split('/').at(-1)!;
  const spans: Span[] = [...(built ? [{ target: project, path: at(built.path, targets.mod), digest: built.sha256 }] : []), ...installed.slice(0, 6).map(item => ({ target: pack, path: at(item.path, targets.pack), digest: item.sha256 }))];
  // An answer about another mod must never read as an answer about the one that was asked for.
  const same = (id: string) => id.toLowerCase() === wanted?.toLowerCase(), other = !!wanted && (!!parity.modId && !same(parity.modId) || installed.some(item => item.modIds.length > 0 && !item.modIds.some(same)) || !!built && built.modIds.length > 0 && !built.modIds.some(same)), wrongEdition = !!module && parity.builtArtifacts.length > 0 && parity.builtArtifacts.every(item => item.module && item.module !== module);
  report.table('answer', 'The answer in parts', ['Question', 'Answer', 'Rests on'], [
    ['Which mod was compared', parity.modId, wanted ? other ? `Asked for ${wanted}` : 'As asked' : 'The project builds one mod'], ['Is the installed file a build of this project', checks.installedMatchesBuild.result, checks.installedMatchesBuild.reason], ['Was that build made from the current source', checks.buildMatchesSource.result, checks.buildMatchesSource.reason], ['Did the newest launch load it', checks.launchLoaded.result, checks.launchLoaded.reason],
  ]);
  report.table('files', 'Files compared', ['Where', 'File', 'Version', 'SHA-256', 'Written'], [...parity.builtArtifacts.slice(0, 4).map(item => ['built', at(item.path, targets.mod), item.version, item.sha256, new Date(item.mtimeMs).toISOString()]), ...installed.slice(0, 6).map(item => ['installed', at(item.path, targets.pack), item.version, item.sha256, new Date(item.mtimeMs).toISOString()])]);
  for (const note of parity.notes.slice(0, 6)) report.limit(note); report.limit('A log names mod versions, not files, so it cannot show which of two files with the same version ran.');
  const say = (verdict: string, summary: string, next: string, finding?: { rule: string; severity: 'error' | 'warning'; title: string; detail?: string }) => { if (finding) report.add({ ...finding, confidence: 'verified', evidence: spans, next }); report.next(next); return answer.finish(verdict, summary, { modId: parity.modId, asked: modId || null, positive: verdict === 'installed_and_loaded', checks, parity: parity.verdict, ...(parity.choices ? { choices: parity.choices } : {}) }); };
  if (parity.verdict === 'selection_required') return say('choose_mod', `This cannot be answered yet: ${parity.summary}`, `Ask again with one mod ID${parity.choices?.length ? `: ${[...new Set(parity.choices.map(item => item.modId))].slice(0, 6).join(', ')}` : ''}.`);
  if (other || wrongEdition) return say('other_mod', `No answer for ${wrongEdition && !other ? module : wanted}: the files that were found belong to ${wrongEdition && !other ? parity.builtArtifacts.map(item => item.module).join(', ') : [...new Set([parity.modId, ...installed.flatMap(item => item.modIds)])].filter((id): id is string => !!id && !same(id)).join(', ') || 'another mod'}.`, `Choose the project that builds ${wanted}, or the mod ID this project really has.`, { rule: 'asked-mod-differs', severity: 'error', title: wrongEdition && !other ? `The compared build is from another module than ${module}` : `The match is ${parity.modId || 'another mod'}, not ${wanted}` });
  const name = wanted || project;
  if (parity.verdict === 'unbuilt') return say('not_built', `Not shown: ${name} has no built file to compare. ${parity.summary}`, 'Build it with mc_gradle_run, install that file, and ask again.', { rule: 'not-built', severity: 'error', title: `${name} has no built file` });
  if (parity.verdict === 'duplicate_mod_id') return say('no', `No clear answer: ${parity.summary}`, `Keep one file of ${name} in the instance’s mods folder.`, { rule: 'installed-twice', severity: 'error', title: `${name} is installed ${installed.length} times` });
  if (checks.installedMatchesBuild.result === 'no') return say('no', `No. ${parity.summary}`, installed.length ? `Replace ${installed[0].fileName} in ${pack} with ${built.fileName}, start the game once, and ask again.` : `Put ${built.fileName} into the mods folder of ${pack}, start the game once, and ask again.`, { rule: installed.length ? 'other-build-installed' : 'not-installed', severity: 'error', title: installed.length ? `${pack} has another build of ${name}` : `${name} is not installed in ${pack}`, detail: parity.summary });
  if (checks.installedMatchesBuild.result === 'unknown') return say('unproven', `Not shown: ${checks.installedMatchesBuild.reason}`, 'Make the file readable or name the instance’s game folder, then ask again.', { rule: 'installed-unknown', severity: 'warning', title: `It is not established which file of ${name} is installed` });
  if (checks.buildMatchesSource.result === 'no') return say('no', `No. The installed file is a build of this project, but the source changed after it was made.`, 'Build the current source with mc_gradle_run, install that file, and ask again.', { rule: 'build-is-older', severity: 'error', title: `The installed build of ${name} is older than its source`, detail: checks.buildMatchesSource.reason });
  if (checks.launchLoaded.result === 'no') return say('not_loaded', `Installed, but the newest launch did not load it: ${checks.launchLoaded.reason}`, 'Ask what caused the crash, for the newest log of this instance.', { rule: 'launch-without-it', severity: 'error', title: `The newest launch did not load the installed ${name}`, detail: checks.launchLoaded.reason });
  if (checks.buildMatchesSource.result === 'unknown') return say('unproven', `The installed file is your newest build, but it is not established that this build contains the fix: ${checks.buildMatchesSource.reason}`, 'Build the current source once with mc_gradle_run. PAL then knows which source the file came from.', { rule: 'source-of-build-unknown', severity: 'warning', title: `Nothing links the installed ${name} to the current source` });
  if (checks.launchLoaded.result === 'unknown') return say('not_started_yet', `Installed and built from the current source. It has not been shown to run: ${checks.launchLoaded.reason}`, 'Start the instance once and ask again.', { rule: 'not-started', severity: 'warning', title: `No launch since then shows ${name}` });
  return say('installed_and_loaded', `Yes. ${pack} has the build of the current source of ${name}${built.version ? ` (${built.version})` : ''}, and its newest launch loaded that version.`, 'Repeat the steps that used to fail in the game. This answer is about files and loading, not about whether the fix works.');
}

// ---------- “Does the port behave the same?” ----------
/** Areas by how badly an unnoticed difference hurts, with where a difference would show. */
const areas: Record<string, { weight: number; client: string; server: string; joined: string }> = {
  'Network': { weight: 0, client: 'open the screen or use the feature once', server: 'start it without client classes', joined: 'send every payload from a separate client, also one that should be refused' },
  'Saved data': { weight: 1, client: 'save, leave and reopen a world', server: 'stop and start with the same world', joined: 'log out and in again, and die once' },
  'Item state': { weight: 2, client: 'use an item made before and one made after the port', server: 'load a chest filled by the older edition', joined: 'compare the tooltip on the client with what the server does' },
  'Runtime state': { weight: 3, client: 'change it, change dimension, and look again', server: 'let two players change it', joined: 'join while it is already set' },
  'Event': { weight: 4, client: 'trigger it in single player', server: 'trigger it from the console or a player', joined: 'check that it runs once, not once per side' },
  'Registry': { weight: 5, client: 'look at it in the creative inventory', server: 'start with a world that contains it', joined: 'join with the same mod version' },
  'Screen': { weight: 6, client: 'open it and use every control', server: '—', joined: 'open it against a separate server' }, 'Data generation': { weight: 7, client: '—', server: '—', joined: '—' },
};
export async function askPort(run: StepRunner, targets: Targets, args: any): Promise<AnalysisReport> {
  const answer = new Answer('mc_ask_port', targets, run), { report } = answer, port = await answer.step('mc_port_review', targets, { from: args.from, to: args.to, map: args.map }), editions = port.data!.editions as { label: string; module: string; loader: string; mcVersion: string | null }[], [old, now] = editions;
  const open = answer.repeat(port); answer.limits(port, 3);
  // What each edition needs, side by side. The second project is read on its own when it is one.
  const matrix = async (edition: typeof old, access: TargetAccess) => ((await answer.step('mc_module_map', { mod: access }, { module: edition.module })).data?.dependencies as MatrixRow[] || []).filter(row => row.module === edition.module), before = await matrix(old, targets.mod), after = await matrix(now, targets.other || targets.mod);
  const loaders = new Set(['minecraft', 'java', 'forge', 'neoforge', 'fabricloader', 'fabric-loader', 'fabric', 'fabric-api', 'quilt_loader']), find = (rows: MatrixRow[], id: string) => rows.filter(row => row.modId === id), text = (rows: MatrixRow[]) => rows.map(row => `${row.relation}${row.range ? ' ' + row.range : ''}${row.side !== 'BOTH' ? ` (${row.side.toLowerCase()})` : ''}`).join('; ') || null;
  const needs = [...new Set([...before, ...after].map(row => row.modId))].filter(id => !loaders.has(id)).sort().map(id => { const a = find(before, id), b = find(after, id), kinds = (rows: MatrixRow[]) => [...new Set(rows.map(row => `${row.relation}/${row.side}`))].sort().join(); return { id, a, b, state: !a.length || !b.length ? 'only here' : kinds(a) !== kinds(b) ? 'changed' : 'both' }; });
  report.table('needs', 'Mods each edition needs', ['Mod', old.label, now.label, 'State'], needs.map(item => [item.id, text(item.a), text(item.b), item.state]));
  for (const item of needs) if (item.state !== 'both') report.add({ rule: item.state === 'changed' ? 'dependency-changed' : 'dependency-one-sided', severity: [...item.a, ...item.b].some(row => row.relation === 'required') ? 'warning' : 'info', confidence: 'verified', subject: 'dependency ' + item.id, title: item.state === 'changed' ? `${item.id} is declared differently: ${text(item.a)} in ${old.label}, ${text(item.b)} in ${now.label}` : `Only ${item.a.length ? old.label : now.label} declares ${item.id}`, evidence: [...item.a, ...item.b].flatMap(row => row.evidence), next: `Check that the behavior tied to ${item.id} is still there, or was dropped on purpose.` });
  const rows = port.tables.find(table => table.id === 'behaviors')?.rows || [], different = rows.filter(row => row[4] === 'only here' || row[4] === 'changed').sort((a, b) => (areas[a[0]]?.weight ?? 9) - (areas[b[0]]?.weight ?? 9) || Number(a[4] !== 'only here') - Number(b[4] !== 'only here') || (a[1] < b[1] ? -1 : 1));
  report.table('unmatched', 'Behaviors without a match, most important first', ['Rank', 'Area', 'Behavior', old.label, now.label, 'State'], different.slice(0, 200).map((row, at) => [at + 1, row[0], row[1], row[2], row[3], row[4]]));
  const present = [...new Set(rows.map(row => row[0]))].filter(area => areas[area]).sort((a, b) => areas[a].weight - areas[b].weight), unmatched = (area: string) => different.filter(row => row[0] === area);
  report.table('verification', 'What to try in both editions', ['What', 'Without a match', 'Single player', 'Dedicated server', 'Client on that server'], [
    ['Start', null, 'reach a world', 'start with no client files and stop cleanly', 'join, play a minute and leave'],
    ...present.map(area => [area, unmatched(area).length ? `${unmatched(area).length}: ${unmatched(area).slice(0, 4).map(row => row[1]).join(', ')}` : 'none', areas[area].client, areas[area].server, areas[area].joined]),
  ]);
  report.limit('This compares source text. It can show that something is missing or different, never that two editions behave the same: only the runs in the table can.');
  const first = different[0], errors = report.count('error'); if (first) report.next(`Decide about ${first[1]} (${first[0].toLowerCase()}) first: carry it over, or mark it as intended.`); report.next('Build both editions with mc_gradle_run once the differences are settled. Each run is reviewed before it starts.'); report.next('Then work through the table, dedicated server first.');
  return answer.finish(errors ? 'problems' : different.length || open ? 'differences' : 'nothing_missing', `${old.label} and ${now.label}: ${different.length ? `${plural(different.length, 'behavior')} of ${rows.length} ${different.length === 1 ? 'has' : 'have'} no equal on the other side, first ${first[1]}` : `every one of the ${plural(rows.length, 'behavior')} found has a match`}${errors ? `, and ${plural(errors, 'problem')} would show in play` : ''}. Whether they behave the same has to be shown by running both.`, { editions, compared: rows.length, unmatched: different.length, proven: false });
}

// ---------- “Why can’t this quest be completed?” ----------
type Fix = { subject: string; change: string; target?: string; path?: string; line?: number; open: string };
export async function askQuest(run: StepRunner, targets: Targets, args: any): Promise<AnalysisReport> {
  const text = String(args.quest).trim(), subject = /^quest:/i.test(text) || /^[0-9a-f]{16}$/i.test(text) ? text : 'quest:' + text, answer = new Answer('mc_ask_quest', targets, run), { report } = answer;
  const { quest: _quest, targetRoot: _root, linkId: _link, modRoot: _mod, verbose: _verbose, ...rest } = args, trace = await answer.step('mc_trace_content', targets, { ...rest, subject }), about = trace.findings.find(item => item.rule === 'quest-defined'), rows = (id: string) => trace.tables.find(table => table.id === id)?.rows || [];
  answer.limits(trace);
  if (!about) { report.next('Name the quest by its title or its 16-digit ID, as the quest book’s files have it.'); return answer.finish('not_a_quest', trace.verdict === 'definition' ? `${text} is not a quest: ${trace.summary}` : `No quest named ${text} was found in ${label(targets.target)}.`, { asked: text, positive: false }); }
  report.add({ ...about, fingerprint: undefined } as Finding); answer.repeat(trace, item => item !== about && item.severity !== 'info'); const waits = rows('dependencies').filter(row => row[2] === 'no'), stopped = rows('tasks').filter(row => row[3] === 'no'), unjudged = rows('tasks').filter(row => row[3] === 'not judged'), fixes = (trace.data?.corrections || []) as Fix[];
  report.table('missing', 'What is missing', ['Kind', 'What', 'Where'], [...waits.map(row => ['prerequisite quest', row[0], row[1]]), ...stopped.map(row => [`${row[0]} task`, row[1], row[4]])]);
  report.table('corrections', 'Smallest corrections', ['For', 'Change', 'Where', 'Still open'], fixes.map(fix => [fix.subject, fix.change, fix.path ? `${fix.path}${fix.line ? ':' + fix.line : ''}` : null, fix.open]));
  for (const table of trace.tables) if (table.id === 'quest' || /^blocked-/.test(table.id)) report.table(table.id, table.title, table.columns, table.rows);
  for (const finding of trace.findings.filter(item => item.rule === 'recipe-depends').slice(0, 4)) report.limit(`Not settled by the files: ${finding.title}.`);
  if (unjudged.length) report.limit(`${plural(unjudged.length, 'task')} (${[...new Set(unjudged.map(row => row[0]))].join(', ')}) cannot be judged from files.`); report.limit('Team progress and what players already hold are kept in the world, which is not opened.');
  const title = /^“(.+?)” is quest/.exec(about.title)?.[1] || text;
  if (trace.verdict === 'completable') { report.next(`Open “${title}” in the game and compare its tasks with the table; if one does not count, name that task.`); return answer.finish('completable', `Nothing in the files stops “${title}”.${unjudged.length ? ` ${plural(unjudged.length, 'task')} can only be checked in the game.` : ''}`, { asked: text, positive: true, corrections: [] }); }
  if (fixes[0]) report.next(`${fixes[0].change}${fixes[0].path ? ` See ${fixes[0].path}${fixes[0].line ? ':' + fixes[0].line : ''}.` : ''}`); report.next('Ask again with the changed file as a proposed file before writing it.');
  return answer.finish(trace.verdict, `${trace.summary}${fixes[0] ? trace.verdict === 'blocked' ? ` Smallest correction: ${fixes[0].change}` : ` ${fixes[0].open}` : ''}`, { asked: text, positive: false, corrections: fixes });
}

// ---------- “What caused this crash or slowdown?” ----------
export async function askFailure(run: StepRunner, targets: Targets, args: any): Promise<AnalysisReport> {
  const answer = new Answer('mc_ask_failure', targets, run), { report } = answer, { target, mod } = targets, triage = await answer.step('mc_triage_run', targets, { file: args.file, launch: args.launch, gameRoot: args.gameRoot }), data = (triage.data || {}) as Record<string, any>;
  const errors = answer.repeat(triage); answer.limits(triage); const causes = triage.tables.find(table => table.id === 'causes'); if (causes) report.table('causes', causes.title, causes.columns, causes.rows.slice(0, 20)); const changed = triage.tables.find(table => table.id === 'versions'); if (changed) report.table('versions', changed.title, changed.columns, changed.rows.slice(0, 60));
  // A profile explains slowness, so it is read when one was named, or when the log has no failure to explain.
  let profile: AnalysisReport | null = null; const failed = triage.verdict === 'cause_found' || triage.verdict === 'cause_unclear';
  if (args.profile || !failed) try { profile = await answer.step('mc_compare_profiles', { target }, { file: args.profile }); } catch (error: any) { if (error?.code !== 'NO_PROFILE' || args.profile) throw error; report.limit('No Spark profile is saved in this instance, so slowness was not looked at.'); }
  const slow = profile && (profile.verdict === 'overloaded' || profile.verdict === 'spikes'), recorded = (profile?.data?.profiles as { file: string; startedAt: number | null; side: string }[] | undefined)?.[0];
  if (profile && recorded) {
    answer.repeat(profile, item => item.severity !== 'info' || item.rule === 'mod-share', 3); const from = Date.parse(String(data.startedAt || '')), to = Date.parse(String(data.finishedAt || '')), at = recorded.startedAt;
    report.table('profile', 'Profile read', ['File', 'Side', 'Recorded', 'Says'], [[recorded.file, recorded.side, at ? new Date(at).toISOString() : null, profile.summary]]);
    if (!at || Number.isNaN(from) || Number.isNaN(to)) report.limit('It is not established that the profile is from the same run as the log.'); else if (at < from - 60_000 || at > to + 60_000) report.limit('The profile is from another run than the log. Do not read one as the cause of the other.');
  }
  // One factor at a time: with two changes at once a better run would not say which of them helped.
  const cause = triage.findings.find(item => item.severity === 'error'), cost = profile?.findings.find(item => item.rule === 'mod-share' && item.severity === 'warning'), factor = cause?.next || (slow && cost ? `Turn off or lower one feature of ${cost.title.split(' accounts')[0]} in its settings.` : slow ? 'Lower one setting, such as the simulation distance.' : null), stale = data.stale === true;
  if (factor) report.table('retest', 'One controlled retest', ['Part', 'What'], [
    ['Before', stale ? 'Start the unchanged instance once more: its mods changed since this run, so it may already behave differently.' : `Keep this run as the comparison: ${data.file || 'the log'}${data.report ? ` and ${data.report}` : ''}.`], ['Keep the same', `The mods, settings, world copy and steps${data.loader ? `, ${data.loader}` : ''}${data.mcVersion ? `, Minecraft ${data.mcVersion}` : ''}.`],
    ['Change only', factor], ['Compare', cause ? 'Whether the same message appears again at the same point.' : 'A profile of the same length and place, with this one as the first.'], ['Settled when', cause ? 'The message is gone with the change and back without it. A different message is a second problem.' : 'The change is larger than the difference between two unchanged runs.'],
  ]);
  if (factor) report.next(factor); if (stale) report.next('Start the instance once more, so the log describes the files installed now.'); if (!mod && cause) report.next('Name the mod’s project to link its stack frames to source lines.'); if (!factor && !stale) report.next(profile ? 'Record a profile while it is slow, then ask again.' : 'Repeat what went wrong, then ask again with the log of that run.');
  const verdict = failed ? triage.verdict : slow ? 'slow' : 'nothing_found';
  return answer.finish(verdict, failed ? `${triage.summary}${slow ? ` The profile shows load as well: ${profile!.summary}` : ''}` : slow ? `No crash. ${profile!.summary}` : `${triage.summary}${errors ? '' : ' Nothing in it explains a problem.'}`, { run: { file: data.file ?? null, report: data.report ?? null, launch: data.launch ?? null, startedAt: data.startedAt ?? null }, stale, factor, profile: recorded?.file ?? null });
}

// ---------- “What can I ship?” ----------
export async function askRelease(run: StepRunner, targets: Targets, args: any): Promise<AnalysisReport> {
  const answer = new Answer('mc_ask_release', targets, run), { report } = answer, { modRoot: _root, verbose: _verbose, ...rest } = args, review = await answer.step('mc_release_review', targets, rest), editions = (review.data?.editions || []) as ReleaseEdition[], plans = (review.data?.plans || []) as { edition: string; provider: string; blockers: string[]; unsupported: string[] }[];
  answer.repeat(review); answer.limits(review);
  // Two editions can build files of the same name, so only an edition’s name or the path of its file ties a point to it.
  const belongs = (finding: Finding, edition: ReleaseEdition) => [': ', ' on '].some(end => finding.title.startsWith(editionName(edition) + end)) || !!edition.file && finding.evidence.some(span => span.path === edition.file!.path), shared = (finding: Finding) => !editions.some(edition => belongs(finding, edition));
  const states = editions.map(edition => { const own = review.findings.filter(finding => belongs(finding, edition) || shared(finding)), errors = own.filter(item => item.severity === 'error'), questions = own.filter(item => item.severity === 'warning'), state = !edition.file || errors.length ? 'blocked' : questions.length ? 'open points' : 'ready to review'; return { module: edition.module, name: editionName(edition), loader: edition.loader, mcVersion: edition.mcVersion, version: edition.version, file: edition.file?.name || null, sha256: edition.file?.sha256 || null, state, why: (errors[0] || questions[0])?.title || (edition.file ? '' : 'No built file fits this edition') }; });
  report.table('ship', 'Each edition', ['Edition', 'Loader', 'Minecraft', 'Version', 'File', 'State', 'First point'], states.map(item => [item.name, item.loader, item.mcVersion, item.version, item.file, item.state, item.why || null]));
  report.table('mapping', 'Dependencies in the built files', ['Edition', 'Mod', 'Relation', 'Range', 'Without a project ID on'], editions.flatMap(edition => edition.dependencies.map(entry => [editionName(edition), entry.modId, entry.relation, entry.range, plans.filter(plan => plan.edition === edition.module && plan.unsupported.some(text => text.includes(entry.modId))).map(plan => plan.provider).join(', ') || null])));
  report.table('drafts', 'Draft notes', ['Edition', 'Text'], editions.filter(edition => edition.draft).map(edition => [editionName(edition), edition.draft])); for (const id of ['checks', 'notes']) { const table = review.tables.find(item => item.id === id); if (table) report.table(table.id, table.title, table.columns, table.rows); }
  const ready = states.filter(item => item.state === 'ready to review'), blocked = states.filter(item => item.state === 'blocked'); for (const text of review.next.slice(0, 3)) report.next(text);
  report.next('Read the notes and the exact metadata under Release in the Minecraft pane. Publishing starts only there, one provider at a time.'); report.limit('Nothing was uploaded, tagged or changed.');
  return answer.finish(blocked.length === states.length ? 'blocked' : ready.length === states.length ? 'ready_to_review' : 'partly', states.length ? `${ready.length ? `Ready to review: ${ready.map(item => item.name).join(', ')}. ` : ''}${states.some(item => item.state === 'open points') ? `With open points: ${states.filter(item => item.state === 'open points').map(item => item.name).join(', ')}. ` : ''}${blocked.length ? `Blocked: ${blocked.map(item => `${item.name} (${item.why.replace(`${item.name}: `, '')})`).join('; ')}.` : ''}`.trim() : review.summary, { editions: states, drafts: editions.map(({ module, draft }) => ({ module, draft })), published: false });
}

/** The questions as clients show them. */
export const questions = { mc_ask_installed: 'Is my fix actually installed?', mc_ask_port: 'Does the port behave the same?', mc_ask_quest: 'Why can’t this quest be completed?', mc_ask_failure: 'What caused this crash or slowdown?', mc_ask_release: 'What can I ship?' } as const;
export const questName = z.string().trim().min(1).max(256).describe('The quest, by its title or its 16-digit ID.');
