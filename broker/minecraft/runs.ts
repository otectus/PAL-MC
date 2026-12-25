/**
 * Checks a linked instance after each run of its game, for the links the user chose this for. A run counts as over when
 * its log stopped changing and no process holds it open any more. The check is the ordinary run diagnosis; its report is
 * kept like any other, a line on this computer says what came out, and nothing is attached to a conversation or sent.
 */
import { lstat, readdir, readlink, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Core } from '../core.ts';
import { FolderWatch } from '../folder-watch.ts';
import { isInside } from '../paths.ts';
import { detectMinecraftTarget } from './detect.ts';
import type { MinecraftWorkspaceService } from './service.ts';

export type RunNotice = { reportId: string; verdict: string; summary: string; at: string; problem: string };
export type RunWatchView = { linkId: string; label: string; cwd: string; state: 'starting' | 'waiting' | 'running' | 'checking' | 'unavailable'; reason: string; last: RunNotice | null };
type Entry = { view: RunWatchView; folder?: FolderWatch; log: string; seen: string; timer?: NodeJS.Timeout; checking?: AbortController; wait: number; stopped: boolean };
const key = 'mcRunWatch';

/** Whether a process of this user has the file open. Processes of others cannot be looked at and do not count. */
export async function heldOpen(path: string): Promise<boolean> {
  const user = process.getuid?.();
  for (const pid of await readdir('/proc').catch(() => [] as string[])) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    try {
      if ((await lstat(`/proc/${pid}`)).uid !== user) continue;
      for (const fd of await readdir(`/proc/${pid}/fd`)) if (await readlink(`/proc/${pid}/fd/${fd}`).catch(() => '') === path) return true;
    } catch { /* it ended meanwhile, or may not be looked at */ }
  }
  return false;
}

export class RunWatch {
  private core: Core; private service: MinecraftWorkspaceService; private entries = new Map<string, Entry>(); private closed = false; private turn: Promise<void> = Promise.resolve();
  /** How long a log must be quiet, how often a game that is still running is looked at, and how that is found out. */
  timing = { quietMs: 5_000, runningMs: 10_000, longestMs: 60_000 }; held = heldOpen;
  constructor(core: Core, service: MinecraftWorkspaceService) { this.core = core; this.service = service; }

  private chosen(): string[] { const kept = this.core.store.get<unknown>(key, []); return Array.isArray(kept) ? kept.filter((id): id is string => typeof id === 'string') : []; }
  view(): RunWatchView[] { return [...this.entries.values()].map(entry => ({ ...entry.view, last: entry.view.last && { ...entry.view.last } })); }
  /** The choice for one link. Off until chosen, and gone with the link. */
  async set(linkId: string, on: boolean): Promise<RunWatchView[]> {
    this.service.requireEnabled();
    const link = this.service.links.get(linkId); if (!link) throw new Error('Linked Minecraft target no longer exists');
    if (on && link.targetKind !== 'modpack_instance') throw new Error('Only an installed instance has runs to check');
    this.core.store.set(key, [...this.chosen().filter(id => id !== link.id), ...(on ? [link.id] : [])]);
    await this.sync(); return this.view();
  }
  /** Brings what is watched in line with the choices, the links and whether Minecraft tools are on. */
  sync(): Promise<void> {
    return this.turn = this.turn.catch(() => {}).then(async () => {
      const kept = this.chosen().filter(id => this.service.links.get(id)), wanted = new Set(this.closed || !this.service.isEnabled() ? [] : kept);
      if (!this.closed && kept.length !== this.chosen().length) this.core.store.set(key, kept);
      for (const [id, entry] of this.entries) if (!wanted.has(id)) { this.entries.delete(id); await this.end(entry); }
      for (const id of wanted) if (!this.entries.has(id) && !this.closed) await this.begin(id);
      if (!this.closed) this.core.changed();
    });
  }
  private async end(entry: Entry) { entry.stopped = true; clearTimeout(entry.timer); entry.checking?.abort(new Error('Checking runs was turned off')); await entry.folder?.stop(); }
  async close() { this.closed = true; await this.sync().catch(() => {}); }

