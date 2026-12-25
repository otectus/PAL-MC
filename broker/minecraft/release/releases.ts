/**
 * MC-08, the broker's half: reviews a release, keeps the user's project IDs and edited notes, reads what is published
 * when asked to, and publishes one file to one provider after a review of exactly that request. A conversation can
 * only ask for the review; reading from providers and publishing are started by the person at this computer.
 */
import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Core } from '../../core.ts';
import type { Operation } from '../../operations/store.ts';
import { reviewable } from '../../permissions.ts';
import { localTarget, type TargetAccess } from '../access.ts';
import { gitState } from '../git.ts';
import type { GitState } from '../parity.ts';
import { ConfinedRoot, scopeOf, type ReadScope } from '../reader.ts';
import { redactText } from '../redact.ts';
import type { MinecraftWorkspaceService } from '../service.ts';
import type { AnalysisReport } from '../types.ts';
import type { Channel, Coordinate, History, ReleaseEdition, RepositoryFact } from './manifest.ts';
import { planFor, providerIds, providerNames, validProject, type ProviderId, type ProviderPlan, type ProviderProject, type RemoteFile, type RemoteState, type RemoteVersion } from './mapping.ts';
import { contracts, credentialIds, mavenOrigins, ProviderError, Providers, publishPurpose, purposeNames, readPurpose, transportLimits, type Purpose, type Transport } from './providers.ts';
import { readRange, type RangeRequest, type ReleaseRange } from './range.ts';

export type ReviewArgs = RangeRequest & { module?: string; version?: string; channel?: Channel; file?: string };
export type PublishRequest = ReviewArgs & { cwd: string; provider: ProviderId; module: string; gameVersions?: string[]; /** Keep it from the public where the provider can. */ draft: boolean };
type Kept = { project: ProviderProject; remote: { state: RemoteState; etag: string }; notes: { text: string; module: string; version: string }; repositories: RepositoryFact[]; published: Publication };
export type Publication = { operationId: string; provider: ProviderId; project: string; module: string; version: string; sha256: string; hashes: { sha512: string; sha1: string; md5: string }; at: number; state: 'published' | 'partial' | 'unknown' | 'failed'; id: string; url: string; note: string };
type Prepared = { digest: string; request: PublishRequest; access: TargetAccess; plan: ProviderPlan; edition: ReleaseEdition; payload: Record<string, unknown>; changelog: string; review: string };

