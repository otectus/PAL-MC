/**
 * MC-08: what lies between two points of a project's history. Both ends are resolved to commit IDs first and every
 * later question uses those IDs. Git runs in PAL's confined runner: read-only, without hooks, external diff or text
 * conversion, optional locks or network, so an audit never fetches, moves a branch or refreshes the index.
 */
import type { GitEntry, GitRunner } from '../git.ts';
import type { GitState } from '../parity.ts';

export type Change = { status: 'added' | 'changed' | 'deleted' | 'renamed'; path: string; from?: string };
export type RangeCommit = { id: string; at: number; subject: string; merge: boolean; /** The commit this one takes back, when it says so. */ reverts?: string; breaking?: string; files: Change[]; moreFiles: number };
/** Both versions of a small file whose content says what a release changes for players and packs. */
export type FilePair = { path: string; before: string | null; after: string | null };
export type ReleaseRange = {
  from: { ref: string; id: string; how: 'given' | 'previous-tag' } | null; to: { ref: string; id: string };
  compare: 'merge-base' | 'endpoints'; /** The commit the files are compared with. */ base: string | null;
  ahead: number; behind: number; diverged: boolean; shallow: boolean; partial: boolean; atTarget: boolean;
  commits: RangeCommit[]; totalCommits: number; files: (Change & { added: number | null; deleted: number | null })[]; totalFiles: number; pairs: FilePair[];
  tags: { name: string; id: string }[]; problems: string[]; origin: string;
};
export const rangeLimits = { commits: 400, files: 4000, filesPerCommit: 300, pairs: 40, pairBytes: 1024 * 1024 } as const;
const refuse = (message: string, code: string) => Object.assign(new Error(message), { code });
/** A name of a tag, branch or commit. Ranges, options and revision expressions are not names. */
export function validRef(value: string): string {
  const text = value.trim();
  if (!/^[A-Za-z0-9_][A-Za-z0-9_./+-]{0,199}$/.test(text) || text.includes('..') || text.includes('//') || /(?:\.lock|[./])$/.test(text)) throw refuse(`${JSON.stringify(text.slice(0, 60))} is not the name of a tag, branch or commit. Give each end of the range on its own.`, 'INVALID_REF');
  return text;
}
const statusOf = (code: string): Change['status'] => code[0] === 'A' || code[0] === 'C' ? 'added' : code[0] === 'D' ? 'deleted' : code[0] === 'R' ? 'renamed' : 'changed';
/** `--name-status -z`: a status, then one name, or two for a rename or copy. */
export function parseNameStatus(fields: string[]): Change[] {
  const out: Change[] = [];
  for (let i = 0; i < fields.length;) {
    const code = fields[i++]; if (!/^[ACDMRTUXB]\d*$/.test(code)) continue;
    if (/^[RC]/.test(code)) { const from = fields[i++], path = fields[i++]; if (path) out.push({ status: statusOf(code), path, from }); } else { const path = fields[i++]; if (path) out.push({ status: statusOf(code), path }); }
  }
  return out;
}
/** Each record starts with \x1e; its fields are ID, time, parents, subject and body, then the names Git lists. */
export function parseCommits(output: string): RangeCommit[] {
  return output.split('\x1e').slice(1).flatMap(record => {
    const [id, at, parents, subject, body, rest = ''] = record.split('\x1f'); if (!/^[0-9a-f]{40,64}$/.test(id || '')) return [];
    const files = parseNameStatus(rest.replace(/^[\0\n]+/, '').split('\0').map(field => field.replace(/^\n/, ''))), text = body || '';
    const reverts = /\bThis reverts commit ([0-9a-f]{7,64})\b/.exec(text)?.[1], breaking = /^BREAKING[ -]CHANGE:\s*(.+)$/m.exec(text)?.[1];
    return [{ id, at: Number(at) * 1000 || 0, subject: (subject || '').slice(0, 300), merge: (parents || '').trim().split(/\s+/).length > 1, ...(reverts ? { reverts } : {}), ...(breaking ? { breaking: breaking.slice(0, 300) } : {}), files: files.slice(0, rangeLimits.filesPerCommit), moreFiles: Math.max(0, files.length - rangeLimits.filesPerCommit) }];
  });
}
/** Rebuilds both versions of each file from a diff that carries the whole file as context. */
export function parsePairs(diff: string): FilePair[] {
  const out: FilePair[] = [];
  for (const part of diff.split(/^(?=diff --git )/m)) {
    if (!part.startsWith('diff --git ')) continue;
    const lines = part.split('\n'), start = lines.findIndex(line => line.startsWith('@@')), head = lines.slice(0, start < 0 ? lines.length : start);
    const name = (prefix: string) => { const line = head.find(item => item.startsWith(prefix)); return line && !line.endsWith('/dev/null') ? line.slice(prefix.length + 2).replace(/\t$/, '') : null; };
    const old = name('--- '), now = name('+++ '); if (start < 0 || !(old || now)) continue;
    const before: string[] = [], after: string[] = [];
    for (const line of lines.slice(start)) { if (line.startsWith('@@') || line.startsWith('\\')) continue; if (line[0] === ' ') { before.push(line.slice(1)); after.push(line.slice(1)); } else if (line[0] === '-') before.push(line.slice(1)); else if (line[0] === '+') after.push(line.slice(1)); }
    out.push({ path: (now || old)!, before: old ? before.join('\n') : null, after: now ? after.join('\n') : null });
  }
  return out;
}
/** Small files that state versions, dependencies, settings and names. */
export const telling = (path: string) => /(?:^|\/)gradle\.properties$|(?:^|\/)libs\.versions\.toml$|(?:^|\/)(?:neoforge\.)?mods\.toml$|(?:^|\/)(?:fabric|quilt)\.mod\.json$|(?:^|\/)assets\/[^/]+\/lang\/en_us\.json$|(?:^|\/)pack\.mcmeta$/.test(path);

