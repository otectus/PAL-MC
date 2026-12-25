/**
 * MC-03, the reading half: which builds a project offers, a disposable copy of its inputs, and what a finished build
 * left behind. Everything here reads files; nothing starts Gradle. A build script can compute anything, so a task that
 * was not declared in plain text is listed as likely, never as known.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Context } from './operations.ts';
import { inspectJarHandle } from './jars.ts';
import { readProject, withoutComments, type ProjectModel, type ProjectModule } from './modules.ts';
import { parseProperties } from './content/parse.ts';
import { ConfinedRoot, CoverageLog, hashHandle, ReadRefusal, type ReadScope } from './reader.ts';
import { redactText } from './redact.ts';
import { plural, quote, Report } from './report.ts';
import { compareMaven } from './versions.ts';
import { folderName } from './workspace.ts';
import type { AnalysisReport } from './types.ts';

export const gradleLimits = { files: 60_000, fileBytes: 512 * 1024 * 1024, bytes: 3 * 1024 * 1024 * 1024, artifacts: 40, kept: 400, diagnostics: 200 } as const;
export type TaskKind = 'build' | 'test' | 'datagen' | 'client' | 'server' | 'gametest' | 'other';
export type TaskFact = { path: string; kind: TaskKind; basis: 'declared' | 'likely'; source: string; module: string };
/** What the broker knows about this computer: installed Java versions and unpacked Gradle distributions. */
export type Toolchain = { label: string; version: number };
export type WrapperFact = { url: string; name: string; version: string | null; checksum: string | null; jarSha256: string | null; file: string } | null;
export type DistributionFact = { installed: boolean; checksum: 'matches' | 'differs' | 'not-checked' | 'not-declared' };
export type RecordedRun = { id: string; at: number; state: string; tasks: string[]; sourceDigest: string; tests?: string; artifacts: { fileName: string; sha256: string }[] };

// ---------- what goes into a build ----------
const generatedFolders = new Set(['.git', '.gradle', '.idea', '.vscode', '.settings', '.kotlin', 'build', 'out', 'logs', 'crash-reports', 'node_modules', 'screenshots', 'saves', '.mct', '.architectury-transformer', '.worktrees', '.claude', '.codex', '.cursor', '.gemini']);
const runFolder = /^runs?(?:[-_][\w.-]+)?$/;
export type InputFile = { path: string; sha256: string; bytes: number; executable: boolean };
export type Inputs = { files: InputFile[]; digest: string; bytes: number; excluded: string[]; skipped: { path: string; reason: string }[] };
/**
 * Every file a build of this project may read, with its hash. Left out: version control, build output, caches, game run
 * folders, worlds and files that hold credentials. `include` brings back a folder the user names; never a world.
 */
