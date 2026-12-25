/**
 * MC-03, the running half. A Gradle run is planned first, shown whole, and started only with an approval of exactly
 * that plan. It works on a disposable copy inside the same boundary Code Lab uses: no home folder, no credentials, no
 * display, and no network unless the review said so. The user's Gradle cache is a read-only layer below the run.
 * What the run produced is recorded as a receipt that ties each JAR to a digest of the exact source it came from.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, readdir, readFile, realpath, rm, stat, statfs } from 'node:fs/promises';
import { availableParallelism, homedir, totalmem } from 'node:os';
import { join } from 'node:path';
import type { Core } from '../core.ts';
import { isolation, sandboxed, type Bind } from '../execution/runner.ts';
import type { Operation } from '../operations/store.ts';
import { reviewable } from '../permissions.ts';
import { privateDir } from '../paths.ts';
import { localTarget, type TargetAccess } from './access.ts';
import type { ReceiptFact } from './parity.ts';
import { readGradleLog, type Collected, type Diagnostic, type DistributionFact, type RecordedRun, type TaskOutcome, type Toolchain, type WrapperFact } from './gradle.ts';
import { redactText } from './redact.ts';
import { scopeOf, type ReadScope } from './reader.ts';
import type { MinecraftWorkspaceService } from './service.ts';

export type RunRequest = { tasks: string[]; module?: string; network?: boolean; include?: string[]; properties?: Record<string, string>; timeoutMinutes?: number; memoryGb?: number };
export type RunPlan = {
  digest: string; project: string; tasks: string[]; module: string; argv: string[]; workingDirectory: string; gradle: { version: string | null; name: string; from: 'installed' | 'wrapper'; checksum: DistributionFact['checksum'] };
  java: { version: number; label: string }; network: boolean; timeoutMinutes: number; memoryGb: number; include: string[]; cache: string; environment: string[]; warnings: string[];
};
export type RunState = 'passed' | 'failed' | 'cancelled' | 'timed_out' | 'missing_dependency' | 'needs_eula' | 'out_of_memory' | 'skipped' | 'unconfirmed';
export type Receipt = {
  schema: 1; id: string; operationId: string; project: string; dev: string; ino: string; created: number; durationMs: number; state: RunState; summary: string; plan: RunPlan; exitCode: number | null;
  sourceDigest: string; excluded: string[]; skipped: { path: string; reason: string }[]; tasks: TaskOutcome[]; diagnostics: Diagnostic[]; wentWrong: string[]; missing: string[]; output: string; outputCut: boolean;
  artifacts: Collected['artifacts']; tests: Collected['tests']; changed: Collected['changed']; problems: string[]; bytes: number;
};
type Jdk = Toolchain & { path: string; binds: Bind[] };
type Prepared = { plan: RunPlan; access: TargetAccess; jdk: Jdk; jdks: Jdk[]; distribution: string | null };
const taskName = /^:?[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)*$/, propertyName = /^[A-Za-z][\w.-]{0,80}$/, limits = { receipts: 20, bytes: 1024 ** 3, cache: 12 * 1024 ** 3, output: 2 * 1024 * 1024 };
const refuse = (message: string, code = 'build_blocked') => Object.assign(new Error(message), { code });
const present = (path: string) => stat(path).then(() => true, () => false);

export class Builds {
  private readonly core: Core; private readonly service: MinecraftWorkspaceService;
  /** Where this computer keeps Gradle's files and Java; tests point it somewhere of their own. */
  places = { gradle: process.env.GRADLE_USER_HOME || join(homedir(), '.gradle'), java: ['/usr/lib/jvm', '/usr/java', join(homedir(), '.sdkman/candidates/java'), join(homedir(), '.jdks')] };
  private readonly previews = new Map<string, { prepared: Prepared; expires: number }>(); private readonly active = new Map<string, AbortController>(); private queue: Promise<unknown> = Promise.resolve(); private slots = 0; private waiting: (() => void)[] = [];
  constructor(core: Core, service: MinecraftWorkspaceService) { this.core = core; this.service = service; }
  private get folder() { return join(this.core.store.directory, 'minecraft-builds'); }

  // ---------- this computer ----------
  async jdks(): Promise<Jdk[]> {
    const found = new Map<string, Jdk>(), roots = [...this.places.java, join(this.places.gradle, 'jdks')];
    for (const root of roots) for (const name of await readdir(root).catch(() => [] as string[])) {
      const path = await realpath(join(root, name)).catch(() => ''); if (!path || found.has(path) || !await present(join(path, 'bin/javac'))) continue;
      const version = Number(/^JAVA_VERSION="?(?:1\.)?(\d+)/m.exec(await readFile(join(path, 'release'), 'utf8').catch(() => ''))?.[1]); if (!version) continue;
      // Distributions keep a JDK's configuration in /etc and link to it.
      const binds: Bind[] = path.startsWith('/usr/') ? [] : [{ source: path, target: path }];
      for (const part of ['conf', 'lib/security']) { const real = await realpath(join(path, part)).catch(() => ''); if (real.startsWith('/etc/')) binds.push({ source: real, target: real }); }
      found.set(path, { path, version, label: `${path.split('/').at(-1)} (${path.startsWith('/usr') ? 'system' : root.endsWith('/jdks') ? 'Gradle' : root.split('/').at(-2) === 'candidates' ? 'SDKMAN' : 'user'})`, binds });
    }
    return [...found.values()].sort((a, b) => a.version - b.version || (a.path < b.path ? -1 : 1));
  }
  /** Gradle names an unpacked distribution's folder after the address it came from. */
  async distribution(wrapper: WrapperFact): Promise<DistributionFact & { path: string | null }> {
    if (!wrapper?.url || !/^[\w.+-]+$/.test(wrapper.name)) return { installed: false, checksum: 'not-declared', path: null };
    const base = join(this.places.gradle, 'wrapper/dists', wrapper.name, BigInt('0x' + createHash('md5').update(wrapper.url).digest('hex')).toString(36)), unpacked = (await readdir(base).catch(() => [] as string[])).filter(name => /^gradle-[\w.-]+$/.test(name) && !/\.(?:zip|ok|lck|part)/.test(name));
    let checksum: DistributionFact['checksum'] = wrapper.checksum ? 'not-checked' : 'not-declared'; const zip = join(base, wrapper.name + '.zip');
    if (wrapper.checksum && await present(zip)) checksum = await fileHash(zip) === wrapper.checksum ? 'matches' : 'differs';
    const path = unpacked.length === 1 && await present(join(base, wrapper.name + '.zip.ok')) && await present(join(base, unpacked[0], 'bin/gradle')) ? join(base, unpacked[0]) : null;
    return { installed: !!path, checksum, path };
  }
  async planInput(mod: ReadScope, signal?: AbortSignal) {
    const [java, wrapper, status] = await Promise.all([this.jdks(), this.service.worker.run('gradleWrapper', { mod }, signal), isolation()]), distribution = wrapper ? await this.distribution(wrapper) : null;
    return { java: java.map(({ label, version }) => ({ label, version })), distribution: distribution && { installed: distribution.installed, checksum: distribution.checksum }, sandbox: status.available ? '' : status.problem || 'Isolation is unavailable', runs: this.recorded(mod) };
  }

  // ---------- review ----------
  private async prepare(access: TargetAccess, request: RunRequest, signal?: AbortSignal): Promise<Prepared> {
    const tasks = request.tasks.map(task => task.trim()).filter(Boolean); if (!tasks.length || tasks.length > 12 || tasks.some(task => !taskName.test(task))) throw refuse('Name 1 to 12 Gradle tasks, such as :neoforge:build. Options are set apart from tasks.', 'INVALID_ARGUMENTS');
    if (tasks.some(task => /client/i.test(task.split(':').at(-1)!) && /^run/i.test(task.split(':').at(-1)!))) throw refuse('A game client needs a display, and a build in PAL has none. Start it from your development environment.');
    const status = await isolation(); if (!status.available) throw refuse(status.problem || 'Builds need the isolation Code Lab uses', 'isolation_unavailable');
    const plan = await this.service.worker.run('gradlePlan', { mod: access.scope, module: request.module, ...await this.planInput(access.scope, signal) }, signal), wrapper = plan.data.wrapper; if (!wrapper) throw refuse('This project has no Gradle wrapper, so PAL does not know which Gradle it is meant for.');
    const distribution = await this.distribution(wrapper), network = request.network === true, warnings: string[] = [];
    if (distribution.checksum === 'differs') throw refuse(`${wrapper.name}.zip does not have the checksum the wrapper declares. PAL does not run it.`, 'checksum_mismatch');
    if (!distribution.path && !(network && wrapper.checksum && wrapper.jarSha256)) throw refuse(wrapper.checksum ? `${wrapper.name} is not on this computer. Allow network access for this run so the wrapper can download it, or build once outside PAL.` : `${wrapper.name} is not on this computer, and the wrapper declares no checksum to verify a download with.`, 'distribution_missing');
    if (distribution.checksum === 'not-declared') warnings.push('The wrapper declares no checksum for its Gradle.'); if (distribution.checksum === 'not-checked') warnings.push('Gradle’s ZIP is no longer kept, so its checksum was compared only when the wrapper unpacked it.');
    const module = plan.data.modules.find(item => tasks.some(task => task.startsWith(item.id + ':') || item.tasks.some(fact => fact.path === (task.startsWith(':') ? task : ':' + task)))) || plan.data.modules.find(item => item.java) || plan.data.modules[0], wanted = module?.java, jdks = await this.jdks();
    const jdk = wanted ? jdks.find(item => item.version === wanted) : jdks.at(-1); if (!jdk) throw refuse(wanted ? `${module.id} needs Java ${wanted}, and it was not found on this computer. Installed: ${jdks.map(item => item.version).join(', ') || 'none'}. PAL does not download one.` : 'No Java development kit was found on this computer.', 'jdk_missing');
    const properties = Object.entries(request.properties || {}); if (properties.length > 20 || properties.some(([name, value]) => !propertyName.test(name) || typeof value !== 'string' || value.length > 200 || /[\0\n]/.test(value) || /token|secret|password|api.?key/i.test(name))) throw refuse('Give up to 20 plain project properties; accounts and passwords do not belong in a build that is recorded.', 'INVALID_ARGUMENTS');
    const memory = Math.min(Math.max(2, request.memoryGb || 6), Math.max(2, Math.floor(totalmem() / 1024 ** 3 * 0.6))), timeout = Math.min(Math.max(1, request.timeoutMinutes || 20), 60);
    const command = distribution.path ? [join(distribution.path, 'bin/gradle')] : [join(jdk.path, 'bin/java'), '-classpath', 'gradle/wrapper/gradle-wrapper.jar', 'org.gradle.wrapper.GradleWrapperMain'];
    const argv = [...command, ...(network ? [] : ['--offline']), '--no-daemon', '--no-watch-fs', '--console=plain', '-Dorg.gradle.java.installations.auto-download=false', `-Dorg.gradle.java.installations.paths=${jdks.map(item => item.path).join(',')}`, `-Dorg.gradle.workers.max=${Math.min(8, availableParallelism())}`, ...properties.map(([name, value]) => `-P${name}=${value}`), ...tasks];
    if (tasks.some(task => /^run.*server/i.test(task.split(':').at(-1)!) && !/gametest/i.test(task))) warnings.push('A server stops when it asks for the Minecraft EULA. PAL never accepts it, and never uses an existing world.');
    if (network) warnings.push('With network access the project’s build code can reach any address. It cannot see your home folder or accounts.');
    const body = { project: access.scope.path, tasks, module: module?.id || ':', argv, workingDirectory: access.scope.path, gradle: { version: wrapper.version, name: wrapper.name, from: distribution.path ? 'installed' as const : 'wrapper' as const, checksum: distribution.checksum }, java: { version: jdk.version, label: jdk.label }, network, timeoutMinutes: timeout, memoryGb: memory, include: [...new Set(request.include || [])].slice(0, 20), cache: 'Your Gradle cache is read-only; what the run adds to it is ' + (network ? 'kept for later runs in PAL’s own folder.' : 'discarded.'), environment: ['PATH', 'HOME', 'JAVA_HOME', 'GRADLE_USER_HOME', 'LANG', 'TMPDIR'], warnings };
    return { plan: { ...body, digest: createHash('sha256').update(JSON.stringify([body, access.scope.dev, access.scope.ino, access.sources.map(source => [source.kind, source.id, source.revision])])).digest('hex') }, access, jdk, jdks, distribution: distribution.path };
  }
  /** What the person reviews. The digest ties their approval to exactly this. */
  async preview(cwd: string, request: RunRequest): Promise<RunPlan> {
    this.service.requireEnabled(); const prepared = await this.prepare(await localTarget(this.core, { path: cwd }), request); for (const [key, item] of this.previews) if (item.expires < Date.now()) this.previews.delete(key);
    this.previews.set(prepared.plan.digest, { prepared, expires: Date.now() + 30 * 60_000 }); return prepared.plan;
  }
  static review(plan: RunPlan): string {
    return [`Command: ${plan.argv.map(arg => JSON.stringify(arg)).join(' ')}`, `Folder: a disposable copy of ${plan.project}. Your own files are not changed.`, `Left out of the copy: version control, build output, caches, run folders, worlds and files that may hold credentials${plan.include.length ? `; brought back: ${plan.include.join(', ')}` : ''}`,
      `Gradle: ${plan.gradle.name}${plan.gradle.from === 'wrapper' ? ', downloaded by the wrapper' : ''} (checksum ${plan.gradle.checksum.replaceAll('-', ' ')})`, `Java: ${plan.java.version}, ${plan.java.label}`, `Network: ${plan.network ? 'allowed' : 'off'}`, `Limits: ${plan.timeoutMinutes} minutes, ${plan.memoryGb} GB memory`, `Environment: ${plan.environment.join(', ')}`, plan.cache, ...plan.warnings.map(text => 'Note: ' + text)].map(line => reviewable(line)).join('\n');
  }
  /** Starts what the person reviewed on this computer. */
  async start(sessionId: string, digest: unknown): Promise<{ operationId: string }> {
    const known = typeof digest === 'string' ? this.previews.get(digest) : undefined; if (!known || known.expires < Date.now()) throw refuse('Review this run again before starting it.', 'REVIEW_EXPIRED'); this.previews.delete(digest as string);
    const { plan } = known.prepared, now = await this.prepare(await localTarget(this.core, { path: plan.project }), { tasks: plan.tasks, module: plan.module, network: plan.network, include: plan.include, properties: propertiesOf(plan), timeoutMinutes: plan.timeoutMinutes, memoryGb: plan.memoryGb });
    if (now.plan.digest !== plan.digest) throw refuse('The project, Java or Gradle changed after the review. Review the run again.', 'REVIEW_CHANGED');
    return await new Promise((resolve, reject) => { this.core.workbench.track(this.run(sessionId, now, 'user', undefined, undefined, operation => resolve({ operationId: operation.id }))).catch(reject); });
  }
  /** A run a conversation asked for. The review always goes to the person, whatever other permissions are on. */
  async request(sessionId: string, access: TargetAccess, request: RunRequest, purpose: string, again: () => Promise<TargetAccess>, turnId?: string, signal?: AbortSignal): Promise<Receipt | null> {
    const prepared = await this.prepare(access, request, signal), answer = await this.core.approval(sessionId, { kind: 'execution', title: `Run Gradle ${reviewable(prepared.plan.tasks.join(' ')).slice(0, 80)}?`, detail: [`Purpose: ${reviewable(purpose)}`, Builds.review(prepared.plan)].join('\n'), choices: ['allow', 'deny'], fields: { reviewComplete: true, explicit: true, digest: prepared.plan.digest } });
    if (answer.choice !== 'allow') return null; signal?.throwIfAborted();
    const now = await this.prepare(await again(), request, signal); if (now.plan.digest !== prepared.plan.digest) throw refuse('The project, its permission, Java or Gradle changed while the review was open. Ask for the run again.', 'REVIEW_CHANGED');
    return await this.core.workbench.track(this.run(sessionId, now, 'model', turnId, signal));
  }

  // ---------- running ----------
  /** At most two runs at once. A run with network access writes PAL's shared cache layer, so it has the cache to itself. */
  private async turn<T>(alone: boolean, work: () => Promise<T>, signal: AbortSignal): Promise<T> {
    const need = alone ? 2 : 1;
    const enter = async () => { while (this.slots + need > 2) { signal.throwIfAborted(); await new Promise<void>(resolve => { this.waiting.push(resolve); signal.addEventListener('abort', () => resolve(), { once: true }); }); } signal.throwIfAborted(); this.slots += need; };
    const entered = this.queue.then(enter); this.queue = entered.catch(() => {}); await entered;
    try { return await work(); } finally { this.slots -= need; for (const wake of this.waiting.splice(0)) wake(); }
  }
  private async run(sessionId: string, prepared: Prepared, origin: 'model' | 'user', turnId?: string, outer?: AbortSignal, started?: (operation: Operation) => void): Promise<Receipt> {
    const { plan, access, jdk, jdks } = prepared, ops = this.core.workbench.operations, id = randomUUID(); if (this.core.closed) throw new Error('PAL is closing');
    let operation = ops.create({ sessionId, ...(turnId ? { turnId } : {}), kind: 'command.run', origin, label: 'Gradle: ' + plan.tasks.join(' ').slice(0, 100), payloadDigest: plan.digest, witness: { project: plan.project, dev: access.scope.dev, ino: access.scope.ino, network: plan.network, sources: access.sources.map(source => ({ kind: source.kind, id: source.id, revision: source.revision })) }, inputs: [], details: { argv: plan.argv, root: plan.project.split('/').at(-1), network: plan.network, timeoutSeconds: plan.timeoutMinutes * 60, gradle: true, receipt: id } });
    const controller = new AbortController(), signal = outer ? AbortSignal.any([outer, controller.signal]) : controller.signal; this.core.workbench.runControllers.set(operation.id, controller); this.active.set(operation.id, controller);
    const removeJob = this.core.jobs.add('codelab', operation.label, () => controller.abort(new Error('Cancelled'))), scratch = join(this.folder, 'work-' + id), kept = join(this.folder, id), begun = Date.now(); let promoted = false;
    try {
      operation = ops.transition(operation.id, 'queued'); this.core.workbench.execution.card(operation.id); started?.(operation); privateDir(this.folder); await mkdir(scratch, { mode: 0o700 }); await mkdir(kept, { mode: 0o700 });
      const receipt = await this.turn(plan.network, async () => {
        operation = ops.transition(operation.id, 'running'); this.core.workbench.execution.card(operation.id); const free = await statfs(this.folder); if (Number(free.bavail) * free.bsize < 2 * 1024 ** 3) throw refuse('Less than 2 GB is free on the disk that holds PAL’s builds.', 'disk_full');
        const staged = await this.service.worker.run('stageProject', { mod: access.scope, to: scratch, include: plan.include }, signal), copy = join(scratch, 'project');
        const layers = await this.layers(scratch, plan.network), result = await sandboxed({ argv: plan.argv, cwd: plan.workingDirectory, network: plan.network, collectOutput: false, signal, tmpBytes: 2 * 1024 ** 3, homeBytes: 512 * 1024 ** 2, overlays: layers,
          binds: [...jdks.flatMap(item => item.binds), { source: copy, target: plan.workingDirectory, writable: true }], env: { JAVA_HOME: jdk.path, GRADLE_USER_HOME: this.places.gradle, PATH: '/usr/bin' }, limits: { wallMs: plan.timeoutMinutes * 60_000, memoryBytes: plan.memoryGb * 1024 ** 3, processes: 4096, displayBytes: limits.output, outputBytes: 64 * 1024 ** 3 },
          onOutput: (() => { let live = '', last = 0; return (_stream: string, text: string) => { live = (live + text).slice(-8000); if (Date.now() - last > 500) { last = Date.now(); ops.update(operation.id, { details: { ...ops.get(operation.id).details, stdout: redactText(live, 8000) } }); } }; })() });
        const output = result.stdout + (result.stderr ? '\n' + result.stderr : ''), log = readGradleLog(output, plan.workingDirectory);
        // What a stopped run left is not evidence of anything, so only a run that ended on its own is collected.
        const collected: Collected = result.cancelled || result.timedOut ? { artifacts: [], tests: null, changed: [], problems: [] } : await this.service.worker.run('collectBuild', { copy: await scopeOf(copy), inputs: scratch, to: kept, include: plan.include }, signal);
        const { state, summary } = outcome(plan, result, log, collected);
        return { schema: 1 as const, id, operationId: operation.id, project: access.scope.path, dev: access.scope.dev, ino: access.scope.ino, created: Date.now(), durationMs: result.durationMs, state, summary, plan, exitCode: result.exitCode, sourceDigest: staged.digest, excluded: staged.excluded.slice(0, 100), skipped: staged.skipped.slice(0, 100), tasks: log.tasks.slice(0, 400), diagnostics: log.diagnostics, wentWrong: log.wentWrong, missing: log.missing, output: tail(output).split('\n').map(line => redactText(line, 400)).join('\n'), outputCut: result.truncated || output.length > 32_000, ...collected, bytes: collected.artifacts.reduce((sum, item) => sum + (item.kept ? item.bytes : 0), 0) + collected.changed.reduce((sum, item) => sum + (item.kept ? item.bytes || 0 : 0), 0) } satisfies Receipt;
      }, signal);
      // The copy is gone before the run is said to have ended.
      await clear(scratch); this.save(receipt); promoted = true; const current = ops.get(operation.id), stopped = receipt.state === 'cancelled', passed = receipt.state === 'passed' || receipt.state === 'skipped';
      operation = ops.transition(operation.id, stopped ? current.state === 'cancel_requested' ? 'cancelled' : 'interrupted' : receipt.state === 'unconfirmed' ? 'unknown' : passed ? 'completed' : 'failed', { ...(passed ? {} : { error: { code: receipt.state, message: receipt.summary } }), details: { ...current.details, exitCode: receipt.exitCode ?? -1, durationMs: receipt.durationMs, stdout: receipt.output.slice(-16_000), stderr: '', truncated: receipt.outputCut } });
      try { if (receipt.exitCode !== null) this.core.workflows.observeAction(sessionId, 'command.run', { argv: ['gradle', ...plan.tasks], root: operation.details?.root, receipt: id }, { exitCode: receipt.exitCode, durationMs: receipt.durationMs }); } catch { /* the conversation is gone */ }
      this.core.workbench.execution.card(operation.id); this.core.changed(); return receipt;
    } catch (error: any) {
      const current = ops.get(operation.id); if (!['completed', 'failed', 'cancelled', 'interrupted', 'unknown'].includes(current.state)) ops.transition(operation.id, signal.aborted ? current.state === 'cancel_requested' ? 'cancelled' : current.state === 'queued' ? 'cancelled' : 'interrupted' : 'failed', { error: { code: error?.code || 'failed', message: redactText(String(error?.message || error), 500) } });
      this.core.workbench.execution.card(operation.id); throw error;
    } finally { removeJob(); this.core.workbench.runControllers.delete(operation.id); this.active.delete(operation.id); await clear(scratch); if (!promoted) await clear(kept); if (plan.network) await this.trimCache(); }
  }
  /** The user's caches and distributions as read-only layers, PAL's own additions above them, and this run's on top. */
  private async layers(scratch: string, network: boolean) {
    const out: { lower: string[]; upper: string; work: string; target: string }[] = [];
    for (const part of ['caches', 'wrapper']) {
      const own = join(this.folder, 'cache', part), users = join(this.places.gradle, part), lower: string[] = []; await mkdir(own, { recursive: true, mode: 0o700 }); if (await present(users)) lower.push(users); else { const empty = join(scratch, 'empty'); await mkdir(empty, { recursive: true }); lower.push(empty); }
      const upper = network ? own : join(scratch, part), work = network ? own + '.work' : join(scratch, part + '.work'); if (!network && (await readdir(own)).length) lower.push(own);
      await clear(work); await mkdir(upper, { recursive: true, mode: 0o700 }); await mkdir(work, { recursive: true, mode: 0o700 }); out.push({ lower, upper, work, target: join(this.places.gradle, part) });
    }
    return out;
  }
  private async trimCache() { const folder = join(this.folder, 'cache'); if (await sizeOf(folder) > limits.cache) await clear(folder); }

  // ---------- receipts ----------
  private save(receipt: Receipt) {
    const db = this.core.store.db; db.prepare('INSERT INTO mc_receipts(id,project,created,state,bytes,data) VALUES (?,?,?,?,?,?)').run(receipt.id, receipt.project, receipt.created, receipt.state, receipt.bytes, JSON.stringify(receipt));
    const rows = db.prepare('SELECT id,project,bytes FROM mc_receipts ORDER BY created DESC,rowid DESC').all(), count = new Map<string, number>(); let bytes = 0;
    for (const row of rows) { const project = String(row.project), n = (count.get(project) || 0) + 1; count.set(project, n); bytes += Number(row.bytes); if (n > limits.receipts || bytes > limits.bytes && row.id !== receipt.id) this.drop(String(row.id)); }
  }
  private drop(id: string) { this.core.store.db.prepare('DELETE FROM mc_receipts WHERE id=?').run(id); void clear(join(this.folder, id)); }
  list(project: string): Receipt[] { return this.core.store.db.prepare('SELECT data FROM mc_receipts WHERE project=? ORDER BY created DESC,rowid DESC').all(project).map(row => JSON.parse(String(row.data))); }
  get(id: unknown): Receipt { const row = typeof id === 'string' ? this.core.store.db.prepare('SELECT data FROM mc_receipts WHERE id=?').get(id) : undefined; if (!row) throw refuse('That build is no longer recorded.', 'RECEIPT_MISSING'); return JSON.parse(String(row.data)); }
  /** Receipts of this very folder; one replaced by another checkout at the same path does not inherit them. */
  private of(mod: ReadScope) { return this.list(mod.path).filter(receipt => receipt.dev === mod.dev && receipt.ino === mod.ino); }
  recorded(mod: ReadScope): RecordedRun[] { return this.of(mod).slice(0, 10).map(receipt => ({ id: receipt.id, at: receipt.created, state: receipt.state, tasks: receipt.plan.tasks, sourceDigest: receipt.sourceDigest, ...(receipt.tests ? { tests: testLine(receipt.tests) } : {}), artifacts: receipt.artifacts.filter(item => !item.auxiliary).map(item => ({ fileName: item.fileName, sha256: item.sha256 })) })); }
  facts(mod: ReadScope): ReceiptFact[] {
    return this.of(mod).filter(receipt => receipt.state === 'passed').flatMap(receipt => receipt.artifacts.map(item => ({ artifactSha256: item.sha256, sourceDigest: receipt.sourceDigest, at: receipt.created, include: receipt.plan.include, ...(receipt.tests ? { tests: testLine(receipt.tests), testsPassed: receipt.tests.failed === 0 && receipt.tests.tests > receipt.tests.skipped } : {}) })));
  }
  /**
   * Turns what a run changed in its copy into an ordinary change set: generated files, or a built JAR into a folder of
   * this conversation. Nothing is written here; the person reviews and applies it, and links are never written to.
   */
  async propose(sessionId: string, receiptId: unknown, what: { kind: 'generated' } | { kind: 'jar'; sha256: string; rootId: string; folder?: string }, turnId?: string) {
    const receipt = this.get(receiptId), workbench = this.core.workbench, folder = join(this.folder, receipt.id);
    if (what.kind === 'generated') {
      const root = workbench.roots.list(sessionId).find(item => receipt.project === item.path || receipt.project.startsWith(item.path + '/')); if (!root) throw refuse('Add this project as a workspace folder of the conversation first.', 'no_root');
      if (await this.stale(receipt)) throw refuse('The project changed after this run. Run it again so its result fits the current files.', 'STALE_RECEIPT');
      const prefix = receipt.project === root.path ? '' : receipt.project.slice(root.path.length + 1) + '/', inputs: any[] = [], left: string[] = [];
      for (const item of receipt.changed) {
        if (inputs.length >= 100) { left.push(item.path); continue; }
        if (item.change === 'removed') { inputs.push({ kind: 'trash', rootId: root.id, path: prefix + item.path }); continue; }
        const data = item.kept ? await readFile(join(folder, 'files', item.path)).catch(() => null) : null, text = data?.toString('utf8'); if (!data || !Buffer.from(text!).equals(data) || text!.includes('\0')) { left.push(item.path); continue; }
        inputs.push(item.change === 'added' ? { kind: 'create_text', rootId: root.id, path: prefix + item.path, content: text } : { kind: 'patch_text', rootId: root.id, path: prefix + item.path, content: text });
      }
      if (!inputs.length) throw refuse(left.length ? 'This run only changed files PAL does not propose, such as images or very large files.' : 'This run changed no source files.', 'NOTHING_TO_PROPOSE');
      return { set: await workbench.changes.propose(sessionId, inputs, { reason: `Files written by Gradle ${receipt.plan.tasks.join(' ')}`, origin: 'user', ...(turnId ? { turnId } : {}) }), left: left.slice(0, 200) };
    }
    const artifact = receipt.artifacts.find(item => item.sha256 === what.sha256 && item.kept && !item.auxiliary); if (!artifact) throw refuse('That JAR is not kept with this build.', 'RECEIPT_MISSING'); if (receipt.state !== 'passed') throw refuse('Only a JAR of a run that passed can be installed.', 'NOT_PASSED');
    const root = workbench.roots.get(sessionId, what.rootId); if (this.service.links.list && (await this.service.links.list(undefined, false)).some(link => link.targetPath === root.path) && !root.policy.write) throw refuse('A linked instance is read-only.', 'READ_ONLY');
    const data = await readFile(join(folder, 'jars', artifact.sha256 + '.jar')); if (createHash('sha256').update(data).digest('hex') !== artifact.sha256) throw refuse('The kept JAR no longer has the recorded hash.', 'HASH_MISMATCH');
    const target = (what.folder ?? 'mods').replace(/^\/+|\/+$/g, ''), version = await workbench.artifacts.install({ sessionId, bytes: data, name: artifact.fileName, mime: 'application/java-archive', source: 'tool-output', provenance: { kind: 'gradle-build', receipt: receipt.id, tasks: receipt.plan.tasks, sourceDigest: receipt.sourceDigest } });
    const older = (await this.service.scanDirJars(join(root.path, target)).catch(() => ({ jars: [] }))).jars.filter(jar => jar.meta.sha256 !== artifact.sha256 && jar.meta.modIds.some(mod => artifact.modIds.includes(mod))).map(jar => jar.meta.path.split('/').at(-1)!);
    if (older.includes(artifact.fileName)) throw refuse(`${artifact.fileName} is already there with other contents. Move the old file away first, so it is not lost.`, 'exists');
    return { set: await workbench.changes.propose(sessionId, [...older.map(name => ({ kind: 'trash' as const, rootId: root.id, path: target ? `${target}/${name}` : name })), { kind: 'export' as const, rootId: root.id, path: target ? `${target}/${artifact.fileName}` : artifact.fileName, artifactId: version.artifactId, versionId: version.versionId }], { reason: `Install ${artifact.fileName} from a recorded build`, origin: 'user' }), left: [] };
  }
  /** Whether the project's files differ from what this run was given. A project that cannot be read any more counts as changed. */
  async stale(receipt: Receipt) { try { return await this.service.worker.run('digestProject', { mod: (await localTarget(this.core, { path: receipt.project })).scope, include: receipt.plan.include }) !== receipt.sourceDigest; } catch { return true; } }
  /** Runs of this project that have not ended, with the last line each one printed. */
  running(project: string) {
    return [...this.active.keys()].map(id => this.core.workbench.operations.get(id)).filter(operation => operation.witness.project === project).map(operation => ({ operationId: operation.id, sessionId: operation.sessionId, state: operation.state, tasks: operation.label.replace(/^Gradle: /, '').split(' '), last: String(operation.details?.stdout || '').trimEnd().split('\n').at(-1)!.slice(0, 200) }));
  }
  async usage() { return { bytes: existsSync(this.folder) ? await sizeOf(this.folder) : 0, receipts: Number(this.core.store.db.prepare('SELECT count(*) AS n FROM mc_receipts').get()?.n || 0) }; }
  /** Forgets one project's receipts, or everything including PAL's Gradle cache. Runs that are going on are stopped first. */
  async clear(project?: string) { if (project) { for (const receipt of this.list(project)) this.drop(receipt.id); return; } await this.stop(); this.core.store.db.exec('DELETE FROM mc_receipts'); for (const name of await readdir(this.folder).catch(() => [] as string[])) await clear(join(this.folder, name)); await clear(this.folder); }
  /** Work folders of a run that a crash or power loss ended. */
  async sweep() { for (const name of await readdir(this.folder).catch(() => [] as string[])) if (name.startsWith('work-') && ![...this.active].length) await clear(join(this.folder, name)); }
  async stop() { for (const controller of this.active.values()) controller.abort(new Error('PAL is closing')); while (this.active.size) await new Promise(resolve => setTimeout(resolve, 20)); }
}
const propertiesOf = (plan: RunPlan) => Object.fromEntries(plan.argv.filter(arg => arg.startsWith('-P')).map(arg => { const at = arg.indexOf('='); return [arg.slice(2, at), arg.slice(at + 1)]; }));
const testLine = (tests: NonNullable<Collected['tests']>) => `${tests.tests - tests.failed - tests.skipped} passed, ${tests.failed} failed, ${tests.skipped} skipped`;
const tail = (text: string) => text.length > 32_000 ? '…\n' + text.slice(-32_000) : text;
async function fileHash(path: string) { const { createReadStream } = await import('node:fs'), hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest('hex'); }
/** Overlay work folders contain one without permissions, which an ordinary removal cannot enter. */
async function clear(path: string) { const inner = join(path, 'work'); for (const folder of [inner, ...(await readdir(path).catch(() => [] as string[])).filter(name => name.endsWith('.work')).map(name => join(path, name, 'work'))]) { await chmod(folder, 0o700).catch(() => {}); } await rm(path, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}); }
async function sizeOf(path: string): Promise<number> { let total = 0; for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) { const child = join(path, entry.name); total += entry.isDirectory() ? await sizeOf(child) : await lstat(child).then(info => info.size, () => 0); } return total; }

