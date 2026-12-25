/**
 * The broker's Minecraft service: links, recognition, the worker that reads, and the reports it produced.
 *
 * Every analysis runs in the worker, on scopes this process approved. The broker keeps only what needs its own
 * authority: which folders may be read, Git's answer from its isolated runner, build receipts and kept reports.
 */
import { existsSync, realpathSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { Core } from '../core.ts';
import { isInside } from '../paths.ts';
import type { DestinationPolicy } from '../tools/contracts.ts';
import { providerSchema } from '../tools/registry.ts';
import { enclosingInstance } from '../workspace/protected.ts';
import { Denials, localTarget, type TargetAccess, type TargetRequest } from './access.ts';
import { detectMinecraftTarget, quickMinecraftMarkers } from './detect.ts';
import { EvidenceStore, pageReport, Reports, type Report } from './evidence.ts';
import type { Excerpt } from './excerpt.ts';
import { gitState } from './git.ts';
import { defaultLinkPolicyForSession, linkSharingChoices, MinecraftLinks } from './links.ts';
import type { CachedJarRecord, OperationInput, OperationName, OperationResult } from './operations.ts';
import { Builds } from './builds.ts';
import { Pins } from './pins.ts';
import { Releases } from './release/releases.ts';
import { RunWatch } from './runs.ts';
import { loadMinecraftProfile, patchMinecraftProfile, profileFieldEffects, saveMinecraftProfile, type ProfileRecovery, type ProfileState } from './profile.ts';
import { scopeOf, type ReadScope } from './reader.ts';
import { minecraftTool, minecraftTools, runMinecraftTool, validArguments, type McToolExecution, type Picker } from './tools.ts';
import { analysisReportSchema, parityReportSchema, resourceResolutionSchema, targetIdentitySchema, type LinkGrant, type AnalysisReport, type LoaderKind, type MinecraftProfile, type MinecraftStatus, type ParityReport, type ResourceResolution, type TargetIdentity } from './types.ts';
import { MinecraftWorkerClient } from './worker.ts';

const disabledMessage = 'Minecraft workspace tools are disabled in Settings. Enable them in Settings › Application to inspect Minecraft workspaces.';
type Recognition = { value: boolean; at: number; probe?: Promise<boolean> };
/** Results cross a process and a protocol boundary next, so a shape they do not promise stops here. */
const checked = <T>(schema: { safeParse(value: unknown): { success: boolean; data?: any; error?: any } }, value: unknown): T => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw Object.assign(new Error(`The Minecraft check returned an unexpected result (${parsed.error.issues.slice(0, 2).map((issue: any) => `${issue.path.join('.')}: ${issue.message}`).join('; ')})`), { code: 'INVALID_RESULT' });
  return parsed.data;
};

export class MinecraftWorkspaceService {
  private readonly core: Core;
  readonly links: MinecraftLinks; readonly worker: MinecraftWorkerClient; readonly reports = new Reports(); readonly evidence: EvidenceStore; readonly pins: Pins; readonly builds: Builds; readonly releases: Releases; readonly runs: RunWatch; readonly denials = new Denials();
  /** How long a recognition is trusted before it is checked again in the background, and how often one ran. */
  recognitionMs = 30_000; probes = 0;
  private readonly recognized = new Map<string, Recognition>(); private readonly running = new Map<string, { controller: AbortController; operation: string; since: number }>(); private cleaning: Promise<void> | null = null;

  constructor(core: Core) {
    this.core = core; this.links = new MinecraftLinks(core.store); this.evidence = new EvidenceStore(core); this.pins = new Pins(core.store); this.builds = new Builds(core, this); this.releases = new Releases(core, this); this.runs = new RunWatch(core, this); void this.builds.sweep();
    this.worker = new MinecraftWorkerClient(join(core.store.directory, 'minecraft-index.sqlite'));
  }