export async function projectInputs(root: ConfinedRoot, options: { include?: string[]; use?: (file: InputFile, data: AsyncIterable<Buffer>) => Promise<void>; signal?: AbortSignal } = {}): Promise<Inputs> {
  const { signal } = options, wanted = new Set((options.include || []).map(name => name.replace(/^\.?\/+|\/+$/g, ''))), files: InputFile[] = [], excluded: string[] = [], skipped: Inputs['skipped'] = [], queue = ['']; let bytes = 0;
  // The copy is for the project's own build on this computer, which needs every one of its files.
  root.ask();
  while (queue.length) {
    const folder = queue.shift()!, { entries, truncated } = await root.list(folder, signal); if (truncated) throw new Error(`${folder || 'The project'} has more files than PAL copies for a build`);
    if (entries.some(entry => entry.name === 'level.dat' || entry.name === 'level.dat_old')) { excluded.push(`${folder}/ (a world)`); continue; }
    // Another checkout of the same repository inside this one is its own project; a submodule is part of this one.
    if (folder && entries.some(entry => entry.name === '.git' && entry.kind === 'file') && /[\\/]worktrees[\\/]/.test(await root.text(folder + '/.git', 4096, signal).catch(() => ''))) { excluded.push(folder + '/ (another checkout)'); continue; }
    const project = entries.some(entry => /^(?:build|settings)\.gradle(?:\.kts)?$/.test(entry.name));
    for (const entry of entries) {
      if (entry.kind === 'folder') { if (!wanted.has(entry.path) && (generatedFolders.has(entry.name) && (project || entry.name.startsWith('.')) || project && runFolder.test(entry.name))) excluded.push(entry.path + '/'); else queue.push(entry.path); continue; }
      if (entry.name === '.git') continue;
      if (entry.kind !== 'file') { skipped.push({ path: entry.path, reason: entry.kind === 'link' ? 'a link' : 'not an ordinary file' }); continue; }
      if (files.length >= gradleLimits.files) throw new Error(`This project has more than ${gradleLimits.files.toLocaleString('en')} input files, which is more than PAL copies for a build`);
      try {
        const read = await root.stable(entry.path, async (handle, identity) => {
          if (identity.size > gradleLimits.fileBytes) throw new ReadRefusal('too-large', entry.path);
          const file: InputFile = { path: entry.path, sha256: '', bytes: identity.size, executable: !!((await handle.stat()).mode & 0o100) }, hash = createHash('sha256');
          const chunks = async function* () { const buffer = Buffer.allocUnsafe(256 * 1024); for (let at = 0; at < identity.size;) { signal?.throwIfAborted(); const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, identity.size - at), at); if (bytesRead <= 0) throw new ReadRefusal('changed', entry.path); const part = buffer.subarray(0, bytesRead); hash.update(part); at += bytesRead; yield part; } };
          if (options.use) await options.use(file, chunks()); else for await (const _part of chunks()) { /* hashing only */ }
          file.sha256 = hash.digest('hex'); return file;
        }, signal);
        files.push(read.value); bytes += read.value.bytes; if (bytes > gradleLimits.bytes) throw new Error('This project’s inputs are larger than PAL copies for a build (3 GB)');
      } catch (error) { if (!(error instanceof ReadRefusal)) throw error; skipped.push({ path: entry.path, reason: error.code }); }
    }
  }
  files.sort((a, b) => a.path < b.path ? -1 : 1); const digest = createHash('sha256'); for (const file of files) digest.update(JSON.stringify([file.path, file.sha256, file.executable]) + '\n');
  return { files, digest: digest.digest('hex'), bytes, excluded, skipped };
}
const credentialFile = /^(?:\.env(?:\..+)?|.*\.(?:jks|keystore|p12|pfx|pem|key)|.*secrets?\.(?:properties|json|ya?ml|toml)|local\.properties|id_[a-z0-9]+)$/i;
const manifestName = 'inputs.json';
/** Writes a disposable copy into a private folder the broker made, and beside it what was copied. */
export async function stageProject({ open: scoped, signal }: Context, input: { mod: ReadScope; to: string; include?: string[] }): Promise<Omit<Inputs, 'files'> & { count: number }> {
  const root = await scoped(input.mod), made = new Set<string>(), target = join(input.to, 'project'), withheld: string[] = []; await mkdir(target, { mode: 0o700 });
  const inputs = await projectInputs(root, { include: input.include, signal, use: async (file, data) => {
    if (credentialFile.test(file.path.split('/').at(-1)!)) { withheld.push(file.path); for await (const _part of data) { /* its hash still counts */ } return; }
    const path = join(target, file.path), folder = dirname(path); if (!made.has(folder)) { await mkdir(folder, { recursive: true, mode: 0o700 }); made.add(folder); }
    const out = await open(path, constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_TRUNC, file.executable ? 0o700 : 0o600);
    try { for await (const part of data) for (let at = 0; at < part.length;) at += (await out.write(part, at)).bytesWritten; } finally { await out.close(); }
  } });
  const { files, ...rest } = inputs, record = await open(join(input.to, manifestName), 'wx', 0o600);
  try { await record.writeFile(JSON.stringify(Object.fromEntries(files.map(file => [file.path, file.sha256])))); } finally { await record.close(); }
  return { ...rest, skipped: [...rest.skipped, ...withheld.map(path => ({ path, reason: 'may hold credentials' }))], count: files.length };
}
export async function digestProject({ open: scoped, signal }: Context, input: { mod: ReadScope; include?: string[] }) { return (await projectInputs(await scoped(input.mod), { include: input.include, signal })).digest; }

