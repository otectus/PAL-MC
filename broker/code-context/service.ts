/**
 * Code context (A03, opt-in for each project): an index of what a project's code declares, imports and calls, kept on this
 * computer so a person or an assistant can find code by what it does and see what is around it. It reads source files of
 * the project folder only, by the same rules as Workbench files (no hidden, generated, private or credential files, no
 * links), keeps no copy of them, and is deleted when the project is switched off.
 *
 * Nothing in it is a fact about how the program runs: it is what the text states. Every answer is checked against the
 * file as it is now, says which relationships are certain and which are inferred, and proposes no change by itself.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Core } from '../core.ts';
import type { Session } from '../types.ts';
import { ownerControlled } from '../authority.ts';
import { isApiProvider } from '../provider-catalog.ts';
import { routeAllowed, type DestinationPolicy } from '../tools/contracts.ts';
import { credentialName, excludedDirectories, excludedInside, forbiddenRoot } from '../workspace/policy.ts';
import { ignored, ignoreFrom, parseIgnore, type IgnoreRule } from '../ignore-rules.ts';
import { CodeIndex, type IndexedSymbol, type Relation } from './index.ts';
import { languageNames, languageOf, type Parsed } from './languages.ts';
import { Parsers, ParserUnavailable } from './parsers.ts';

export const codeServiceLimits = { files: 6000, fileBytes: 768 * 1024, depth: 24, lookMs: 10_000, waitMs: 2500, excerptLines: 120, excerptChars: 12_000, results: 20, projects: 24, links: 200 };
export type CodeProject = { enabled: boolean; allowCloud: boolean };
/** How much of a project the last look reached. `limit` is the file limit when that ended it. */
export type CodeCoverage = { complete: boolean; unreadable: number; deeper: number; limit: number };
export type CodeLink = { id: string; decision: string; key: string; name: string; path: string; created: number };
export type CodeJob = { project: string; processed: number; total: number; started: number; done: boolean; error: string; controller: AbortController };
type Place = { path: string; sourceSet?: string; line: number; endLine: number; name: string; container: string; kind: string; id: number };
/** The Gradle module and source set a JVM or C++ path lies in, such as common:main or :client. */
export const sourceSetOf = (path: string) => { const found = /^(?:(.+)\/)?src\/([^/]+)\/(?:java|kotlin|groovy|scala)\//.exec(path); return found ? `${(found[1] || '').replaceAll('/', ':')}:${found[2]}` : ''; };
const place = (symbol: IndexedSymbol): Place => ({ path: symbol.path, ...(sourceSetOf(symbol.path) ? { sourceSet: sourceSetOf(symbol.path) } : {}), line: symbol.line, endLine: symbol.endLine, name: symbol.name, container: symbol.container, kind: symbol.kind, id: symbol.id });
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

export class CodeContext {
  core: Core; now = () => Date.now();
  /** What is being read now, one for each project. */
  readonly jobs = new Map<string, CodeJob>(); readonly parsers = new Parsers();
  limits = { files: codeServiceLimits.files };
  /** What the last finished look over each project reached, and how many there were. */
  private reached = new Map<string, { coverage: CodeCoverage; generation: number }>();
  /** Why the last look over a project ended early, until one succeeds. */
  private failed = new Map<string, string>();
  private opened?: CodeIndex; private looked = new Map<string, number>(); private running = new Map<string, Promise<void>>(); private closed = false;
  constructor(core: Core) { this.core = core; }
  get index() { if (this.closed) throw new Error('PAL is closing'); return this.opened ||= new CodeIndex(join(this.core.store.directory, 'code-index.sqlite')); }
  private projects() { return this.core.store.get<Record<string, CodeProject>>('codeContext', {}); }
  private saveProjects(value: Record<string, CodeProject>) { this.core.store.set('codeContext', value); this.core.changed(); }
  enabled(cwd: string) { return this.projects()[cwd]?.enabled === true; }
  destinations(cwd: string): DestinationPolicy { const cloud = this.projects()[cwd]?.allowCloud === true; return { remote: cloud, cloud }; }
  /** Why a folder cannot be indexed, or nothing. */
  async refused(cwd: string): Promise<string> {
    const real = await realpath(cwd).catch(() => ''); if (!real) return 'This project’s folder is not there.';
    if (real !== cwd) return 'This project’s folder is a link. Open the folder it points to.';
    if (real === homedir()) return 'The whole home folder is not a project. Choose the project’s own folder.';
    return forbiddenRoot(real);
  }
  /** Whether a conversation may be offered the code tools now, or why not. */
  offered(session: Session): string {
    if (session.temporary || !ownerControlled(session)) return 'Code is not available in this conversation';
    if (!this.enabled(session.cwd)) return 'This project’s code is not indexed (Context › Code in this project)';
    return routeAllowed(this.core.workbench.knownRoute(session.id), this.destinations(session.cwd)) ? '' : 'This project’s code may be read only by models on this computer';
  }
  async configure(p: { sessionId: string; enabled?: unknown; allowCloud?: unknown }) {
    const session = this.core.store.session(p.sessionId), cwd = session.cwd, all = this.projects(), current = all[cwd] || { enabled: false, allowCloud: false };
    if (session.temporary) throw new Error('A temporary conversation keeps nothing, so its project is not indexed from here');
    if ([p.enabled, p.allowCloud].some(value => value !== undefined && typeof value !== 'boolean')) throw new Error('Invalid code context settings');
    const next = { enabled: p.enabled === undefined ? current.enabled : p.enabled as boolean, allowCloud: p.allowCloud === undefined ? current.allowCloud : p.allowCloud as boolean };
    if (next.enabled && !current.enabled) { const refused = await this.refused(cwd); if (refused) throw new Error(refused); if (Object.values(all).filter(item => item.enabled).length >= codeServiceLimits.projects) throw new Error(`Up to ${codeServiceLimits.projects} projects can be indexed. Switch one off first.`); }
    if (!next.enabled) {
      // Off means gone: the index, and the links that point into it.
      this.jobs.get(cwd)?.controller.abort(new Error('Switched off'));
      await this.running.get(cwd)?.catch(() => {});
      const { [cwd]: _gone, ...rest } = this.projects(); this.saveProjects(rest); this.index.removeProject(cwd); this.saveLinks(cwd, []); this.looked.delete(cwd); this.reached.delete(cwd); this.failed.delete(cwd);
    } else { this.saveProjects({ ...this.projects(), [cwd]: next }); if (!current.enabled) void this.refresh(cwd, true).catch(() => {}); }
    this.core.store.activity({ action: 'code.configure', enabled: next.enabled, allowCloud: next.allowCloud, status: 'completed' });
    return this.status({ sessionId: p.sessionId });
  }
  async status(p: { sessionId: string }) {
    const session = this.core.store.session(p.sessionId), cwd = session.cwd, project = this.projects()[cwd] || { enabled: false, allowCloud: false };
    const now = this.jobs.get(cwd), job = now ? { processed: now.processed, total: now.total } : null;
    if (!project.enabled) return { project: cwd, enabled: false, allowCloud: false, refused: session.temporary ? 'A temporary conversation keeps nothing, so its project is not indexed from here.' : await this.refused(cwd), files: 0, symbols: 0, languages: [] as string[], problems: 0, indexed: 0, job: null, offered: '', links: [] as unknown[] };
    const counts = this.index.counts(cwd);
    return { project: cwd, enabled: true, allowCloud: project.allowCloud, refused: '', files: counts.files, symbols: counts.symbols, languages: counts.languages.map(language => languageNames[language]), problems: counts.problems, indexed: this.looked.get(cwd) || 0, partial: this.missing(cwd), generation: this.reached.get(cwd)?.generation || 0, job, offered: session.provider === 'ollama' || isApiProvider(session.provider) ? this.offered(session) : 'Codex, Claude Code and other command-line providers read the project themselves.', links: this.links(cwd).map(link => ({ ...link, missing: !this.index.byKey(cwd, link.key) })) };
  }
  /** What this project leaves out: its .palignore files, and for this index also what Git ignores at its top. */
  private async rules(cwd: string) {
    const tree = ignoreFrom(cwd); let git: IgnoreRule[] = [];
    if (await tree.rules('') === 'all') throw new Error('This project’s .palignore could not be read, so none of its code is indexed.');
    try { if ((await lstat(join(cwd, '.gitignore'))).isFile()) git = parseIgnore(await readFile(join(cwd, '.gitignore'), 'utf8')) || []; } catch { /* None, or not readable: it only says what is generated. */ }
    return async (path: string, directory: boolean) => ignored(git, path, directory) || await tree.hides(path, directory);
  }
  /** Source files of the project: never hidden, generated, ignored, private, or a link. Says which folders it could not list. */
  private async enumerate(cwd: string, signal: AbortSignal) {
    const hides = await this.rules(cwd), priv = excludedInside(cwd), found: string[] = [], unlisted: string[] = [], coverage: CodeCoverage = { complete: true, unreadable: 0, deeper: 0, limit: 0 };
    const walk = async (folder: string, depth: number): Promise<void> => {
      if (depth > codeServiceLimits.depth) { coverage.deeper++; unlisted.push(folder); return; }
      let entries; try { entries = await readdir(join(cwd, folder), { withFileTypes: true }); } catch (error: any) { if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') { coverage.unreadable++; unlisted.push(folder); } return; }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        signal.throwIfAborted();
        if (entry.name.startsWith('.') || entry.isSymbolicLink() || credentialName(entry.name)) continue;
        const path = folder ? folder + '/' + entry.name : entry.name;
        if (entry.isDirectory()) { if (!excludedDirectories.includes(entry.name) && !priv.some(item => path === item || path.startsWith(item + '/')) && !await hides(path, true)) await walk(path, depth + 1); }
        else if (entry.isFile() && languageOf(path) && !await hides(path, false)) { if (found.length >= this.limits.files) { coverage.limit = this.limits.files; unlisted.push(''); return; } found.push(path); }
        if (coverage.limit) return;
      }
    };
    await walk('', 0); coverage.complete = !unlisted.length; return { found, unlisted, coverage, hides };
  }
  /** Whether a file that was not met is really gone, when its folder could not be listed. */
  private async gone(cwd: string, path: string, unlisted: string[], hides: (path: string, directory: boolean) => Promise<boolean>) {
    if (!unlisted.some(folder => !folder || path.startsWith(folder + '/')) || await hides(path, false)) return true;
    try { return !(await lstat(join(cwd, path))).isFile(); } catch (error: any) { return error?.code === 'ENOENT' || error?.code === 'ENOTDIR'; }
  }
  /** A file's text as it is now, when it is still an ordinary file inside the project. */
  private async read(cwd: string, path: string): Promise<{ text: string; sha256: string; size: number; mtime: number; problem: string }> {
    const full = join(cwd, path);
    if (await realpath(full) !== full) throw Object.assign(new Error('It is now a link'), { code: 'ENOENT' });
    const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat(); if (!info.isFile()) throw Object.assign(new Error('It is no longer a file'), { code: 'ENOENT' });
      const base = { size: info.size, mtime: info.mtimeMs };
      if (info.size > codeServiceLimits.fileBytes) return { text: '', sha256: '', ...base, problem: `Larger than ${codeServiceLimits.fileBytes / 1024} KB` };
      const bytes = await handle.readFile(); if (bytes.includes(0)) return { text: '', sha256: digest(bytes.toString('latin1')), ...base, problem: 'Not a text file' };
      return { text: bytes.toString('utf8'), sha256: createHash('sha256').update(bytes).digest('hex'), ...base, problem: '' };
    } finally { await handle.close(); }
  }
  /** Brings one file up to date. Answers whether anything about it changed. */
  private async update(cwd: string, path: string, known = this.index.files(cwd).get(path), signal?: AbortSignal, unread?: Set<string>): Promise<boolean> {
    let now; try { now = await this.read(cwd, path); } catch (error: any) {
      // Only a file that is gone, or is a link now, is forgotten. One that cannot be read at the moment is said by whoever asked.
      if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error?.code)) { unread?.add(path); return false; }
      if (known) this.index.remove(cwd, path); return !!known;
    }
    if (known && known.size === now.size && known.sha256 === now.sha256 && known.problem === now.problem) { if (known.mtime !== now.mtime) this.index.touch(cwd, path, now.size, now.mtime); return false; }
    let parsed: Parsed | undefined, problem = now.problem;
    if (!problem) try { parsed = await this.parsers.parse(cwd, path, now.text); if (parsed?.truncated) problem = 'Only its first part was read'; }
    catch (error: any) {
      // Stopping says nothing about the file: what was known of it stays, and the next look reads it.
      if (this.closed || !this.enabled(cwd) || signal?.aborted) return false;
      problem = String(error?.message || 'It could not be read').slice(0, 120); if (error instanceof ParserUnavailable) now = { ...now, sha256: '', mtime: 0 };
    }
    if (this.closed || !this.enabled(cwd)) return false;
    this.index.replace(cwd, { path, language: languageOf(path)!, sha256: now.sha256, size: now.size, mtime: now.mtime, problem }, parsed);
    return true;
  }
  /** Looks over the whole project. One at a time for a project; it steps aside while a reply is being written. */
  refresh(cwd: string, background = false): Promise<void> {
    const running = this.running.get(cwd); if (running) return running;
    const job: CodeJob = { project: cwd, processed: 0, total: 0, started: this.now(), done: false, error: '', controller: new AbortController() }, signal = job.controller.signal; this.jobs.set(cwd, job);
    // Only this project's own requests end with it.
    signal.addEventListener('abort', () => this.parsers.cancel(cwd, signal.reason), { once: true });
    const task = (async () => {
      const listed = this.core.jobs.add('code-index', 'Reading code in ' + cwd.split('/').at(-1), () => job.controller.abort(new Error('Stopped')), () => ({ done: job.processed, total: job.total }));
      this.core.changed();
      try {
        const { found: paths, unlisted, coverage, hides } = await this.enumerate(cwd, signal), known = this.index.files(cwd); job.total = paths.length;
        for (const path of paths) {
          signal.throwIfAborted(); if (background) await this.core.jobs.yieldToForeground(signal);
          const old = known.get(path); known.delete(path); let same = false;
          if (old) try { const info = await stat(join(cwd, path)); same = info.size === old.size && info.mtimeMs === old.mtime; } catch { /* Gone: update() removes it. */ }
          if (!same) await this.update(cwd, path, old, signal);
          job.processed++; if (job.processed % 200 === 0) this.core.changed();
        }
        signal.throwIfAborted();
        // What was not met is forgotten only where the look really reached.
        for (const path of known.keys()) { signal.throwIfAborted(); if (await this.gone(cwd, path, unlisted, hides)) this.index.remove(cwd, path); }
        this.reached.set(cwd, { coverage, generation: (this.reached.get(cwd)?.generation || 0) + 1 }); this.looked.set(cwd, this.now()); this.failed.delete(cwd);
      } catch (error: any) { job.error = signal.aborted ? '' : String(error?.message || error).slice(0, 300); if (/palignore/.test(job.error)) this.index.removeProject(cwd); if (job.error) this.failed.set(cwd, job.error); throw error; }
      finally { job.done = true; listed(); this.running.delete(cwd); this.jobs.delete(cwd); if (!this.closed) this.core.changed(); }
    })();
    this.running.set(cwd, task); void task.catch(() => {}); return task;
  }
  /** Recent enough to answer from: looks again after a while, and answers with what there is when that takes long. */
  private async fresh(cwd: string): Promise<{ indexing: boolean }> {
    if (this.now() - (this.looked.get(cwd) || 0) < codeServiceLimits.lookMs && !this.running.has(cwd)) return { indexing: false };
    const task = this.refresh(cwd); let timer: NodeJS.Timeout | undefined;
    const late = await Promise.race([task.then(() => false, () => false), new Promise<boolean>(done => { timer = setTimeout(() => done(true), codeServiceLimits.waitMs); timer.unref(); })]);
    clearTimeout(timer); return { indexing: late };
  }
  /** Files an answer rests on, compared by their contents. Answers whether any changed, and which cannot be read now. */
  private async verify(cwd: string, paths: Iterable<string>, unread = new Set<string>()): Promise<boolean> {
    const known = this.index.files(cwd); let changed = false;
    for (const path of [...new Set(paths)].slice(0, 60)) if (await this.update(cwd, path, known.get(path), undefined, unread)) changed = true;
    return changed;
  }
  /** What an answer may miss, in words, or nothing. */
  private missing(cwd: string) {
    const failed = this.failed.get(cwd); if (failed) return failed;
    const coverage = this.reached.get(cwd)?.coverage; if (!coverage || coverage.complete) return '';
    return ['Part of this project is not in the index:', [coverage.limit ? `it has more than ${coverage.limit.toLocaleString('en-US')} source files` : '', coverage.unreadable ? `${coverage.unreadable} ${coverage.unreadable === 1 ? 'folder' : 'folders'} could not be read` : '', coverage.deeper ? `${coverage.deeper} ${coverage.deeper === 1 ? 'folder is' : 'folders are'} nested too deeply` : ''].filter(Boolean).join(', ') + '.'].join(' ');
  }
  private project(sessionId: string) {
    const session = this.core.store.session(sessionId);
    if (!this.enabled(session.cwd)) throw new Error('This project’s code is not indexed');
    return session.cwd;
  }
  async find(p: { sessionId: string; query: unknown; limit?: unknown }) {
    const cwd = this.project(p.sessionId);
    if (typeof p.query !== 'string' || p.query.trim().length < 2 || p.query.length > 500) throw new Error('Ask with 2–500 characters');
    const limit = Math.max(1, Math.min(codeServiceLimits.results, Number(p.limit) || 10)), { indexing } = await this.fresh(cwd);
    const unread = new Set<string>(); let found = this.index.find(cwd, p.query, limit);
    if (await this.verify(cwd, found.map(item => item.symbol.path), unread)) found = this.index.find(cwd, p.query, limit);
    const partial = this.missing(cwd);
    return { query: p.query, indexing, ...(partial ? { partial } : {}), results: found.map(({ symbol, why }) => ({ ...place(symbol), ...(unread.has(symbol.path) ? { unread: 'This file cannot be read now; this is what it said before.' } : {}), signature: symbol.signature, about: symbol.doc, declaration: symbol.declaration, confidence: symbol.confidence, why })) };
  }
  /** One symbol and what is around it, as the files are now. */
  async around(p: { sessionId: string; id?: unknown; name?: unknown; path?: unknown }) {
    const cwd = this.project(p.sessionId), { indexing } = await this.fresh(cwd);
    const pick = () => {
      if (Number.isInteger(p.id)) return this.index.symbol(cwd, p.id as number);
      if (typeof p.name !== 'string' || !p.name.trim()) throw new Error('Name a symbol, or give its ID from a search');
      const pieces = p.name.trim().split(/\.|::/), rows = this.index.named(cwd, pieces.at(-1)!).filter(row => (pieces.length < 2 || row.container === pieces.at(-2)) && (typeof p.path !== 'string' || row.path === p.path || row.path.endsWith('/' + p.path)));
      return rows.length > 1 ? rows : rows[0];
    };
    let target = pick();
    if (target && await this.verify(cwd, (Array.isArray(target) ? target : [target]).map(row => row.path))) {
      // The file moved on: the same thing is looked for by what it is, not by where it was.
      const was = Array.isArray(target) ? undefined : target.key; target = was ? this.index.byKey(cwd, was) : pick();
    }
    if (!target) throw Object.assign(new Error('Nothing in this project has that name now. Search for it again.'), { code: 'NOT_FOUND' });
    if (Array.isArray(target)) return { several: target.slice(0, 20).map(row => ({ ...place(row), signature: row.signature })), indexing };
    let users = this.index.users(cwd, target), uses = this.index.uses(cwd, target);
    if (await this.verify(cwd, [...users.used, ...users.tests].map(item => item.path))) { const again = this.index.byKey(cwd, target.key); if (again) target = again; users = this.index.users(cwd, target); uses = this.index.uses(cwd, target); }
    const files = this.index.files(cwd), now = await this.read(cwd, target.path), lines = now.text.split('\n').slice(target.line - 1, target.endLine);
    const excerpt = lines.slice(0, codeServiceLimits.excerptLines).join('\n').slice(0, codeServiceLimits.excerptChars);
    const related = (item: Relation) => ({ name: item.name, path: item.path, line: item.line, how: item.how, certainty: item.certainty, ...(item.symbol ? { symbol: place(item.symbol) } : {}), ...(item.candidates ? { candidates: item.candidates } : {}) });
    const key = target.key, linked = this.links(cwd).filter(link => link.key === key);
    return { symbol: { ...place(target), key, signature: target.signature, about: target.doc, declaration: target.declaration, exported: target.exported, confidence: target.confidence }, indexing, ...(this.missing(cwd) ? { partial: this.missing(cwd) } : {}),
      source: excerpt, sourceCut: excerpt.length < lines.join('\n').length, sha256: now.sha256,
      usedBy: users.used.map(related), tests: users.tests.map(related), uses: uses.uses.map(related), outside: uses.outside, more: users.more,
      imports: this.index.imports(cwd, target.path).slice(0, 60).map(entry => ({ module: entry.module, line: entry.line, path: this.index.resolve(files, target.path, entry.module) || '' })),
      importedBy: this.index.importers(cwd, target.path, files).slice(0, 60).map(item => ({ path: item.path, line: item.line })),
      decisions: linked.map(link => ({ id: link.id, text: this.decision(cwd, link.decision) })) };
  }
  // Accepted decisions of the project, tied to the code they are about. A link holds no text of either: the decision is
  // read from the project capsule when it is shown, and a decision that left the capsule takes its links with it.
  private decisions(cwd: string) { const capsule = this.core.store.get<any>('capsule:' + cwd, null); return [...(capsule?.decisions || []).map((text: string) => ({ kind: 'decision', text })), ...(capsule?.constraints || []).map((text: string) => ({ kind: 'constraint', text }))] as { kind: string; text: string }[]; }
  private decision(cwd: string, hash: string) { return this.decisions(cwd).find(item => digest(item.text) === hash)?.text || ''; }
  private saveLinks(cwd: string, links: CodeLink[]) { const { [cwd]: _old, ...rest } = this.core.store.get<Record<string, CodeLink[]>>('codeLinks', {}); this.core.store.set('codeLinks', links.length ? { ...rest, [cwd]: links } : rest); }
  links(cwd: string): CodeLink[] {
    const all = this.core.store.get<Record<string, CodeLink[]>>('codeLinks', {})[cwd] || [], kept = all.filter(link => this.decision(cwd, link.decision));
    if (kept.length !== all.length) this.saveLinks(cwd, kept);
    return kept;
  }
  linkable(p: { sessionId: string }) { const cwd = this.project(p.sessionId); return { decisions: this.decisions(cwd).map(item => ({ ...item, hash: digest(item.text) })) }; }
  link(p: { sessionId: string; key: unknown; decision: unknown }) {
    const cwd = this.project(p.sessionId), symbol = typeof p.key === 'string' ? this.index.byKey(cwd, p.key) : undefined;
    if (!symbol) throw new Error('That code is no longer in the index'); if (typeof p.decision !== 'string' || !this.decision(cwd, p.decision)) throw new Error('That decision is no longer in the project');
    const links = this.links(cwd), same = links.find(link => link.key === symbol.key && link.decision === p.decision); if (same) return { id: same.id };
    if (links.length >= codeServiceLimits.links) throw new Error(`A project can have up to ${codeServiceLimits.links} links`);
    const id = digest(`${symbol.key}\n${p.decision}`).slice(0, 16); this.saveLinks(cwd, [...links, { id, decision: p.decision, key: symbol.key, name: symbol.name, path: symbol.path, created: this.now() }]); this.core.changed(); return { id };
  }
  unlink(p: { sessionId: string; id: unknown }) { const cwd = this.project(p.sessionId), links = this.links(cwd); this.saveLinks(cwd, links.filter(link => link.id !== p.id)); this.core.changed(); return { removed: links.some(link => link.id === p.id) }; }
  async close() { this.closed = true; for (const job of this.jobs.values()) job.controller.abort(new Error('Closing')); await Promise.allSettled([...this.running.values()]); this.parsers.close(); this.opened?.close(); this.opened = undefined; }
}