const modId = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/), entry = (provider: ProviderId) => z.union([z.string().regex(validProject[provider], `is not a ${providerNames[provider]} project ID`), z.literal('omit')]).optional();
/** Only plain IDs and HTTPS addresses; an empty value takes one back. */
export const projectSchema = z.strictObject({
  modrinth: z.string().regex(validProject.modrinth, 'is not a Modrinth project ID (8 letters and digits, on the project page)').optional(), curseforge: z.string().regex(validProject.curseforge, 'is not a CurseForge project ID (a number, on the project page)').optional(), github: z.string().regex(validProject.github, 'is not owner/repository').optional(),
  maven: z.array(z.string().max(300).refine(value => { try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && url.hostname.includes('.'); } catch { return false; } }, 'must be a plain https:// repository address')).max(8).optional(),
  dependencies: z.record(modId, z.strictObject({ modrinth: entry('modrinth'), curseforge: entry('curseforge') })).optional(),
});
const refuse = (message: string, code = 'release_blocked') => Object.assign(new Error(message), { code });
const noteKey = (module: string, version: string) => `${module}\n${version}`, digestOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export class Releases {
  private readonly core: Core; private readonly service: MinecraftWorkspaceService; readonly providers: Providers;
  /** Tests answer requests themselves; everything else about a request stays as it is. */
  transport: Transport; private readonly previews = new Map<string, { prepared: Prepared; expires: number }>();
  constructor(core: Core, service: MinecraftWorkspaceService) { this.core = core; this.service = service; this.transport = { key: (purpose, origin) => this.key(purpose, origin) }; this.providers = new Providers(this.transport); }

  // ---------- what is kept for a project ----------
  private get<K extends keyof Kept>(project: string, kind: K, key = ''): Kept[K] | null { const row = this.core.store.db.prepare('SELECT data FROM mc_release WHERE project=? AND kind=? AND key=?').get(project, kind, key); return row ? JSON.parse(String(row.data)) : null; }
  private put<K extends keyof Kept>(project: string, kind: K, key: string, value: Kept[K] | null) {
    if (value === null) this.core.store.db.prepare('DELETE FROM mc_release WHERE project=? AND kind=? AND key=?').run(project, kind, key);
    else this.core.store.db.prepare('INSERT INTO mc_release(project,kind,key,updated,data) VALUES (?,?,?,?,?) ON CONFLICT(project,kind,key) DO UPDATE SET updated=excluded.updated,data=excluded.data').run(project, kind, key, Date.now(), JSON.stringify(value));
  }
  private remotes(project: string) { const own = this.get(project, 'project'); return providerIds.flatMap(provider => { const kept = this.get(project, 'remote', provider); return kept && kept.state.project === own?.[provider] ? [kept.state] : []; }); }
  published(project: string): Publication[] { return this.core.store.db.prepare("SELECT data FROM mc_release WHERE project=? AND kind='published' ORDER BY updated DESC,rowid DESC LIMIT 100").all(project).map(row => JSON.parse(String(row.data))); }

  // ---------- keys ----------
  private reference(purpose: Purpose) { return 'provider:' + credentialIds[purpose]; }
  private key(purpose: Purpose, origin: string) { return (contracts[purpose].origins as readonly string[]).includes(origin) ? this.core.credentials.key(credentialIds[purpose], contracts[purpose].origins[0], this.reference(purpose)) : ''; }
  saveKey(purpose: unknown, key: unknown) {
    this.service.requireEnabled(); if (typeof purpose !== 'string' || !Object.hasOwn(contracts, purpose)) throw refuse('Choose which key this is.', 'INVALID_ARGUMENTS'); const known = purpose as Purpose;
    this.core.credentials.update(credentialIds[known], key, contracts[known].origins[0], this.reference(known)); this.core.changed(); return this.keys();
  }
  keys() { return (Object.keys(contracts) as Purpose[]).map(purpose => ({ purpose, name: purposeNames[purpose], origin: contracts[purpose].origins[0], saved: !!this.key(purpose, contracts[purpose].origins[0]), use: purpose === 'curseforge-catalog' ? 'reads what is published' : purpose === 'curseforge-upload' ? 'submits files' : 'creates versions, and reads drafts' })); }

  // ---------- review ----------
  /** The project's own checkout, and editions kept in checkouts of their own directly inside it. */
  private async histories(mod: ReadScope, args: ReviewArgs, signal: AbortSignal): Promise<History[]> {
    const inside: string[] = []; for (const item of await readdir(mod.path, { withFileTypes: true })) if (item.isDirectory() && !item.name.startsWith('.') && inside.length < 6 && await lstat(join(mod.path, item.name, '.git')).catch(() => null) && (await Promise.all(['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'].map(name => lstat(join(mod.path, item.name, name)).then(() => true, () => false)))).some(Boolean)) inside.push(item.name);
    // A range the user names belongs to the checkout of the edition they name, and otherwise to the project's own.
    const wanted = inside.find(name => args.module === name || args.module === ':' + name || args.module?.startsWith(':' + name + ':')) || '', { from, to, compare } = args;
    return (await Promise.all(['', ...inside].map(async (path): Promise<History[]> => {
      if (args.module && path !== wanted) return []; const scope = path ? await scopeOf(join(mod.path, path), mod.exclude).catch(() => null) : mod; if (!scope || mod.exclude.some(item => item.dev === scope.dev && item.ino === scope.ino)) return [];
      const own = await this.history(scope, path === wanted ? { from, to, compare } : { compare }, signal), put = (name: string) => path ? `${path}/${name}` : name, place = <T extends { path: string; from?: string }>(item: T): T => ({ ...item, path: put(item.path), ...(item.from ? { from: put(item.from) } : {}) });
      if (path) { own.git.files = own.git.files.map(put); if (own.range) { own.range.files = own.range.files.map(place); own.range.pairs = own.range.pairs.map(place); for (const commit of own.range.commits) commit.files = commit.files.map(place); } }
      return [{ path, scope, ...own, receipts: this.service.builds.facts(scope), runs: this.service.builds.recorded(scope) }];
    }))).flat();
  }
  private async history(mod: ReadScope, args: RangeRequest, signal: AbortSignal): Promise<{ range: ReleaseRange | null; problem?: string; git: GitState }> {
    const runner = this.core.workbench.execution, git = await gitState(runner, mod.path, signal);
    try {
      const range = await readRange(runner, mod.path, args, signal);
      // Git names files from every folder, also from those this answer may not read.
      if (mod.exclude.length) { range.files = []; range.pairs = []; range.totalFiles = 0; for (const commit of range.commits) { commit.files = []; commit.moreFiles = 0; } git.files = []; range.problems.push('Changed files are not listed because part of this project has a stricter permission.'); }
      return { range, git };
    } catch (error: any) { signal.throwIfAborted(); if (error?.code === 'INVALID_REF' || error?.code === 'REF_MISSING') throw error; return { range: null, git, problem: error?.code === 'isolation_unavailable' ? 'The history was not read: isolated Git is unavailable on this computer.' : redactText(String(error?.message || error), 300) }; }
  }
  async review(mod: ReadScope, args: ReviewArgs, signal: AbortSignal = AbortSignal.timeout(120_000)): Promise<AnalysisReport> {
    const { module, version, channel, file } = args, histories = await this.histories(mod, args, signal);
    return await this.service.analyze('releaseReview', { mod, module, version, channel, file, histories, project: this.get(mod.path, 'project'), remote: this.remotes(mod.path), repositories: this.get(mod.path, 'repositories') || [] }, signal);
  }
  private async scope(cwd: unknown): Promise<TargetAccess> { this.service.requireEnabled(); if (typeof cwd !== 'string' || !cwd) throw refuse('Choose a project first.', 'INVALID_ARGUMENTS'); return await localTarget(this.core, { path: cwd }); }
  /** Everything the release screen shows beside the review itself. */
  async state(cwd: string) {
    const { scope } = await this.scope(cwd), project = this.get(scope.path, 'project');
    return { project: project || {}, keys: this.keys(), remote: this.remotes(scope.path).map(({ versions, ...state }) => ({ ...state, count: versions.length, newest: versions.slice(0, 5) })), published: this.published(scope.path).map(item => ({ ...item, active: this.core.workbench.runControllers.has(item.operationId) })) };
  }
  async setProject(cwd: string, value: unknown) {
    const { scope } = await this.scope(cwd), clean = (input: any): any => input && typeof input === 'object' && !Array.isArray(input) ? Object.fromEntries(Object.entries(input).map(([key, item]) => [key, clean(item)]).filter(([, item]) => item !== '' && item !== undefined && item !== null && !(typeof item === 'object' && !Array.isArray(item) && !Object.keys(item).length))) : typeof input === 'string' ? input.trim() : input, parsed = projectSchema.safeParse(clean(value ?? {}));
    if (!parsed.success) throw refuse(parsed.error.issues.slice(0, 3).map(issue => `${issue.path.join(' › ') || 'Project'} ${issue.message}`).join('; '), 'INVALID_ARGUMENTS');
    this.put(scope.path, 'project', '', parsed.data); return await this.state(cwd);
  }
  /** The user's own text for one edition and version. The evidence of the review is not touched by it. */
  async notes(cwd: string, module: string, version: string) { const { scope } = await this.scope(cwd); return { text: this.get(scope.path, 'notes', noteKey(module, version))?.text ?? null }; }
  async saveNotes(cwd: string, module: string, version: string, text: unknown) {
    const { scope } = await this.scope(cwd); if (typeof module !== 'string' || typeof version !== 'string' || module.length > 300 || version.length > 200 || text !== null && (typeof text !== 'string' || text.length > 60_000)) throw refuse('Release notes can have up to 60,000 characters.', 'INVALID_ARGUMENTS');
    this.put(scope.path, 'notes', noteKey(module, version), typeof text === 'string' ? { text, module, version } : null); return { text };
  }

  // ---------- reading from providers ----------
  /** Exactly what a read would tell each provider, for the person to agree to. */
  async disclosure(cwd: string) {
    const { scope } = await this.scope(cwd), project = this.get(scope.path, 'project');
    return providerIds.flatMap(provider => project?.[provider] ? [{ provider, name: providerNames[provider], host: new URL(contracts[readPurpose[provider]].origins[0]).host, sends: `project ${project[provider]}`, key: !!this.key(readPurpose[provider], contracts[readPurpose[provider]].origins[0]), needsKey: provider === 'curseforge' }] : []);
  }
  private consented(consent: unknown) { if (consent !== true) throw refuse('Reading from a provider tells it which project you are looking at. Agree to that first.', 'CONSENT_REQUIRED'); }
  private async fetchOne(path: string, provider: ProviderId, id: string, signal: AbortSignal) {
    const before = this.get(path, 'remote', provider), read = await this.providers.read(provider, id, signal, before?.state.project === id ? before : null); this.put(path, 'remote', provider, read); return read.state;
  }
  /** Reads each provider on its own, so one that fails does not hide what another said. */
  async fetch(cwd: string, providers: unknown, consent: unknown, signal: AbortSignal = AbortSignal.timeout(transportLimits.overallMs)) {
    const { scope } = await this.scope(cwd), project = this.get(scope.path, 'project'); this.consented(consent); const wanted = providerIds.filter(provider => project?.[provider] && (!Array.isArray(providers) || providers.includes(provider)));
    const results = await Promise.all(wanted.map(async provider => { try { const state = await this.fetchOne(scope.path, provider, project![provider]!, signal); return { provider, ok: true, count: state.versions.length }; } catch (error: any) { signal.throwIfAborted(); return { provider, ok: false, code: error?.code || 'failed', message: redactText(String(error?.message || error), 300), retryAt: error?.retryAt }; } }));
    return { results, ...await this.state(cwd) };
  }
  /** Looks the build's own coordinates up in known repositories. Addresses written in the build are not contacted. */
  async repositories(cwd: string, consent: unknown, signal: AbortSignal = AbortSignal.timeout(transportLimits.overallMs)): Promise<RepositoryFact[]> {
    const { scope } = await this.scope(cwd); this.consented(consent); const project = this.get(scope.path, 'project'), report = await this.review(scope, {}, signal), coordinates = ((report.data?.coordinates || []) as Coordinate[]).slice(0, 40), own = project?.maven || [];
    const route = (group: string): string[] => group === 'curse.maven' ? [] : group === 'maven.modrinth' ? [mavenOrigins[4]] : /^net\.neoforged(?:\.|$)/.test(group) ? [mavenOrigins[0], ...own] : /^net\.minecraftforge(?:\.|$)/.test(group) ? [mavenOrigins[1], ...own] : /^net\.fabricmc(?:\.|$)/.test(group) ? [mavenOrigins[2], ...own] : [mavenOrigins[3], ...own];
    const facts = await Promise.all(coordinates.map(async ({ group, artifact, version }): Promise<RepositoryFact> => {
      const base = { coordinate: `${group}:${artifact}`, version, at: Date.now(), found: [] as string[], latest: null as string | null }, asked = route(group); if (!asked.length) return { ...base, state: 'not looked up', note: 'This repository publishes no version list.' }; if (/[+[\](),]|latest/i.test(version.replace(/\+[\w.]+$/, ''))) return { ...base, state: 'not looked up', note: 'The build allows several versions here.' };
      const answers = await Promise.all(asked.map(async origin => { try { return { host: new URL(origin).host, value: await this.providers.maven(origin, group, artifact, signal), error: '' }; } catch (error: any) { signal.throwIfAborted(); return { host: new URL(origin).host, value: null, error: redactText(String(error?.message || error), 160) }; } }));
      const known = answers.filter(item => item.value), has = known.filter(item => item.value!.versions.includes(version)), failed = answers.filter(item => item.error), note = failed.length ? failed.map(item => item.error).join(' ') : undefined, latest = known[0]?.value!.release || known[0]?.value!.latest || null, found = has.map(item => item.host);
      if (/-SNAPSHOT$/.test(version)) return { ...base, latest, found, state: 'snapshot', note: 'A snapshot can change without its version changing, so a rebuild may differ.' };
      return { ...base, latest, found, state: has.length && has.length < known.length ? 'repositories disagree' : has.length ? 'available' : failed.length ? 'not looked up' : known.length ? 'missing version' : 'not found', ...(note ? { note } : asked.length === 1 && !known.length && !own.length ? { note: `Only ${new URL(asked[0]).host} was asked. Add the repository this comes from to the project’s settings.` } : {}) };
    }));
    this.put(scope.path, 'repositories', '', facts); return facts;
  }

  // ---------- publishing ----------
  private async prepare(request: PublishRequest, signal: AbortSignal): Promise<Prepared | { blockers: string[]; plan: ProviderPlan; edition: ReleaseEdition }> {
    const access = await this.scope(request.cwd), { path } = access.scope, project = this.get(path, 'project'), { provider } = request; if (!providerIds.includes(provider)) throw refuse('Choose a provider.', 'INVALID_ARGUMENTS'); if (!project?.[provider]) throw refuse(`Set the ${providerNames[provider]} project ID first.`);
    const remote = await this.fetchOne(path, provider, project[provider]!, signal).catch(error => { if (provider === 'curseforge' && error?.code === 'no_key') return null; throw error; });
    const report = this.service.pins.apply(path, 'mc_release_review', await this.review(access.scope, request, signal)) as AnalysisReport, edition = (report.data?.editions as ReleaseEdition[]).find(item => item.module === request.module); if (!edition) throw refuse(`This project has no edition ${request.module}.`, 'INVALID_ARGUMENTS');
    const plan = planFor(provider, edition, project, remote, { gameVersions: request.gameVersions }), changelog = (this.get(path, 'notes', noteKey(edition.module, edition.version || ''))?.text ?? edition.changelog?.text ?? '').trim(), blockers = [...plan.blockers];
    if (!changelog) blockers.push('There are no release notes for this version. Write them, or save the draft.'); if (!remote) plan.warnings.push('Without a CurseForge catalog key PAL cannot see what is published, nor confirm the result.');
    // An error of this edition stops it. One the user marked as intended is no longer among the findings.
    for (const finding of report.findings) if (finding.severity === 'error' && finding.title.startsWith(edition.module + ':') || finding.severity === 'error' && edition.file && finding.title.includes(edition.file.name)) blockers.push(finding.title);
    for (const earlier of this.published(path)) if (earlier.provider === provider && earlier.sha256 === edition.file?.sha256) { if (earlier.state === 'unknown') blockers.push('An earlier attempt to publish this file has no known outcome. Check it first.'); else if (earlier.state === 'published' && !blockers.some(text => /exact file/.test(text))) blockers.push(`PAL already published this file there on ${new Date(earlier.at).toISOString().slice(0, 10)} (${earlier.id}).`); else if (earlier.state === 'partial') blockers.push(`An earlier attempt left ${earlier.id} there unfinished. Finish or remove it on ${providerNames[provider]} first.`); }
    if (!this.key(publishPurpose[provider], contracts[publishPurpose[provider]].origins[0])) blockers.push(`No key for ${purposeNames[publishPurpose[provider]]} is saved.`); if (blockers.length) return { blockers: [...new Set(blockers)], plan, edition };
    if (redactText(changelog.replace(/\n/g, '\u2028'), 100_000).replaceAll('\u2028', '\n') !== changelog) plan.warnings.push('The notes hold something that looks private, such as an address, an account name or a home folder. They are sent as written.');
    const payload = await this.providers.payload(plan, edition, changelog, { draft: request.draft }, signal), revision = this.core.credentials.credentialRevision(this.reference(publishPurpose[provider]));
    const digest = digestOf([path, access.scope.dev, access.scope.ino, access.sources.map(source => [source.kind, source.id, source.revision]), provider, plan.project, edition.module, edition.file!.sha256, payload, revision, remote ? remote.versions.map(item => [item.id, item.files.map(file => file.sha512 || file.sha1 || file.sha256)]) : null, report.findings.map(item => item.fingerprint)]);
    return { digest, request, access, plan, edition, payload, changelog, review: this.words(plan, edition, payload, report, request) };
  }
  private words(plan: ProviderPlan, edition: ReleaseEdition, payload: Record<string, unknown>, report: AnalysisReport, request: PublishRequest) {
    const file = edition.file!, { changelog: _a, body: _b, ...rest } = payload, open = report.findings.filter(item => item.severity === 'warning').slice(0, 8);
    return [`Publish to ${providerNames[plan.provider]}, project ${plan.project}${request.draft ? ', kept from the public' : ', public'}`, `File: ${file.name}, ${file.size.toLocaleString('en')} bytes`, `SHA-256: ${file.sha256}`, `Built from: ${edition.source.proven ? `commit ${edition.source.commit}` : 'not established. ' + edition.source.reason}`, `Sent with it: ${JSON.stringify(rest)}`, `Release notes: ${String(payload.changelog ?? payload.body).length} characters, shown above`,
      ...plan.consequences.map(text => 'Effect: ' + text), 'Effect: PAL cannot take a published file back. Remove it on the provider’s site.', ...plan.unsupported.map(text => 'Left out: ' + text), ...plan.warnings.map(text => 'Note: ' + text), ...open.map(item => 'Open: ' + item.title)].map(line => reviewable(line)).join('\n');
  }
  async preview(request: PublishRequest, consent: unknown, signal: AbortSignal = AbortSignal.timeout(180_000)) {
    this.consented(consent); const prepared = await this.prepare(publishSchema.parse(request), signal); for (const [key, item] of this.previews) if (item.expires < Date.now()) this.previews.delete(key);
    if ('blockers' in prepared) return { ready: false as const, blockers: prepared.blockers, plan: prepared.plan, edition: prepared.edition }; this.previews.set(prepared.digest, { prepared, expires: Date.now() + 15 * 60_000 });
    return { ready: true as const, digest: prepared.digest, review: prepared.review, changelog: prepared.changelog, plan: prepared.plan, edition: prepared.edition };
  }
  /** Sends what was reviewed, if everything it rests on is still the same. The record exists before the request does. */
  async publish(sessionId: string, digest: unknown): Promise<{ operationId: string }> {
    this.service.requireEnabled(); const known = typeof digest === 'string' ? this.previews.get(digest) : undefined; if (!known || known.expires < Date.now()) throw refuse('Review this release again before publishing it.', 'REVIEW_EXPIRED'); this.previews.delete(digest as string); this.core.store.session(sessionId);
    const controller = new AbortController(), now = await this.prepare(known.prepared.request, AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)])); if ('blockers' in now) throw refuse(now.blockers[0], 'REVIEW_CHANGED'); if (now.digest !== known.prepared.digest) throw refuse('The project, the published versions, the notes or the key changed after the review. Review the release again.', 'REVIEW_CHANGED');
    const { edition, plan, access } = now, file = edition.file!, root = await ConfinedRoot.open(access.scope); let bytes: Buffer; try { bytes = (await root.bytes(file.path, 512 * 1024 * 1024, controller.signal)).data; } finally { await root.close(); }
    if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw refuse('The file changed after the review. Review the release again.', 'REVIEW_CHANGED');
    const ops = this.core.workbench.operations; if (ops.findPrepared(sessionId, now.digest)) throw refuse('This release is already being published.');
    const operation = ops.create({ sessionId, kind: 'release.publish', origin: 'user', label: `Publish ${file.name} to ${providerNames[plan.provider]}`.slice(0, 140), payloadDigest: now.digest, inputs: [], witness: { project: access.scope.path, provider: plan.provider, target: plan.project, sha256: file.sha256, payload: digestOf(now.payload), credential: this.core.credentials.credentialRevision(this.reference(publishPurpose[plan.provider])) },
      details: { provider: plan.provider, project: plan.project, folder: access.scope.path, module: edition.module, version: edition.version, sha256: file.sha256, file: file.name, steps: [] } });
    this.core.workbench.runControllers.set(operation.id, controller); void this.core.workbench.track(this.dispatch(operation, now, bytes, controller)).catch(() => {}); return { operationId: operation.id };
  }
  private async dispatch(operation: Operation, { edition, plan, payload, access }: Prepared, bytes: Buffer, controller: AbortController) {
    const ops = this.core.workbench.operations, { id } = operation, { path } = access.scope, steps: string[] = [], base = { operationId: id, provider: plan.provider, project: plan.project, module: edition.module, version: edition.version || '', sha256: edition.file!.sha256, hashes: { sha512: edition.file!.sha512, sha1: edition.file!.sha1, md5: edition.file!.md5 }, at: Date.now() }; let remoteId = '';
    const settle = (state: Publication['state'], more: { url?: string; note: string }) => this.put(path, 'published', id, { ...base, state, id: remoteId, url: more.url || '', note: more.note });
    const removeJob = this.core.jobs.add('release', operation.label, () => controller.abort(new Error('Cancelled')));
    try {
      ops.transition(id, 'queued'); controller.signal.throwIfAborted(); settle('unknown', { note: 'The request was being sent.' }); ops.transition(id, 'dispatching');
      const sent = await this.providers.publish(plan, payload, { name: edition.file!.name, bytes }, controller.signal, (remote, step) => { remoteId = remote; steps.push(step); ops.update(id, { remoteId: remote, details: { ...ops.get(id).details, steps: [...steps] } }); settle('partial', { note: steps.join(', ') }); });
      const seen = await this.confirm(plan, edition, sent.id, AbortSignal.timeout(transportLimits.overallMs)); settle('published', { url: sent.url, note: seen }); ops.transition(id, 'completed', { details: { ...ops.get(id).details, url: sent.url, confirmed: seen } });
    } catch (error: any) {
      const message = redactText(String(error?.message || error), 400), started = ops.get(id).state !== 'queued' && ops.get(id).state !== 'prepared', uncertain = started && !(error instanceof ProviderError && !error.uncertain) && !remoteId;
      if (!started) { this.put(path, 'published', id, null); ops.transition(id, 'cancelled', { error: { code: 'cancelled', message: 'Stopped before anything was sent.' } }); }
      else if (uncertain) { settle('unknown', { note: message }); ops.transition(id, 'unknown', { error: { code: error?.code || 'unknown', message }, recovery: `${message} It is not sent again. Use “Check what happened” to look for it on ${providerNames[plan.provider]}.` }); }
      else if (remoteId) { settle('partial', { note: `${steps.join(', ')}; then: ${message}` }); ops.transition(id, 'failed', { error: { code: 'partial', message: `Partly done on ${providerNames[plan.provider]} (${remoteId}: ${steps.join(', ')}). ${message} PAL does not remove it.` } }); }
      else { this.put(path, 'published', id, null); ops.transition(id, 'failed', { error: { code: error?.code || 'failed', message: message + ' Nothing was published.' } }); }
    } finally { removeJob(); this.core.workbench.runControllers.delete(id); this.core.changed(); }
  }
  /** Reads the new version back and says how it compares with what was meant. It never undoes anything. */
  private async confirm(plan: ProviderPlan, edition: ReleaseEdition, id: string, signal: AbortSignal): Promise<string> {
    try { const seen = await this.providers.readBack(plan.provider, plan.project, id, signal); return seen ? describeDifferences(plan, edition, seen) : `${providerNames[plan.provider]} does not show it yet, which is usual while a file is being reviewed.`; }
    catch (error: any) { return `Accepted, but it could not be read back: ${redactText(String(error?.message || error), 200)}`; }
  }
  /** Settles an unknown outcome by looking, never by sending again. */
  async reconcile(cwd: string, operationId: unknown, consent: unknown, signal: AbortSignal = AbortSignal.timeout(transportLimits.overallMs)): Promise<Publication> {
    const { scope } = await this.scope(cwd); this.consented(consent); const known = this.published(scope.path).find(item => item.operationId === operationId); if (!known) throw refuse('That attempt is not recorded for this project.', 'INVALID_ARGUMENTS'); if (this.core.workbench.runControllers.has(known.operationId)) throw refuse('This attempt is still running.');
    const operation = (() => { try { return this.core.workbench.operations.get(known.operationId); } catch { return null; } })(), save = (state: Publication['state'], id: string, note: string, url = known.url) => { const value: Publication = { ...known, state, id, note, url }; this.put(scope.path, 'published', known.operationId, state === 'failed' ? null : value); return value; };
    const finish = (state: 'completed' | 'failed', id: string, note: string) => { if (operation?.state === 'unknown') this.core.workbench.operations.transition(operation.id, state, { ...(id ? { remoteId: id } : {}), ...(state === 'failed' ? { error: { code: 'not_published', message: note } } : {}), details: { ...operation.details, confirmed: note } }); this.core.changed(); };
    if (known.id) { const seen = await this.providers.readBack(known.provider, known.project, known.id, signal); if (!seen) return save(known.state, known.id, `${providerNames[known.provider]} does not show ${known.id}.`); if (!seen.files.some(file => this.isSent(known, file))) return save('partial', known.id, seen.files.length ? `${known.id} exists with another file.` : `${known.id} exists without the file.`); finish('completed', known.id, 'Found by its ID.'); return save('published', known.id, 'Found by its ID.', seen.url || known.url); }
    const state = await this.fetchOne(scope.path, known.provider, known.project, signal), match = state.versions.find(item => item.files.some(file => this.isSent(known, file)));
    if (match) { finish('completed', match.id, 'Found by the file’s hash.'); return save('published', match.id, 'Found by the file’s hash.', match.url || ''); }
    // A complete list without the file settles it, except where a file stays hidden while it is reviewed.
    if (state.complete && known.provider !== 'curseforge' && Date.now() - known.at > this.settleMs) { finish('failed', '', 'It is not among the published versions, so nothing was published.'); return save('failed', '', 'It is not among the published versions, so nothing was published.'); }
    return save('unknown', '', known.provider === 'curseforge' ? 'CurseForge does not show it. A file can stay hidden while it is reviewed; look at your project’s files on its site.' : 'It is not visible yet. Check again in a few minutes.');
  }
  /** How long a provider gets to show a new version before its absence counts. */
  settleMs = 120_000;
  private isSent(known: Publication, file: RemoteFile) { return file.sha256 === known.sha256 || !!file.sha512 && file.sha512 === known.hashes.sha512 || !!file.sha1 && file.sha1 === known.hashes.sha1; }
}
export const publishSchema = z.strictObject({
  cwd: z.string().min(1).max(4096), provider: z.enum(providerIds), module: z.string().min(1).max(300), version: z.string().max(200).optional(), channel: z.enum(['release', 'beta', 'alpha']).optional(), file: z.string().max(400).optional(), from: z.string().max(200).optional(), to: z.string().max(200).optional(), compare: z.enum(['merge-base', 'endpoints']).optional(),
  gameVersions: z.array(z.string().regex(/^\d+(?:\.\d+){1,3}$/)).max(20).optional(), draft: z.boolean(),
});
/** What the provider now says, against what was meant: project, version, hash and dependencies. */
export function describeDifferences(plan: ProviderPlan, edition: ReleaseEdition, seen: RemoteVersion): string {
  const own = edition.file!, wrong: string[] = [], file = seen.files.find(item => item.name === own.name) || seen.files[0];
  if (!file) wrong.push('it has no file'); else { const pairs = ([['sha512', own.sha512], ['sha256', own.sha256], ['sha1', own.sha1], ['md5', own.md5]] as const).filter(([name]) => file[name]); if (!pairs.length) wrong.push('its file has no hash to compare'); else if (pairs.some(([name, value]) => file[name] !== value)) wrong.push('its file is not the one that was sent'); }
  if (plan.provider === 'modrinth' && seen.version !== edition.version) wrong.push(`its version is ${seen.version || 'missing'}`); if (plan.provider !== 'github') { const missing = plan.relations.filter(item => !seen.dependencies.some(other => other.project === item.project && other.relation === item.relation)); if (missing.length) wrong.push(`it lacks the dependency on ${missing.map(item => item.modId).join(', ')}`); const hidden = plan.gameVersions.filter(name => !seen.gameVersions.includes(name)); if (hidden.length) wrong.push(`it does not list Minecraft ${hidden.join(', ')}`); }
  return wrong.length ? `Published, but ${wrong.join('; ')}.` : 'Read back and equal to what was sent.';
}