// ---------- what a build left behind ----------
export type Diagnostic = { severity: 'error' | 'warning'; path?: string; line?: number; text: string };
export type TaskOutcome = { path: string; outcome: string };
export type GradleLog = { tasks: TaskOutcome[]; diagnostics: Diagnostic[]; wentWrong: string[]; missing: string[]; succeeded: boolean; failed: boolean; eula: boolean; memory: boolean; /** An address the build tried to reach and could not. */ unreachable: string | null };
/** Reads Gradle's plain console output. Paths are given relative to the project folder the build saw. */
export function readGradleLog(output: string, project: string): GradleLog {
  const text = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r/g, ''), tasks = new Map<string, string>(), diagnostics: Diagnostic[] = [], missing = new Set<string>(), wentWrong: string[] = [];
  const relative = (path: string) => { const clean = path.replace(/^file:\/\//, ''); return clean.startsWith(project + '/') ? clean.slice(project.length + 1) : clean.split('/').at(-1)!; };
  const add = (item: Diagnostic) => { if (diagnostics.length < gradleLimits.diagnostics && !diagnostics.some(other => other.path === item.path && other.line === item.line && other.text === item.text)) diagnostics.push(item); };
  const lines = text.split('\n');
  for (const [i, line] of lines.entries()) {
    const task = /^> Task (:\S+)(?: (UP-TO-DATE|NO-SOURCE|SKIPPED|FROM-CACHE|FAILED))?\s*$/.exec(line); if (task) { tasks.set(task[1], task[2] || tasks.get(task[1]) || 'EXECUTED'); continue; }
    const javac = /^(\/.+?\.(?:java|kt|groovy|gradle|kts)):(\d+): (error|warning): (.+)$/.exec(line) || /^([ew]): (file:\/\/\/.+?|\/.+?):(\d+):\d+:? (.+)$/.exec(line);
    if (javac) { const kotlin = /^[ew]$/.test(javac[1]); add(kotlin ? { severity: javac[1] === 'e' ? 'error' : 'warning', path: relative(javac[2]), line: Number(javac[3]), text: redactText(javac[4], 300) } : { severity: javac[3] as 'error' | 'warning', path: relative(javac[1]), line: Number(javac[2]), text: redactText(javac[4], 300) }); continue; }
    const cached = /No cached version of (\S+) available for offline mode/.exec(line) || /Could not (?:resolve|find|download) ([\w.-]+:[\w.-]+(?::[^\s,]+)?)/.exec(line); if (cached) missing.add(cached[1].replace(/[.,]$/, ''));
    if (/^\* What went wrong:/.test(line)) for (let j = i + 1; j < lines.length && lines[j].trim() && !/^\* /.test(lines[j]) && wentWrong.length < 40; j++) wentWrong.push(redactText(lines[j].replaceAll(project + '/', '').trim(), 300));
  }
  return { tasks: [...tasks].map(([path, outcome]) => ({ path, outcome })), diagnostics, wentWrong, missing: [...missing].slice(0, 40), succeeded: /^BUILD SUCCESSFUL/m.test(text), failed: /^BUILD FAILED/m.test(text) || /^FAILURE:/m.test(text), unreachable: /java\.net\.UnknownHostException: ([\w.-]+)/.exec(text)?.[1] || /Could not (?:GET|HEAD|download)[^\n]*?https?:\/\/([\w.-]+)/.exec(text)?.[1] || null, eula: /You need to agree to the EULA/i.test(text), memory: /java\.lang\.OutOfMemoryError|insufficient memory for the Java Runtime|GC overhead limit exceeded/.test(text) };
}
export type RunArtifact = { path: string; fileName: string; sha256: string; bytes: number; modIds: string[]; version: string | null; loaders: string[]; auxiliary: boolean; kept: boolean };
export type ChangedFile = { path: string; change: 'added' | 'changed' | 'removed'; sha256?: string; bytes?: number; kept: boolean };
export type TestFacts = { suites: number; tests: number; failed: number; skipped: number; failures: { name: string; text: string }[] };
export type Collected = { artifacts: RunArtifact[]; tests: TestFacts | null; changed: ChangedFile[]; problems: string[] };
/** Reads what the finished build wrote inside its copy and keeps the JARs and changed source files in a private folder. */
export async function collectBuild({ open: scoped, signal }: Context, input: { copy: ReadScope; inputs: string; to: string; include?: string[] }): Promise<Collected> {
  const root = await scoped(input.copy), before = JSON.parse(await readFile(join(input.inputs, manifestName), 'utf8')) as Record<string, string>, problems: string[] = [], artifacts: RunArtifact[] = [], changed: ChangedFile[] = []; let kept = 0;
  const keep = async (rel: string, name: string) => {
    if (++kept > gradleLimits.kept) return false; const path = join(input.to, name); await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await root.stable(rel, async (handle, identity) => { const out = await open(path, constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_TRUNC, 0o600), buffer = Buffer.allocUnsafe(256 * 1024); try { for (let at = 0; at < identity.size;) { signal.throwIfAborted(); const { bytesRead } = await handle.read(buffer, 0, buffer.length, at); if (bytesRead <= 0) throw new ReadRefusal('changed', rel); for (let done = 0; done < bytesRead;) done += (await out.write(buffer, done, bytesRead - done)).bytesWritten; at += bytesRead; } await out.sync(); } finally { await out.close(); } }, signal);
    return true;
  };
  const project = await readProject(root, { signal }), folders = [...new Set(['', ...project.modules.map(module => module.path)])], tests: TestFacts = { suites: 0, tests: 0, failed: 0, skipped: 0, failures: [] };
  for (const folder of folders) {
    const at = (name: string) => folder ? `${folder}/${name}` : name;
    const jars = await root.inventory(at('build/libs'), name => /\.jar$/i.test(name), signal).catch(error => { if (!(error instanceof ReadRefusal)) throw error; return null; });
    for (const jar of jars?.files || []) {
      if (artifacts.length >= gradleLimits.artifacts) { problems.push('More JARs were built than a receipt records.'); break; }
      try {
        const read = await root.stable(jar.path, async (handle, identity) => ({ sha256: await hashHandle(handle, identity.size, signal), meta: (await inspectJarHandle(handle, identity, jar.path, signal)).meta }), signal), { meta } = read.value;
        artifacts.push({ path: jar.path, fileName: jar.path.split('/').at(-1)!, sha256: read.value.sha256, bytes: read.identity.size, modIds: meta.modIds, version: meta.version || null, loaders: meta.loaders, auxiliary: meta.isAuxiliary, kept: read.identity.size <= 100 * 1024 * 1024 && await keep(jar.path, 'jars/' + read.value.sha256 + '.jar') });
      } catch (error: any) { signal.throwIfAborted(); problems.push(`${jar.path} could not be read: ${error.message}`); }
    }
    const queue = [at('build/test-results')]; for (let depth = 0; queue.length && depth < 200; depth++) {
      const listed = await root.list(queue.shift()!, signal).catch(() => null); if (!listed) continue;
      for (const entry of listed.entries) {
        if (entry.kind === 'folder') { queue.push(entry.path); continue; } if (entry.kind !== 'file' || !/^TEST-.*\.xml$/.test(entry.name)) continue;
        const xml = await root.text(entry.path, 8 * 1024 * 1024, signal).catch(() => ''), suite = /<testsuite\b([^>]*)>/.exec(xml); if (!suite) { problems.push(`${entry.path} is not a complete test result`); continue; }
        const number = (name: string) => Number(new RegExp(`\\b${name}="(\\d+)"`).exec(suite[1])?.[1] || 0); tests.suites++; tests.tests += number('tests'); tests.failed += number('failures') + number('errors'); tests.skipped += number('skipped');
        for (const item of xml.matchAll(/<testcase\b([^>]*)>\s*<(?:failure|error)\b([^>]*)/g)) if (tests.failures.length < 50) { const get = (text: string, name: string) => decode(new RegExp(`\\b${name}="([^"]*)"`).exec(text)?.[1] || ''); tests.failures.push({ name: `${get(item[1], 'classname')}.${get(item[1], 'name')}`.slice(0, 200), text: redactText(get(item[2], 'message'), 300) }); }
      }
    }
  }
  const after = await projectInputs(root, { include: input.include, signal }), seen = new Set<string>();
  for (const file of after.files) { seen.add(file.path); const old = before[file.path]; if (old === file.sha256) continue; changed.push({ path: file.path, change: old ? 'changed' : 'added', sha256: file.sha256, bytes: file.bytes, kept: file.bytes <= 1024 * 1024 && await keep(file.path, 'files/' + file.path) }); }
  const withheld = after.excluded.map(path => path.replace(/ \([^)]*\)$/, '')); for (const path of Object.keys(before)) if (!seen.has(path) && !withheld.some(folder => path.startsWith(folder)) && !credentialFile.test(path.split('/').at(-1)!)) changed.push({ path, change: 'removed', kept: false });
  return { artifacts, tests: tests.suites ? tests : null, changed: changed.slice(0, 5000), problems };
}
const decode = (text: string) => text.replace(/&#(\d+);/g, (_all, code) => String.fromCodePoint(Math.min(Number(code), 0x10ffff))).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

// ---------- what could be run ----------
export async function readWrapper(root: ConfinedRoot, signal?: AbortSignal): Promise<WrapperFact> {
  const file = 'gradle/wrapper/gradle-wrapper.properties', text = await root.optional(file, 64 * 1024, signal); if (text === null) return null;
  const values = parseProperties(text).value || {}, url = (values.distributionUrl || '').trim(), name = url.split('/').at(-1)?.replace(/\.zip$/, '') || '';
  const jarSha256 = await root.stable('gradle/wrapper/gradle-wrapper.jar', (handle, identity) => hashHandle(handle, identity.size, signal), signal).then(read => read.value, () => null);
  return { url, name, version: /gradle-([\d.]+(?:-[\w.]+?)?)-(?:bin|all)$/.exec(name)?.[1] || null, checksum: /^[0-9a-f]{64}$/i.test(values.distributionSha256Sum || '') ? values.distributionSha256Sum.toLowerCase() : null, jarSha256, file };
}
/** The Java version a module needs: what its build says, or what its Minecraft version requires. */
export function javaFor(module: ProjectModule): { version: number; source: string } | null {
  if (module.javaVersion) return { version: module.javaVersion.value, source: module.javaVersion.source };
  const mc = module.mcVersion?.value; if (!mc || !/^\d+\.\d+/.test(mc)) return null; const from = (version: string) => compareMaven(mc, version) >= 0;
  return { version: from('26.1') ? 25 : from('1.20.5') ? 21 : from('1.18') ? 17 : from('1.17') ? 16 : 8, source: `Minecraft ${mc}` };
}
const kinds: [RegExp, TaskKind][] = [[/gametest/i, 'gametest'], [/data/i, 'datagen'], [/client/i, 'client'], [/server/i, 'server']];
const runKind = (name: string): TaskKind => kinds.find(([pattern]) => pattern.test(name))?.[1] || 'other';
/** Test, build, data, client, server and GameTest tasks a module most likely has. */
export async function tasksOf(root: ConfinedRoot, module: ProjectModule, signal?: AbortSignal): Promise<TaskFact[]> {
  const at = (name: string) => module.path ? `${module.path}/${name}` : name, prefix = module.id === ':' || module.independent ? ':' : module.id + ':', out = new Map<string, TaskFact>();
  const add = (name: string, kind: TaskKind, basis: TaskFact['basis'], source: string) => { const path = prefix + name, known = out.get(path); if (!known || known.basis === 'likely' && basis === 'declared') out.set(path, { path, kind, basis, source, module: module.id }); };
  let file = at('build.gradle'), text = await root.optional(file, 512 * 1024, signal); if (text === null) { file = at('build.gradle.kts'); text = await root.optional(file, 512 * 1024, signal); }
  const clean = withoutComments(text || ''), line = (index: number) => clean.slice(0, index).split('\n').length, plugins = new Set(module.plugins), jvm = module.sourceSets.length > 0 || module.role === 'loader' || [...plugins].some(name => /^java|kotlin|loom|gradle|moddev/.test(name));
  if (jvm) { add('build', 'build', 'likely', 'Java projects have it'); if (module.sourceSets.some(set => set.name === 'test')) add('test', 'test', 'likely', at('src/test')); }
  for (const match of clean.matchAll(/(?:tasks\s*\.\s*(?:register|create)\s*(?:<[^>]*>)?\s*\(\s*|(?:^|\n)\s*task\s+(?:\w+\s*\(\s*)?)(['"]?)([A-Za-z][\w-]*)\1/g)) add(match[2], runKind(match[2]), 'declared', `${file}:${line(match.index!)}`);
  // Loader plugins make one run task from each entry of `runs { … }`.
  const runs = /\bruns\s*\{/.exec(clean);
  if (runs) {
    let depth = 0, start = runs.index + runs[0].length; for (let i = start; i < clean.length; i++) { const c = clean[i]; if (c === '{') depth++; else if (c === '}') { if (!depth--) break; } else if (!depth && (i === start || /[\s;}]/.test(clean[i - 1]))) { const name = /^(?:(?:register|create)\s*\(\s*['"])?([A-Za-z]\w*)(?:['"]\s*\))?\s*\{/.exec(clean.slice(i, i + 120)); if (name && !/^(?:configureEach|all|each|removeIf|named|matching)$/.test(name[1])) add('run' + name[1][0].toUpperCase() + name[1].slice(1), runKind(name[1]), 'declared', `${file}:${line(i)}`); } }
  }
  if ([...plugins].some(name => /loom/.test(name))) { add('runClient', 'client', 'likely', 'the Loom plugin'); add('runServer', 'server', 'likely', 'the Loom plugin'); }
  return [...out.values()];
}

export async function gradlePlan({ open: scoped, signal }: Context, input: { mod: ReadScope; module?: string; java: Toolchain[]; distribution: DistributionFact | null; runs: RecordedRun[]; sandbox: string }): Promise<AnalysisReport & { data: { modules: { id: string; java: number | null; tasks: TaskFact[] }[]; wrapper: WrapperFact } }> {
  const root = await scoped(input.mod), report = new Report('mc_gradle_plan'), coverage = new CoverageLog(), project = await readProject(root, { signal }); if (!project.hasBuild) throw new Error('This folder has no Gradle build');
  const modules = input.module ? project.modules.filter(module => module.id === input.module) : project.modules; if (!modules.length) throw new Error(`This project has no module ${input.module}. It has ${project.modules.map(module => module.id).join(', ')}.`);
  const wrapper = await readWrapper(root, signal), label = folderName(root.path), facts: { id: string; java: number | null; tasks: TaskFact[] }[] = [], rows: string[][] = [];
  const properties = { target: 'project', path: wrapper?.file || 'gradle/wrapper/gradle-wrapper.properties' };
  if (!wrapper) report.add({ rule: 'wrapper-missing', severity: 'warning', confidence: 'verified', title: 'This project has no Gradle wrapper', detail: 'Without one there is no recorded Gradle version, so two computers may build differently.', next: 'Add the wrapper of the version the project is meant for.' });
  else {
    if (!wrapper.checksum) report.add({ rule: 'wrapper-checksum-missing', severity: 'info', confidence: 'verified', title: 'The wrapper does not say which checksum its Gradle has', detail: 'distributionSha256Sum lets the wrapper and PAL refuse a changed download.', evidence: [properties] });
    if (!/^https:\/\//.test(wrapper.url)) report.add({ rule: 'wrapper-insecure', severity: 'error', confidence: 'verified', title: 'The wrapper downloads Gradle over a connection anyone on the way can change', evidence: [{ ...properties, excerpt: quote(wrapper.url) }] });
    else if (!/^https:\/\/(?:services\.gradle\.org|downloads\.gradle\.org|github\.com\/gradle)\//.test(wrapper.url)) report.add({ rule: 'wrapper-other-origin', severity: 'warning', confidence: 'verified', title: 'The wrapper takes Gradle from another place than gradle.org', evidence: [{ ...properties, excerpt: quote(redactText(wrapper.url)) }] });
    if (input.distribution?.checksum === 'differs') report.add({ rule: 'distribution-changed', severity: 'error', confidence: 'verified', title: `The downloaded ${wrapper.name}.zip does not have the checksum the wrapper declares`, detail: 'PAL does not run it.', evidence: [properties], next: 'Delete that distribution below the Gradle folder and let the wrapper download it again.' });
    else if (!input.distribution?.installed) report.add({ rule: 'distribution-absent', severity: 'warning', confidence: 'verified', title: `${wrapper.name} is not on this computer`, detail: wrapper.checksum ? 'A run with network access can download it; the wrapper compares its checksum.' : 'PAL downloads a distribution only when the wrapper declares its checksum.', evidence: [properties] });
  }
  const have = new Set(input.java.map(item => item.version));
  for (const module of modules) {
    const java = javaFor(module), tasks = await tasksOf(root, module, signal); facts.push({ id: module.id, java: java?.version ?? null, tasks });
    for (const task of tasks) rows.push([task.path, task.kind, task.basis === 'declared' ? 'declared' : 'likely', task.source, java ? `${java.version}` : '—', task.kind === 'client' ? 'needs a display' : java && !have.has(java.version) ? `needs Java ${java.version}` : 'yes']);
    if (java && !have.has(java.version) && tasks.length) report.add({ rule: 'jdk-missing', severity: 'warning', confidence: 'verified', subject: `jdk:${java.version}`, title: `${module.id} needs Java ${java.version}, which was not found on this computer`, detail: `Taken from ${java.source}. Installed: ${input.java.map(item => item.version).sort((a, b) => a - b).join(', ') || 'none'}.`, next: `Install a Java ${java.version} development kit. PAL does not download one.` });
  }
  const current = input.runs.length ? (await projectInputs(root, { signal })).digest : null;
  report.table('tasks', 'Tasks', ['Task', 'Kind', 'Known from', 'Source', 'Java', 'Can run in PAL'], rows);
  report.table('runs', 'Recorded runs', ['When', 'Tasks', 'Result', 'Tests', 'Built', 'This source'], input.runs.map(run => [new Date(run.at).toISOString().slice(0, 16).replace('T', ' '), run.tasks.join(' '), run.state.replaceAll('_', ' '), run.tests || '—', run.artifacts.map(item => item.fileName).join(', ') || '—', run.sourceDigest === current ? 'yes' : 'changed since']));
  report.table('java', 'Java on this computer', ['Version', 'Where'], input.java.map(item => [String(item.version), item.label]));
  if (input.sandbox) report.add({ rule: 'sandbox-unavailable', severity: 'warning', confidence: 'verified', title: 'PAL cannot run builds here', detail: input.sandbox });
  report.limit('Tasks that plugins or scripts add while Gradle runs are not listed. Even listing them would execute the project’s code.');
  for (const text of project.unresolved.slice(0, 10)) report.limit(text);
  report.next('Review a run before it starts: PAL shows the command, the copy it uses, Java, limits and network access.');
  const runnable = rows.filter(row => row[5] === 'yes').length;
  report.data = { modules: facts, wrapper };
  return report.finish({ targets: [{ role: 'project', label }], coverage: coverage.value, confidence: 'partial', verdict: report.count('error') ? 'blocked' : runnable ? 'ready' : 'review', summary: `${plural(rows.length, 'task')} in ${plural(facts.length, 'module')}; ${runnable} can run in PAL. ${wrapper?.version ? `Gradle ${wrapper.version}.` : 'No wrapper.'}` }) as any;
}
export type { ProjectModel };