  private say(entry: Entry, state: RunWatchView['state'], reason = '') { if (entry.stopped || entry.view.state === state && entry.view.reason === reason) return; entry.view.state = state; entry.view.reason = reason; if (!this.closed) this.core.changed(); }
  private async begin(id: string) {
    const link = this.service.links.get(id)!, entry: Entry = { view: { linkId: id, label: link.label, cwd: link.sourceCwd, state: 'starting', reason: '', last: null }, log: '', seen: '', wait: this.timing.runningMs, stopped: false };
    this.entries.set(id, entry);
    try {
      if (await this.service.links.verify(link) !== 'available') throw new Error('The linked instance is not there, or was replaced');
      const identity = await detectMinecraftTarget(link.targetPath, AbortSignal.timeout(20_000));
      if (identity.gameRoot === null) throw new Error('Several folders could hold the game, so its log is not known');
      const logs = join(link.targetPath, identity.gameRoot || '', 'logs'), real = await realpath(logs).catch(() => logs);
      // A logs folder that leads out of the instance is outside what was linked.
      if (!isInside(link.targetPath, real)) throw new Error('Its logs folder leads out of the linked instance');
      entry.log = join(real, 'latest.log'); entry.seen = await this.stamp(entry);
      entry.folder = new FolderWatch([logs], {
        recursive: false, changed: (_root, path) => { if (basename(path) === 'latest.log') this.later(entry, this.timing.quietMs); },
        covered: rows => { if (rows[0].state === 'unavailable') this.say(entry, 'unavailable', rows[0].reason === 'MISSING' ? 'It has no logs folder yet' : 'Its logs folder cannot be watched'); else if (entry.view.state === 'unavailable' || entry.view.state === 'starting') this.say(entry, 'waiting'); },
      });
      await entry.folder.start();
      // A game that is already running is checked when it ends; a run that ended before is not.
      if (entry.seen && await this.held(entry.log)) { entry.seen = ''; this.later(entry, 0); }
    } catch (error: any) { this.say(entry, 'unavailable', String(error?.message || error).slice(0, 200)); }
  }
  private async stamp(entry: Entry) { const status = await lstat(entry.log).catch(() => null); return status?.isFile() ? `${status.dev}:${status.ino}:${status.size}:${status.mtimeMs}` : ''; }
  private later(entry: Entry, wait: number) {
    if (entry.stopped || this.closed) return;
    clearTimeout(entry.timer); entry.timer = setTimeout(() => { entry.timer = undefined; void this.look(entry); }, wait); entry.timer.unref();
  }
  private async look(entry: Entry) {
    if (entry.stopped || entry.checking) return;
    const status = await lstat(entry.log).catch(() => null), now = await this.stamp(entry); if (!status || !now || now === entry.seen) { if (entry.view.state === 'running') this.say(entry, 'waiting'); return; }
    const quiet = Date.now() - status.mtimeMs; if (quiet >= 0 && quiet < this.timing.quietMs) { this.say(entry, 'running'); this.later(entry, this.timing.quietMs - quiet + 20); return; }
    if (await this.held(entry.log)) { this.say(entry, 'running'); this.later(entry, entry.wait); entry.wait = Math.min(entry.wait * 1.5, this.timing.longestMs); return; }
    if (entry.stopped) return;
    entry.wait = this.timing.runningMs; entry.seen = now; const controller = entry.checking = new AbortController(); this.say(entry, 'checking');
    const at = new Date().toISOString(); let last: RunNotice;
    try {
      const report = await this.service.inspect('mc_triage_run', { linkId: entry.view.linkId }, { cwd: entry.view.cwd, signal: controller.signal }) as any;
      last = { reportId: report.reportId, verdict: String(report.verdict), summary: String(report.summary).slice(0, 400), at, problem: '' };
    } catch (error: any) { last = { reportId: '', verdict: '', summary: '', at, problem: String(error?.message || error).slice(0, 300) }; }
    entry.checking = undefined; if (entry.stopped || this.closed) return;
    entry.view.last = last; this.say(entry, 'waiting'); this.core.changed();
    this.core.emit('notice', { kind: 'minecraft_run', text: last.problem ? `${entry.view.label}: the last run could not be checked. ${last.problem}` : `${entry.view.label}: ${last.summary}`, linkId: entry.view.linkId });
    // It may have been started again while the check ran.
    if (await this.stamp(entry) !== entry.seen) this.later(entry, this.timing.quietMs);
  }
}
