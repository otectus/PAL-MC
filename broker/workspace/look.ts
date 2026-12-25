/**
 * What changed in a folder between two looks at it, such as before and after a command. Each look says how far it got,
 * and only what both reached is compared: a look that failed or stopped early says nothing about the rest, which is
 * neither created nor deleted. A change is verified when a file appeared, went away, has another size or another digest;
 * one whose times alone moved is told apart.
 */
import { rootArgs, run, type RootHandle } from './fsclient.ts';

export const lookLimits = { entries: 5000, depth: 12, deadlineMs: 5000, fileBytes: 4 * 1024 * 1024, digestBytes: 64 * 1024 * 1024, listed: 200 };
type SeenFile = { size: number; time: string; sha256?: string };
export type FolderLook = {
  files: Map<string, SeenFile>;
  /** Why the look ended before the whole folder, or nothing. `failed` means that it says nothing at all. */
  stopped: '' | 'entries' | 'deadline' | 'failed';
  /** The last path a look that ended early reached, in the order of the walk. */
  reached: string; unread: string[]; unreadable: number; deeper: number;
};
export type FolderChange = { path: string; kind: 'created' | 'modified' | 'deleted'; verified: boolean };
export type FolderComparison = {
  coverage: 'whole' | 'part' | 'none'; changes: FolderChange[];
  /** Files met in only one look in a place the other did not reach, so nothing can be said of them. */
  uncompared: number; note: string;
};

const decoded = (text: string) => Buffer.from(text, 'base64').toString('utf8');
export async function lookAt(root: RootHandle, signal?: AbortSignal, limits = lookLimits): Promise<FolderLook> {
  const files = new Map<string, SeenFile>();
  try {
    const value = await run(['walk', ...rootArgs(root), '.', '--hidden', '--observe', '--limit', String(limits.entries), '--max-entries', String(limits.entries), '--max-depth', String(limits.depth), '--deadline-ms', String(limits.deadlineMs),
      '--max-file-bytes', String(limits.fileBytes), '--digest-bytes', String(limits.digestBytes), '--exclude', '.git', '--exclude', 'node_modules'], { signal, timeoutMs: limits.deadlineMs + 5000 });
    for (const entry of value.entries) if (!entry.invalidName && entry.type === 'file') files.set(entry.path, { size: entry.size, time: `${entry.mtimeMs}:${entry.changed}`, ...(entry.sha256 ? { sha256: entry.sha256 } : {}) });
    const stopped = !value.stopped ? '' : value.stopped === 'deadline' ? 'deadline' : 'entries';
    return { files, stopped, reached: stopped && value.next ? decoded(value.next) : '', unread: (value.unread || []).map(decoded), unreadable: Number(value.unreadable) || 0, deeper: Number(value.deeper) || 0 };
  } catch { return { files: new Map(), stopped: 'failed', reached: '', unread: [], unreadable: 0, deeper: 0 }; }
}
/** The order in which a walk meets paths: folder by folder, each name by its bytes. */
export function walkOrder(a: string, b: string) {
  const left = a.split('/'), right = b.split('/');
  for (let i = 0; i < Math.min(left.length, right.length); i++) if (left[i] !== right[i]) return Buffer.compare(Buffer.from(left[i]), Buffer.from(right[i]));
  return left.length - right.length;
}
const covers = (look: FolderLook, path: string) => (!look.stopped || !!look.reached && walkOrder(path, look.reached) <= 0) && !look.unread.some(folder => !folder || path.startsWith(folder + '/')) && look.unreadable <= look.unread.length;

export function compareLooks(before: FolderLook, after: FolderLook, limits = lookLimits): FolderComparison {
  if (before.stopped === 'failed' || after.stopped === 'failed') return { coverage: 'none', changes: [], uncompared: 0, note: `This folder could not be looked at ${before.stopped === 'failed' ? 'before' : 'after'} the command, so what it changed is not known.` };
  const changes: FolderChange[] = []; let uncompared = 0;
  for (const path of new Set([...before.files.keys(), ...after.files.keys()])) {
    const old = before.files.get(path), now = after.files.get(path);
    if (!old || !now) { if (covers(old ? after : before, path)) changes.push({ path, kind: old ? 'deleted' : 'created', verified: true }); else uncompared++; continue; }
    if (old.size !== now.size) changes.push({ path, kind: 'modified', verified: true });
    else if (old.sha256 && now.sha256) { if (old.sha256 !== now.sha256) changes.push({ path, kind: 'modified', verified: true }); }
    else if (old.time !== now.time) changes.push({ path, kind: 'modified', verified: false });
  }
  const looks = [before, after], said: string[] = [], most = (key: 'unreadable' | 'deeper') => Math.max(before[key], after[key]);
  if (looks.some(look => look.stopped === 'entries')) said.push(`only the first ${limits.entries.toLocaleString('en-US')} files and folders were compared`);
  if (looks.some(look => look.stopped === 'deadline')) said.push(`looking at it took longer than ${limits.deadlineMs / 1000} seconds, so the rest was not compared`);
  if (most('unreadable')) said.push(`${most('unreadable')} ${most('unreadable') === 1 ? 'folder' : 'folders'} could not be read`);
  if (most('deeper')) said.push(`${most('deeper')} ${most('deeper') === 1 ? 'folder is' : 'folders are'} more than ${limits.depth} levels deep`);
  const unverified = changes.filter(change => !change.verified).length;
  return { coverage: said.length ? 'part' : 'whole', changes: changes.sort((a, b) => walkOrder(a.path, b.path)), uncompared,
    note: [said.length ? `Other changes may be missing: ${said.join('; ')}.` : 'Every file was compared, apart from .git and node_modules. Changes outside this folder are not seen.',
      unverified ? `${unverified === 1 ? 'One file was' : `${unverified} files were`} written to, but too large to compare by contents.` : ''].filter(Boolean).join(' ') };
}
