/**
 * MC-08: the only code that talks to a mod site. Each purpose has its own key, fixed HTTPS origins and limits. A key
 * is attached only to the origins its purpose names, redirects are not followed, and answers are read up to a cap.
 * Reads may be repeated within a small budget. A request that changes something is sent once: when its answer is lost
 * the outcome is unknown, and only reading back can settle it.
 */
import { HttpStatusError, withHttpRetry, type RetryOptions } from '../../http-retry.ts';
import { responseBytes } from '../../provider-http.ts';
import { redactText } from '../redact.ts';
import type { ReleaseEdition } from './manifest.ts';
import { validProject, type ProviderId, type ProviderPlan, type RemoteState, type RemoteVersion } from './mapping.ts';

/** Checked against each provider's published documentation on 2026-12-24. A provider that retires a version answers 410. */
export const contracts = {
  modrinth: { version: 'v2', origins: ['https://api.modrinth.com'] }, 'curseforge-catalog': { version: 'v1', origins: ['https://api.curseforge.com'] }, 'curseforge-upload': { version: 'upload', origins: ['https://minecraft.curseforge.com'] },
  github: { version: '2022-11-28', origins: ['https://api.github.com', 'https://uploads.github.com'] },
} as const;
export type Purpose = keyof typeof contracts;
export const purposeNames: Record<Purpose, string> = { modrinth: 'Modrinth', 'curseforge-catalog': 'CurseForge’s catalog', 'curseforge-upload': 'CurseForge uploads', github: 'GitHub' };
/** Each purpose has a key of its own; a catalog key never stands in for permission to publish. */
export const credentialIds = { modrinth: 'modrinth_publish', 'curseforge-catalog': 'curseforge_catalog', 'curseforge-upload': 'curseforge_publish', github: 'github_publish' } as const satisfies Record<Purpose, string>;
export const publishPurpose: Record<ProviderId, Purpose> = { modrinth: 'modrinth', curseforge: 'curseforge-upload', github: 'github' };
export const readPurpose: Record<ProviderId, Purpose> = { modrinth: 'modrinth', curseforge: 'curseforge-catalog', github: 'github' };
/** Repositories mods come from. The user can add others; an address in a build script is never contacted by itself. */
export const mavenOrigins = ['https://maven.neoforged.net/releases', 'https://maven.minecraftforge.net', 'https://maven.fabricmc.net', 'https://repo.maven.apache.org/maven2', 'https://api.modrinth.com/maven'];

export type ProviderErrorCode = 'no_key' | 'refused' | 'missing' | 'rate_limited' | 'unavailable' | 'invalid' | 'rejected' | 'redirected' | 'too_large' | 'unreachable' | 'timed_out' | 'retired';
export class ProviderError extends Error {
  code: ProviderErrorCode; status: number; retryAt?: number; /** The request left this computer and its effect is not known. */ uncertain: boolean;
  constructor(code: ProviderErrorCode, message: string, more: { status?: number; retryAt?: number; uncertain?: boolean } = {}) { super(message); this.name = 'ProviderError'; this.code = code; this.status = more.status || 0; this.uncertain = !!more.uncertain; if (more.retryAt) this.retryAt = more.retryAt; }
}
export type Transport = {
  key(purpose: Purpose, origin: string): string; fetch?: typeof fetch; now?: () => number; retry?: Pick<RetryOptions, 'random' | 'sleep'>;
  /** Time for one request, and for everything one action does. */ callMs?: number;
};
export const transportLimits = { callMs: 30_000, uploadMs: 10 * 60_000, overallMs: 90_000, bytes: 8 * 1024 * 1024, pages: 5, retries: 2, longestWaitMs: 15_000, concurrent: 4 } as const;
type Send = { method?: 'GET' | 'POST' | 'PATCH'; purpose?: Purpose; url: string; headers?: Record<string, string>; body?: BodyInit; signal: AbortSignal; bytes?: number; etag?: string; keyRequired?: boolean; withKey?: boolean };
export type Answer = { status: number; body: Buffer; etag: string; headers: Headers };

