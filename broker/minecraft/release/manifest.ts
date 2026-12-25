/**
 * MC-08: what each edition of a project would ship, read from the built JAR itself and held against the project, the
 * commit range, recorded checks and what is published already. Reads only; nothing is built, sent or changed here.
 */
import { createHash } from 'node:crypto';
import type { Context } from '../operations.ts';
import type { FileHandle } from 'node:fs/promises';
import { descriptorPaths } from '../descriptors.ts';
import { compareDescriptors, filled, propertiesOf, rangeText, spanOf } from '../dependencies.ts';
import { projectInputs, type RecordedRun } from '../gradle.ts';
import type { ProjectModule } from '../modules.ts';
import { withZip } from '../packs.ts';
import type { GitState, ReceiptFact } from '../parity.ts';
import { CoverageLog, type ReadScope } from '../reader.ts';
import { redactText } from '../redact.ts';
import { plural, Report } from '../report.ts';
import type { AnalysisReport, LoaderKind, Span } from '../types.ts';
import { checkRange, rangeSyntaxFor } from '../versions.ts';
import { projectView, type Built, type ProjectView } from '../workspace.ts';
import { githubProject, namedProjects, planFor, providerIds, providerNames, type ProviderProject, type RemoteState } from './mapping.ts';
import { changelogSection, draftMarkdown, draftNotes, noteTitles, placing, type Draft } from './notes.ts';
import { treeIsTarget, type ReleaseRange } from './range.ts';

export type Channel = 'release' | 'beta' | 'alpha';
export type ReleaseFile = { name: string; path: string; size: number; sha256: string; sha1: string; sha512: string; md5: string; builtAt: number };
export type ReleaseDependency = { modId: string; relation: 'required' | 'optional' | 'incompatible' | 'discouraged' | 'embedded'; range: string | null; side: string; from: string };
export type ReleaseEdition = {
  module: string; loader: LoaderKind; loaders: LoaderKind[]; mcVersion: string | null; mcFrom: string; gameRange: string | null; loaderRange: string | null;
  modIds: string[]; displayName: string | null; version: string | null; versionFrom: string; channel: Channel; channelFrom: string; tag: string | null;
  file: ReleaseFile | null; descriptors: string[]; dependencies: ReleaseDependency[]; changelog: { from: string; text: string } | null; draft: string;
  /** Whether a recorded build proves that the file came from the target commit. */
  source: { commit: string | null; proven: boolean; reason: string }; checks: { what: string; state: string; at: number | null }[];
};
/** How an edition is called in a sentence: the module at the project’s root has no name of its own, so its loader stands for it. */
export const editionName = (edition: { module: string; loader: string }) => edition.module === ':' ? edition.loader : edition.module;
/** One Git checkout and what is recorded for it. An edition can live in a checkout of its own inside the project; its paths then start with that folder. */
export type History = { path: string; scope: ReadScope; range: ReleaseRange | null; problem?: string; git: GitState; receipts: ReceiptFact[]; runs: RecordedRun[] };
export type ReleaseInput = {
  mod: ReadScope; module?: string; version?: string; channel?: Channel; file?: string; histories: History[];
  project: ProviderProject | null; remote: RemoteState[]; /** What repositories said when they were last asked, by coordinate. */ repositories?: RepositoryFact[];
};
export type Coordinate = { group: string; artifact: string; version: string; module: string; source: string };
export type RepositoryFact = { coordinate: string; version: string; at: number; state: 'available' | 'missing version' | 'not found' | 'snapshot' | 'not looked up' | 'repositories disagree'; found: string[]; latest: string | null; note?: string };
const channelOf = (version: string): Channel => /(?:^|[^a-z])(?:alpha|snapshot|dev|a\d+)(?:[^a-z]|$)/i.test(version) ? 'alpha' : /(?:^|[^a-z])(?:beta|rc|pre|b\d+)(?:[^a-z]|$)/i.test(version) ? 'beta' : 'release';
async function hashes(handle: FileHandle, size: number, signal?: AbortSignal) {
  const all = ['sha256', 'sha1', 'sha512', 'md5'].map(name => createHash(name)), buffer = Buffer.allocUnsafe(1024 * 1024);
  for (let at = 0; at < size;) { signal?.throwIfAborted(); const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - at), at); if (bytesRead <= 0) throw new Error('The JAR changed while it was read'); for (const hash of all) hash.update(buffer.subarray(0, bytesRead)); at += bytesRead; }
  const [sha256, sha1, sha512, md5] = all.map(hash => hash.digest('hex')); return { sha256, sha1, sha512, md5 };
}
/** Values a template ships with; a published mod that still has one was never finished. */
const leftovers = /\bexamplemod\b|\bexample mod\b|YourNameHere|change\.me\b|Insert License Here|All rights reserved \(default\)/i;