  // ---------- recognition ----------
  isEnabled(): boolean { return this.core.settings.minecraft?.enabled !== false; }
  requireEnabled(): void { if (!this.isEnabled()) throw Object.assign(new Error(disabledMessage), { code: 'MINECRAFT_DISABLED' }); }
  private canonical(cwd: string) { try { return realpathSync(cwd); } catch { return cwd; } }
  /**
   * Whether this folder's conversations get Minecraft tools, answered from memory. A project with a link always does;
   * others are recognized on their own unless the user turned that off. An answer that is not known yet, or is old,
   * is worked out in the background and announced when it changes.
   */
  isMinecraftSessionSync(cwd?: string): boolean {
    if (!this.isEnabled() || !cwd) return false;
    const folder = this.canonical(cwd); if (this.links.linked(folder)) return true;
    if (this.core.settings.minecraft?.autoDetect === false) return false;
    const known = this.recognized.get(folder);
    if (known && known.at > Date.now() - this.recognitionMs) return known.value;
    if (!known) {
      this.probes++; const quick = quickMinecraftMarkers(folder);
      this.recognized.set(folder, { value: quick === true, at: Date.now() }); if (this.recognized.size > 500) this.recognized.delete(this.recognized.keys().next().value!);
      if (quick === null) void this.probe(folder).catch(() => {});
      return quick === true;
    }
    void this.probe(folder).catch(() => {}); return known.value;
  }
  /** The same answer after waiting for one that is still being worked out. */
  async recognize(cwd?: string): Promise<boolean> {
    const now = this.isMinecraftSessionSync(cwd); if (now || !cwd) return now;
    await this.recognized.get(this.canonical(cwd))?.probe?.catch(() => {}); return this.isMinecraftSessionSync(cwd);
  }
  private probe(folder: string): Promise<boolean> {
    const known: Recognition = this.recognized.get(folder) || { value: false, at: 0 }; if (known.probe) return known.probe;
    this.recognized.set(folder, known);
    return known.probe = (async () => {
      let value = false;
      try {
        this.probes++; const quick = quickMinecraftMarkers(folder);
        value = quick ?? await (async () => { const identity = await detectMinecraftTarget(folder, AbortSignal.timeout(20_000)); return identity.kind !== 'general_folder'; })();
      } catch { value = known.value; }
      const changed = value !== known.value; known.value = value; known.at = Date.now(); known.probe = undefined;
      if (changed && !this.core.closed) this.core.changed();
      return value;
    })();
  }

