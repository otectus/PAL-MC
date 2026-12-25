/**
 * Is this exact build the one installed there? Built and installed files are first narrowed to one mod, one
 * loader and one game version, and only then compared by SHA-256. File names, sidecar files and log mentions
 * are hints that get reported, never evidence that decides. The files that are compared are hashed again for
 * the answer, each from one open file, and four questions stay separate: do the bytes match, does the build
 * match the source, was this hash tested, and did the newest launch load it.
 */
import type { DeclaredDependency } from './descriptors.ts';
import { detectIn } from './detect.ts';
import { readLogDocument } from './diagnostics/ingest.ts';
import { projectInputs } from './gradle.ts';
import type { JarIndex, JarRecord } from './index.ts';
import { fill, readProject, type ProjectModule } from './modules.ts';
import { ConfinedRoot, CoverageLog, ReadRefusal } from './reader.ts';
import type { JarModMetadata, LoaderKind, LogCorrelation, ParityArtifact, ParityReport, ParityVerdict, TargetIdentity } from './types.ts';
import { checkRange, rangeSyntaxFor } from './versions.ts';

export type GitState = { branch: string | null; dirty: boolean | null; files: string[]; total: number; note?: string };
/** One JAR a recorded build made from an exact source. `currentDigest` is worked out here when it is left out. */
export type ReceiptFact = { artifactSha256: string; sourceDigest: string; currentDigest?: string | null; at: number; include?: string[]; tests?: string; testsPassed?: boolean };
export type ParityInput = { modId?: string; loader?: LoaderKind; /** The user's usual loader, used only when the instance does not say which one it runs. */ usualLoader?: LoaderKind; module?: string; gameRoot?: string; testedSha256?: string; git: GitState; receipts?: ReceiptFact[] };
type Built = JarRecord & { module: ProjectModule };

