/**
 * Automatic resume after a provider usage limit.
 *
 * A managed Claude Code or Codex turn that its provider stops at a replenishing usage limit ends with a typed
 * `quota` outcome instead of an error (broker/providers.ts). The broker keeps the partial reply and the work
 * history, records one pending continuation on the conversation itself (`Session.quotaWait`), releases the
 * provider process, and once the provider's reported reset has passed it sends one PAL-authored continuation to
 * the same native session through the ordinary dispatch path (Core.prepareTurn), which checks authority, budget
 * and remote restrictions again. The record lives in the session row: pausing is one atomic write, and a
 * temporary conversation's wait stays in the volatile store with the conversation.
 *
 * States: `waiting` → `claimed` (one dispatcher took it; nothing has left the broker) → `dispatched` (the request
 * left; the provider's acceptance is not recorded yet) → `running` (the provider accepted the continuation). A
 * continuation refused at the limit again returns to `waiting` with the new deadline; one that ends any other way
 * removes the wait. After a restart `waiting` and `claimed` records resume, a `dispatched` one is reconciled with
 * the provider's own history first (`reconciling`), and a `running` one is an ordinary interrupted turn.
 */
import { randomUUID } from 'node:crypto';
import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Core } from './core.ts';
import type { Message, Provider, Session } from './types.ts';
import type { RemoteExecution } from './execution.ts';
import { busy } from './execution.ts';
import { lapsed } from './authority.ts';
import { providerLabels, type ProviderId } from './provider-catalog.ts';
import { detectSystemZone, knownZone, localTime } from './time.ts';

/** The replenishing windows a provider can name. Codex names its windows by length only. */
export type QuotaWindowKind = 'five_hour' | 'seven_day' | 'seven_day_opus' | 'seven_day_sonnet' | 'weekly' | 'other' | 'unknown';
export type QuotaWindow = { kind: QuotaWindowKind; resetAt?: number; minutes?: number };
/** The provider-to-broker outcome of a managed turn stopped by a replenishing usage limit. */
export type QuotaOutcome = {
  provider: 'claude' | 'codex' | 'antigravity';
  /** Every window the provider says blocks this request, with its reset as a UTC instant when it gave one. */
  windows: QuotaWindow[];
  /** `structured`: a typed provider event; `text`: the narrow fallback for older Claude Code output. */
  source: 'structured' | 'text';
  /** The provider read the turn's input and started on it (Claude's stream, Codex's turn/start acceptance). */
  acknowledged: boolean;
  /** The provider confirmed that the turn's input is in its own history (Claude's user_message_uuid, Codex's accepted turn). */
  recorded?: boolean;
  /** The provider's own words, bounded; diagnostics only. */
  message?: string;
};
export type QuotaWaitState = 'waiting' | 'claimed' | 'dispatched' | 'running' | 'reconciling';
/** One pending continuation of one interrupted logical turn. Internal: clients receive {@link QuotaView}. */
export type QuotaWait = {
  v: 1; id: string; provider: Provider;
  /** The native session or thread the continuation must target; null when the provider never named one. */
  nativeId: string | null;
  cwd: string; model: string; effort?: string; connectionId?: string;
  /** The authority the turn ran under; a continuation runs only while the conversation keeps it. */
  remote?: RemoteExecution;
  /**
   * The interrupted logical turn and the person's message that started it (PAL's own record of the request): the
   * row's revision when the turn paused, and how much of its text is the person's (PAL appends notes to the row).
   */
  turnId?: string; messageId?: string; messageRevision?: string; textLength?: number; attachmentIds?: string[]; images?: string[]; startedAt?: number;
  /** Whether the provider's history holds the request: continue it, or deliver the request itself once. null: unknown. */
  recorded: boolean | null;
  windows: QuotaWindow[]; window: QuotaWindowKind;
  rejectedAt: number; resetAt: number; dueAt: number; estimated: boolean;
  /** Consecutive estimated deadlines, for the bounded backoff. */
  backoff: number; rejections: number; attempts: number;
  state: QuotaWaitState;
  attemptId?: string; attemptTurnId?: string; claimedAt?: number; dispatchedAt?: number; acceptedAt?: number;
  message?: string;
};
/** What every client is shown of a wait. Times are UTC milliseconds; each client renders them in its own zone. */
export type QuotaView = {
  id: string; provider: Provider; window: QuotaWindowKind;
  rejectedAt: number; resetAt: number; dueAt: number; estimated: boolean;
  /** `waiting` for the reset; `resuming` while the continuation is being handed over; `checking` after a restart. */
  state: 'waiting' | 'resuming' | 'checking';
  attempts: number;
};

export const quotaLimits = {
  /** Sent this long after the reported reset, so a provider clock a little behind PAL's is not hit early. */
  graceMs: 30_000,
  /** A five-hour window with no usable reset: the first retry five hours after the rejection, marked estimated. */
  fiveHourMs: 5 * 3_600_000,
  /** Missing or stale hints: 15 minutes, doubling, at most six hours apart. */
  backoffMs: 15 * 60_000, backoffMaxMs: 6 * 3_600_000,
  /** Never closer than this to the rejection, whatever the provider says. */
  minGapMs: 60_000,
  /** A reset this close to now, or earlier, is stale. */
  staleMs: 15_000,
  /** Longer than a weekly window plus margin: a limit further away is left to the person. */
  maxWaitMs: 8 * 24 * 3_600_000,
  /** Confirmed rejections of one logical turn before PAL stops resuming it. */
  maxRejections: 8,
} as const;

const label = (provider: string) => providerLabels[provider as ProviderId] || provider;
const windowMinutes: Partial<Record<QuotaWindowKind, number>> = { five_hour: 300, seven_day: 10_080, seven_day_opus: 10_080, seven_day_sonnet: 10_080, weekly: 10_080 };
/** Claude Code's `resetsAt` is Unix seconds; a value that already looks like milliseconds is taken as such. */
function instant(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  const ms = value > 1e12 ? value : value * 1000;
  return ms > 946_684_800_000 && ms < 32_503_680_000_000 ? Math.round(ms) : undefined;
}
export function mergeWindows(windows: QuotaWindow[]): QuotaWindow[] {
  const byKind = new Map<string, QuotaWindow>();
  for (const window of windows) {
    const key = window.kind + ':' + (window.minutes ?? ''), previous = byKind.get(key);
    if (!previous || (window.resetAt ?? 0) > (previous.resetAt ?? 0)) byKind.set(key, window);
  }
  return [...byKind.values()];
}

