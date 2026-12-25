/**
 * MC-08: what a release would be on each provider, worked out without contacting one. Projects and dependencies are
 * matched only by the IDs the user gave. Whatever a provider cannot express, or has no ID for, stays an open question
 * instead of being guessed from a title.
 */
import { checkRange, rangeSyntaxFor } from '../versions.ts';
import type { LoaderKind } from '../types.ts';
import type { ReleaseEdition } from './manifest.ts';

export const providerIds = ['modrinth', 'curseforge', 'github'] as const;
export type ProviderId = typeof providerIds[number];
export const providerNames: Record<ProviderId, string> = { modrinth: 'Modrinth', curseforge: 'CurseForge', github: 'GitHub Releases' };
/** IDs the user confirmed for one project folder. A dependency set to `omit` is deliberately not declared there. */
export type ProviderProject = {
  modrinth?: string; curseforge?: string; github?: string; /** Extra repositories to look dependencies up in. */ maven?: string[];
  dependencies?: Record<string, { modrinth?: string; curseforge?: string }>;
};
export type RemoteFile = { name: string; sha512?: string; sha1?: string; md5?: string; sha256?: string };
export type RemoteVersion = { id: string; version: string; title: string; channel: string; loaders: string[]; gameVersions: string[]; date: string; files: RemoteFile[]; dependencies: { project: string; relation: string }[]; draft?: boolean; url?: string };
export type RemoteState = { provider: ProviderId; project: string; title: string; fetched: number; versions: RemoteVersion[]; complete: boolean; problem?: string };
export type PlanRow = { field: string; local: string; remote: string; intended: string; evidence: string };
export type ProviderPlan = { provider: ProviderId; project: string; rows: PlanRow[]; unsupported: string[]; consequences: string[]; blockers: string[]; warnings: string[]; relations: { modId: string; project: string; relation: string }[]; gameVersions: string[]; loaders: string[] };

const platform = new Set(['minecraft', 'forge', 'neoforge', 'java', 'fabricloader', 'fabric-loader', 'quilt_loader']);
export const validProject: Record<ProviderId, RegExp> = { modrinth: /^[A-Za-z0-9]{8}$/, curseforge: /^\d{1,12}$/, github: /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/ };
const relationNames: Record<ProviderId, Record<string, string>> = {
  modrinth: { required: 'required', optional: 'optional', incompatible: 'incompatible', embedded: 'embedded' },
  curseforge: { required: 'requiredDependency', optional: 'optionalDependency', incompatible: 'incompatible', embedded: 'embeddedLibrary' }, github: {},
};
export const loaderNames: Record<ProviderId, Partial<Record<LoaderKind, string>>> = { modrinth: { forge: 'forge', neoforge: 'neoforge', fabric: 'fabric', quilt: 'quilt' }, curseforge: { forge: 'Forge', neoforge: 'NeoForge', fabric: 'Fabric', quilt: 'Quilt' }, github: {} };
const same = (file: RemoteFile, edition: ReleaseEdition) => { const own = edition.file; return !!own && (!!file.sha512 && file.sha512 === own.sha512 || !!file.sha256 && file.sha256 === own.sha256 || !!file.sha1 && file.sha1 === own.sha1 || !!file.md5 && file.md5 === own.md5); };
export const tagFor = (edition: ReleaseEdition) => edition.tag || (edition.version ? 'v' + edition.version : '');