const straySuffix = /(?:smoketest|runtime-probe|runtime-test|test|probe)$/, strayWord = /(?:^|[-_.])(repro|scratch)(?:[-_.]|$)/i;
function strayReason(meta: JarModMetadata): string | null {
  const stem = meta.fileName.replace(/\.jar$/i, '').toLowerCase();
  if (meta.isAuxiliary && straySuffix.test(stem)) return `${meta.auxiliaryReason} in mods/`;
  const word = strayWord.exec(stem)?.[1].toLowerCase() || (/-probe$/.test(stem) ? 'probe' : '');
  return word && !meta.modIds.some(id => id.toLowerCase().includes(word)) ? `${word === 'repro' ? 'repro/scratch' : word} jar in mods/` : null;
}
const stemOf = (name: string) => name.replace(/\.jar$/i, '').replace(/[-_+]\d[\w.+-]*$/, '').toLowerCase();
/** Whether a JAR's declared loaders can run on the instance's loader. `null` when either side is unknown. */
export function loadsOn(loaders: LoaderKind[], target: LoaderKind, mcVersion: string | null): boolean | null {
  if (!loaders.length || target === 'unknown' || target === 'mixed') return null;
  if (loaders.includes(target)) return true;
  if (target === 'quilt') return loaders.includes('fabric');
  // NeoForge for 1.20.1 is a fork that still loads Forge's descriptor.
  return target === 'neoforge' && mcVersion === '1.20.1' && loaders.includes('forge');
}
const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`;
const short = (sha: string) => sha.slice(0, 12);

/** Resolves the folder that holds mods, logs and options for a target, or explains why there is none. */
export async function gameRootOf(root: ConfinedRoot, identity: TargetIdentity, chosen: string | undefined, signal?: AbortSignal): Promise<string> {
  if (chosen !== undefined) { if (chosen && !await root.isFolder(chosen, signal)) throw Object.assign(new Error('The selected game folder does not exist in this target'), { code: 'GAME_ROOT_MISSING' }); return chosen; }
  if (identity.gameRoot === null) throw Object.assign(new Error(`Several folders could hold the game (${(identity.gameRootChoices || []).map(name => name || 'the instance folder').join(', ')}). Choose one.`), { code: 'GAME_ROOT_AMBIGUOUS', choices: identity.gameRootChoices });
  return identity.gameRoot || '';
}

export async function checkParity(index: JarIndex, mod: ConfinedRoot, pack: ConfinedRoot, input: ParityInput, signal?: AbortSignal): Promise<ParityReport> {
  const [project, identity] = [await readProject(mod, { signal }), await detectIn(pack, signal)];
  if (pack.isFile || ['pack_archive', 'resource_pack', 'data_pack', 'mod_repo'].includes(identity.kind))
    throw Object.assign(new Error(identity.kind === 'pack_archive' ? 'This pack export only lists its mods. Link the installed instance to compare files.' : 'This target has no installed mods folder, so there is nothing to compare a build with.'), { code: 'NOT_AN_INSTANCE' });
  const game = await gameRootOf(pack, identity, input.gameRoot, signal), at = (name: string) => game ? game + '/' + name : name;
  const coverage = new CoverageLog(), notes: string[] = [], other: ParityArtifact[] = [];
  const merge = (log: CoverageLog) => { const value = log.value; coverage.seen(value.considered); coverage.read(value.read); for (const item of value.examples) coverage.skip(item.path, item.reason); const listed = value.examples.length; if (value.skipped > listed) coverage.omit(value.skipped - listed, 'not-listed'); if (value.omitted) coverage.omit(value.omitted, 'folder-too-large'); };

  // What was built, by module.
  const built: Built[] = [], folders = new Set<string>();
  for (const module of project.modules) {
    if (input.module && module.id !== input.module && module.path !== input.module && module.name !== input.module) continue;
    const folder = module.path ? module.path + '/build/libs' : 'build/libs';
    if (folders.has(folder)) continue; folders.add(folder);
    const scan = await index.scan(mod, folder, signal); merge(scan.coverage);
    for (const jar of scan.jars) built.push({ ...jar, module });
  }
  const mods = await index.scan(pack, at('mods'), signal); merge(mods.coverage);
  if (!mods.present) notes.push(`${at('mods')} does not exist in this target.`);

  // Which loader and game version the comparison is for.
  const known = ['forge', 'neoforge', 'fabric', 'quilt'], packLoader = input.loader || (known.includes(identity.loader) ? identity.loader : input.usualLoader && known.includes(input.usualLoader) ? input.usualLoader : 'unknown'), mc = identity.mcVersion;
  if (!input.loader && !known.includes(identity.loader) && packLoader !== 'unknown') notes.push(`The instance does not say which loader it runs; ${packLoader} is assumed from your Minecraft profile.`);
  const artifact = async (root: ConfinedRoot, jar: JarRecord, extra: Partial<ParityArtifact> = {}): Promise<ParityArtifact> => {
    const { meta } = jar, sidecar = await root.optional(jar.rel + '.sha256', 4096, signal), expected = sidecar ? /\b([a-fA-F0-9]{64})\b/.exec(sidecar)?.[1].toLowerCase() : undefined;
    return { path: meta.path, fileName: meta.fileName, size: meta.size, mtimeMs: meta.mtimeMs, sha256: meta.sha256, modIds: meta.modIds, version: meta.version, loader: meta.loader,
      ...(expected ? { staleSidecar: expected !== meta.sha256, sidecarExpectedSha256: expected } : {}), ...(meta.auxiliaryReason ? { auxiliaryReason: meta.auxiliaryReason } : {}), archiveState: meta.archiveState, descriptorState: meta.descriptorState, hashState: jar.cached ? 'cached' : 'fresh', ...extra };
  };
  const primaries: Built[] = [], auxiliary: Built[] = [], unknown: Built[] = [];
  for (const jar of built) if (jar.meta.isAuxiliary) auxiliary.push(jar); else if (!jar.meta.modIds.length) unknown.push(jar); else if (loadsOn(jar.meta.loaders, packLoader, mc) === false) other.push(await artifact(mod, jar, { module: jar.module.id, excluded: `built for ${jar.meta.loaders.join(' and ')}, the instance runs ${packLoader}` })); else primaries.push(jar);
  const forGame = primaries.filter(jar => !mc || checkRange(mc, jar.meta.mcVersionRange, rangeSyntaxFor(jar.meta.loader)) !== 'unsatisfied');
  if (forGame.length && forGame.length < primaries.length) for (const jar of primaries.filter(jar => !forGame.includes(jar))) other.push(await artifact(mod, jar, { module: jar.module.id, excluded: `built for Minecraft ${jar.meta.mcVersionRange}, the instance runs ${mc}` }));
  else if (primaries.length && !forGame.length) notes.push(`Every built JAR declares a Minecraft range that excludes ${mc}.`);
  const eligible = forGame.length ? forGame : primaries;

  // Which mod. A name is only taken over when it is the single possible answer.
  const has = (meta: JarModMetadata, id: string) => meta.modIds.some(value => value.toLowerCase() === id.toLowerCase());
  const rootIds = project.modules[0].modIds, projectIds = [...new Set(project.modules.flatMap(module => module.modIds))], builtIds = [...new Set(eligible.map(jar => jar.meta.primaryModId!))];
  const named = project.properties.mod_id && !project.properties.mod_id.includes('${') ? project.properties.mod_id : null;
  let modId = input.modId || null;
  if (!modId) {
    const shared = builtIds.length > 1 ? eligible[0].meta.modIds.filter(id => eligible.every(jar => has(jar.meta, id))) : [];
    modId = builtIds.length === 1 ? builtIds[0] : shared.length === 1 ? shared[0] : builtIds.length > 1 ? (rootIds.length === 1 && builtIds.includes(rootIds[0]) ? rootIds[0] : null)
      : projectIds.length === 1 ? projectIds[0] : rootIds.length === 1 ? rootIds[0] : projectIds.length ? null : named;
  }
  const selected = modId ? eligible.filter(jar => has(jar.meta, modId!)) : [];
  const loaders = [...new Set(selected.flatMap(jar => jar.meta.loaders))];

  // What is installed. Files that never load do not count as copies of the mod.
  const strays: ParityReport['strayModJars'] = [], installed: JarRecord[] = [], unidentified: JarRecord[] = [], active = new Map<string, string | null>();
  const builtStems = new Set((selected.length ? selected : unknown).map(jar => stemOf(jar.meta.fileName)));
  for (const jar of mods.jars) {
    const { meta } = jar, stray = strayReason(meta);
    if (stray) { strays.push({ fileName: meta.fileName, path: meta.path, reason: stray, sha256: meta.sha256 }); continue; }
    const mine = !!modId && has(meta, modId);
    if (meta.isAuxiliary) { if (mine) other.push(await artifact(pack, jar, { excluded: `${meta.auxiliaryReason} is not the mod itself` })); continue; }
    const loads = loadsOn(meta.loaders, packLoader, mc);
    if (loads !== false) for (const item of meta.declared) active.set(item.modId.toLowerCase(), item.version);
    if (mine) { if (loads === false) other.push(await artifact(pack, jar, { excluded: `made for ${meta.loaders.join(' and ')}, so ${packLoader} does not load it` })); else installed.push(jar); }
    else if (!meta.modIds.length && (builtStems.has(stemOf(meta.fileName)) || unknown.some(item => item.meta.sha256 === meta.sha256))) unidentified.push(jar);
  }
  for (const jar of unidentified) other.push(await artifact(pack, jar, { excluded: `its descriptor is ${jar.meta.archiveState === 'unreadable' ? 'unreadable' : jar.meta.descriptorState}, so it cannot be identified` }));
  for (const jar of unknown) other.push(await artifact(mod, jar, { module: jar.module.id, excluded: `its descriptor is ${jar.meta.archiveState === 'unreadable' ? 'unreadable' : jar.meta.descriptorState}, so it cannot be identified` }));

  // The bytes that decide are read now, whatever the index remembers.
  const refresh = async <T extends JarRecord>(root: ConfinedRoot, jars: T[]) => {
    const out: T[] = [];
    for (const [position, jar] of jars.entries()) {
      if (!jar.cached || position >= 12) { out.push(jar); continue; }
      try { out.push({ ...jar, meta: (await index.read(root, jar.rel, signal)).meta, cached: false }); }
      catch (error) { coverage.failed(jar.rel, error); notes.push(`${jar.meta.fileName} changed during the check (changed_during_scan) and was left out. Run the check again.`); }
    }
    return out;
  };
  const wanted = (jar: Built) => { const version = jar.module.modVersion?.value; return version && jar.meta.version === version ? 1 : 0; };
  const builds = (await refresh(mod, selected)).filter(jar => has(jar.meta, modId!)).sort((a, b) => wanted(b) - wanted(a) || b.meta.mtimeMs - a.meta.mtimeMs || (a.rel < b.rel ? -1 : 1));
  const copies = (await refresh(pack, installed)).filter(jar => has(jar.meta, modId!)).sort((a, b) => b.meta.mtimeMs - a.meta.mtimeMs || (a.rel < b.rel ? -1 : 1));
  const builtArtifacts = await Promise.all(builds.map(jar => artifact(mod, jar, { module: jar.module.id }))), installedArtifacts = await Promise.all(copies.map(jar => artifact(pack, jar)));
  const auxiliaryArtifacts = await Promise.all(auxiliary.filter(jar => !modId || !jar.meta.modIds.length || has(jar.meta, modId)).sort((a, b) => b.meta.mtimeMs - a.meta.mtimeMs).map(jar => artifact(mod, jar, { module: jar.module.id })));

  const { git } = input, place = pack.path.split('/').at(-1), libs = `${mod.path.split('/').at(-1)}/build/libs`;
  if (git.note) notes.push(git.note);
  if (git.dirty) notes.push(`Working tree has ${plural(git.total, 'uncommitted change')}; the built JAR may not reflect the current source.`);
  for (const item of [...builtArtifacts, ...installedArtifacts]) if (item.staleSidecar) notes.push(`Stale .sha256 sidecar next to ${item.fileName} (it says ${short(item.sidecarExpectedSha256!)}, the file is ${short(item.sha256)}). The sidecar was ignored.`);
  if (strays.length) notes.push(`${plural(strays.length, 'test or probe JAR')} in mods/: ${strays.slice(0, 12).map(item => item.fileName).join(', ')}`);

  const newest = builtArtifacts[0], only = installedArtifacts[0], dirty = git.dirty ? '. The working tree has edits that are not in this build' : '';
  let verdict: ParityVerdict, summary: string, choices: ParityReport['choices'];
  const several = selected.length > 1 && loaders.length > 1 && packLoader === 'unknown' && !copies.length;
  if ((!modId && eligible.length > 0) || (!modId && projectIds.length > 1) || several) {
    verdict = 'selection_required';
    const from = several ? selected : eligible;
    choices = (from.length ? from.map(jar => ({ modId: jar.meta.primaryModId!, loader: jar.meta.loader, module: jar.module.id, fileName: jar.meta.fileName })) : project.modules.flatMap(module => module.modIds.map(id => ({ modId: id, loader: module.loader, module: module.id, fileName: '' })))).slice(0, 60);
    summary = several ? `${modId} is built for ${loaders.join(' and ')} and the instance's loader is unknown. Choose which one to compare.` : `This project builds ${plural(new Set(choices.map(item => item.modId)).size, 'different mod')}. Choose which one to compare.`;
  } else if (!builtArtifacts.length) {
    verdict = 'unbuilt';
    summary = modId && (primaries.length || other.some(item => item.module)) ? `No built JAR in ${libs} declares "${modId}" for ${packLoader === 'unknown' ? 'this instance' : packLoader}${mc ? ' ' + mc : ''}.` : `No primary built JAR found in ${libs}${installedArtifacts.length ? ` (${installedArtifacts.length} installed in the instance)` : ''}.`;
  } else if (!installedArtifacts.length) {
    verdict = 'not_installed'; summary = `Built ${newest.fileName} (${short(newest.sha256)}) is not installed in ${place}/${at('mods')}.`;
    if (unidentified.length) summary += ` ${plural(unidentified.length, 'file')} there could not be identified and may be it.`;
  } else if (installedArtifacts.length > 1) {
    verdict = 'duplicate_mod_id'; summary = `Found ${installedArtifacts.length} installed JARs declaring "${modId}" in ${place}/${at('mods')}: ${installedArtifacts.map(item => item.fileName).join(', ')}.`;
  } else {
    const match = builtArtifacts.find(item => item.sha256 === only.sha256);
    if (match && match.sha256 !== newest.sha256) { verdict = 'older_build_installed'; summary = `Installed ${only.fileName} is the earlier build ${match.fileName} (${short(match.sha256)}), not the current ${newest.fileName} (${short(newest.sha256)}).`; }
    else if (match) { verdict = match.fileName === only.fileName ? 'exact_match' : 'exact_match_renamed'; summary = verdict === 'exact_match' ? `Exact SHA-256 match for ${only.fileName} (${short(only.sha256)})${dirty}.` : `Exact SHA-256 match (${short(only.sha256)}), renamed from ${match.fileName} to ${only.fileName}${dirty}.`; }
    else {
      const same = newest.fileName === only.fileName;
      if (git.dirty) { verdict = 'mismatch_and_unbuilt_source'; summary = `${same ? 'Same filename' : 'Different filename'} (${newest.fileName} vs ${only.fileName}), SHA-256 mismatch (${short(newest.sha256)} vs ${short(only.sha256)}), and ${plural(git.total, 'uncommitted source change')}.`; }
      else if (same || (newest.version && only.version && newest.version === only.version)) { verdict = 'same_name_sha_mismatch'; summary = `Same ${same ? 'filename' : 'version'} (${only.fileName}) but SHA-256 differs: built ${short(newest.sha256)} vs installed ${short(only.sha256)}.`; }
      else { verdict = 'version_mismatch'; summary = `Version mismatch: built ${newest.fileName} (${newest.version || 'unknown'}, ${short(newest.sha256)}) vs installed ${only.fileName} (${only.version || 'unknown'}, ${short(only.sha256)}).`; }
    }
  }

  const log = await correlateLog(pack, at, modId, installedArtifacts, coverage, signal);
  const logNote: Partial<Record<LogCorrelation['status'], string>> = {
    log_older_than_mods_dir: 'logs/latest.log predates newer changes in mods/ and cannot prove which installed file last ran.', version_conflict: `The newest launch loaded ${modId} ${log.loadedVersion}, which is not the version in mods/.`,
    failed: `The newest launch reports a problem with ${modId}. It is not evidence that the mod loaded.`, mentioned: `logs/latest.log mentions ${modId} but does not show that it loaded.`, unreadable: 'logs/latest.log could not be read.',
  };
  if (logNote[log.status]) notes.push(logNote[log.status]!);

  const comparable = installedArtifacts.length === 1 && builtArtifacts.length > 0 && verdict !== 'selection_required', matches = comparable && builtArtifacts.some(item => item.sha256 === only.sha256);
  const recorded = newest && input.receipts?.find(item => item.artifactSha256 === newest.sha256), receipt = recorded && { ...recorded, currentDigest: recorded.currentDigest !== undefined ? recorded.currentDigest : await projectInputs(mod, { include: recorded.include, signal }).then(inputs => inputs.digest, () => { signal?.throwIfAborted(); return null; }) }, tested = input.testedSha256?.toLowerCase(), current = (only || newest)?.sha256;
  const staleAgainstTestedSha = tested && verdict !== 'selection_required' ? current !== tested : undefined;
  if (staleAgainstTestedSha) notes.push(`The tested SHA-256 (${short(tested!)}) is stale against the current file (${current ? short(current) : 'none'}).`);
  const checks: ParityReport['checks'] = {
    installedMatchesBuild: comparable ? { result: matches ? 'yes' : 'no', reason: matches ? 'The installed file and a build are byte for byte the same.' : 'The installed bytes differ from every selected build.' } : { result: verdict === 'not_installed' && !unidentified.length ? 'no' : 'unknown', reason: summary },
    buildMatchesSource: receipt ? receipt.currentDigest === null ? { result: 'unknown', reason: 'The current source could not be compared with the recorded build.' } : receipt.currentDigest === receipt.sourceDigest ? { result: 'yes', reason: `A recorded build of this exact source produced this file.${receipt.tests ? ` Its tests: ${receipt.tests}.` : ' That build ran no tests.'}` } : { result: 'no', reason: 'The source changed after the recorded build.' }
      : { result: 'unknown', reason: git.dirty ? 'There are uncommitted changes and no recorded build of them.' : 'No recorded build links this file to the source.' },
    testedHashMatches: tested ? current ? { result: current === tested ? 'yes' : 'no', reason: current === tested ? 'The tested hash is the current file.' : 'The tested hash belongs to another file.' } : { result: 'unknown', reason: 'There is no current file to compare.' } : { result: 'unknown', reason: 'No tested hash was given.' },
    launchLoaded: log.status === 'matched' ? { result: 'yes', reason: `The newest launch lists ${modId}${log.loadedVersion ? ' ' + log.loadedVersion : ''}. A log names versions, not files.` } : log.status === 'failed' || log.status === 'version_conflict' ? { result: 'no', reason: logNote[log.status]! } : { result: 'unknown', reason: logNote[log.status] || (log.status === 'no_log' ? 'There is no latest.log.' : 'The newest launch does not mention it.') },
  };
  const owners = project.modules.filter(module => packLoader === 'unknown' || loadsOn([module.loader], packLoader, mc) !== false);
  const optionalDependencies = optional(owners, active, packLoader);
  const doubtful = [...builtArtifacts.slice(0, 1), ...installedArtifacts].some(item => item.archiveState !== 'ok' || item.descriptorState === 'partial');
  return {
    schema: 1, checkedAt: Date.now(), modRoot: mod.path, packRoot: pack.path, modId, loader: packLoader, mcVersion: mc, gitBranch: git.branch, gitDirty: git.dirty, gitDirtyFiles: git.files, verdict, summary,
    confidence: verdict === 'selection_required' ? 'unknown' : coverage.value.complete && !unidentified.length && !doubtful && mods.present ? 'verified' : 'partial', checks,
    builtArtifacts, auxiliaryArtifacts, installedArtifacts, ...(other.length ? { otherArtifacts: other } : {}), ...(choices ? { choices } : {}), strayModJars: strays, logCorrelation: log,
    ...(optionalDependencies.length ? { optionalDependencies } : {}), ...(staleAgainstTestedSha !== undefined ? { staleAgainstTestedSha } : {}), coverage: coverage.value, notes,
  };
}