// ——— Claude Code ———

const claudeKinds: Record<string, QuotaWindowKind> = { five_hour: 'five_hour', seven_day: 'seven_day', seven_day_opus: 'seven_day_opus', seven_day_sonnet: 'seven_day_sonnet' };
/**
 * One Claude Code `rate_limit_info` (rate_limit_event, or the refusal record on its error message). Returns the
 * windows of a rejection PAL may wait out, `refused` for a rejection waiting cannot clear (usage credits, spend
 * caps, an organization pause), or undefined when the info is not a blocking rejection at all.
 */
export function claudeLimit(info: any): { windows: QuotaWindow[] } | { refused: string } | undefined {
  if (!info || typeof info !== 'object' || info.status !== 'rejected') return undefined;
  // Paid extra usage carries the request: nothing is blocked.
  if (info.isUsingOverage === true) return undefined;
  if (info.errorCode === 'credits_required') return { refused: 'usage credits are required' };
  if (info.dailyCapPaused === true) return { refused: 'usage is paused for the organization' };
  if (info.limitScope !== undefined || info.memberSpendLimit !== undefined) return { refused: 'a spending limit was reached' };
  if (info.rateLimitType === 'overage' || info.rateLimitType === 'seven_day_overage_included') return { refused: 'usage credits are required' };
  const windows: QuotaWindow[] = [{ kind: claudeKinds[info.rateLimitType] || 'unknown', resetAt: instant(info.resetsAt) }];
  // Every window that is itself rejected blocks the request too, a longer weekly window included.
  const unified = info.unifiedWindows && typeof info.unifiedWindows === 'object' ? info.unifiedWindows : {};
  for (const [name, window] of Object.entries<any>(unified)) {
    if (window?.status !== 'rejected') continue;
    windows.push(claudeKinds[name] ? { kind: claudeKinds[name], resetAt: instant(window.resetsAt) } : { kind: 'other', resetAt: instant(window.resetsAt), minutes: 10_080 });
  }
  return { windows: mergeWindows(windows.map(window => ({ ...window, ...(windowMinutes[window.kind] ? { minutes: windowMinutes[window.kind] } : {}) }))) };
}

const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad2 = (n: number) => String(n).padStart(2, '0');
function validCalendarDate(year: number, month1: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month1) || !Number.isInteger(day)) return false;
  if (month1 < 1 || month1 > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month1 - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month1 - 1 && check.getUTCDate() === day;
}
function addCalendarDays(year: number, month1: number, day: number, offset: number): [number, number, number] {
  const shifted = new Date(Date.UTC(year, month1 - 1, day + offset));
  return [shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate()];
}
/**
 * Resolves every exact UTC instant matching the requested local calendar date and HH:MM in `zone`
 * (0 for a DST gap, 1 normally, 2 for a repeated fall-back wall time), sorted ascending (T18 / PAL-023).
 */
function resolveZonedWallTimes(year: number, month1: number, day: number, hour: number, minute: number, zone: string): number[] {
  if (!validCalendarDate(year, month1, day)) return [];
  const wall = Date.UTC(year, month1 - 1, day, hour, minute);
  const expectedDate = `${String(year).padStart(4, '0')}-${pad2(month1)}-${pad2(day)}`;
  const expectedTime = `${pad2(hour)}:${pad2(minute)}:00`;
  const offsets = new Set<number>();
  for (const deltaMs of [-36 * 3_600_000, -12 * 3_600_000, 0, 12 * 3_600_000, 36 * 3_600_000]) {
    try { offsets.add(localTime(wall + deltaMs, zone).offsetSeconds); } catch {}
  }
  const matches = new Set<number>();
  for (const offsetSeconds of offsets) {
    const candidate = wall - offsetSeconds * 1000;
    try {
      const roundTrip = localTime(candidate, zone);
      if (roundTrip.date === expectedDate && roundTrip.time === expectedTime) {
        matches.add(candidate);
      }
    } catch {}
  }
  return [...matches].sort((a, b) => a - b);
}
/** "3pm", "3:30pm", "15:00", "Dec 1, 9am" or "Dec 1 at 9am", with "(Zone/Name)" after it: the next such instant within `horizonMs`. */
export function claudeResetText(text: string, now: number, horizonMs: number, systemZone?: string): number | undefined {
  const match = /resets\s+(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*)\))?/i.exec(text);
  if (!match) return undefined;
  const zone = knownZone(match[6]) || knownZone(systemZone) || 'UTC';
  let hour = Number(match[3]); const minute = Number(match[4] || 0), meridiem = match[5]?.toLowerCase();
  if (minute > 59 || hour > 23 || meridiem && (hour < 1 || hour > 12)) return undefined;
  if (meridiem) hour = hour % 12 + (meridiem === 'pm' ? 12 : 0);
  const today = localTime(now, zone), [year, month, day] = today.date.split('-').map(Number);
  const [nowHour, nowMinute] = today.time.split(':').map(Number);
  const eligible = (candidate: number) => candidate > now - 60_000 && candidate - now <= horizonMs;
  if (match[1]) {
    const targetMonth = months.indexOf(match[1].toLowerCase()) + 1, targetDay = Number(match[2]);
    const candidates: number[] = [];
    for (const y of [year, year + 1]) {
      if (!validCalendarDate(y, targetMonth, targetDay)) continue;
      const instants = resolveZonedWallTimes(y, targetMonth, targetDay, hour, minute, zone);
      // If an upcoming explicitly named date/time falls in a DST gap, return unknown to the estimator.
      if (!instants.length && (y > year || targetMonth > month || (targetMonth === month && (targetDay > day || (targetDay === day && hour * 60 + minute >= nowHour * 60 + nowMinute - 1))))) {
        return undefined;
      }
      candidates.push(...instants);
    }
    return candidates.sort((a, b) => a - b).find(eligible);
  }
  const targetMinutes = hour * 60 + minute, currentMinutes = nowHour * 60 + nowMinute;
  for (let offset = 0; offset <= 8; offset++) {
    const [cy, cm, cd] = addCalendarDays(year, month, day, offset);
    const instants = resolveZonedWallTimes(cy, cm, cd, hour, minute, zone);
    const hit = instants.find(eligible);
    if (hit !== undefined) return hit;
    // If an upcoming local time falls in a DST gap (no exact wall-clock instant on that day), return unknown rather than shifting to another day.
    if (!instants.length && (offset > 0 || targetMinutes >= currentMinutes - 1)) return undefined;
  }
  return undefined;
}
/**
 * The narrow fallback for a Claude Code version whose stream carried no structured rejection: only the CLI's own
 * error text (an assistant message with `error` set, or an error result), never prose, user input or tool output.
 */