const waitUntil = (headers: Headers, now: number): number | undefined => {
  const after = headers.get('retry-after'), seconds = after && /^\d+$/.test(after.trim()) ? Number(after) : null, date = after && seconds === null ? Date.parse(after) : NaN; if (seconds !== null) return now + seconds * 1000; if (Number.isFinite(date)) return date;
  const remaining = headers.get('x-ratelimit-remaining'), reset = Number(headers.get('x-ratelimit-reset')); if (remaining === '0' && reset > 0) return reset > 1e9 ? reset * 1000 : now + reset * 1000; return undefined;
};
export class Providers {
  private readonly transport: Transport; private busy = 0; private readonly waiting: (() => void)[] = [];
  constructor(transport: Transport) { this.transport = transport; }
  private get now() { return (this.transport.now || Date.now)(); }
  private async slot<T>(work: () => Promise<T>): Promise<T> { while (this.busy >= transportLimits.concurrent) await new Promise<void>(resolve => this.waiting.push(resolve)); this.busy++; try { return await work(); } finally { this.busy--; this.waiting.shift()?.(); } }

  /** One request. Everything that is not a success becomes a `ProviderError` without the address, key or body in it. */
  async send(p: Send): Promise<Answer> {
    const method = p.method || 'GET', url = new URL(p.url), name = p.purpose ? purposeNames[p.purpose] : url.host, headers: Record<string, string> = { 'User-Agent': 'PAL-for-MC', Accept: 'application/json', ...p.headers };
    if (url.protocol !== 'https:' || url.username || url.password || p.purpose && !(contracts[p.purpose].origins as readonly string[]).includes(url.origin)) throw new ProviderError('refused', `${name} is only contacted at its own HTTPS address.`);
    const key = p.purpose && p.withKey !== false ? this.transport.key(p.purpose, url.origin) : ''; if (!key && p.keyRequired) throw new ProviderError('no_key', `No key for ${name} is saved.`);
    if (key) { if (p.purpose === 'github') headers.Authorization = `Bearer ${key}`; else if (p.purpose === 'modrinth') headers.Authorization = key; else if (p.purpose === 'curseforge-catalog') headers['x-api-key'] = key; else headers['X-Api-Token'] = key; }
    if (p.etag) headers['If-None-Match'] = p.etag;
    const attempt = async (): Promise<Answer> => {
      const limit = AbortSignal.timeout(this.transport.callMs || (method === 'GET' ? transportLimits.callMs : transportLimits.uploadMs)), signal = AbortSignal.any([p.signal, limit]), changes = method !== 'GET'; let response: Response;
      const lost = (what: string, code: ProviderErrorCode) => new ProviderError(code, changes ? `${name} ${what}. The request may have taken effect.` : `${name} ${what}.`, { uncertain: changes });
      try { response = await (this.transport.fetch || fetch)(url, { method, headers, body: p.body, signal, redirect: 'manual' }); }
      catch { if (p.signal.aborted && !changes) p.signal.throwIfAborted(); throw limit.aborted ? lost('did not answer in time', 'timed_out') : p.signal.aborted ? lost('was stopped before it answered', 'unreachable') : lost('could not be reached', 'unreachable'); }
      if (response.status === 304) { await response.body?.cancel().catch(() => {}); return { status: 304, body: Buffer.alloc(0), etag: p.etag || '', headers: response.headers }; }
      if (response.type === 'opaqueredirect' || response.status >= 300 && response.status < 400) { await response.body?.cancel().catch(() => {}); throw new ProviderError('redirected', `${name} points to another address, for example because the project was renamed. PAL does not follow it with your key.`, { status: response.status }); }
      if (!response.ok) {
        const retryAt = waitUntil(response.headers, this.now), limited = response.status === 429 || response.status === 403 && (retryAt !== undefined || response.headers.get('x-ratelimit-remaining') === '0'); let said = '';
        // The provider's reason for refusing a payload is worth showing; it is short, cleaned and never logged.
        if ([400, 422].includes(response.status)) try { const value = JSON.parse((await responseBytes(new Response(response.body, { status: 200 }), 16 * 1024)).toString('utf8')); said = redactText(String(value.description || value.message || value.errorMessage || '') + (Array.isArray(value.errors) ? ' ' + value.errors.map((item: any) => [item.field, item.code, item.message].filter(Boolean).join(' ')).join('; ') : ''), 300).trim(); } catch { /* no reason given */ } else await response.body?.cancel().catch(() => {});
        const [code, text] = limited ? ['rate_limited', 'asked to wait'] as const : response.status === 401 || response.status === 403 ? ['refused', key ? 'refused the saved key, or it lacks this permission' : 'needs a key for this'] as const : response.status === 404 ? ['missing', 'does not have that, or does not show it to this account'] as const : response.status === 410 ? ['retired', 'no longer offers the interface this version of PAL uses'] as const : response.status >= 500 ? ['unavailable', 'has a problem of its own'] as const : ['rejected', 'did not accept the request'] as const;
        const wait = limited ? retryAt ?? this.now + 60_000 : retryAt;
        // A server error on a change does not say whether the change was made.
        const error = new ProviderError(code, `${name} ${text} (HTTP ${response.status}).${said ? ' It said: ' + said : ''}${wait && wait - this.now > transportLimits.longestWaitMs ? ` Try again after ${new Date(wait).toISOString().slice(11, 16)} UTC.` : ''}`, { status: response.status, retryAt: wait, uncertain: changes && response.status >= 500 });
        if (!changes && (limited || response.status >= 500)) throw Object.assign(new HttpStatusError(response.status, error.message, wait ? String(Math.max(0, Math.ceil((wait - this.now) / 1000))) : null), { provider: error }); throw error;
      }
      try { return { status: response.status, body: await responseBytes(response, p.bytes || transportLimits.bytes), etag: response.headers.get('etag') || '', headers: response.headers }; }
      catch (error: any) { if (/size|oversized/i.test(error?.message || '')) throw new ProviderError('too_large', `${name} sent more than PAL reads.`, { uncertain: changes }); if (p.signal.aborted && !changes) p.signal.throwIfAborted(); throw lost('stopped answering part way', limit.aborted ? 'timed_out' : 'unreachable'); }
    };
    return await this.slot(async () => {
      if (method !== 'GET') return await attempt();
      try { return await withHttpRetry(attempt, { signal: p.signal, maxRetries: transportLimits.retries, initialDelayMs: 500, maxDelayMs: transportLimits.longestWaitMs, label: name, log: () => {}, ...this.transport.retry }); } catch (error: any) { throw error?.provider || error; }
    });
  }
  private async json(p: Send): Promise<{ value: any; answer: Answer }> {
    const answer = await this.send(p); if (answer.status === 304) return { value: null, answer };
    try { return { value: JSON.parse(answer.body.toString('utf8')), answer }; } catch { throw new ProviderError('invalid', `${p.purpose ? purposeNames[p.purpose] : 'The server'} sent an answer that is not valid JSON.`, { uncertain: (p.method || 'GET') !== 'GET' }); }
  }