  // ---------- inspection ----------
  private target(value: string | ReadScope) { return typeof value === 'string' ? scopeOf(value) : Promise.resolve(value); }
  /** An archive is read by the worker; a folder needs only a few small files, so an ordinary one never starts it. */
  async detectScope(scope: ReadScope, signal?: AbortSignal): Promise<TargetIdentity> {
    this.requireEnabled();
    return checked(targetIdentitySchema, scope.file ? await this.worker.run('detect', { target: scope }, signal) : await detectMinecraftTarget(scope, signal));
  }
  async parity(mod: ReadScope, pack: ReadScope, args: { modId?: string; loader?: LoaderKind; module?: string; gameRoot?: string; testedSha256?: string }, signal?: AbortSignal): Promise<ParityReport> {
    this.requireEnabled();
    const git = await gitState(this.core.workbench.execution, mod.path, signal || AbortSignal.timeout(30_000));
    // Git lists names from everywhere below the project, including folders this answer may not read.
    if (mod.exclude.length && git.files.length) { git.files = []; git.note = 'File names are not listed because part of this project has a stricter permission.'; }
    const { modId, loader, module, gameRoot, testedSha256 } = args, usualLoader = loader ? undefined : (await loadMinecraftProfile(this.core.store.directory)).profile?.defaultLoader;
    return checked(parityReportSchema, await this.worker.run('parity', { mod, pack, modId, loader, usualLoader, module, gameRoot, testedSha256, git, receipts: this.builds.facts(mod) }, signal));
  }
  async resource(target: ReadScope, mod: ReadScope | undefined, args: { resourceId: string; domain?: 'assets' | 'data'; gameRoot?: string }, signal?: AbortSignal): Promise<ResourceResolution> {
    this.requireEnabled();
    return checked(resourceResolutionSchema, await this.worker.run('resource', { target, mod, resourceId: args.resourceId, domain: args.domain, gameRoot: args.gameRoot }, signal));
  }
  /** One of the deeper analyses, which all return the same report shape. */
  async analyze<K extends { [N in OperationName]: OperationResult<N> extends AnalysisReport ? N : never }[OperationName]>(name: K, input: OperationInput<K>, signal?: AbortSignal): Promise<AnalysisReport> {
    this.requireEnabled(); return checked(analysisReportSchema, await this.worker.run(name, input, signal));
  }
  picker(cwd: string): Picker {
    return { cwd, choose: async suitable => {
      const preferred = (await loadMinecraftProfile(this.core.store.directory)).profile?.defaultPackRoot;
      const { grant, choices } = await this.links.choose(cwd, link => suitable(link.targetKind), preferred);
      if (!grant && choices.length > 1) throw Object.assign(new Error('Several linked Minecraft targets fit. Choose one in the Minecraft pane.'), { code: 'TARGET_SELECTION_REQUIRED', choices: choices.map(choice => choice.label) });
      return grant ? { linkId: grant.id } : null;
    } };
  }
  /**
   * Runs one operation for the person at this computer, or for a phone whose access `resolve` decides. Nothing here
   * is sent to a model; the report can be attached, and is authorized then.
   */
  async inspect(name: string, rawArgs: unknown, options: { cwd?: string; signal?: AbortSignal; requestId?: string; /** Reads every file again instead of trusting the index. */ fresh?: boolean; resolve?: (request: TargetRequest) => Promise<TargetAccess> } = {}): Promise<Record<string, any> & { reportId: string }> {
    this.requireEnabled();
    const tool = minecraftTool(name), args = await this.unalias(validArguments(tool, rawArgs)), cwd = options.cwd || '';
    const controller = new AbortController(), signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const requestId = typeof options.requestId === 'string' && options.requestId ? options.requestId.slice(0, 100) : '', targets: Record<string, TargetAccess> = {};
    if (requestId) { this.running.get(requestId)?.controller.abort(new Error('Cancelled by a newer request')); this.running.set(requestId, { controller, operation: tool.name, since: Date.now() }); }
    try {
      const resolve = options.resolve || ((value: TargetRequest) => localTarget(this.core, value, cwd)), wanted = await tool.targets(args, this.picker(cwd));
      for (const [role, request] of Object.entries(wanted)) targets[role] = await resolve(request);
      if (options.fresh) for (const target of Object.values(targets)) await this.worker.purge(target.scope.path);
      const result = this.pins.apply(Object.values(targets)[0].scope.path, tool.name, await tool.run(this, targets, args, signal)); signal.throwIfAborted();
      // Permission may have ended while the files were read; such an answer is not shown and not kept.
      for (const [role, request] of Object.entries(wanted)) await this.unchanged(targets[role], await resolve(request));
      return { ...result, reportId: this.reports.add(tool.name, tool.summary(result), result, Object.values(targets)).id };
    } finally { if (requestId && this.running.get(requestId)?.controller === controller) this.running.delete(requestId); await this.settle(targets); }
  }
  private async unchanged(before: { scope: { path: string; dev: string; ino: string } }, after: TargetAccess) {
    if (before.scope.path !== after.scope.path || before.scope.dev !== after.scope.dev || before.scope.ino !== after.scope.ino) throw Object.assign(new Error('The target was replaced while it was read. Run the check again.'), { code: 'TARGET_CHANGED' });
  }
  /** One page of a kept report for a person, after deciding again whether they may read every target it used. */
  async page(reportId: unknown, field: string, offset: number, limit: number, resolve: (request: TargetRequest) => Promise<TargetAccess>) {
    this.requireEnabled();
    const report = this.reports.get(reportId); if (!report) throw Object.assign(new Error('That report is no longer kept. Run the check again.'), { code: 'REPORT_EXPIRED' });
    await this.permitted(report, resolve); return pageReport(report, field, offset, limit);
  }
  /** Marks one finding of a kept report as intended, or takes the mark back, for someone who may read its targets. */
  async pin(reportId: unknown, fingerprint: unknown, pinned: boolean, resolve: (request: TargetRequest) => Promise<TargetAccess>) {
    this.requireEnabled();
    const report = this.reports.get(reportId); if (!report) throw Object.assign(new Error('That report is no longer kept. Run the check again.'), { code: 'REPORT_EXPIRED' });
    await this.permitted(report, resolve);
    const finding = [...report.payload.findings || [], ...report.payload.intended || []].find(item => item.fingerprint && item.fingerprint === fingerprint);
    if (!finding) throw new Error('That finding is not in this report');
    this.pins.set(report.targets[0].path, report.operation, finding, pinned); return { fingerprint: finding.fingerprint as string, pinned };
  }
  /** A whole kept report, such as one step of a question, for a person who may read its targets. */
  async whole(reportId: unknown, resolve: (request: TargetRequest) => Promise<TargetAccess>) {
    this.requireEnabled();
    const report = this.reports.get(reportId); if (!report) throw Object.assign(new Error('That report is no longer kept. Run the check again.'), { code: 'REPORT_EXPIRED' });
    await this.permitted(report, resolve); return { ...report.payload, reportId: report.id, operation: report.operation, checkedAt: report.observedAt };
  }
  /** The lines around one place a kept report names. Only what the report was made from is opened. */
  async source(reportId: unknown, place: { target?: unknown; path?: unknown; member?: unknown; line?: unknown }, resolve: (request: TargetRequest) => Promise<TargetAccess>, signal?: AbortSignal): Promise<Excerpt & { opens: boolean }> {
    this.requireEnabled();
    const report = this.reports.get(reportId); if (!report) throw Object.assign(new Error('That report is no longer kept. Run the check again.'), { code: 'REPORT_EXPIRED' });
    const path = String(place.path ?? ''), member = typeof place.member === 'string' ? place.member : undefined, line = Number.isInteger(place.line) && (place.line as number) > 0 ? place.line as number : undefined;
    if (path.length > 4096 || (member?.length || 0) > 4096) throw new Error('That place is not named by this report');
    const roles: { role?: string; label?: string }[] = Array.isArray(report.payload.targets) ? report.payload.targets : [], targets = [];
    for (const [index, target] of report.targets.entries()) {
      const access = await resolve(target.request.linkId ? target.request : { path: target.path }); await this.unchanged({ scope: target }, access);
      targets.push({ scope: access.scope, names: [...new Set([roles[index]?.label, basename(target.path), access.scope.label, ...(index ? ['counterpart'] : ['project'])].filter((name): name is string => !!name))] });
    }
    const excerpt = await this.worker.run('sourceExcerpt', { targets, target: typeof place.target === 'string' ? place.target : undefined, path, member, line }, signal);
    // Opening a JAR or a script with its default program could run it, so those are only shown in their folder.
    return { ...excerpt, opens: !excerpt.archive && !excerpt.note && /\.(?:java|kt|kts|groovy|gradle|json|json5|jsonc|toml|properties|cfg|conf|txt|log|md|zs|snbt|lang|mcmeta|ya?ml|xml|csv|mcfunction|accesswidener)$/i.test(excerpt.path) };
  }
  async permitted(report: Report, resolve: (request: TargetRequest) => Promise<TargetAccess>) {
    for (const target of report.targets) await this.unchanged({ scope: target }, await resolve(target.request.linkId ? target.request : { path: target.path }));
  }
  /** What the operations are and take, for clients that build their forms from it. */
  catalog() { return [...minecraftTools.values()].map(tool => ({ name: tool.name, title: tool.title, description: tool.description, core: tool.core, group: tool.group || 'Inspect', input: providerSchema(tool.input) })); }
  /** Stops an inspection the desktop started under its own request id. */
  cancel(requestId: unknown) { const running = typeof requestId === 'string' ? this.running.get(requestId) : undefined; running?.controller.abort(new Error('Cancelled')); return !!running; }
  /** Inspections that can be cancelled by name, for someone at this computer. */
  runningRequests() { return [...this.running].map(([requestId, { operation, since }]) => ({ requestId, operation, since })); }
  analysis<T extends object>(value: T) { return checked<T>(analysisReportSchema, value); }