export function claudeLimitText(text: string, now: number, systemZone?: string): QuotaWindow[] | undefined {
  if (typeof text !== 'string' || text.length > 4000) return undefined;
  const legacy = /Claude AI usage limit reached\|(\d{9,13})\b/.exec(text);
  if (legacy) return [{ kind: 'unknown', resetAt: instant(Number(legacy[1])) }];
  const named = /(?:You(?:'|’)ve hit your|You(?:'|’)ve reached your)\s+(5-hour|session|weekly|Opus|Sonnet)\s+limit|\b(5-hour|weekly|Opus weekly|Sonnet weekly|Opus|Sonnet)\s+limit reached\b/i.exec(text);
  if (!named) return undefined;
  const name = (named[1] || named[2]).toLowerCase();
  const kind: QuotaWindowKind = name === '5-hour' || name === 'session' ? 'five_hour' : name.startsWith('opus') ? 'seven_day_opus' : name.startsWith('sonnet') ? 'seven_day_sonnet' : 'seven_day';
  const minutes = windowMinutes[kind]!;
  return [{ kind, minutes, resetAt: claudeResetText(text, now, minutes * 60_000 + 3_600_000, systemZone) }];
}

// ——— Codex ———

const creditTypes = new Set(['workspace_owner_credits_depleted', 'workspace_member_credits_depleted', 'workspace_owner_usage_limit_reached', 'workspace_member_usage_limit_reached']);
/** The windows Codex's rate-limit snapshots say are used up, or why waiting cannot help. */
export function codexLimit(snapshots: any[]): { windows: QuotaWindow[] } | { refused: string } {
  const windows: QuotaWindow[] = [];
  for (const snapshot of snapshots) {
    if (!snapshot || typeof snapshot !== 'object') continue;
    if (creditTypes.has(snapshot.rateLimitReachedType)) return { refused: 'the workspace’s credits or usage limit were used up' };
    if (snapshot.spendControlReached === true) return { refused: 'a spending limit was reached' };
    for (const window of [snapshot.primary, snapshot.secondary]) {
      if (!window || typeof window !== 'object' || !(Number(window.usedPercent) >= 100)) continue;
      const minutes = Number.isFinite(window.windowDurationMins) ? Number(window.windowDurationMins) : undefined;
      windows.push({ kind: minutes === 300 ? 'five_hour' : minutes === 10_080 ? 'weekly' : minutes ? 'other' : 'unknown', resetAt: instant(window.resetsAt), ...(minutes ? { minutes } : {}) });
    }
  }
  return { windows: mergeWindows(windows) };
}

// ——— AntiGravity ———

/**
 * AntiGravity usage limits from `agy usage --json` and/or the provider's error text.
 * Returns replenishing windows PAL can wait out, `refused` when waiting cannot help, or
 * undefined when the failure is not a usage/rate limit.
 */
export function antigravityLimit(usageOutput: unknown, model?: string, errorText?: string): { windows: QuotaWindow[] } | { refused: string } | undefined {
  const text = typeof errorText === 'string' ? errorText : '';
  if (/(?:spend(?:ing)?\s+limit|credits?\s+(?:required|depleted|exhausted))/i.test(text)) {
    return { refused: 'a spending or credit limit was reached' };
  }
  if (/(?:billing|payment|suspended|unauthenticated|unauthorized|invalid api key)/i.test(text)) {
    return undefined;
  }
  const limitHint = /(?:resource_exhausted|rate[ _-]?limit|usage[ _-]?limit|quota|too many requests|\b429\b|5-?hour limit|weekly limit)/i.test(text);
  const groups = Array.isArray((usageOutput as any)?.command?.data?.groups) ? (usageOutput as any).command.data.groups : [];
  if (groups.length > 0) {
    const thirdParty = /^(?:claude|gpt)/i.test(model || '');
    const matchesModel = (group: any) => {
      const name = String(group?.name || ''), buckets = Array.isArray(group?.buckets) ? group.buckets : [];
      return thirdParty
        ? /claude|gpt/i.test(name) || buckets.some((b: any) => String(b?.id || '').startsWith('3p-'))
        : /gemini/i.test(name) || buckets.some((b: any) => String(b?.id || '').startsWith('gemini-'));
    };
    const preferred = groups.filter(matchesModel);
    const collect = (list: any[]): QuotaWindow[] => {
      const out: QuotaWindow[] = [];
      for (const group of list) {
        const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
        for (const bucket of buckets) {
          if (typeof bucket?.remaining_fraction !== 'number' || !Number.isFinite(bucket.remaining_fraction) || bucket.remaining_fraction > 0.001) continue;
          const parsedReset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
          const resetAt = Number.isFinite(parsedReset) && parsedReset > 946_684_800_000 ? parsedReset : undefined;
          const win = String(bucket.window || '').toLowerCase();
          if (win === '5h') out.push({ kind: 'five_hour', minutes: 300, ...(resetAt !== undefined ? { resetAt } : {}) });
          else if (win === 'weekly') out.push({ kind: 'weekly', minutes: 10_080, ...(resetAt !== undefined ? { resetAt } : {}) });
          else out.push({ kind: 'other', ...(resetAt !== undefined ? { resetAt } : {}) });
        }
      }
      return out;
    };
    let windows = preferred.length ? collect(preferred) : [];
    if (!windows.length && limitHint) windows = collect(groups);
    if (windows.length) return { windows: mergeWindows(windows) };
  }
  if (!limitHint) return undefined;
  const kind: QuotaWindowKind = /weekly|7[- ]day/i.test(text) ? 'weekly' : /5[- ]hour|five[- ]hour|session limit/i.test(text) ? 'five_hour' : 'unknown';
  return { windows: [{ kind, ...(windowMinutes[kind] ? { minutes: windowMinutes[kind] } : {}) }] };
}