const platform = new Set(['minecraft', 'forge', 'neoforge', 'java', 'fabricloader', 'quilt_loader']);
function optional(modules: ProjectModule[], active: Map<string, string | null>, loader: LoaderKind): NonNullable<ParityReport['optionalDependencies']> {
  const out = new Map<string, NonNullable<ParityReport['optionalDependencies']>[number]>();
  for (const module of modules) for (const { view, descriptor } of module.descriptors) if (view === 'source') for (const item of descriptor.dependencies as DeclaredDependency[]) {
    if (item.relation !== 'optional' || platform.has(item.modId.toLowerCase())) continue;
    const modId = fill(item.modId, { values: {} }), key = item.owner + '\0' + modId.toLowerCase(); if (out.has(key)) continue;
    const present = active.has(modId.toLowerCase()), version = active.get(modId.toLowerCase()) || null, range = Array.isArray(item.versionRange) ? item.versionRange.join(' || ') : item.versionRange;
    out.set(key, { modId, optionalStatus: present ? 'present' : 'absent', owner: item.owner, ...(range ? { versionRange: range } : {}), ...(version ? { installedVersion: version } : {}), ...(present && range ? { range: checkRange(version, item.versionRange, rangeSyntaxFor(loader === 'unknown' ? descriptor.kind : loader)) } : {}) });
  }
  return [...out.values()];
}