  async detect(targetPath: string, signal?: AbortSignal): Promise<TargetIdentity> {
    this.requireEnabled();
    return await this.detectScope((await localTarget(this.core, { path: targetPath })).scope, signal);
  }
  async scanDirJars(dirPath: string, options: { includeEntries?: boolean; signal?: AbortSignal } = {}) { this.requireEnabled(); return await this.worker.scanDirJars(dirPath, options); }
  async inspectJar(jarPath: string, options: { includeEntries?: boolean; signal?: AbortSignal } = {}): Promise<CachedJarRecord> { this.requireEnabled(); return await this.worker.inspectJar(jarPath, options); }
  async checkParity(params: { modRoot: string; packRoot?: string; linkId?: string; modId?: string; loader?: string; module?: string; gameRoot?: string; testedSha256?: string; signal?: AbortSignal; requestId?: string; resolve?: (request: TargetRequest) => Promise<TargetAccess> }): Promise<ParityReport> {
    this.requireEnabled(); const { signal, requestId, resolve, ...args } = params;
    return await this.inspect('mc_check_parity', args, { cwd: params.modRoot, signal, requestId, resolve }).catch(error => { throw error?.code === 'TARGET_SELECTION_REQUIRED' && !error.choices ? new Error('Specify a packRoot or link a Minecraft instance first') : error; }) as unknown as ParityReport;
  }
  async resolveResource(params: { targetRoot?: string; linkId?: string; resourceId: string; domain?: 'assets' | 'data'; modRoot?: string; gameRoot?: string; signal?: AbortSignal; requestId?: string; resolve?: (request: TargetRequest) => Promise<TargetAccess> }): Promise<ResourceResolution> {
    this.requireEnabled(); const { signal, requestId, resolve, ...args } = params;
    if (typeof args.resourceId !== 'string' || !args.resourceId.trim()) throw new Error('Specify a Minecraft resource or data identifier to resolve');
    if (!args.targetRoot && !args.linkId) throw new Error('Specify a targetRoot or linkId to resolve resources in');
    return await this.inspect('mc_resolve_resource', args, { cwd: params.modRoot || params.targetRoot, signal, requestId, resolve }) as unknown as ResourceResolution;
  }
  async runTool(sessionId: string, name: string, args: unknown, signal?: AbortSignal): Promise<McToolExecution> { return await runMinecraftTool(this.core, sessionId, name, args, signal); }