// ——— Deadlines ———

export type QuotaPlan = { resetAt: number; dueAt: number; estimated: boolean; window: QuotaWindowKind; backoff: number; rejections: number };
/**
 * When to continue: after every blocking window's reported reset. A five-hour window without a usable reset is
 * first retried five hours after the rejection, marked estimated; any other missing or stale hint waits a bounded,
 * growing interval. A limit further away than eight days, or a ninth rejection, is left to the person.
 */
export function quotaDeadline(outcome: Pick<QuotaOutcome, 'windows'>, previous: Pick<QuotaWait, 'rejections' | 'estimated' | 'backoff'> | undefined, now: number): QuotaPlan | { refused: string } {
  const rejections = (previous?.rejections ?? 0) + 1;
  if (rejections > quotaLimits.maxRejections) return { refused: `the limit was still reached after ${quotaLimits.maxRejections} automatic attempts` };
  const step = previous?.estimated ? previous.backoff + 1 : 0;
  const backoff = Math.min(quotaLimits.backoffMaxMs, quotaLimits.backoffMs * 2 ** step);
  const parts = (outcome.windows.length ? outcome.windows : [{ kind: 'unknown' as const }]).map(window => {
    if (window.resetAt !== undefined && window.resetAt > now + quotaLimits.staleMs) return { at: window.resetAt, estimated: false, kind: window.kind };
    if (window.kind === 'five_hour' && !previous) return { at: now + quotaLimits.fiveHourMs, estimated: true, kind: window.kind };
    return { at: now + backoff, estimated: true, kind: window.kind };
  });
  const latest = parts.reduce((a, b) => b.at > a.at ? b : a), estimated = parts.some(part => part.estimated);
  if (latest.at - now > quotaLimits.maxWaitMs) return { refused: 'the limit resets more than eight days from now' };
  return { resetAt: latest.at, dueAt: Math.max(latest.at + quotaLimits.graceMs, now + quotaLimits.minGapMs), estimated, window: latest.kind, backoff: estimated ? step : 0, rejections };
}

export function quotaView(wait: QuotaWait | undefined): QuotaView | undefined {
  if (!wait || wait.state === 'running') return undefined;
  return { id: wait.id, provider: wait.provider, window: wait.window, rejectedAt: wait.rejectedAt, resetAt: wait.resetAt, dueAt: wait.dueAt, estimated: wait.estimated,
    state: wait.state === 'waiting' ? 'waiting' : wait.state === 'reconciling' ? 'checking' : 'resuming', attempts: wait.attempts };
}

// ——— What the model and the person read ———

/** The continuation marker: unique per attempt, so the provider's history shows whether that attempt arrived. */
export const continuationMarker = (attemptId: string) => `[pal-continuation ${attemptId}]`;
export function continuationPrompt(provider: string, attemptId: string, original?: string) {
  const lines = [`PAL automatic continuation (not a message from the user) ${continuationMarker(attemptId)}`,
    `${label(provider)}’s usage limit stopped the previous turn before it finished, and the limit has now reset.`,
    'Continue the interrupted task from the last confirmed step. Check the outcome of any unfinished action before repeating it.'];
  if (original) lines.push('', 'PAL could not confirm that the interrupted request reached you. If your history does not contain it, this was the request:',
    '<pal_original_request>', original.slice(0, 8000).replaceAll('</', '<\\/'), '</pal_original_request>');
  return lines.join('\n');
}
export type ContinuationDelivery = 'continue' | 'original' | 'reference';
export function continuationSummary(provider: string, delivery: ContinuationDelivery, attempt: number) {
  const who = label(provider), again = attempt > 1 ? ` (attempt ${attempt})` : '';
  if (delivery === 'original') return `${who}’s usage limit reset. ${who} had not recorded your message before the limit stopped it, so PAL sent it again${again}.`;
  if (delivery === 'reference') return `${who}’s usage limit reset. PAL asked ${who} to continue the interrupted task${again}; it could not confirm that your message had arrived, so the request went with it.`;
  return `${who}’s usage limit reset. PAL asked ${who} to continue the interrupted task${again}.`;
}

// ——— Claude Code's own history ———

export function claudeProjectsRoot() { return join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects'); }
const nativePattern = /^[a-zA-Z0-9_-]{1,150}$/;
/** The transcript of one Claude session: the project folder named after the working directory, else any project folder. */
export async function claudeTranscriptPath(cwd: string, nativeId: string): Promise<string | undefined> {
  if (!nativePattern.test(nativeId)) return undefined;
  const root = claudeProjectsRoot(), file = nativeId + '.jsonl';
  const direct = join(root, cwd.replace(/[^a-zA-Z0-9]/g, '-'), file);
  if (await stat(direct).then(s => s.isFile(), () => false)) return direct;
  const folders = await readdir(root).catch(() => [] as string[]);
  for (const folder of folders.slice(0, 2000)) {
    const candidate = join(root, folder, file);
    if (await stat(candidate).then(s => s.isFile(), () => false)) return candidate;
  }
  return undefined;
}
async function transcriptTail(path: string, bytes = 4 * 1024 * 1024): Promise<any[]> {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat(), start = Math.max(0, size - bytes), buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    return lines.flatMap(line => { try { return line.trim() ? [JSON.parse(line)] : []; } catch { return []; } });
  } finally { await handle.close(); }
}
function promptText(entry: any): string {
  if (entry?.type !== 'user' || entry.isMeta || entry.isSidechain || entry.isCompactSummary) return '';
  const content = entry.message?.content;
  return typeof content === 'string' ? content : Array.isArray(content) ? content.filter((part: any) => part?.type === 'text' && typeof part.text === 'string').map((part: any) => part.text).join('\n') : '';
}
/**
 * What Claude Code's own transcript says: whether a prompt was recorded at or after `since`, and whether one
 * carries `marker`. Undefined when the transcript cannot be found or read; nothing is guessed then.
 */