export type RangeRequest = { from?: string; to?: string; compare?: 'merge-base' | 'endpoints' };
export async function readRange(runner: GitRunner, path: string, request: RangeRequest, signal: AbortSignal): Promise<ReleaseRange> {
  const to = validRef(request.to || 'HEAD'), given = request.from ? validRef(request.from) : null, compare = request.compare || 'merge-base', problems: string[] = [];
  const git = async (args: string[], bytes = 256 * 1024) => await runner.git({ path }, args, signal, bytes), line = async (...args: string[]) => (await git(args)).output.trim();
  const attempt = async <T>(work: () => Promise<T>, otherwise: T): Promise<T> => { try { return await work(); } catch (error: any) { signal.throwIfAborted(); if (error?.code === 'isolation_unavailable') throw error; return otherwise; } };
  const resolve = async (ref: string) => {
    const id = await attempt(() => line('rev-parse', '--verify', '--quiet', '--end-of-options', ref + '^{commit}'), '');
    if (!/^[0-9a-f]{40,64}$/.test(id)) throw refuse(`${ref} is not a commit this checkout has. PAL does not fetch; fetch it yourself if it exists elsewhere.`, 'REF_MISSING'); return id;
  };
  if (!/^[0-9a-f]{40,64}$/.test(await attempt(() => line('rev-parse', '--verify', '--quiet', 'HEAD^{commit}'), ''))) throw refuse('This folder is not a Git checkout with at least one commit, so there is no range to read.', 'NO_HISTORY');
  const target = { ref: to, id: await resolve(to) };
  const [head, shallow, promisor, tagged, origin] = await Promise.all([resolve('HEAD'), attempt(() => line('rev-parse', '--is-shallow-repository'), 'false'), attempt(() => line('config', '--local', '--get-regexp', '^remote\\..*\\.(promisor|partialclonefilter)$'), ''),
    attempt(() => line('for-each-ref', '--merged=' + target.id, '--sort=-creatordate', '--count=60', '--format=%(refname:short)%09%(if)%(*objectname)%(then)%(*objectname)%(else)%(objectname)%(end)', 'refs/tags'), ''), attempt(() => line('config', '--local', '--get', 'remote.origin.url'), '')]);
  const tags = tagged.split('\n').flatMap(text => { const [name, id] = text.split('\t'); return name && id ? [{ name, id }] : []; });
  const previous = given ? null : tags.find(tag => tag.id !== target.id), from = given ? { ref: given, id: await resolve(given), how: 'given' as const } : previous ? { ref: previous.name, id: previous.id, how: 'previous-tag' as const } : null;
  if (shallow === 'true') problems.push('This checkout has a shallow history: older commits are missing, so the range and the place where the two ends part may be incomplete.');
  if (promisor) problems.push('This checkout was cloned without all files. PAL does not download the missing ones, so some changes may be unreadable.');
  if (!given && previous) problems.push(`No starting point was given, so the newest earlier tag reachable from ${to}, ${previous.name}, was taken.`); if (!from) problems.push('No earlier tag was found and no starting point was given, so everything up to the target counts as new.');

  const counted = from ? (await attempt(() => line('rev-list', '--left-right', '--count', `${from.id}...${target.id}`), '')).split(/\s+/).map(Number) : [0, Number(await attempt(() => line('rev-list', '--count', target.id), '0'))];
  const [behind = 0, ahead = 0] = counted.map(value => value || 0), mergeBase = from && behind ? await attempt(() => line('merge-base', from.id, target.id), '') : from?.id || '';
  if (from && !mergeBase) problems.push('The two ends share no history that this checkout has, so the ends themselves were compared.');
  // Without a starting point the first tree is empty: every file counts as added.
  const base = from ? compare === 'merge-base' && mergeBase ? mergeBase : from.id : null, span = from ? [`${from.id}..${target.id}`] : [target.id], tree = base || await attempt(() => line('hash-object', '-t', 'tree', '/dev/null'), '');
  const plain = ['--no-ext-diff', '--no-textconv', '--no-color', '-M'];
  const [log, names, numbers] = await Promise.all([
    git(['log', ...plain, '-z', '--name-status', `-n${rangeLimits.commits}`, '--format=tformat:%x1e%H%x1f%ct%x1f%P%x1f%s%x1f%b%x1f', ...span], 4 * 1024 * 1024),
    attempt(() => git(['diff', ...plain, '-z', '--name-status', tree, target.id], 2 * 1024 * 1024), null), attempt(() => git(['diff', ...plain, '-z', '--numstat', '--no-renames', tree, target.id], 2 * 1024 * 1024), null),
  ]);
  if (log.truncated) problems.push('The list of commits was cut, so its oldest part is missing.');
  if (!names) problems.push('Git could not compare the files of the two ends. Some of them may be missing from this checkout.'); else if (names.truncated) problems.push('Git listed more changed files than PAL reads.');
  const commits = parseCommits(log.truncated ? log.output.slice(0, log.output.lastIndexOf('\x1e')) : log.output), counts = new Map<string, [number | null, number | null]>();
  for (const field of numbers?.output.split('\0') || []) { const match = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(field); if (match) counts.set(match[3], [match[1] === '-' ? null : Number(match[1]), match[2] === '-' ? null : Number(match[2])]); }
  const changed = names ? parseNameStatus((names.truncated ? names.output.slice(0, names.output.lastIndexOf('\0') + 1) : names.output).split('\0')) : [];
  const wanted = changed.filter(item => telling(item.path) && !/^(?:\.|docs?\/|tools?\/|scripts?\/|ci\/)|(?:^|\/)(?:build|run|src\/(?:test|gametest|datagen))\//.test(item.path)).slice(0, rangeLimits.pairs).flatMap(item => item.from ? [item.from, item.path] : [item.path]);
  const whole = wanted.length ? await attempt(() => git(['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '-U1000000', tree, target.id, '--', ...wanted], rangeLimits.pairBytes), null) : null;
  if (whole?.truncated) problems.push('The changed descriptor, property and language files are too large to compare completely.');
  const pairs = whole ? parsePairs(whole.output) : []; if (whole?.truncated) pairs.pop();
  return {
    from, to: target, compare, base, ahead, behind, diverged: !!from && behind > 0, shallow: shallow === 'true', partial: !!promisor, atTarget: head === target.id,
    commits, totalCommits: from ? ahead : counted[1] || commits.length, files: changed.slice(0, rangeLimits.files).map(item => ({ ...item, added: counts.get(item.path)?.[0] ?? null, deleted: counts.get(item.path)?.[1] ?? null })), totalFiles: changed.length, pairs, tags: tags.slice(0, 30), problems, origin,
  };
}
/** Whether what is on disk is what the target commit holds: the same commit, and nothing edited. */
export const treeIsTarget = (range: ReleaseRange, git: GitState): boolean | null => !range.atTarget ? false : git.dirty === null ? null : !git.dirty;
export type { GitEntry };