export function planFor(provider: ProviderId, edition: ReleaseEdition, project: ProviderProject | null, remote: RemoteState | null, choice: { gameVersions?: string[] } = {}): ProviderPlan {
  const id = project?.[provider] || '', known = remote?.project === id ? remote : null, plan: ProviderPlan = { provider, project: id, rows: [], unsupported: [], consequences: [], blockers: [], warnings: [], relations: [], gameVersions: [], loaders: [] }, version = edition.version || '';
  const row = (field: string, local: string | null | undefined, last: string | null | undefined, intended: string | null | undefined, evidence: string) => plan.rows.push({ field, local: local || '—', remote: known ? last || 'none' : 'not fetched', intended: intended || 'open', evidence });
  if (!id) plan.blockers.push(`No ${providerNames[provider]} project ID is set for this project.`); if (!edition.file) plan.blockers.push('There is no single built JAR to publish.'); if (!version) plan.blockers.push('The version is not known.');
  if (known?.problem) plan.warnings.push(known.problem); if (known && !known.complete) plan.warnings.push('Only the newest versions of this project were read, so an older duplicate would not be seen.');

  // ── what is there already ──
  const loader = loaderNames[provider][edition.loader], copies = known?.versions.filter(item => item.files.some(file => same(file, edition))) || [];
  const alike = known?.versions.filter(item => provider === 'github' ? item.version === tagFor(edition) : item.version === version || item.title === version || item.files.some(file => file.name === edition.file?.name)) || [];
  const peers = alike.filter(item => provider === 'github' || (!item.loaders.length || !loader || item.loaders.some(name => name.toLowerCase() === loader.toLowerCase())) && (!item.gameVersions.length || !edition.mcVersion || item.gameVersions.includes(edition.mcVersion)));
  if (copies.length) plan.blockers.push(`This exact file is already published as ${copies.map(item => `${item.version} (${item.id})`).slice(0, 3).join(', ')}.`);
  else if (peers.length && provider !== 'github') plan.blockers.push(`Version ${version} is already published for this loader and game version with other contents (${peers.map(item => item.id).slice(0, 3).join(', ')}). Give the new file its own version.`);
  else if (alike.length && provider !== 'github') plan.warnings.push(`Version ${version} exists for another loader or game version (${alike.map(item => item.id).slice(0, 3).join(', ')}).`);
  const latest = known?.versions.find(item => !loader || !item.loaders.length || item.loaders.some(name => name.toLowerCase() === loader.toLowerCase())) || known?.versions[0];

  row('Project', project?.[provider], known?.title, id, 'the ID you set'); row('Version', version, latest?.version, provider === 'github' ? tagFor(edition) : version, edition.versionFrom); row('Channel', edition.channel, latest?.channel, edition.channel, edition.channelFrom);
  row('File', edition.file ? `${edition.file.name}, SHA-256 ${edition.file.sha256.slice(0, 12)}…` : null, latest?.files[0]?.name, edition.file?.name, edition.file?.path || 'build/libs');
  if (provider === 'github') {
    if (known?.versions.some(item => item.version === tagFor(edition) && !copies.includes(item))) plan.blockers.push(`A release for ${tagFor(edition)} already exists there.`);
    plan.unsupported.push('GitHub has no fields for loaders, game versions or dependencies; they are only in the text and file name.'); plan.consequences.push(`Creates a draft release for the tag ${tagFor(edition) || '(none)'} and adds the file to it. GitHub creates the tag when a release without one is made public.`); return plan;
  }

  // ── game versions and loaders ──
  if (loader) plan.loaders.push(loader); else plan.blockers.push(`${edition.loader} has no name on ${providerNames[provider]}.`);
  const wanted = choice.gameVersions?.length ? choice.gameVersions : edition.mcVersion ? [edition.mcVersion] : []; plan.gameVersions = [...new Set(wanted)];
  if (!plan.gameVersions.length) plan.blockers.push('No game version is known for this edition.');
  for (const game of plan.gameVersions) { const state = checkRange(game, edition.gameRange, rangeSyntaxFor(edition.loader)); if (state === 'unsatisfied') plan.blockers.push(`The JAR refuses Minecraft ${game}: it allows ${edition.gameRange}.`); else if (game !== edition.mcVersion) plan.warnings.push(`Minecraft ${game} is not the version this edition is built for, and no check with it is recorded.`); }
  row('Loaders', edition.loaders.join(', '), latest?.loaders.join(', '), plan.loaders.join(', '), 'the packaged descriptor'); row('Game versions', edition.gameRange || edition.mcVersion, latest?.gameVersions.join(', '), plan.gameVersions.join(', '), edition.mcFrom || 'the packaged descriptor');

  // ── dependencies ──
  for (const item of edition.dependencies) {
    if (platform.has(item.modId) || edition.modIds.includes(item.modId)) continue; const relation = relationNames[provider][item.relation], entry = project?.dependencies?.[item.modId]?.[provider], local = `${item.relation}${item.range ? ' ' + item.range : ''}`;
    const last = latest?.dependencies.find(other => other.project === entry); let intended = 'open';
    if (entry === 'omit') { intended = 'left out'; plan.consequences.push(`${item.modId} (${item.relation}) is not declared on ${providerNames[provider]}, as you chose.`); }
    else if (!relation) { plan.unsupported.push(`${item.modId} is ${item.relation}, which ${providerNames[provider]} cannot express. It is left out.`); intended = 'cannot be expressed'; }
    else if (!entry) { plan.unsupported.push(`${item.modId} (${item.relation}) has no ${providerNames[provider]} project ID. Set one, or choose to leave it out.`); if (item.relation === 'required' || item.relation === 'embedded') plan.blockers.push(`The ${item.relation} dependency ${item.modId} is not mapped to a project.`); }
    else { plan.relations.push({ modId: item.modId, project: entry, relation }); intended = `${relation} ${entry}`; }
    row('Dependency ' + item.modId, local, last ? `${last.relation} ${last.project}` : null, intended, item.from);
  }
  for (const last of latest?.dependencies || []) if (last.project && !plan.relations.some(item => item.project === last.project)) plan.warnings.push(`The last published version ${latest!.version} declares project ${last.project} (${last.relation}), and this one would not.`);
  if (edition.dependencies.some(item => !platform.has(item.modId) && item.range)) plan.unsupported.push(`Version ranges of dependencies stay in the JAR; ${providerNames[provider]} shows only the project.`);
  plan.consequences.push(provider === 'modrinth' ? 'Creates one new version with this file. Players and launchers can see it at once unless it is made as a draft.' : 'Submits one file. CurseForge reviews it, and a file marked for manual release waits for you after that.');
  return plan;
}
/** Every project ID a build script or property file names, with its line. They are offered, never used by themselves. */
export function namedProjects(files: { path: string; text: string }[]): { provider: ProviderId; id: string; source: string }[] {
  const out: { provider: ProviderId; id: string; source: string }[] = [], put = (provider: ProviderId, id: string, source: string) => { if (validProject[provider].test(id) && !out.some(item => item.provider === provider && item.id === id)) out.push({ provider, id, source }); };
  for (const { path, text } of files) {
    const lines = text.split('\n'); let block: ProviderId | null = null;
    lines.forEach((line, index) => {
      const source = `${path}:${index + 1}`; if (/^\s*(?:#|\/\/)/.test(line)) return;
      const direct = /^\s*(?:ext\.)?(curse(?:forge)?|modrinth)_?(?:project_?)?id\s*=\s*['"]?([A-Za-z0-9]+)['"]?\s*$/i.exec(line); if (direct) { put(/^curse/i.test(direct[1]) ? 'curseforge' : 'modrinth', direct[2], source); return; }
      const opens = /^\s*(curseforge|modrinth)\s*\{/.exec(line); if (opens) block = opens[1] as ProviderId; const inside = block && /\b(?:projectId|id)\s*(?:=|\.set\(|\s)\s*['"]([A-Za-z0-9]+)['"]/.exec(line); if (inside) put(block!, inside[1], source); if (/^\s*\}/.test(line)) block = null;
    });
  }
  return out;
}
export const githubProject = (origin: string): string | null => { const match = /github\.com[/:]([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(origin); return match && validProject.github.test(match[1]) ? match[1] : null; };