export async function claudeHistory(cwd: string, nativeId: string, p: { since?: number; marker?: string }): Promise<{ recorded: boolean; marker: boolean } | undefined> {
  try {
    const path = await claudeTranscriptPath(cwd, nativeId);
    if (!path) return undefined;
    let recorded = false, marker = false;
    for (const entry of await transcriptTail(path)) {
      const text = promptText(entry);
      if (!text) continue;
      const at = Date.parse(String(entry.timestamp || ''));
      // Claude Code records a prompt after PAL dispatched it, on the same clock: an earlier prompt is another turn's.
      if (p.since !== undefined && Number.isFinite(at) && at >= p.since) recorded = true;
      if (p.marker && text.includes(p.marker)) marker = true;
    }
    return { recorded, marker };
  } catch { return undefined; }
}

/**
 * Whether this computer's locale writes a 12-hour clock, read as the desktop interface (Qt) reads it: LC_ALL, then
 * LC_TIME, then LANG; the C and POSIX locales are 24-hour. The toast then shows the time as the conversation does.
 */
export function systemTwelveHours(env: NodeJS.ProcessEnv = process.env) {
  const raw = env.LC_ALL || env.LC_TIME || env.LANG || '', tag = raw.split('.')[0].split('@')[0].replace(/_/g, '-');
  if (!tag || tag === 'C' || tag === 'POSIX') return false;
  try { return /^h1[12]$/.test(new Intl.DateTimeFormat(tag, { hour: 'numeric' }).resolvedOptions().hourCycle || ''); } catch { return false; }
}

// ——— The scheduler ———

type Cancel = 'user' | 'stopped' | 'setting' | 'turn' | 'deleted' | 'changed' | 'owner' | 'power' | 'failed' | 'restart';
class ResumeCancelled extends Error { code = 'RESUME_CANCELLED' as const; }
const cancelled = (message: string) => new ResumeCancelled(message);
export const isResumeCancelled = (error: unknown) => (error as { code?: string })?.code === 'RESUME_CANCELLED';

export class QuotaResume {
  private core: Core;
  /** The wall clock, in UTC milliseconds. Every deadline is compared with it, each second, so sleep is caught up. */
  now: () => number = () => Date.now();
  /** Conversations with a wait and when each falls due; rebuilt from the store when the broker starts. */
  private due = new Map<string, number>();
  private dispatching = new Set<string>();
  private reconciling = new Set<string>();
  private started = false;
  private stopped = false;
  /** Codex's history check, replaceable in tests. */
  codexHistory?: (cwd: string, threadId: string, marker: string) => Promise<boolean | undefined>;
  /** AntiGravity's history check, replaceable in tests (F-05). */
  antigravityHistory?: (cwd: string, nativeId: string, marker?: string, claimedAt?: number) => Promise<boolean | undefined>;
  constructor(core: Core) { this.core = core; }

  private session(id: string) { try { return this.core.store.findSession(id); } catch { return undefined; } }
  pending(id: string) { const wait = this.session(id)?.quotaWait; return !!wait && wait.state !== 'running'; }
  /** The wait a turn continues, while that turn is one of its attempts. */
  attemptOf(session: Session) { const wait = session.quotaWait; return wait && wait.attemptTurnId && wait.attemptTurnId === session.turnId ? wait : undefined; }

  /** Broker start, before anything else uses the store: every recorded wait is put in a state that is safe to resume. */
  recover() {
    for (const s of this.core.store.sessions()) {
      const wait = s.quotaWait;
      if (!wait) continue;
      if (wait.state === 'running') {
        // The continuation was accepted and ran when PAL stopped: an ordinary interrupted turn now.
        this.core.store.saveSession({ ...s, quotaWait: undefined });
      } else if (wait.v !== 1 || !this.core.settings.autoResume || s.mode !== 'managed') {
        this.core.store.saveSession({ ...s, status: busy(s) ? 'interrupted' : s.status, quotaWait: undefined, error: `Automatic resume cancelled. Send a message to continue once ${label(wait.provider)}’s usage limit resets.` });
      } else if (wait.state === 'dispatched' || wait.state === 'reconciling') {
        this.core.store.saveSession({ ...s, status: 'interrupted', error: undefined, quotaWait: { ...wait, state: 'reconciling' } });
      } else {
        // Waiting, or claimed before anything left the broker: nothing reached the provider, so it may simply go again.
        const next: QuotaWait = wait.state === 'claimed' ? { ...wait, state: 'waiting', attemptId: undefined, attemptTurnId: undefined, claimedAt: undefined } : wait;
        this.core.store.saveSession({ ...s, status: 'interrupted', error: undefined, quotaWait: next });
      }
    }
  }
  /**
   * Begins resuming: broker/main.ts calls it once the phone gateway can answer authority checks, and otherwise the
   * first tick does (one second after the broker starts), so any broker resumes its waits without a client.
   */
  start() {
    if (this.started || this.stopped) return;
    this.started = true;
    for (const s of this.core.store.sessions()) {
      const wait = s.quotaWait;
      if (wait?.state === 'waiting') this.due.set(s.id, wait.dueAt);
      else if (wait?.state === 'reconciling') void this.reconcile(s.id);
    }
    this.tick();
  }
  /** Shutdown: nothing more is taken. Records stay as they are for the next start. */
  close() { this.stopped = true; this.due.clear(); }
  forget(id: string) { this.due.delete(id); }
  /** Each second (Core.checkTimers): every wait whose time has come is taken once. */
  tick() {
    const core = this.core;
    if (this.stopped || core.closed) return;
    if (!this.started) { this.start(); return; }
    if (core.recovery.pending || !core.acceptingMutations || !this.due.size) return;
    const now = this.now();
    for (const [id, dueAt] of [...this.due]) if (dueAt <= now) void this.attempt(id).catch(() => {});
  }