/** What a finished run shows, told apart: a stop, a limit, a missing file, an unmet condition, or a real failure. */
function outcome(plan: RunPlan, result: { cancelled: boolean; timedOut: boolean; exitCode: number | null; signal: string | null }, log: ReturnType<typeof readGradleLog>, collected: Collected): { state: RunState; summary: string } {
  const name = plan.tasks.join(' '), tests = collected.tests ? ` Tests: ${testLine(collected.tests)}.` : '', first = log.diagnostics.find(item => item.severity === 'error');
  if (result.cancelled) return { state: 'cancelled', summary: `${name} was stopped. Nothing it wrote was kept.` };
  if (result.timedOut) return { state: 'timed_out', summary: `${name} was stopped after ${plan.timeoutMinutes} minutes. Nothing it wrote was kept.` };
  if (log.eula) return { state: 'needs_eula', summary: `${name} stopped because the Minecraft EULA is not accepted. PAL never accepts it.` };
  if (log.memory || result.signal === 'SIGKILL' || result.exitCode === 137) return { state: 'out_of_memory', summary: `${name} ran out of memory at ${plan.memoryGb} GB.` };
  if (result.exitCode !== 0) {
    if (log.missing.length && !first) return { state: 'missing_dependency', summary: `${log.missing.slice(0, 3).join(', ')}${log.missing.length > 3 ? ` and ${log.missing.length - 3} more` : ''} ${log.missing.length === 1 ? 'is' : 'are'} not ${plan.network ? 'available' : 'in the Gradle cache. Build once with network access'}.` };
    if (log.unreachable && !plan.network && !first) return { state: 'missing_dependency', summary: `${name} wants to load something from ${log.unreachable}, and this run had no network access.` };
    return { state: 'failed', summary: `${name} failed: ${first ? `${first.path}:${first.line} ${first.text}` : log.wentWrong.slice(0, 2).join(' ') || `exit status ${result.exitCode ?? result.signal}`}${tests}`.slice(0, 500) };
  }
  if (!log.succeeded || log.failed) return { state: 'unconfirmed', summary: `Gradle ended without an error, but its output does not say that ${name} succeeded.` };
  const asked = plan.tasks.map(task => log.tasks.filter(item => item.path === (task.startsWith(':') ? task : ':' + task) || !task.includes(':') && item.path.endsWith(':' + task))), idle = asked.length && asked.every(list => list.length && list.every(item => ['SKIPPED', 'NO-SOURCE'].includes(item.outcome)));
  if (idle) return { state: 'skipped', summary: `Gradle skipped ${name}: there was nothing for it to do.` };
  const jars = collected.artifacts.filter(item => !item.auxiliary);
  return { state: 'passed', summary: `${name} passed.${tests}${jars.length ? ` Built ${jars.map(item => item.fileName).slice(0, 4).join(', ')}.` : ''}${collected.changed.length ? ` ${collected.changed.length} source file${collected.changed.length === 1 ? '' : 's'} differ from your project.` : ''}` };
}

/** A receipt as clients and conversations see it: the facts, without the folder it is kept in. */
export function receiptView(receipt: Receipt) { const { dev: _dev, ino: _ino, project, plan, ...rest } = receipt; return { ...rest, project: project.split('/').at(-1), plan: { tasks: plan.tasks, module: plan.module, gradle: plan.gradle, java: plan.java, network: plan.network, include: plan.include } }; }