  // ---------- what is published ----------
  /** `before` is kept when the provider says nothing changed since. */
  async read(provider: ProviderId, project: string, signal: AbortSignal, before?: { state: RemoteState; etag: string } | null): Promise<{ state: RemoteState; etag: string }> {
    if (!validProject[provider].test(project)) throw new ProviderError('rejected', 'That is not a project ID.'); const all = AbortSignal.any([signal, AbortSignal.timeout(transportLimits.overallMs)]), fetched = this.now;
    try { return await (provider === 'modrinth' ? this.readModrinth(project, all, fetched) : provider === 'curseforge' ? this.readCurseForge(project, all, fetched) : this.readGitHub(project, all, fetched, before)); }
    catch (error) { signal.throwIfAborted(); if (all.aborted) throw new ProviderError('timed_out', 'Reading what is published took too long.'); throw error; }
  }
  private async readModrinth(project: string, signal: AbortSignal, fetched: number) {
    const base = `https://api.modrinth.com/v2/project/${project}`, [info, list] = await Promise.all([this.json({ purpose: 'modrinth', url: base, signal }), this.json({ purpose: 'modrinth', url: base + '/version?include_changelog=false', signal })]);
    if (typeof info.value?.id !== 'string' || !Array.isArray(list.value)) throw new ProviderError('invalid', 'Modrinth’s answer does not have the expected form.');
    return { etag: '', state: { provider: 'modrinth' as const, project, title: cleaned(info.value.title), fetched, complete: list.value.length <= 400, versions: list.value.slice(0, 400).map(modrinthVersion) } };
  }
  private async readCurseForge(project: string, signal: AbortSignal, fetched: number) {
    const base = `https://api.curseforge.com/v1/mods/${project}`, info = await this.json({ purpose: 'curseforge-catalog', keyRequired: true, url: base, signal }), versions: RemoteVersion[] = []; let total = Infinity, page = 0;
    if (String(info.value?.data?.id) !== project) throw new ProviderError('invalid', 'CurseForge’s answer is not about this project.');
    for (; page < transportLimits.pages && versions.length < total; page++) {
      const { value } = await this.json({ purpose: 'curseforge-catalog', keyRequired: true, url: `${base}/files?pageSize=50&index=${page * 50}`, signal }); if (!Array.isArray(value?.data)) throw new ProviderError('invalid', 'CurseForge’s answer does not have the expected form.');
      total = Number(value.pagination?.totalCount) || 0; versions.push(...value.data.map(curseForgeVersion)); if (!value.data.length) break;
    }
    return { etag: '', state: { provider: 'curseforge' as const, project, title: cleaned(info.value.data.name), fetched, complete: versions.length >= total, versions } };
  }
  private async readGitHub(project: string, signal: AbortSignal, fetched: number, before?: { state: RemoteState; etag: string } | null) {
    const versions: RemoteVersion[] = []; let etag = '', complete = false;
    for (let page = 1; page <= transportLimits.pages; page++) {
      const { value, answer } = await this.json({ purpose: 'github', url: `https://api.github.com/repos/${project}/releases?per_page=100&page=${page}`, signal, headers: github, ...(page === 1 && before?.etag ? { etag: before.etag } : {}) });
      if (answer.status === 304) return { etag: before!.etag, state: { ...before!.state, fetched } }; if (!Array.isArray(value)) throw new ProviderError('invalid', 'GitHub’s answer does not have the expected form.');
      if (page === 1) etag = answer.etag; versions.push(...value.map(githubVersion)); if (value.length < 100) { complete = true; break; }
    }
    return { etag, state: { provider: 'github' as const, project, title: project, fetched, complete, versions } };
  }