async function correlateLog(pack: ConfinedRoot, at: (name: string) => string, modId: string | null, installed: ParityArtifact[], coverage: CoverageLog, signal?: AbortSignal): Promise<LogCorrelation> {
  const rel = at('logs/latest.log'); pack.ask(rel);
  let modsDirMtimeMs: number | null = null;
  try { modsDirMtimeMs = (await pack.identify(at('mods'), signal)).identity.mtimeMs; } catch (error) { if (!(error instanceof ReadRefusal)) throw error; }
  for (const jar of installed) if (modsDirMtimeMs === null || jar.mtimeMs > modsDirMtimeMs) modsDirMtimeMs = jar.mtimeMs;
  const none: LogCorrelation = { status: 'no_log', logPath: null, logMtimeMs: null, modsDirMtimeMs, evidence: [] };
  const kind = await pack.kind(rel, signal); if (kind !== 'file') { if (kind !== 'missing' && kind !== 'not-a-folder') { coverage.skip(rel, kind); return { ...none, status: 'unreadable' }; } return none; }
  const logPath = pack.path + '/' + rel;
  let read; try { read = await readLogDocument(pack, rel, { watch: modId ? [modId] : [], signal }); }
  catch (error) { coverage.failed(rel, error); return { ...none, status: 'unreadable', logPath, complete: false }; }
  const { document, parser } = read, launch = document.launches.at(-1), id = modId?.toLowerCase() || '', loaded = launch?.mods[id], failed = launch?.failed.filter(item => item.modId === id) || [], mentions = parser.mentions.filter(item => item.launch === launch?.index);
  const evidence: string[] = [], where = (line: number | null) => `latest.log${line === null ? '' : ':' + line}`;
  if (loaded) evidence.push(`${where(loaded.line)} lists ${modId}${loaded.version ? ' ' + loaded.version : ''} as loaded`);
  for (const item of failed.slice(0, 4)) evidence.push(`${where(item.line)} reports a problem: ${item.reason}`);
  if (!loaded && !failed.length) for (const item of mentions.slice(0, 4)) evidence.push(`${where(item.line)} mentions ${modId}${item.version ? ' ' + item.version : ''}`);
  if (document.launches.length > 1) evidence.push(`Only the newest of ${document.launches.length} launches in this file was used`);
  evidence.push(...document.limitations.slice(0, 2));
  const installedVersion = installed.find(item => item.version)?.version || null, loadedVersion = loaded?.version || null;
  const status: LogCorrelation['status'] = modsDirMtimeMs !== null && document.mtimeMs + 1000 < modsDirMtimeMs ? 'log_older_than_mods_dir' : failed.length ? 'failed' : loaded ? loadedVersion && installedVersion && loadedVersion !== installedVersion ? 'version_conflict' : 'matched' : mentions.length ? 'mentioned' : 'absent';
  return { status, logPath, logMtimeMs: document.mtimeMs, modsDirMtimeMs, evidence, loadedVersion, launches: document.launches.length, complete: document.complete };
}