export async function releaseReview({ index, signal, open }: Context, input: ReleaseInput): Promise<AnalysisReport> {
  const root = await open(input.mod), coverage = new CoverageLog(), report = new Report('mc_release_review'), view = await projectView(index, root, { module: input.module, generated: true }, coverage, signal), target = 'project';
  const editions = view.project.modules.filter(module => module.loader !== 'unknown' && module.role !== 'common' && (!input.module || [module.id, module.path, module.name].includes(input.module)) && (module.descriptors.length || view.built.some(jar => jar.module === module)));
  if (!editions.length) throw Object.assign(new Error('No module of this project builds a mod for a known loader.'), { code: 'NOT_A_PROJECT' });
  const holds = (path: string, module: ProjectModule) => !path || module.path === path || module.path.startsWith(path + '/'), historyOf = (module: ProjectModule) => input.histories.filter(item => holds(item.path, module)).sort((a, b) => b.path.length - a.path.length)[0];
  const histories = input.histories.filter(item => editions.some(module => historyOf(module) === item)).map(history => ({ ...history, name: history.path || view.label, draft: history.range ? draftNotes(history.range, view.project.modules) : { bullets: [], undone: [], silent: [] } as Draft })), several = histories.length > 1, about = (history: { name: string }) => several ? `${history.name}: ` : '';
  for (const history of histories) { if (history.problem) report.limit(about(history) + history.problem); for (const text of history.range?.problems || []) report.limit(about(history) + text); explainRange(report, history, target, several ? history.name : ''); }

  // ── what each edition would ship ──
  const manifests: ReleaseEdition[] = [], changelogs = new Map<string, string | null>(), read = async (path: string) => { if (!changelogs.has(path)) changelogs.set(path, await root.optional(path, 4 * 1024 * 1024, signal, problem => coverage.skip(path, problem.code))); return changelogs.get(path)!; };
  const digests = new Map<string, Promise<string | null>>();
  for (const module of editions) {
    const { draft } = histories.find(item => item.path === historyOf(module).path)!;
    const { jar, problem } = chooseJar(view, module, input), edition = await describe(module, jar);
    if (problem) report.add({ rule: problem.rule, severity: 'error', confidence: 'verified', title: `${module.id}: ${problem.title}`, detail: problem.detail, evidence: problem.jars.map(item => ({ target, path: item.rel, digest: item.meta.sha256 })) });
    if (jar) { checkJar(report, module, jar, edition, target); compareDescriptors(report, target, module, module.descriptors.filter(item => item.view === 'source').map(item => filled(item.descriptor, { ...module.properties, ...propertiesOf(module) })), module.descriptors.filter(item => item.view === 'generated').map(item => item.descriptor), jar); }
    for (const path of [module.path && module.path + '/CHANGELOG.md', 'CHANGELOG.md', 'changelog.md', 'CHANGELOG.txt'].filter(Boolean) as string[]) { const text = await read(path), section = text && edition.version ? changelogSection(text, edition.version) : null; if (section) { edition.changelog = { from: `${path}:${section.line}`, text: redactText(section.body.replace(/\n/g, '\u2028'), 60_000).replaceAll('\u2028', '\n') }; break; } }
    edition.draft = draftMarkdown(draft, module.loader, `${edition.displayName || edition.modIds[0] || view.label} ${edition.version || ''}`.trim());
    if (edition.version && !edition.changelog) report.add({ rule: 'changelog-missing', severity: 'warning', confidence: 'verified', title: `${module.id}: no changelog section for ${edition.version} was found`, detail: 'The draft from the commit range can be the starting point.', evidence: [] }); else if (edition.changelog && !edition.changelog.text) report.add({ rule: 'changelog-empty', severity: 'warning', confidence: 'verified', title: `${module.id}: the changelog section for ${edition.version} is empty`, evidence: [spanOf(target, edition.changelog.from)] });
    manifests.push(edition);
  }

  async function describe(module: ProjectModule, jar: Built | null): Promise<ReleaseEdition> {
    const meta = jar?.meta, version = input.version || meta?.version || module.modVersion?.value || null, file = jar ? { name: meta!.fileName, path: jar.rel, size: meta!.size, builtAt: meta!.mtimeMs, ...(await root.stable(jar.rel, (handle, identity) => hashes(handle, identity.size, signal), signal)).value } : null;
    const game = meta?.dependencies.find(item => item.modId === 'minecraft' && item.relation === 'required'), loaderIds = module.loader === 'fabric' ? ['fabricloader', 'fabric-loader'] : module.loader === 'quilt' ? ['quilt_loader'] : [module.loader], base = meta?.dependencies.find(item => loaderIds.includes(item.modId));
    const dependencies: ReleaseDependency[] = (meta?.dependencies || []).map(item => ({ modId: item.modId, relation: item.relation, range: rangeText(item.versionRange), side: item.side, from: jar!.rel }));
    // A JAR inside the JAR is a relation of its own; when the descriptor names the same mod, the file inside answers it.
    for (const item of meta?.embedded || []) { const id = item.id.split(':').at(-1)!, declared = dependencies.find(other => other.modId === id); if (declared) declared.relation = 'embedded'; else dependencies.push({ modId: id, relation: 'embedded', range: item.version, side: 'BOTH', from: `${jar!.rel}!/${item.path}` }); }
    const history = historyOf(module), { range } = history, own = module.path === history.path ? ':' : module.id, receipt = meta && history.receipts.find(item => item.artifactSha256 === meta.sha256), clean = range ? treeIsTarget(range, history.git) : null, key = history.path + '\0' + (receipt?.include || []).join('\0');
    if (receipt && !digests.has(key)) digests.set(key, (async () => (await projectInputs(await open(history.scope), { include: receipt.include, signal })).digest)().catch(error => { signal.throwIfAborted(); void error; return null; })); const same = receipt ? await digests.get(key)! : null;
    const proven = !!receipt && same === receipt.sourceDigest && clean === true;
    const reason = !jar ? 'Nothing was built.' : !receipt ? 'PAL has no recorded build of this file, so which source it came from is not known.' : same === null ? 'The current source could not be compared with the recorded build.' : same !== receipt.sourceDigest ? 'The project changed since this file was built.' : clean === false ? range!.atTarget ? 'The recorded build used files that are not committed.' : `The project is not at ${range!.to.ref}, so the build is of another commit.` : clean === null ? 'Whether the files are committed could not be checked.' : `A recorded build of exactly this commit produced the file.`;
    const runs = history.runs.filter(run => run.tasks.some(task => own === ':' ? !editions.some(other => other !== module && task.startsWith(other.id + ':')) : task.startsWith(own + ':') || !task.startsWith(':'))), last = (what: string, wanted: RegExp) => { const run = runs.find(item => item.tasks.some(task => wanted.test(task.split(':').at(-1)!))); return { what, state: run ? run.state.replaceAll('_', ' ') + (run.tests && what === 'Tests' ? `, ${run.tests}` : '') + (run.artifacts.some(item => item.sha256 === meta?.sha256) || !meta ? '' : ', with another build') : 'no recorded run', at: run?.at ?? null }; };
    return {
      module: module.id, loader: module.loader, loaders: meta?.loaders.length ? meta.loaders : [module.loader], mcVersion: module.mcVersion && !module.mcVersion.value.includes('$') ? module.mcVersion.value : null, mcFrom: module.mcVersion?.source || '', gameRange: game ? rangeText(game.versionRange) : meta?.mcVersionRange || null, loaderRange: base ? rangeText(base.versionRange) : null,
      modIds: meta?.modIds.length ? meta.modIds : module.modIds, displayName: meta?.displayName || module.displayName, version, versionFrom: input.version ? 'your request' : meta?.version ? jar!.rel : module.modVersion?.source || '', channel: input.channel || (version ? channelOf(version) : 'release'), channelFrom: input.channel ? 'your request' : 'the version text',
      tag: range?.tags.find(tag => tag.id === range.to.id)?.name || null, file, descriptors: jar ? await presentDescriptors(jar) : [], dependencies, changelog: null, draft: '', source: { commit: range?.to.id || null, proven, reason },
      checks: [last('Build', /^(?:build|assemble|jar|remapJar|reobfJar|shadowJar)$/i), last('Tests', /^(?:test|check|build)$/i), last('GameTest', /gametest/i), last('Server start', /^run.*server$/i)],
    };
  }
  async function presentDescriptors(jar: Built) { return await withZip(root, jar.rel, async archive => descriptorPaths.filter(path => archive.has(path)), signal); }
  await checkText();
  async function checkText() {
    for (const edition of manifests) if (edition.file) await withZip(root, edition.file.path, async archive => {
      for (const path of [...edition.descriptors, 'pack.mcmeta']) {
        if (!archive.has(path)) continue; const text = (await archive.read(path)).toString('utf8'), lines = text.split('\n'), jarVersion = /^Implementation-Version:\s*\S/m.test(archive.has('META-INF/MANIFEST.MF') ? (await archive.read('META-INF/MANIFEST.MF')).toString('utf8') : '');
        lines.forEach((line, at) => {
          if (/^\s*(?:#|\/\/)/.test(line)) return; const unfilled = /\$\{[^}]{1,80}\}/.exec(line), where: Span = { target, path: edition.file!.path, member: path, line: at + 1, excerpt: redactText(line.trim(), 160) };
          if (unfilled && !(unfilled[0] === '${file.jarVersion}' && jarVersion) && !report.findings.some(item => item.rule === 'placeholder-shipped' && item.title.includes(edition.file!.name) && item.title.includes(unfilled[0]))) report.add({ rule: 'placeholder-shipped', severity: 'error', confidence: 'verified', title: `${edition.file!.name} still contains ${unfilled[0]}`, detail: unfilled[0] === '${file.jarVersion}' ? 'The loader takes this from the JAR’s Implementation-Version, which is not set.' : 'The build did not fill in this value.', evidence: [where] });
          const left = leftovers.exec(line); if (left) report.add({ rule: 'template-text', severity: 'warning', confidence: 'likely', title: `${edition.file!.name} still has the template text “${left[0]}”`, evidence: [where] });
        });
      }
    }, signal);
  }

  // ── the editions together, and what was checked ──
  const versions = [...new Set(manifests.map(item => item.version).filter(Boolean))]; if (versions.length > 1) report.add({ rule: 'versions-differ', severity: 'info', confidence: 'verified', title: `The editions have different versions: ${manifests.map(item => `${editionName(item)} ${item.version || '?'}`).join(', ')}`, evidence: [] });
  for (const edition of manifests) {
    if (edition.file && !edition.source.proven) report.add({ rule: 'source-unproven', severity: 'warning', confidence: 'verified', title: `${editionName(edition)}: it is not established that ${edition.file.name} is built from the target commit`, detail: edition.source.reason, evidence: [{ target, path: edition.file.path, digest: edition.file.sha256 }], next: 'Commit what belongs to the release, then build it with mc_gradle_run.' });
    const run = edition.checks.filter(item => /GameTest|Server/.test(item.what) && /^passed/.test(item.state) && !/another build/.test(item.state)); if (!run.length) report.add({ rule: 'runtime-untested', severity: 'warning', confidence: 'verified', title: `${editionName(edition)}: no recorded run started ${edition.loader} ${edition.mcVersion || ''} with this build`.replace(/ +/g, ' '), detail: 'PAL only knows runs it recorded. A test done elsewhere is yours to confirm.', evidence: [] });
    if (/failed|out of memory|timed out/.test(edition.checks[1].state)) report.add({ rule: 'tests-failed', severity: 'error', confidence: 'verified', title: `${editionName(edition)}: the last recorded tests did not pass (${edition.checks[1].state})`, evidence: [] });
  }
  for (const { git, name } of histories) if (git.dirty) report.add({ rule: 'uncommitted', severity: 'warning', confidence: 'verified', title: `${plural(git.total, 'file')} in ${several ? name : 'this checkout'} ${git.total === 1 ? 'is' : 'are'} not committed, so no commit range describes them`, evidence: git.files.slice(0, 8).map(path => ({ target, path })) }); else if (git.note) report.limit(about({ name }) + git.note);

  // ── providers ──
  const suggestions = namedProjects((await Promise.all(['gradle.properties', 'build.gradle', 'build.gradle.kts', ...editions.filter(item => item.path).flatMap(item => [`${item.path}/gradle.properties`, `${item.path}/build.gradle`, `${item.path}/build.gradle.kts`])].map(async path => ({ path, text: await root.optional(path, 512 * 1024, signal) })))).flatMap(item => item.text === null ? [] : [{ path: item.path, text: item.text }])), origins = histories.flatMap(item => item.range ? githubProject(item.range.origin) || [] : []);
  for (const origin of new Set(origins)) suggestions.push({ provider: 'github', id: origin, source: '.git/config' });
  const nameOf = (module: string) => editionName(manifests.find(item => item.module === module)!), plans = manifests.flatMap(edition => providerIds.filter(provider => input.project?.[provider]).map(provider => ({ edition: edition.module, ...planFor(provider, edition, input.project, input.remote.find(item => item.provider === provider) || null) })));
  for (const plan of plans) {
    const published = plan.blockers.filter(text => /already published/.test(text)); for (const text of published) report.add({ rule: /exact file/.test(text) ? 'published-already' : 'version-reused', severity: 'error', confidence: 'verified', title: `${nameOf(plan.edition)} on ${providerNames[plan.provider]}: ${text}`, evidence: [] });
    for (const text of plan.unsupported.filter(item => /no .* project ID/.test(item))) report.add({ rule: 'dependency-unmapped', severity: 'warning', confidence: 'verified', title: `${nameOf(plan.edition)}: ${text}`, evidence: [] });
    report.table(`plan-${plan.edition}-${plan.provider}`, `${providerNames[plan.provider]}: ${nameOf(plan.edition)}`, ['Field', 'Here', 'Last published', 'Would be', 'From'], plan.rows.map(row => [row.field, row.local, row.remote, row.intended, row.evidence]));
  }
  if (!plans.length) report.next(suggestions.length ? `Confirm the project IDs found in this project (${suggestions.slice(0, 3).map(item => `${providerNames[item.provider]} ${item.id}`).join(', ')}) to compare with what is published.` : 'Set the project’s Modrinth, CurseForge or GitHub ID to compare with what is published.');
  for (const state of input.remote) report.limit(`What is published on ${providerNames[state.provider]} was last read ${new Date(state.fetched).toISOString().slice(0, 16).replace('T', ' ')} UTC and may have changed since.`); if (plans.length && !input.remote.length) report.limit('Nothing was read from any provider: the comparison with published versions is still open.');

  // ── tables ──
  const place = placing(view.project.modules), short = (ids: string[]) => ids.map(id => id.slice(0, 10)).join(', ');
  report.table('editions', 'What would ship', ['Module', 'Loader', 'Minecraft', 'Allows', 'Version', 'Channel', 'File', 'SHA-256', 'Built from the target commit'], manifests.map(item => [item.module, item.loaders.join(', '), item.mcVersion, item.gameRange, item.version, item.channel, item.file?.name, item.file?.sha256, item.source.proven ? 'yes' : `not established: ${item.source.reason}`]));
  report.table('checks', 'Recorded checks', ['Module', 'Check', 'Result', 'When'], manifests.flatMap(item => item.checks.map(check => [item.module, check.what, check.state, check.at ? new Date(check.at).toISOString().slice(0, 16).replace('T', ' ') : null])));
  report.table('relations', 'Dependencies in the built files', ['Module', 'Mod', 'Relation', 'Range', 'Side', 'Read from'], manifests.flatMap(item => item.dependencies.map(entry => [item.module, entry.modId, entry.relation, entry.range, entry.side, entry.from])));
  report.table('notes', 'Draft notes and what they rest on', ['Kind', 'Text', 'Editions', 'Rests on', 'Note'], histories.flatMap(({ draft }) => draft.bullets).map(item => [noteTitles[item.kind], item.text, item.loaders.join(', ') || 'all', item.basis === 'files' ? `the changed file ${item.paths[0]}` : `commit ${short(item.commits)}`, item.note]));
  for (const { range, draft, path, ...history } of histories) if (range) {
    const id = path ? '-' + path : '', of = several ? `: ${history.name}` : '';
    report.table('commits' + id, 'Commits in the range' + of, ['Commit', 'Date', 'Subject', 'Files'], range.commits.map(item => [item.id.slice(0, 12), new Date(item.at).toISOString().slice(0, 10), redactText(item.subject, 300) + (item.merge ? ' (merge)' : ''), item.files.length + item.moreFiles]));
    report.table('files' + id, 'Changed files' + of, ['Change', 'Path', 'Module', 'Added', 'Removed'], range.files.map(item => [item.status, item.from ? `${item.from} → ${item.path}` : item.path, place(item.path).module?.id, item.added, item.deleted]));
    report.table('undone' + id, 'Changed and taken back in this range' + of, ['Subject', 'Commits'], draft.undone.map(item => [item.subject, short(item.commits)]));
  }
  report.limit('Commit messages say what their author wrote. Only the lines marked as read from files were checked against the files.');
  for (const { range, draft, ...history } of histories) { if (draft.silent.length) report.limit(about(history) + `${plural(draft.silent.length, 'commit')} had no usable description and ${draft.silent.length === 1 ? 'is' : 'are'} not in the draft: ${short(draft.silent.slice(0, 6))}.`);
    if (range && range.totalCommits > range.commits.length) report.limit(about(history) + `Only the newest ${range.commits.length} of ${range.totalCommits} commits were read.`); if (range && range.totalFiles > range.files.length) report.limit(about(history) + `Only ${range.files.length} of ${range.totalFiles} changed files are listed.`); }
  const coordinates = editions.flatMap(module => module.declaredDependencies.flatMap((item): Coordinate[] => { const [group, artifact, version] = item.coordinate.split('@')[0].split(':'); return group && artifact && version && !/[${}\s]/.test(group + artifact + version) ? [{ group, artifact, version, module: module.id, source: item.source }] : []; })).filter((item, at, all) => all.findIndex(other => other.group === item.group && other.artifact === item.artifact && other.version === item.version) === at).slice(0, 200);
  const facts = (input.repositories || []).filter(fact => coordinates.some(item => `${item.group}:${item.artifact}` === fact.coordinate && item.version === fact.version));
  report.table('repositories', 'Build dependencies in their repositories', ['Coordinate', 'Version', 'State', 'Found in', 'Newest', 'Read', 'Note'], facts.map(item => [item.coordinate, item.version, item.state, item.found.join(', '), item.latest, new Date(item.at).toISOString().slice(0, 16).replace('T', ' '), item.note]));
  for (const fact of facts) if (fact.state === 'missing version' || fact.state === 'not found') report.add({ rule: 'coordinate-missing', severity: 'warning', confidence: 'likely', title: `${fact.coordinate}:${fact.version} was not in the repositories asked`, detail: fact.note, evidence: [] });
  report.data = { coordinates, editions: manifests, bullets: histories.flatMap(({ draft }) => draft.bullets), ranges: histories.flatMap(({ range, name }) => range ? [{ checkout: name, from: range.from, to: range.to, base: range.base, compare: range.compare, ahead: range.ahead, behind: range.behind }] : []), suggestions, plans: plans.map(({ rows: _rows, ...plan }) => plan) };
  const errors = report.count('error'), questions = report.count('warning'), missing = manifests.filter(item => !item.file).length;
  return report.finish({
    targets: [{ role: target, label: view.label }], coverage: coverage.value, verdict: errors ? 'blocked' : questions ? 'open_questions' : 'ready_for_review',
    summary: `${manifests.map(item => `${editionName(item)} ${item.version || 'without a version'}`).join(', ')}${histories.length === 1 && histories[0].range?.from ? ` since ${histories[0].range.from.ref}` : ''}: ${errors ? plural(errors, 'problem') + (errors === 1 ? ' stops' : ' stop') + ' a release' : 'nothing found that stops a release'}${questions ? `, ${plural(questions, 'open question')}` : ''}${missing ? `, ${plural(missing, 'edition')} without a usable file` : ''}.`,
  });
}

function explainRange(report: Report, { range, path }: History, target: string, name: string) {
  if (!range) return; const said = name ? `${name}: ` : '', git = path ? path + '/.git' : '.git';
  report.table('range' + (path ? '-' + path : ''), name ? `Range: ${name}` : 'Range', ['What', 'Value'], [['From', range.from ? `${range.from.ref} (${range.from.id.slice(0, 12)})${range.from.how === 'previous-tag' ? ', the newest earlier tag' : ''}` : 'the beginning'], ['To', `${range.to.ref} (${range.to.id.slice(0, 12)})`], ['Files compared with', range.base ? `${range.base.slice(0, 12)}${range.compare === 'merge-base' && range.diverged ? ', where the two parted' : ''}` : 'an empty project'], ['Commits only in the target', range.ahead], ['Commits only in the start', range.behind]]);
  if (range.diverged) report.add({ rule: 'range-diverged', severity: 'warning', confidence: 'verified', title: `${said}${range.from!.ref} has ${plural(range.behind, 'commit')} that ${range.to.ref} does not`, detail: range.compare === 'merge-base' ? 'Files are compared with the place where the two parted, so what only the start has is not shown.' : 'The two ends are compared directly, so what only the start has shows up as removed.', evidence: [{ target, path: git, excerpt: `${range.from!.id.slice(0, 12)}...${range.to.id.slice(0, 12)}` }] });
  if (range.from && !range.ahead) report.add({ rule: 'range-empty', severity: 'warning', confidence: 'verified', title: `${said}${range.to.ref} has no commit that ${range.from.ref} does not have`, evidence: [] });
}
/** The one file of a module that is the release: the version asked for, or the newest one. Two candidates are a question, not a guess. */
export function chooseJar(view: ProjectView, module: ProjectModule, input: { version?: string; file?: string }): { jar: Built | null; problem: { rule: string; title: string; detail?: string; jars: Built[] } | null } {
  const all = view.built.filter(jar => jar.module === module), usable = all.filter(jar => jar.meta.archiveState === 'ok' && !jar.meta.isAuxiliary && jar.meta.modIds.length && jar.meta.descriptorState !== 'invalid' && (jar.meta.loaders.includes(module.loader) || !jar.meta.loaders.length));
  if (input.file) { const jar = all.find(item => item.meta.fileName === input.file || item.rel === input.file); if (!jar) return { jar: null, problem: { rule: 'file-missing', title: `${input.file} is not in its build/libs`, jars: all.slice(0, 6) } }; if (!usable.includes(jar)) return { jar: null, problem: { rule: 'file-not-primary', title: `${jar.meta.fileName} is not a mod file for ${module.loader}`, detail: jar.meta.auxiliaryReason || jar.meta.problems[0] || 'It has no descriptor for this loader.', jars: [jar] } }; return { jar, problem: null }; }
  if (!usable.length) return { jar: null, problem: { rule: 'nothing-built', title: 'build/libs has no mod file to release', detail: all.length ? `Found only ${all.slice(0, 5).map(jar => jar.meta.fileName).join(', ')}.` : 'Build the project first.', jars: all.slice(0, 6) } };
  const declared = module.modVersion?.value.includes('$') ? null : module.modVersion?.value || null, wanted = input.version || declared, fits = wanted ? usable.filter(jar => jar.meta.version === wanted) : [];
  if (wanted && !fits.length) { const jar = usable[0]; return { jar: input.version ? null : jar, problem: { rule: 'version-not-built', title: input.version ? `version ${wanted} is not built` : `the project is at ${wanted}, and the newest file is ${jar.meta.version || 'without a version'}`, detail: `Built: ${usable.slice(0, 6).map(item => `${item.meta.fileName} (${item.meta.version || '?'})`).join(', ')}.`, jars: usable.slice(0, 6) } }; }
  const candidates = wanted ? fits : usable.filter(jar => jar.meta.version === usable[0].meta.version), distinct = candidates.filter((jar, at) => candidates.findIndex(other => other.meta.sha256 === jar.meta.sha256) === at);
  if (distinct.length > 1) return { jar: null, problem: { rule: 'file-ambiguous', title: `${distinct.length} different files are version ${distinct[0].meta.version || 'unknown'}: ${distinct.slice(0, 5).map(jar => jar.meta.fileName).join(', ')}`, detail: 'Name the file that is the release.', jars: distinct.slice(0, 6) } };
  return { jar: candidates[0], problem: null };
}
function checkJar(report: Report, module: ProjectModule, jar: Built, edition: ReleaseEdition, target: string) {
  const where: Span = { target, path: jar.rel, digest: jar.meta.sha256 }, say = (rule: string, severity: 'error' | 'warning' | 'info', title: string, detail?: string, from?: string | null) => report.add({ rule, severity, confidence: 'verified', title: `${module.id}: ${title}`, detail, evidence: [where, from ? spanOf(target, from) : null] });
  const declared = module.modVersion && !module.modVersion.value.includes('$') ? module.modVersion : null; if (declared && jar.meta.version && jar.meta.version !== declared.value && !report.has('version-not-built')) say('version-differs', 'error', `the JAR is version ${jar.meta.version}, and the project says ${declared.value}`, undefined, declared.source);
  const id = module.properties.mod_id || module.properties.modid; if (id && !id.includes('$') && jar.meta.modIds.length && !jar.meta.modIds.includes(id)) say('mod-id-differs', 'error', `the JAR declares ${jar.meta.modIds.join(', ')}, and the project’s mod ID is ${id}`);
  if (edition.version && !jar.meta.fileName.includes(edition.version)) say('file-name-version', 'info', `the file name ${jar.meta.fileName} does not contain the version ${edition.version}`);
  const syntax = rangeSyntaxFor(module.loader);
  if (!edition.gameRange) say('game-range-missing', 'warning', 'the JAR does not say which Minecraft versions it allows'); else if (edition.mcVersion) { const state = checkRange(edition.mcVersion, edition.gameRange, syntax); if (state === 'unsatisfied') say('game-range-differs', 'error', `the JAR allows Minecraft ${edition.gameRange}, which leaves out ${edition.mcVersion}, the version it is built for`, undefined, edition.mcFrom); else if (/^\[[^,\])]+,\s*\)$/.test(edition.gameRange.trim()) || /^>=\s*\S+$/.test(edition.gameRange.trim())) say('game-range-open', 'warning', `the JAR allows every later Minecraft version (${edition.gameRange})`, 'It would be offered for versions nobody has tested.'); }
  if (module.loaderVersion && edition.loaderRange && !module.loaderVersion.value.includes('$') && checkRange(module.loaderVersion.value.replace(/^\d+\.\d+(?:\.\d+)?-(?=\d)/, ''), edition.loaderRange, syntax) === 'unsatisfied') say('loader-range-differs', 'error', `the JAR allows ${module.loader} ${edition.loaderRange}, which leaves out ${module.loaderVersion.value}, the version it is built with`, undefined, module.loaderVersion.source);
  for (const text of jar.meta.problems.slice(0, 6)) say('jar-problem', 'warning', text);
}