  // ---------- publishing ----------
  /** What is sent, as the person reviews it. Nothing else goes into the request. */
  async payload(plan: ProviderPlan, edition: ReleaseEdition, changelog: string, choice: { draft: boolean }, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (plan.provider === 'modrinth') return { name: `${edition.displayName || edition.modIds[0]} ${edition.version}`, version_number: edition.version, changelog, dependencies: plan.relations.map(item => ({ project_id: item.project, dependency_type: item.relation })), game_versions: plan.gameVersions, version_type: edition.channel, loaders: plan.loaders, featured: false, status: choice.draft ? 'draft' : 'listed', project_id: plan.project, file_parts: ['file'], primary_file: 'file' };
    if (plan.provider === 'github') return { tag_name: edition.tag || 'v' + edition.version, ...(edition.source.commit ? { target_commitish: edition.source.commit } : {}), name: `${edition.displayName || edition.modIds[0]} ${edition.version}`, body: changelog, draft: true, prerelease: edition.channel !== 'release', make_public: !choice.draft };
    // CurseForge takes its own numbers for game versions and loaders. An exact name must have exactly one number.
    const { value } = await this.json({ purpose: 'curseforge-upload', keyRequired: true, url: 'https://minecraft.curseforge.com/api/game/versions', signal }); if (!Array.isArray(value)) throw new ProviderError('invalid', 'CurseForge’s list of game versions does not have the expected form.');
    const ids = [...plan.gameVersions, ...plan.loaders].map(name => { const found = value.filter((item: any) => item?.name === name && Number.isInteger(item.id)); if (!found.length) throw new ProviderError('rejected', `CurseForge does not list ${name}.`); if (found.length > 1) { const types = new Set(found.map((item: any) => item.gameVersionTypeID)); const typed = found.filter((item: any) => item.gameVersionTypeID !== 1); if (types.size > 1 && typed.length === 1) return typed[0].id; throw new ProviderError('rejected', `CurseForge lists ${name} more than once, so PAL cannot tell which one is meant.`); } return found[0].id as number; });
    return { changelog, changelogType: 'markdown', displayName: `${edition.displayName || edition.modIds[0]} ${edition.version}`, gameVersions: ids, releaseType: edition.channel, isMarkedForManualRelease: choice.draft, ...(plan.relations.length ? { relations: { projects: plan.relations.map(item => ({ projectID: item.project, type: item.relation })) } } : {}) };
  }
  /** Sends one file once. `record` gets the provider's ID as soon as there is one, before anything else is done. */
  async publish(plan: ProviderPlan, payload: Record<string, any>, file: { name: string; bytes: Buffer }, signal: AbortSignal, record: (id: string, step: string) => void): Promise<{ id: string; url: string }> {
    const blob = new Blob([new Uint8Array(file.bytes)], { type: 'application/java-archive' });
    if (plan.provider === 'modrinth') { const body = new FormData(); body.set('data', JSON.stringify(payload)); body.set('file', blob, file.name); const { value } = await this.json({ method: 'POST', purpose: 'modrinth', keyRequired: true, url: 'https://api.modrinth.com/v2/version', body, signal }); if (!/^[A-Za-z0-9]{8}$/.test(value?.id || '')) throw new ProviderError('invalid', 'Modrinth accepted the request without naming the new version.', { uncertain: true }); record(value.id, 'version created'); return { id: value.id, url: `https://modrinth.com/project/${plan.project}/version/${value.id}` }; }
    if (plan.provider === 'curseforge') { const body = new FormData(); body.set('metadata', JSON.stringify(payload)); body.set('file', blob, file.name); const { value } = await this.json({ method: 'POST', purpose: 'curseforge-upload', keyRequired: true, url: `https://minecraft.curseforge.com/api/projects/${plan.project}/upload-file`, body, signal }); if (!Number.isInteger(value?.id)) throw new ProviderError('invalid', 'CurseForge accepted the request without naming the new file.', { uncertain: true }); record(String(value.id), 'file submitted'); return { id: String(value.id), url: '' }; }
    const { make_public, ...release } = payload, created = await this.json({ method: 'POST', purpose: 'github', keyRequired: true, url: `https://api.github.com/repos/${plan.project}/releases`, headers: { ...github, 'Content-Type': 'application/json' }, body: JSON.stringify(release), signal }), id = String(created.value?.id || ''); if (!/^\d+$/.test(id)) throw new ProviderError('invalid', 'GitHub accepted the request without naming the new release.', { uncertain: true });
    record(id, 'draft created'); const upload = String(created.value.upload_url || '').replace(/\{.*$/, ''); let origin = ''; try { origin = new URL(upload).origin; } catch { /* checked next */ } if (origin !== 'https://uploads.github.com') throw new ProviderError('redirected', 'GitHub named an upload address outside its own. The draft exists without the file.');
    await this.json({ method: 'POST', purpose: 'github', keyRequired: true, url: `${upload}?name=${encodeURIComponent(file.name)}`, headers: { ...github, 'Content-Type': 'application/java-archive' }, body: blob, signal }); record(id, 'file added');
    if (make_public) { await this.json({ method: 'PATCH', purpose: 'github', keyRequired: true, url: `https://api.github.com/repos/${plan.project}/releases/${id}`, headers: { ...github, 'Content-Type': 'application/json' }, body: JSON.stringify({ draft: false }), signal }); record(id, 'made public'); }
    const page = String(created.value.html_url || ''); return { id, url: /^https:\/\/github\.com\//.test(page) ? page : '' };
  }
  /** One published version by its ID, or null when the provider does not show it (yet). */
  async readBack(provider: ProviderId, project: string, id: string, signal: AbortSignal): Promise<RemoteVersion | null> {
    try {
      if (provider === 'modrinth') { const { value } = await this.json({ purpose: 'modrinth', url: `https://api.modrinth.com/v2/version/${encodeURIComponent(id)}`, signal }); if (value?.project_id !== project) throw new ProviderError('invalid', 'That version belongs to another project.'); return modrinthVersion(value); }
      if (provider === 'curseforge') { const { value } = await this.json({ purpose: 'curseforge-catalog', keyRequired: true, url: `https://api.curseforge.com/v1/mods/${project}/files/${encodeURIComponent(id)}`, signal }); if (String(value?.data?.modId) !== project) throw new ProviderError('invalid', 'That file belongs to another project.'); return curseForgeVersion(value.data); }
      return githubVersion((await this.json({ purpose: 'github', url: `https://api.github.com/repos/${project}/releases/${encodeURIComponent(id)}`, headers: github, signal })).value);
    } catch (error) { if (error instanceof ProviderError && error.code === 'missing') return null; throw error; }
  }

  // ---------- Maven ----------
  /** The versions a repository lists for one coordinate. A snapshot has no single file and is reported as such. */
  async maven(base: string, group: string, artifact: string, signal: AbortSignal): Promise<{ versions: string[]; latest: string | null; release: string | null; updated: string | null } | null> {
    if (![group, artifact].every(part => /^[A-Za-z0-9_.-]{1,200}$/.test(part)) || group.includes('..')) throw new ProviderError('rejected', 'That is not a Maven coordinate.');
    try { const answer = await this.send({ url: `${base.replace(/\/+$/, '')}/${group.replaceAll('.', '/')}/${artifact}/maven-metadata.xml`, headers: { Accept: 'application/xml' }, signal, bytes: 2 * 1024 * 1024 }); return parseMavenMetadata(answer.body.toString('utf8'), group, artifact); }
    catch (error) { if (error instanceof ProviderError && error.code === 'missing') return null; throw error; }
  }
}
const github = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': contracts.github.version };
const cleaned = (value: unknown) => typeof value === 'string' ? redactText(value, 200) : '', words = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, 200).map(item => item.slice(0, 100)) : [];
function modrinthVersion(value: any): RemoteVersion {
  return { id: cleaned(value?.id), version: cleaned(value?.version_number), title: cleaned(value?.name), channel: cleaned(value?.version_type), loaders: words(value?.loaders), gameVersions: words(value?.game_versions), date: cleaned(value?.date_published), draft: value?.status === 'draft',
    files: (Array.isArray(value?.files) ? value.files : []).slice(0, 20).map((file: any) => ({ name: cleaned(file?.filename), sha512: cleaned(file?.hashes?.sha512), sha1: cleaned(file?.hashes?.sha1) })), dependencies: (Array.isArray(value?.dependencies) ? value.dependencies : []).slice(0, 100).map((item: any) => ({ project: cleaned(item?.project_id), relation: cleaned(item?.dependency_type) })) };
}
const curseRelations: Record<number, string> = { 1: 'embeddedLibrary', 2: 'optionalDependency', 3: 'requiredDependency', 4: 'tool', 5: 'incompatible', 6: 'include' }, curseLoaders = new Set(['Forge', 'NeoForge', 'Fabric', 'Quilt']);
function curseForgeVersion(value: any): RemoteVersion {
  const names = words(value?.gameVersions), hash = (algo: number) => cleaned((Array.isArray(value?.hashes) ? value.hashes : []).find((item: any) => item?.algo === algo)?.value);
  return { id: String(value?.id ?? ''), version: cleaned(value?.displayName), title: cleaned(value?.displayName), channel: ({ 1: 'release', 2: 'beta', 3: 'alpha' } as Record<number, string>)[value?.releaseType] || '', loaders: names.filter(name => curseLoaders.has(name)), gameVersions: names.filter(name => /^\d+\.\d+/.test(name)), date: cleaned(value?.fileDate), draft: value?.isAvailable === false,
    files: [{ name: cleaned(value?.fileName), sha1: hash(1), md5: hash(2) }], dependencies: (Array.isArray(value?.dependencies) ? value.dependencies : []).slice(0, 100).map((item: any) => ({ project: String(item?.modId ?? ''), relation: curseRelations[item?.relationType] || 'unknown' })) };
}
function githubVersion(value: any): RemoteVersion {
  const page = String(value?.html_url || '');
  return { id: String(value?.id ?? ''), version: cleaned(value?.tag_name), title: cleaned(value?.name), channel: value?.prerelease ? 'beta' : 'release', loaders: [], gameVersions: [], date: cleaned(value?.published_at), draft: value?.draft === true, ...(/^https:\/\/github\.com\//.test(page) ? { url: page } : {}),
    files: (Array.isArray(value?.assets) ? value.assets : []).slice(0, 100).map((file: any) => ({ name: cleaned(file?.name), ...(typeof file?.digest === 'string' && file.digest.startsWith('sha256:') ? { sha256: file.digest.slice(7) } : {}) })), dependencies: [] };
}
/** Reads the few elements of maven-metadata.xml that matter. A document type or entity definition is refused, never expanded. */
export function parseMavenMetadata(text: string, group: string, artifact: string) {
  if (/<!(?:DOCTYPE|ENTITY)/i.test(text)) throw new ProviderError('invalid', 'The repository sent XML with a document type, which PAL does not read.');
  const plain = text.replace(/<!--[\s\S]*?-->/g, ''); if (!/<metadata[\s>]/.test(plain) || !/<\/metadata>\s*$/.test(plain)) throw new ProviderError('invalid', 'The repository did not send Maven metadata.');
  const one = (name: string, within = plain) => { const found = new RegExp(`<${name}>\\s*([^<>&]{1,300}?)\\s*</${name}>`).exec(within); return found ? found[1] : null; };
  if (one('groupId') !== null && one('groupId') !== group || one('artifactId') !== null && one('artifactId') !== artifact) throw new ProviderError('invalid', 'The repository answered about another artifact.');
  const list = /<versions>([\s\S]*?)<\/versions>/.exec(plain)?.[1] || ''; return { versions: [...list.matchAll(/<version>\s*([^<>&]{1,200}?)\s*<\/version>/g)].slice(0, 20_000).map(match => match[1]), latest: one('latest'), release: one('release'), updated: one('lastUpdated') };
}