  // ---------- links ----------
  async addLink(params: { sourceCwd: string; targetPath: string; policy?: DestinationPolicy; label?: string; sessionId?: string }): Promise<LinkGrant> {
    this.requireEnabled();
    const session = params.sessionId ? (() => { try { return this.core.store.session(params.sessionId!); } catch { return null; } })() : null;
    const grant = await this.links.add({ sourceCwd: params.sourceCwd, targetPath: params.targetPath, policy: params.policy, label: params.label, session, settings: this.core.settings, ...(session ? { endpoint: this.core.chatConnections.endpoint(session) } : {}) });
    this.core.changed(); return grant;
  }
  /** What a new link would share for a conversation, worked out from the model and connection it really uses. */
  linkDefaults(sessionId?: string) {
    this.requireEnabled();
    const session = sessionId ? this.core.store.session(sessionId) : null, policy = defaultLinkPolicyForSession(session, this.core.settings, session ? this.core.chatConnections.endpoint(session) : undefined);
    return { policy, choice: linkSharingChoices.find(item => item.policy.remote === policy.remote && item.policy.cloud === policy.cloud)!.id, choices: linkSharingChoices, phones: 'This is separate from phones: one with full access, or a limited one that was given this project, can see its reports either way.' };
  }
  async listLinks(sourceCwd?: string): Promise<LinkGrant[]> { return await this.links.list(sourceCwd, true); }
  selectLink(id: string): LinkGrant { this.requireEnabled(); const grant = this.links.select(id); this.core.changed(); return grant; }
  setLinkPolicy(id: string, policy: DestinationPolicy): LinkGrant { this.requireEnabled(); const updated = this.links.setPolicy(id, policy); this.core.changed(); return updated; }
  /**
   * Ends access first, then removes what was derived. The two are separate outcomes: access is gone at once, and data
   * that could not be removed is remembered, reported by `status` and tried again, also after a restart.
   */
  async removeLink(id: string): Promise<boolean> {
    const removed = this.links.remove(id); if (!removed) return false;
    const touches = (path: string) => isInside(removed.targetPath, path);
    this.reports.forget(touches);
    if (!this.links.covers(removed.targetPath)) this.evidence.forget(touches);
    await this.runs.sync();
    this.plan(removed.targetPath); await this.cleanup(); this.core.changed();
    return true;
  }