  /**
   * Core.event: the turn ended at a usage limit. Returns the wait to record with the paused state, or the text of
   * the failure to show instead (automatic resume off, a limit PAL does not wait out, too many attempts).
   */
  schedule(session: Session, outcome: QuotaOutcome, origin?: { turnId?: string; messageId?: string; textLength?: number; attachmentIds?: string[]; images?: string[]; startedAt?: number }): { wait: QuotaWait } | { error: string } {
    const who = label(session.provider), now = this.now(), said = outcome.message?.trim() ? ` ${who} said: ${outcome.message.trim().slice(0, 500)}` : '';
    if (!this.core.settings.autoResume) return { error: `${who} usage limit reached. Automatic resume is off in Settings › Application; send a message to continue after the limit resets.${said}` };
    const previous = this.attemptOf(session);
    const plan = quotaDeadline(outcome, previous, now);
    if ('refused' in plan) return { error: `${who} usage limit reached; PAL did not schedule a resume because ${plan.refused}. Send a message to continue when you are ready.${said}` };
    const common = { windows: outcome.windows, window: plan.window, rejectedAt: now, resetAt: plan.resetAt, dueAt: plan.dueAt, estimated: plan.estimated, backoff: plan.backoff, rejections: plan.rejections,
      state: 'waiting' as const, attemptId: undefined, attemptTurnId: undefined, claimedAt: undefined, dispatchedAt: undefined, acceptedAt: undefined, message: outcome.message?.slice(0, 1000) };
    if (previous) {
      // A continuation refused again: the same wait, with the new deadline. Once the request is in the provider's
      // history it stays there; a continuation that carried the request (re-sent, or quoted) is checked again.
      const recorded = previous.recorded === true || outcome.recorded === true ? true : session.provider === 'claude' ? null : true;
      return { wait: { ...previous, ...common, nativeId: session.nativeId ?? previous.nativeId, recorded } };
    }
    const sameTurn = origin && origin.turnId === session.turnId ? origin : undefined, message = sameTurn?.messageId ? this.core.store.messageById(sameTurn.messageId) : undefined;
    return { wait: { v: 1, id: randomUUID(), provider: session.provider, nativeId: session.nativeId, cwd: session.cwd, model: session.model, ...(session.effort ? { effort: session.effort } : {}),
      ...(session.connectionId ? { connectionId: session.connectionId } : {}), ...(session.remote ? { remote: structuredClone(session.remote) } : {}),
      turnId: session.turnId, messageId: sameTurn?.messageId, ...(message?.revision ? { messageRevision: message.revision } : {}), ...(sameTurn?.textLength !== undefined ? { textLength: sameTurn.textLength } : {}),
      ...(sameTurn?.attachmentIds?.length ? { attachmentIds: [...sameTurn.attachmentIds] } : {}),
      ...(sameTurn?.images?.length ? { images: [...sameTurn.images] } : {}), ...(sameTurn?.startedAt ? { startedAt: sameTurn.startedAt } : {}),
      // Without a native session there is no history to continue: the request itself goes once. A provider that
      // confirmed the input is in its history is continued; Claude's transcript decides when its stream did not say.
      recorded: !session.nativeId ? false : outcome.recorded === true ? true : !outcome.acknowledged ? false : session.provider === 'claude' ? null : true,
      ...common, attempts: 0 } };
  }
  /** After the pause is recorded: index it, and check Claude Code's transcript for whether the request arrived. */
  paused(id: string, wait: QuotaWait) {
    if (wait.state === 'waiting') this.due.set(id, wait.dueAt);
    if (wait.recorded === null && wait.provider === 'claude' && wait.nativeId) void this.verifyRecorded(id, wait.id).catch(() => {});
  }
  private async verifyRecorded(id: string, waitId: string) {
    const wait = this.session(id)?.quotaWait;
    if (!wait || wait.id !== waitId || wait.recorded !== null || !wait.nativeId) return;
    const history = await claudeHistory(wait.cwd, wait.nativeId, { since: wait.startedAt ?? wait.rejectedAt - 3_600_000 });
    const current = this.session(id);
    if (!history || this.core.closed || current?.quotaWait?.id !== waitId || current.quotaWait.recorded !== null) return;
    this.core.updateSession(id, { quotaWait: { ...current.quotaWait, recorded: history.recorded } });
  }

