/**
 * Git facts about a project, read through PAL's confined Git: no hooks, no filters outside the sandbox, no network,
 * no optional locks and a read-only mount, so asking never refreshes the index. When that is impossible the answer
 * is "unavailable" with the reason, never a run on the host.
 */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { GitState } from './parity.ts';

export type GitRunner = { git(root: { path: string }, args: string[], signal: AbortSignal, displayBytes?: number): Promise<{ output: string; truncated: boolean }> };
export type GitEntry = { status: string; path: string; from?: string };

/** Porcelain v1 with NUL separators: names arrive exactly, and a rename's old name is its own field. */
export function parseStatus(output: string): { branch: string | null; entries: GitEntry[] } {
  const fields = output.split('\0'), entries: GitEntry[] = []; let branch: string | null = null;
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]; if (!field) continue;
    if (field.startsWith('## ')) { branch = branchOf(field.slice(3)); continue; }
    if (field.length < 4 || field[2] !== ' ') continue;
    const status = field.slice(0, 2), entry: GitEntry = { status, path: field.slice(3) };
    if (/[RC]/.test(status)) entry.from = fields[++index];
    entries.push(entry);
  }
  return { branch, entries };
}
function branchOf(text: string): string | null {
  const unborn = /^(?:No commits yet on|Initial commit on) (.+)$/.exec(text); if (unborn) return unborn[1];
  if (text.startsWith('HEAD (no branch)')) return null;
  return text.split('...')[0] || null;
}

const unavailable = (note: string): GitState => ({ branch: null, dirty: null, files: [], total: 0, note });
export async function gitState(runner: GitRunner, path: string, signal: AbortSignal): Promise<GitState> {
  if (!await lstat(join(path, '.git')).catch(() => null)) return unavailable('This folder is not the top of a Git checkout, so uncommitted changes were not checked.');
  try {
    const { output, truncated } = await runner.git({ path }, ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=normal', '--ignore-submodules=all'], signal, 512 * 1024);
    // A cut answer may end inside a name; that name is dropped rather than shown wrong.
    const { branch, entries } = parseStatus(truncated ? output.slice(0, output.lastIndexOf('\0') + 1) : output);
    return { branch, dirty: entries.length > 0, files: entries.slice(0, 200).map(entry => entry.from !== undefined ? `${entry.from} → ${entry.path}` : entry.path), total: entries.length, ...(truncated ? { note: 'Git listed more changes than PAL reads; the list is incomplete.' } : {}) };
  } catch (error: any) {
    signal.throwIfAborted();
    return unavailable(error?.code === 'isolation_unavailable' ? 'Git state was not checked: isolated Git is unavailable on this computer.' : 'Git state could not be read in isolation.');
  }
}