  // ---------- derived data ----------
  private plan(path: string) { this.core.store.db.prepare('INSERT INTO mc_cleanup(path,requested) VALUES (?,?) ON CONFLICT(path) DO UPDATE SET requested=excluded.requested').run(path, Date.now()); }
  private pending() { return this.core.store.db.prepare('SELECT path,problem,requested FROM mc_cleanup ORDER BY requested').all().map(row => ({ path: String(row.path), problem: String(row.problem), requested: Number(row.requested) })); }
  /** Removes derived data whose permission ended. An empty path means the whole index, after Minecraft was turned off. */
  cleanup(): Promise<void> {
    return this.cleaning ??= (async () => {
      await null;
      // A request made while this runs is taken up too: its caller waits for this same promise.
      for (const tried = new Set<string>(); ;) {
        const item = this.pending().find(next => !tried.has(next.requested + next.path)); if (!item) break; tried.add(item.requested + item.path);
        try {
          if (!item.path) { if (!this.isEnabled()) await this.worker.destroy(true); }
          else if ((await this.worker.purge(item.path)).remaining) throw new Error('Some index entries could not be removed');
          this.core.store.db.prepare('DELETE FROM mc_cleanup WHERE path=? AND requested=?').run(item.path, item.requested);
        } catch (error: any) { this.core.store.db.prepare('UPDATE mc_cleanup SET attempts=attempts+1,problem=? WHERE path=?').run(String(error?.message || error).slice(0, 200), item.path); }
      }
    })().finally(() => { this.cleaning = null; });
  }
  /**
   * A link can be removed between the decision to read its target and the read itself, after the removal already
   * cleaned up. Whatever such a run left in the index goes when the run ends.
   */
  async settle(targets: Record<string, TargetAccess>) {
    const ended = Object.values(targets).filter(target => target.request.linkId && !this.links.get(target.request.linkId)); if (!ended.length || this.core.closed) return;
    for (const target of ended) this.plan(target.scope.path); await this.cleanup();
  }
  async invalidate(targetPath?: string): Promise<void> {
    if (targetPath) { const folder = this.canonical(targetPath); this.recognized.delete(folder); this.reports.forget(path => isInside(folder, path)); await this.worker.purge(folder); }
    else { this.recognized.clear(); this.reports.clear(); await this.worker.purge(); }
  }
  async setEnabled(enabled: boolean): Promise<void> {
    this.recognized.clear();
    if (enabled) { this.core.store.db.prepare("DELETE FROM mc_cleanup WHERE path=''").run(); await this.runs.sync(); return; }
    await this.runs.sync();
    this.reports.clear(); for (const { controller } of this.running.values()) controller.abort(new Error('Minecraft tools were turned off'));
    this.plan(''); await this.cleanup();
  }
  /** Counts what an index left by an earlier run holds, without starting the worker. */
  private keptJars() {
    if (!existsSync(this.worker.indexPath)) return 0;
    // In a folder that cannot be written, SQLite opens the file only when it is told that nothing changes it.
    const file = pathToFileURL(this.worker.indexPath); file.searchParams.set('immutable', '1');
    for (const from of [this.worker.indexPath, file]) try {
      const db = new DatabaseSync(from, { readOnly: true }); try { return Number(db.prepare('SELECT count(*) AS n FROM jar_cache').get()?.n || 0); } finally { db.close(); }
    } catch { /* Tried another way, or not readable at all. */ }
    return 0;
  }
  async status(): Promise<MinecraftStatus> {
    if (this.pending().length) await this.cleanup();
    const stats = await this.worker.stats().catch(() => null), pending = this.pending();
    return {
      enabled: this.isEnabled(), autoDetect: this.core.settings.minecraft?.autoDetect !== false, workerRunning: this.worker.isRunning(), running: this.worker.active, indexPath: this.worker.indexPath, indexBytes: this.worker.indexSizeBytes(), builds: await this.builds.usage(),
      linkCount: this.links.count(), cachedJars: stats?.cachedJars ?? this.keptJars(), cleanup: { pending: pending.length, problem: pending.find(item => item.problem)?.problem || '' },
    };
  }