  /**
   * Ends a wait, at once. A dispatch in flight finds the record gone at its next check and stops before anything
   * leaves the broker. `text` replaces the conversation's message; undefined keeps the reason's default.
   */
  cancel(id: string, reason: Cancel, text?: string): boolean {
    const s = this.session(id), wait = s?.quotaWait;
    this.due.delete(id);
    if (!s || !wait) return false;
    const who = label(wait.provider);
    const message = text ?? ({
      user: `Automatic resume cancelled. Send a message to continue once ${who}’s usage limit resets.`,
      stopped: `Automatic resume cancelled. Send a message to continue once ${who}’s usage limit resets.`,
      setting: `Automatic resume is off. Send a message to continue once ${who}’s usage limit resets.`,
      power: 'Automatic resume cancelled: power access ended.',
      changed: 'Automatic resume cancelled: this conversation’s provider, model or native session changed. Send a message to continue.',
      owner: 'Automatic resume cancelled: control of this conversation changed. Send a message to continue.',
      failed: 'Automatic resume could not start.',
      restart: 'Automatic resume cancelled after PAL restarted.',
      turn: undefined, deleted: undefined,
    } as Record<Cancel, string | undefined>)[reason];
    const active = busy(s) && !!this.attemptOf(s);
    this.core.updateSession(id, { quotaWait: undefined, ...(!busy(s) && message !== undefined ? { error: message } : {}) });
    // The paused turn never finished: its workflow result and a delegating parent's update are due now.
    if (!active && reason !== 'turn' && reason !== 'deleted') {
      const current = this.core.store.session(id);
      this.core.workflows.finish(id);
      this.core.workflows.observeResult(current, undefined, 'interrupted');
      if (current.parentId) this.core.pings.resolve(current, current);
    }
    if (reason !== 'deleted') this.core.pings.kick(id);
    return true;
  }
  cancelAll(reason: Cancel) { for (const s of this.core.store.sessions()) if (s.quotaWait) this.cancel(s.id, reason); }
  /** After a change to the conversation (its model, account or who controls it): a wait it no longer matches ends now. */
  recheck(id: string) {
    const s = this.session(id), wait = s?.quotaWait;
    if (!s || !wait || wait.state !== 'waiting') return;
    const refusal = this.refusal(s, wait);
    if (refusal) this.cancel(id, refusal.reason, refusal.text);
  }

  /** Why this wait cannot be continued now, checked before it is taken and before every step that can send. */
  private refusal(s: Session, wait: QuotaWait): { reason: Cancel; text?: string } | undefined {
    if (!this.core.settings.autoResume) return { reason: 'setting' };
    if (s.mode !== 'managed' || s.provider !== wait.provider || s.cwd !== wait.cwd || (wait.nativeId !== null && s.nativeId !== wait.nativeId)
      || (s.model || '') !== (wait.model || '') || (s.effort || '') !== (wait.effort || '') || (s.connectionId || '') !== (wait.connectionId || '')) return { reason: 'changed' };
    if (JSON.stringify(s.remote ?? null) !== JSON.stringify(wait.remote ?? null)) return { reason: 'owner' };
    // A phone-started task continues only while that phone keeps its access; the dispatch path checks the rest again.
    if (wait.remote && (lapsed(wait.remote) || !this.core.remoteAuthority?.(wait.remote, s)))
      return { reason: 'owner', text: 'Automatic resume cancelled: the phone that started this task no longer has access to this conversation. Send a message to continue.' };
    return undefined;
  }

  private async attempt(id: string) {
    const core = this.core;
    if (this.dispatching.has(id) || this.reconciling.has(id)) return;
    const s = this.session(id), wait = s?.quotaWait;
    if (!s || !wait || wait.state !== 'waiting') { this.due.delete(id); return; }
    if (wait.dueAt > this.now()) { this.due.set(id, wait.dueAt); return; }
    // Someone else holds the conversation (a turn the person started cancels the wait when it begins).
    if (core.sending.has(id) || core.preparations.has(id) || core.stopping.has(id) || core.deleting.has(id) || busy(s)) return;
    const refusal = this.refusal(s, wait);
    if (refusal) { this.cancel(id, refusal.reason, refusal.text); return; }
    // The claim is one synchronous write: a second timer, client or restart finds it taken.
    const claimed: QuotaWait = { ...wait, state: 'claimed', attemptId: randomUUID(), attemptTurnId: randomUUID(), attempts: wait.attempts + 1, claimedAt: this.now() };
    core.updateSession(id, { quotaWait: claimed });
    this.due.delete(id);
    this.dispatching.add(id);
    core.sending.add(id);
    try { await this.dispatch(id, claimed); }
    finally {
      this.dispatching.delete(id); core.sending.delete(id);
      if (!core.closed) { core.sendQueue.kick(id); core.pings.kick(id); }
    }
  }
  /** The current record when it is still this attempt's; anything else means the attempt was overtaken. */
  private check(id: string, attempt: QuotaWait) {
    const core = this.core;
    if (core.closed) throw cancelled('PAL is shutting down');
    const s = this.session(id), wait = s?.quotaWait;
    if (!s || !wait || wait.id !== attempt.id || wait.attemptId !== attempt.attemptId || (wait.state !== 'claimed' && wait.state !== 'dispatched')) throw cancelled('Automatic resume was cancelled before PAL sent the continuation.');
    const refusal = this.refusal(s, wait);
    if (refusal) { this.cancel(id, refusal.reason, refusal.text); throw cancelled('Automatic resume was cancelled before PAL sent the continuation.'); }
    return wait;
  }
  private async delivery(id: string, wait: QuotaWait): Promise<{ delivery: ContinuationDelivery; text: string; attachmentIds?: string[]; images?: string[] }> {
    let recorded = wait.recorded;
    if (recorded === null && wait.provider === 'claude' && wait.nativeId) {
      const history = await claudeHistory(wait.cwd, wait.nativeId, { since: wait.startedAt ?? wait.rejectedAt - 3_600_000 });
      if (history) recorded = history.recorded;
    }
    // PAL's own record of the request: the person's words at the start of their row, while the row is as it was
    // when the turn paused (an edit or a memory erasure changes its revision).
    const original = wait.messageId ? this.core.store.messageById(wait.messageId) : undefined;
    const intact = !!original && original.sessionId === id && original.role === 'user' && (!original.kind || original.kind === 'text') && (wait.messageRevision === undefined || original.revision === wait.messageRevision);
    const request = intact ? original!.text.slice(0, wait.textLength ?? original!.text.length) : undefined;
    if (recorded === true && wait.nativeId) return { delivery: 'continue', text: continuationPrompt(wait.provider, wait.attemptId!) };
    if (recorded === false || !wait.nativeId) {
      if (!request?.trim()) throw new Error('PAL no longer has the message that started this task as it was sent, so it will not send it again by itself. Send it again to continue.');
      // The message goes once more with the files it had, each checked again by the ordinary dispatch path.
      let attachmentIds: string[] | undefined;
      if (wait.attachmentIds?.length) {
        try { attachmentIds = this.core.attachments.resolve(id, wait.attachmentIds).map(a => a.id); }
        catch { throw new Error('The files attached to the message that started this task are no longer available. Send it again with them.'); }
      }
      for (const path of wait.images || []) if (!await stat(path).then(info => info.isFile(), () => false)) throw new Error('An image attached to the message that started this task is no longer available. Send it again with it.');
      return { delivery: 'original', text: request, ...(attachmentIds?.length ? { attachmentIds } : {}), ...(wait.images?.length ? { images: wait.images } : {}) };
    }
    return { delivery: 'reference', text: continuationPrompt(wait.provider, wait.attemptId!, request) };
  }
  private async dispatch(id: string, attempt: QuotaWait) {
    const core = this.core;
    try {
      this.check(id, attempt);
      const content = await this.delivery(id, attempt);
      this.check(id, attempt);
      await core.sendTurn({ id, text: content.text, turnId: attempt.attemptTurnId, ...(content.attachmentIds ? { attachmentIds: content.attachmentIds } : {}), ...(content.images ? { images: content.images } : {}),
        continuation: { waitId: attempt.id, attemptId: attempt.attemptId, delivery: content.delivery, summary: continuationSummary(attempt.provider, content.delivery, attempt.attempts) } },
        () => { this.check(id, attempt); });
    } catch (error) {
      if (core.closed) return;
      const current = this.session(id)?.quotaWait;
      // Overtaken (Stop, a cancel, the setting, a new turn): whoever overtook it already ended the wait.
      if (!current || current.attemptId !== attempt.attemptId) return;
      const reason = error instanceof Error ? error.message : String(error);
      this.cancel(id, 'failed', `Automatic resume could not start: ${reason}`);
    }
  }
  /** Core.prepareTurn: the continuation left the broker. Its PAL-authored row joins the transcript now. */
  dispatched(id: string, continuation: { attemptId: string; summary: string }, messageId: string, timing?: Message['timing']) {
    const s = this.session(id), wait = s?.quotaWait;
    if (!s || !wait || wait.attemptId !== continuation.attemptId) return;
    this.core.updateSession(id, { quotaWait: { ...wait, state: 'dispatched', dispatchedAt: this.now() } });
    this.core.putMessage({ id: messageId, sessionId: id, role: 'user', kind: 'continuation', text: continuation.summary, time: Date.now(), ...(timing ? { timing } : {}) });
  }
  /** Core.prepareTurn: the provider accepted the continuation. */
  accepted(id: string, attemptId: string) {
    const s = this.session(id), wait = s?.quotaWait;
    if (!s || !wait || wait.attemptId !== attemptId) return;
    this.core.updateSession(id, { quotaWait: { ...wait, state: 'running', acceptedAt: this.now() } });
  }