  // ---------- profile ----------
  async getProfile(): Promise<ProfileState & { effects: typeof profileFieldEffects }> { return { ...await loadMinecraftProfile(this.core.store.directory), effects: profileFieldEffects }; }
  /** `keepOmitted` is for clients that send the whole profile but cannot show every field of it. */
  async saveProfile(profile: unknown, options: { expectedRevision?: string; recover?: ProfileRecovery; keepOmitted?: boolean } = {}) { const saved = await saveMinecraftProfile(this.core.store.directory, profile, options); this.core.changed(); return saved; }
  async patchProfile(input: { set?: Record<string, unknown>; clear?: string[]; expectedRevision?: string; recover?: ProfileRecovery }) { const saved = await patchMinecraftProfile(this.core.store.directory, input); this.core.changed(); return saved; }
  /** A short name from the profile stands for the mod ID it names. */
  async unalias(args: any) {
    if (typeof args?.modId !== 'string') return args;
    const alias = (await loadMinecraftProfile(this.core.store.directory)).profile?.aliases?.[args.modId];
    return alias && /^[A-Za-z][A-Za-z0-9_.-]{1,127}$/.test(alias) ? { ...args, modId: alias } : args;
  }
  /**
   * Why an installed mod file may not be replaced, moved or trashed, or ''. The guard is on unless the profile turns
   * it off; a JAR counts as the user's own only when its descriptor names one of the profile's authors.
   */
  async protectedJar(path: string): Promise<string> {
    if (!/\.jar(?:\.disabled)?$/i.test(path) || !await enclosingInstance(path) || !await lstat(path).catch(() => null)) return '';
    const { profile } = await loadMinecraftProfile(this.core.store.directory);
    if (profile?.thirdPartyReadOnlyGuard === false) return '';
    const own = new Set((profile?.firstPartyAuthors || []).map(name => name.trim().toLowerCase()).filter(Boolean));
    if (own.size && this.isEnabled()) try { if ((await this.inspectJar(path)).meta.authors?.some(author => own.has(author.toLowerCase()))) return ''; } catch { /* An unreadable JAR is not shown to be the user's own. */ }
    return `${path.split('/').at(-1)} is a mod installed in a game folder and is not marked as yours. PAL keeps installed mods read-only; add its author under first-party authors in your Minecraft profile, or turn that guard off there.`;
  }

  forgetSession(sessionId: string) { this.evidence.forgetSession(sessionId); this.denials.forget(sessionId); }
  async close(): Promise<void> { await this.runs.close(); await this.builds.stop(); for (const { controller } of this.running.values()) controller.abort(new Error('PAL is closing')); await this.cleaning?.catch(() => {}); await this.worker.destroy(false); }
}