  /** After a restart while a continuation was being handed over: ask the provider's history whether it arrived. */
  private async reconcile(id: string) {
    const core = this.core;
    if (this.reconciling.has(id)) return;
    this.reconciling.add(id);
    try {
      const s = this.session(id), wait = s?.quotaWait;
      if (!s || !wait || wait.state !== 'reconciling') return;
      const marker = wait.attemptId ? continuationMarker(wait.attemptId) : undefined;
      let arrived: boolean | undefined;
      // Claude: the continuation's marker, or any prompt recorded since the attempt was taken (a re-sent original
      // message carries no marker). Codex: the marker in the thread's turns.
      if (wait.nativeId && wait.provider === 'claude') {
        const history = await claudeHistory(wait.cwd, wait.nativeId, { ...(wait.claimedAt ? { since: wait.claimedAt } : {}), ...(marker ? { marker } : {}) });
        arrived = history ? history.marker || (wait.claimedAt !== undefined && history.recorded) : undefined;
      }
      else if (marker && wait.nativeId && wait.provider === 'codex') arrived = await (this.codexHistory?.(wait.cwd, wait.nativeId, marker) ?? Promise.resolve(undefined)).catch(() => undefined);
      else if (wait.nativeId && wait.provider === 'antigravity') arrived = await (this.antigravityHistory?.(wait.cwd, wait.nativeId, marker, wait.claimedAt) ?? Promise.resolve(undefined)).catch(() => undefined);
      const current = this.session(id);
      if (core.closed || current?.quotaWait?.id !== wait.id || current.quotaWait.state !== 'reconciling') return;
      const who = label(wait.provider);
      if (arrived === false) {
        // It never reached the provider: the wait resumes and the attempt goes again.
        const next: QuotaWait = { ...current.quotaWait, state: 'waiting', attemptId: undefined, attemptTurnId: undefined, dueAt: Math.min(current.quotaWait.dueAt, this.now()) };
        core.updateSession(id, { quotaWait: next });
        this.due.set(id, next.dueAt);
        this.tick();
      } else if (arrived === true) this.cancel(id, 'restart', `PAL restarted while ${who} was continuing this task after its usage limit. The continuation reached ${who}, but PAL could not follow it to the end, so it did not send it again. Review the conversation, then send a message to continue.`);
      else this.cancel(id, 'restart', `PAL restarted while it was handing the continuation to ${who} and could not confirm whether it arrived, so it did not send it again. Review the conversation before you continue.`);
    } finally { this.reconciling.delete(id); }
  }

  /**
   * The words of the desktop notice, in this computer's zone, as the desktop shows the same time; each client
   * renders the wait's UTC instants in its own zone. The clock format follows Settings › Application.
   */
  noticeText(wait: QuotaWait) {
    const zone = knownZone(detectSystemZone()) || 'UTC', at = localTime(wait.dueAt, zone), today = localTime(this.now(), zone).date === at.date;
    const [hour, minute] = at.time.split(':').map(Number), format = this.core.settings.time.clockFormat;
    const twelve = format === '12h' || format === 'system' && systemTwelveHours();
    const clock = twelve ? `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}` : `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    return `${label(wait.provider)} usage limit reached · Resumes ${today ? 'at' : `${at.weekday} at`} ${clock}${wait.estimated ? ' (estimated)' : ''}`;
  }
}
