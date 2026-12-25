/**
 * Automatic resume after a provider usage limit (broker/quota.ts). The policy and the provider signals are checked
 * as functions; everything else runs the real broker-to-adapter dispatch path (Core → ClaudeAdapter/CodexAdapter)
 * against the fake CLI in tests/fixtures/permissions-cli.mjs, with a temporary store and a clock the test moves.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
import { appendFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import net from 'node:net';
import { Core } from '../broker/core.ts';
import { Store } from '../broker/store.ts';
import { claudeLimit, claudeLimitText, claudeResetText, codexLimit, continuationMarker, quotaDeadline, quotaLimits, quotaView, systemTwelveHours, type QuotaWait } from '../broker/quota.ts';
import type { Hooks } from '../broker/providers.ts';
import type { RemoteExecution } from '../broker/execution.ts';

const hour = 3_600_000, minute = 60_000;
const fixtureCli = resolve('tests/fixtures/permissions-cli.mjs');

// ——— Policy and provider signals ———

test('Claude rate_limit_info: only a blocking rejection PAL may wait out becomes windows', () => {
  const reset = Math.floor(Date.now() / 1000) + 7200;
  assert.deepEqual(claudeLimit({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset }), { windows: [{ kind: 'five_hour', resetAt: reset * 1000, minutes: 300 }] });
  for (const status of ['allowed', 'allowed_warning']) assert.equal(claudeLimit({ status, rateLimitType: 'five_hour', resetsAt: reset }), undefined, status);
  assert.equal(claudeLimit({ status: 'rejected', isUsingOverage: true, resetsAt: reset }), undefined, 'paid extra usage carries the request');
  for (const info of [{ errorCode: 'credits_required' }, { rateLimitType: 'overage' }, { rateLimitType: 'seven_day_overage_included' }, { limitScope: 'group_pool' }, { memberSpendLimit: {} }, { dailyCapPaused: true }])
    assert.ok('refused' in (claudeLimit({ status: 'rejected', resetsAt: reset, rateLimitType: 'five_hour', ...info }) as object), JSON.stringify(info));
  // Every rejected window blocks: a later weekly reset outlasts the five-hour one.
  const both = claudeLimit({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset, unifiedWindows: { five_hour: { utilization: 1, resetsAt: reset, status: 'rejected' }, seven_day: { utilization: 1, resetsAt: reset + 3 * 86400, status: 'rejected' } } }) as any;
  assert.deepEqual(both.windows.map((w: any) => [w.kind, w.resetAt]), [['five_hour', reset * 1000], ['seven_day', (reset + 3 * 86400) * 1000]]);
  const warned = claudeLimit({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset, unifiedWindows: { seven_day: { utilization: .8, resetsAt: reset + 86400, status: 'allowed_warning' } } }) as any;
  assert.equal(warned.windows.length, 1, 'a window that is only warned does not block');
  assert.deepEqual((claudeLimit({ status: 'rejected' }) as any).windows, [{ kind: 'unknown', resetAt: undefined }]);
});

test('the Claude text fallback reads only the CLI’s own limit words, with a reset it can place', () => {
  const now = Date.UTC(2026, 10, 27, 18, 20); // 1:20 PM in New York
  assert.deepEqual(claudeLimitText('Claude AI usage limit reached|1764270000', now), [{ kind: 'unknown', resetAt: 1764270000000 }]);
  const named = claudeLimitText('You’ve hit your 5-hour limit · resets 3pm (America/New_York)', now)!;
  assert.equal(named[0].kind, 'five_hour'); assert.equal(named[0].resetAt, Date.UTC(2026, 10, 27, 20, 0));
  assert.equal(claudeLimitText("You've hit your session limit · resets 3:30pm (America/New_York)", now)![0].resetAt, Date.UTC(2026, 10, 27, 20, 30));
  assert.equal(claudeLimitText('5-hour limit reached ∙ resets 3pm', now, 'America/New_York')![0].resetAt, Date.UTC(2026, 10, 27, 20, 0));
  const weekly = claudeLimitText('You’ve hit your weekly limit · resets Dec 1, 9am (America/New_York)', now)!;
  assert.equal(weekly[0].kind, 'seven_day'); assert.equal(weekly[0].resetAt, Date.UTC(2026, 11, 1, 14, 0));
  // An identified window whose reset cannot be placed keeps its kind; the deadline policy estimates it.
  assert.deepEqual(claudeLimitText('You’ve hit your 5-hour limit', now), [{ kind: 'five_hour', minutes: 300, resetAt: undefined }]);
  assert.equal(claudeLimitText('You’ve hit your 5-hour limit · resets 11am (America/New_York)', now)![0].resetAt, undefined, 'a time beyond the window is not believed');
  for (const text of ['You’ve hit your monthly spend limit · /usage-credits to raise it', 'API Error: 429 rate limited, retry later', 'I will stop now because I hit your usage limit', 'Your org is out of usage · contact your admin'])
    assert.equal(claudeLimitText(text, now), undefined, text);
  assert.equal(claudeResetText('resets 3pm (Not/AZone)', now, 5 * hour, 'America/New_York'), Date.UTC(2026, 10, 27, 20, 0), 'an unknown zone falls back to the computer’s');
});

test('Codex windows: an exhausted window is blocking; credits and spend control are not waited out', () => {
  const reset = Math.floor(Date.now() / 1000) + 3600;
  assert.deepEqual(codexLimit([{ limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: reset }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: reset + 86400 } }]),
    { windows: [{ kind: 'five_hour', resetAt: reset * 1000, minutes: 300 }] });
  assert.deepEqual((codexLimit([{ primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: reset }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: reset + 86400 } }]) as any).windows.map((w: any) => w.kind), ['five_hour', 'weekly']);
  assert.deepEqual(codexLimit([{ primary: { usedPercent: 20 } }]), { windows: [] });
  for (const snapshot of [{ rateLimitReachedType: 'workspace_member_credits_depleted' }, { rateLimitReachedType: 'workspace_owner_usage_limit_reached' }, { spendControlReached: true }])
    assert.ok('refused' in codexLimit([snapshot]), JSON.stringify(snapshot));
});

test('the desktop notice reads the clock format from the locale as the interface does', () => {
  assert.equal(systemTwelveHours({ LANG: 'en_US.UTF-8' }), true);
  assert.equal(systemTwelveHours({ LANG: 'en_GB.UTF-8' }), false);
  assert.equal(systemTwelveHours({ LANG: 'en_US.UTF-8', LC_TIME: 'de_DE.UTF-8' }), false, 'LC_TIME before LANG');
  assert.equal(systemTwelveHours({ LC_ALL: 'en_US.UTF-8', LC_TIME: 'de_DE.UTF-8' }), true, 'LC_ALL first');
  for (const LANG of ['C', 'POSIX', 'C.UTF-8', '']) assert.equal(systemTwelveHours({ LANG }), false, LANG);
});

test('deadlines honour the reported reset, estimate an identified five-hour window, back off otherwise, and stop', () => {
  const now = Date.UTC(2026, 10, 27, 18, 20);
  const reported = quotaDeadline({ windows: [{ kind: 'five_hour', resetAt: now + 100 * minute }] }, undefined, now) as any;
  assert.equal(reported.resetAt, now + 100 * minute); assert.equal(reported.estimated, false); assert.equal(reported.dueAt, now + 100 * minute + quotaLimits.graceMs);
  const estimated = quotaDeadline({ windows: [{ kind: 'five_hour' }] }, undefined, now) as any;
  assert.equal(estimated.resetAt, now + 5 * hour); assert.equal(estimated.estimated, true);
  assert.equal((quotaDeadline({ windows: [{ kind: 'five_hour', resetAt: now - minute }] }, undefined, now) as any).resetAt, now + 5 * hour, 'a stale five-hour reset is no reset');
  const weekly = quotaDeadline({ windows: [{ kind: 'five_hour', resetAt: now + hour }, { kind: 'seven_day', resetAt: now + 3 * 24 * hour }] }, undefined, now) as any;
  assert.equal(weekly.resetAt, now + 3 * 24 * hour); assert.equal(weekly.window, 'seven_day');
  // Unknown windows and later estimates back off: 15 minutes, doubling, at most six hours.
  const first = quotaDeadline({ windows: [] }, undefined, now) as any;
  assert.equal(first.resetAt, now + 15 * minute); assert.equal(first.estimated, true);
  let previous = { rejections: first.rejections, estimated: true, backoff: first.backoff }, delays: number[] = [];
  for (let n = 0; n < 5; n++) { const next = quotaDeadline({ windows: [{ kind: 'five_hour' }] }, previous, now) as any; delays.push((next.resetAt - now) / minute); previous = { rejections: next.rejections, estimated: true, backoff: next.backoff }; }
  assert.deepEqual(delays, [30, 60, 120, 240, 360]);
  assert.match((quotaDeadline({ windows: [{ kind: 'seven_day', resetAt: now + 9 * 24 * hour }] }, undefined, now) as any).refused, /eight days/);
  assert.match((quotaDeadline({ windows: [] }, { rejections: quotaLimits.maxRejections, estimated: true, backoff: 3 }, now) as any).refused, /automatic attempts/);
  assert.equal((quotaDeadline({ windows: [{ kind: 'five_hour', resetAt: now + 20_000 }] }, undefined, now) as any).dueAt, now + quotaLimits.minGapMs, 'never sooner than a minute after a rejection');
});

test('the desktop says when a paused task resumes, in this computer’s zone and clock format', () => {
  const context: any = vm.createContext({});
  vm.runInContext(readFileSync(new URL('../qml/UsageLimit.js', import.meta.url), 'utf8').replace(/^\.pragma library\s*/, ''), context);
  const now = new Date(2026, 10, 27, 13, 20).getTime(), at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute, 30).getTime();
  const row = (wait: any) => ({ quotaWait: { provider: 'claude', state: 'waiting', estimated: false, ...wait } });
  assert.equal(context.line(row({ dueAt: at(27, 15) }), now, true), 'Claude Code usage limit reached · Resumes at 3:00 PM');
  assert.equal(context.line(row({ dueAt: at(27, 15), estimated: true }), now, true), 'Claude Code usage limit reached · Resumes at 3:00 PM (estimated)');
  assert.equal(context.line(row({ dueAt: at(27, 15) }), now, false), 'Claude Code usage limit reached · Resumes at 15:00');
  assert.equal(context.line(row({ dueAt: at(28, 9), provider: 'codex' }), now, true), 'Codex usage limit reached · Resumes tomorrow at 9:00 AM');
  assert.equal(context.line(row({ dueAt: at(30, 9) }), now, true), 'Claude Code usage limit reached · Resumes Monday at 9:00 AM');
  assert.equal(context.line(row({ dueAt: new Date(2026, 11, 8, 9).getTime() }), now, true), 'Claude Code usage limit reached · Resumes Dec 8 at 9:00 AM');
  assert.equal(context.line(row({ dueAt: at(27, 15), state: 'resuming' }), now, true), 'Claude Code usage limit reset · Continuing the task…');
  assert.equal(context.status(row({ dueAt: at(27, 15) }), now, true), 'usage limit · resumes 3:00 PM');
  assert.equal(context.line({ quotaWait: null }, now, true), '');
});

// ——— The broker with the fake CLI ———

async function until(check: () => unknown, timeout = 10000, label = 'condition') {
  const end = Date.now() + timeout;
  while (!check()) { if (Date.now() > end) throw new Error(label + ' timed out'); await new Promise(r => setTimeout(r, 10)); }
}
function withEnv(t: any, values: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
}
type Harness = Awaited<ReturnType<typeof harness>>;
async function harness(t: any, env: Record<string, string | undefined> = {}, reuse?: { directory: string; now: number }) {
  const directory = reuse?.directory ?? await mkdtemp(join(tmpdir(), 'pal-quota-')), project = join(directory, 'project');
  await mkdir(project, { recursive: true });
  const files = { log: join(directory, 'cli.jsonl'), state: join(directory, 'fixture-state.json'), effects: join(directory, 'side-effects'), config: join(directory, 'claude-config') };
  withEnv(t, { PAL_CLAUDE_BIN: fixtureCli, PAL_CODEX_BIN: fixtureCli, PAL_PERMISSION_TEST_LOG: files.log, PAL_FIXTURE_STATE: files.state, PAL_FIXTURE_SIDE_EFFECTS: files.effects,
    CLAUDE_CONFIG_DIR: files.config, PAL_FIXTURE_CLAUDE_SCENARIO: 'quota', PAL_FIXTURE_REJECT_RUNS: undefined, PAL_FIXTURE_RESETS: undefined, PAL_FIXTURE_LIMIT: undefined,
    PAL_FIXTURE_LIMIT_INFO: undefined, PAL_FIXTURE_LIMIT_TEXT: undefined, PAL_FIXTURE_EVENTS: undefined, PAL_FIXTURE_NO_TRANSCRIPT: undefined, PAL_FIXTURE_SESSION_ID: undefined,
    PAL_FIXTURE_CODEX_SCENARIO: undefined, PAL_FIXTURE_CODEX_LIMITS: undefined, PAL_FIXTURE_CODEX_UPDATE: undefined,
    PAL_FIXTURE_COMPLETE_RUNS: undefined, PAL_FIXTURE_UNRECORDED_RUNS: undefined, PAL_FIXTURE_NO_MESSAGE_UUID: undefined, ...env });
  const core = new Core(new Store(join(directory, 'state')));
  let now = reuse?.now ?? Date.now();
  core.quota.now = () => now;
  const notices: any[] = [];
  core.on('notice', notice => notices.push(notice));
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await core.close(); } };
  t.after(async () => { await close(); if (!reuse) await rm(directory, { recursive: true, force: true, maxRetries: 10 }).catch(() => {}); });
  const runs = async () => existsSync(files.log) ? (await readFile(files.log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.scenario || entry.codexScenario) : [];
  return {
    core, directory, project, files, notices, close,
    get now() { return now; },
    /** Moves the clock and lets one scheduler pass run, as the broker's one-second ticker would. */
    async advance(ms: number) { now += ms; core.quota.tick(); await new Promise(r => setTimeout(r, 20)); },
    runs, effects: async () => existsSync(files.effects) ? (await readFile(files.effects, 'utf8')).trim().split('\n').filter(Boolean) : [],
    async conversation(p: any = {}) { return core.create({ provider: 'claude', cwd: project, trusted: true, title: 'Quota task', ...p }); },
    session(id: string) { return core.store.session(id); },
    async idle(id: string, label = 'idle') { await until(() => { const s = core.store.findSession(id); return s && !['starting', 'working', 'waiting', 'stopping'].includes(s.status) && !(s.quotaWait && s.quotaWait.state !== 'waiting'); }, 10000, label); },
    async paused(id: string) { await until(() => core.store.findSession(id)?.quotaWait?.state === 'waiting', 10000, 'pause'); await until(() => !core.adapters.has(id), 5000, 'provider released'); },
  };
}
const resets = (...seconds: number[]) => JSON.stringify(seconds.map(Math.floor));

test('ACCEPTANCE: a Claude task stopped at its five-hour limit continues itself at the reset with one continuation and one side effect', async t => {
  const start = Date.now(), reset = start + 100 * minute;
  const h = await harness(t, { PAL_FIXTURE_RESETS: resets(reset / 1000) });
  const s = await h.conversation();
  await h.core.send({ id: s.id, text: 'Edit notes.txt, then run the checks.' });
  await h.paused(s.id);
  const paused = h.session(s.id), wait = paused.quotaWait!;
  assert.equal(paused.status, 'interrupted'); assert.equal(paused.error, undefined);
  assert.equal(wait.provider, 'claude'); assert.equal(wait.window, 'five_hour'); assert.equal(wait.estimated, false);
  assert.equal(wait.resetAt, Math.floor(reset / 1000) * 1000); assert.equal(wait.dueAt, wait.resetAt + quotaLimits.graceMs);
  assert.equal(wait.nativeId, paused.nativeId); assert.ok(paused.nativeId);
  await until(() => h.session(s.id).quotaWait?.recorded === true, 5000, 'transcript check');
  // The partial reply and the completed tool action stay; the CLI's limit words are a notice, not a reply.
  const before = h.core.store.messages(s.id);
  assert.ok(before.some(m => m.role === 'assistant' && m.text === 'Edited the file; running the checks next.'));
  assert.ok(before.some(m => m.role === 'tool' && m.toolActivity?.status === 'notice' && /5-hour limit/.test(m.text)));
  assert.ok(!before.some(m => m.role === 'assistant' && /hit your/.test(m.text)));
  // Waiting is not finishing: no completion notice, inbox entry or approval; the desktop notice names the resume time.
  assert.deepEqual(h.notices.map(n => n.kind), ['quota']);
  assert.match(h.notices[0].text, /^Claude Code usage limit reached · Resumes(?: [A-Z][a-z]+)? at \d{1,2}:\d{2}( [AP]M)?$/);
  assert.equal(h.core.completions.length, 0); assert.equal(h.core.approvals.size, 0);
  // Every client sees the same wait; the snapshot carries none of its authority or request references.
  const row = h.core.snapshot().sessions.find((r: any) => r.id === s.id) as any;
  assert.deepEqual(Object.keys(row.quotaWait).sort(), ['attempts', 'dueAt', 'estimated', 'id', 'provider', 'rejectedAt', 'resetAt', 'state', 'window']);
  assert.equal(row.quotaWait.state, 'waiting');
  // An unrelated draft typed while waiting is the person's and stays theirs.
  h.core.draft(s.id, 'Something else for later');
  const emitted: any[] = []; h.core.on('message', message => emitted.push(message));
  await h.advance(100 * minute - 5000);
  assert.equal((await h.runs()).length, 1, 'no early request');
  await h.advance(5000 + quotaLimits.graceMs);
  await h.idle(s.id);
  const runs = await h.runs(), done = h.session(s.id);
  assert.equal(runs.length, 2, 'exactly one continuation');
  assert.equal(runs[1].resumed, true); assert.equal(runs[1].session, runs[0].session, 'the same native session');
  assert.equal(runs[1].cwd, runs[0].cwd, 'its original working directory');
  assert.match(runs[1].input, /Continue the interrupted task from the last confirmed step\. Check the outcome of any unfinished action before repeating it\./);
  assert.ok(runs[1].input.includes('[pal-continuation '));
  assert.deepEqual(await h.effects(), ['edited'], 'one tool side effect');
  assert.equal(done.status, 'idle'); assert.equal(done.quotaWait, undefined); assert.equal(done.draft, 'Something else for later');
  const after = h.core.store.messages(s.id).slice(before.length);
  assert.deepEqual(after.filter(m => m.role === 'user').map(m => m.kind), ['continuation'], 'zero user input after the rejection');
  assert.ok(after.some(m => m.role === 'assistant' && m.text === 'Checked the edit; the task is finished.'));
  assert.equal(h.core.store.messages(s.id).filter(m => m.role === 'user' && !m.kind).length, 1, 'the person’s message once');
  assert.deepEqual(emitted.filter(m => m.role === 'user').map(m => m.kind), ['continuation'], 'no client ever saw the prompt as the person’s message');
  assert.deepEqual(h.notices.map(n => n.kind), ['quota', 'complete']);
});

test('without a usable reset, an identified five-hour limit resumes five hours after the rejection, marked estimated', async t => {
  const h = await harness(t);
  const s = await h.conversation();
  await h.core.send({ id: s.id, text: 'Do the task' });
  await h.paused(s.id);
  const wait = h.session(s.id).quotaWait!;
  assert.equal(wait.estimated, true); assert.equal(wait.window, 'five_hour'); assert.equal(wait.resetAt - wait.rejectedAt, 5 * hour);
  assert.match(h.notices[0].text, /\(estimated\)$/);
  assert.equal(quotaView(wait)!.estimated, true);
  await h.advance(5 * hour - minute);
  assert.equal((await h.runs()).length, 1);
  await h.advance(minute + quotaLimits.graceMs);
  await h.idle(s.id);
  assert.equal((await h.runs()).length, 2);
});

test('a weekly window that blocks too keeps the conversation waiting for the later reset', async t => {
  const start = Date.now(), soon = Math.floor((start + hour) / 1000), weekly = Math.floor((start + 3 * 24 * hour) / 1000);
  const h = await harness(t, { PAL_FIXTURE_RESETS: resets(soon), PAL_FIXTURE_LIMIT_INFO: JSON.stringify({ unifiedWindows: { five_hour: { utilization: 1, resetsAt: soon, status: 'rejected' }, seven_day: { utilization: 1, resetsAt: weekly, status: 'rejected' } } }) });
  const s = await h.conversation();
  await h.core.send({ id: s.id, text: 'Do the task' });
  await h.paused(s.id);
  assert.equal(h.session(s.id).quotaWait!.resetAt, weekly * 1000); assert.equal(h.session(s.id).quotaWait!.window, 'seven_day');
  await h.advance(2 * hour);
  assert.equal((await h.runs()).length, 1, 'the five-hour reset alone does not release it');
  await h.advance(3 * 24 * hour);
  await h.idle(s.id);
  assert.equal((await h.runs()).length, 2);
});

test('a continuation refused again updates the same wait; each deadline gets one attempt', async t => {
  const start = Date.now(), first = start + hour, second = start + 3 * hour;
  const h = await harness(t, { PAL_FIXTURE_REJECT_RUNS: '2', PAL_FIXTURE_RESETS: resets(first / 1000, second / 1000) });
  const s = await h.conversation();
  await h.core.send({ id: s.id, text: 'Do the task' });
  await h.paused(s.id);
  const id = h.session(s.id).quotaWait!.id;
  assert.equal((h.core.snapshot().sessions.find((r: any) => r.id === s.id) as any).quotaWait.dueAt, Math.floor(first / 1000) * 1000 + quotaLimits.graceMs);
  await h.advance(hour + quotaLimits.graceMs);
  await until(() => h.session(s.id).quotaWait?.state === 'waiting' && h.session(s.id).quotaWait!.rejections === 2, 10000, 'second rejection');
  const again = h.session(s.id).quotaWait!;
  assert.equal(again.id, id, 'the same logical turn'); assert.equal(again.attempts, 1); assert.equal(again.resetAt, Math.floor(second / 1000) * 1000);
  assert.equal((h.core.snapshot().sessions.find((r: any) => r.id === s.id) as any).quotaWait.dueAt, again.dueAt);
  for (let n = 0; n < 5; n++) await h.advance(10 * minute);
  assert.equal((await h.runs()).length, 2, 'one attempt per due deadline');
  await h.advance(2 * hour);
  await h.idle(s.id);
  const runs = await h.runs();
  assert.equal(runs.length, 3); assert.equal(new Set(runs.map(r => r.session)).size, 1);
  assert.deepEqual(await h.effects(), ['edited']);
  assert.equal(h.core.store.messages(s.id).filter(m => m.kind === 'continuation').length, 2);
  assert.equal((h.core.snapshot().sessions.find((r: any) => r.id === s.id) as any).quotaWait, null);
});

test('warnings, throttles, retries, purchases and ordinary errors never schedule a continuation', async t => {
  const reset = Math.floor((Date.now() + hour) / 1000);
  const cases: [string, Record<string, string>][] = [
    ['credits required', { PAL_FIXTURE_RESETS: resets(reset), PAL_FIXTURE_LIMIT_INFO: JSON.stringify({ errorCode: 'credits_required' }) }],
    ['a spend cap', { PAL_FIXTURE_RESETS: resets(reset), PAL_FIXTURE_LIMIT: 'overage' }],
    ['a generic 429', { PAL_FIXTURE_CLAUDE_SCENARIO: 'text', PAL_FIXTURE_LIMIT_TEXT: 'API Error: 429 Too many requests. Retry shortly.' }],
  ];
  for (const [name, env] of cases) {
    const h = await harness(t, env);
    const s = await h.conversation();
    await h.core.send({ id: s.id, text: 'Do the task' });
    await h.idle(s.id, name);
    assert.equal(h.session(s.id).status, 'error', name); assert.equal(h.session(s.id).quotaWait, undefined, name);
    await h.advance(6 * hour);
    assert.equal((await h.runs()).length, 1, name);
    await h.close();
  }
});

test('with automatic resume off, the limit is an ordinary failure that says how to continue', async t => {
  const h = await harness(t, { PAL_FIXTURE_RESETS: resets((Date.now() + hour) / 1000) });
  await h.core.updateSettings({ autoResume: false });
  const s = await h.conversation();
  await h.core.send({ id: s.id, text: 'Do the task' });
  await h.idle(s.id);
  assert.equal(h.session(s.id).status, 'error'); assert.equal(h.session(s.id).quotaWait, undefined);
  assert.match(h.session(s.id).error!, /Claude Code usage limit reached\. Automatic resume is off/);
  await h.advance(2 * hour);
  assert.equal((await h.runs()).length, 1);
});

test('repeated rejection events resolve into one outcome and one notice', async t => {
  const h = await harness(t, { PAL_FIXTURE_EVENTS: '4', PAL_FIXTURE_RESETS: resets((Date.now() + hour) / 1000) });
  const s = await h.conversation();
  await h.core.send({ id: s.id, text: 'Do the task' });
  await h.paused(s.id);
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(h.notices.map(n => n.kind), ['quota']);
  assert.equal(h.session(s.id).quotaWait!.rejections, 1);
});

test('the legacy limit text of an older Claude Code schedules from its own reset', async t => {
  const reset = Math.floor((Date.now() + 2 * hour) / 1000);
  const h = await harness(t, { PAL_FIXTURE_CLAUDE_SCENARIO: 'text', PAL_FIXTURE_LIMIT_TEXT: `Claude AI usage limit reached|${reset}` });
  const s = await h.conversation();
  await h.core.send({ id: s.id, text: 'Do the task' });
  await h.paused(s.id);
  assert.equal(h.session(s.id).quotaWait!.resetAt, reset * 1000); assert.equal(h.session(s.id).quotaWait!.estimated, false);
});

test('a restart before the reset keeps the wait; it resumes once, with no client connected', async t => {
  const reset = Date.now() + 2 * hour;
  // An older Claude Code that does not name the user message: PAL reads its transcript instead.
  const h1 = await harness(t, { PAL_FIXTURE_RESETS: resets(reset / 1000), PAL_FIXTURE_NO_MESSAGE_UUID: '1' });
  const s = await h1.conversation();
  await h1.core.send({ id: s.id, text: 'Do the task' });
  await h1.paused(s.id);
  assert.equal(h1.session(s.id).quotaWait?.state, 'waiting');
  await until(() => h1.session(s.id).quotaWait?.recorded === true, 5000, 'transcript check');
  await h1.close();
  const h2 = await harness(t, {}, { directory: h1.directory, now: h1.now + hour });
  h2.core.quota.start();
  assert.equal(h2.session(s.id).status, 'interrupted'); assert.equal(h2.session(s.id).quotaWait!.state, 'waiting');
  await h2.advance(0);
  assert.equal((await h2.runs()).length, 1);
  // The host slept through the reset: the first pass after waking sends it, once.
  await h2.advance(5 * hour);
  await h2.advance(0); await h2.advance(0);
  await h2.idle(s.id);
  assert.equal((await h2.runs()).length, 2);
  assert.equal(h2.session(s.id).status, 'idle');
});

async function interruptedDuringDispatch(t: any, state: 'claimed' | 'dispatched', transcript: 'with-marker' | 'resent-original' | 'without-marker' | 'missing') {
  const reset = Date.now() + hour;
  const h1 = await harness(t, { PAL_FIXTURE_RESETS: resets(reset / 1000) });
  const s = await h1.conversation();
  await h1.core.send({ id: s.id, text: 'Do the task' });
  await h1.paused(s.id);
  await until(() => h1.session(s.id).quotaWait?.recorded === true, 5000, 'transcript check');
  // The broker went away between taking the attempt (after the original run, on the wall clock) and recording the
  // provider's acceptance.
  const wait = h1.session(s.id).quotaWait!, attemptId = randomUUID(), claimedAt = Date.now() + 5000;
  h1.core.store.saveSession({ ...h1.session(s.id), status: 'starting', quotaWait: { ...wait, state, attemptId, attemptTurnId: randomUUID(), attempts: 1, claimedAt } });
  const nativeId = wait.nativeId!, folder = join(h1.files.config, 'projects', h1.session(s.id).cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  if (transcript === 'with-marker') await appendFile(join(folder, nativeId + '.jsonl'), JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'PAL automatic continuation ' + continuationMarker(attemptId) } }) + '\n');
  // A re-sent original message carries no marker: Claude recorded a prompt after the attempt was taken.
  if (transcript === 'resent-original') await appendFile(join(folder, nativeId + '.jsonl'), JSON.stringify({ type: 'user', timestamp: new Date(claimedAt + 1000).toISOString(), message: { role: 'user', content: 'Do the task' } }) + '\n');
  if (transcript === 'missing') await rm(h1.files.config, { recursive: true, force: true });
  await h1.close();
  // Read before the scheduler's first pass, which takes a due attempt at once.
  const h2 = await harness(t, {}, { directory: h1.directory, now: reset + hour });
  const recovered = structuredClone(h2.session(s.id));
  h2.core.quota.start();
  return { h: h2, s, recovered };
}
test('a crash after handing over the continuation is reconciled with Claude’s history before anything is sent again', async t => {
  await t.test('the continuation had arrived: not sent again, and the person is told', async t => {
    const { h, s } = await interruptedDuringDispatch(t, 'dispatched', 'with-marker');
    await until(() => !h.session(s.id).quotaWait, 5000, 'reconciled');
    await h.advance(hour);
    assert.equal((await h.runs()).length, 1, 'no duplicate send');
    assert.equal(h.session(s.id).status, 'interrupted'); assert.match(h.session(s.id).error!, /The continuation reached Claude Code/);
  });
  await t.test('a re-sent original message had arrived: not sent a second time', async t => {
    const { h, s } = await interruptedDuringDispatch(t, 'dispatched', 'resent-original');
    await until(() => !h.session(s.id).quotaWait, 5000, 'reconciled');
    await h.advance(hour);
    assert.equal((await h.runs()).length, 1, 'no duplicate send');
    assert.match(h.session(s.id).error!, /The continuation reached Claude Code/);
  });
  await t.test('it had not arrived: sent once', async t => {
    const { h, s } = await interruptedDuringDispatch(t, 'dispatched', 'without-marker');
    await until(() => h.session(s.id).quotaWait?.state === 'waiting', 5000, 'reconciled');
    await h.advance(0);
    await h.idle(s.id);
    assert.equal((await h.runs()).length, 2);
  });
  await t.test('it cannot be confirmed: nothing is sent and the uncertainty is shown', async t => {
    const { h, s } = await interruptedDuringDispatch(t, 'dispatched', 'missing');
    await until(() => !h.session(s.id).quotaWait, 5000, 'reconciled');
    await h.advance(hour);
    assert.equal((await h.runs()).length, 1);
    assert.match(h.session(s.id).error!, /could not confirm whether it arrived/);
  });
  await t.test('taken but never sent: it simply goes', async t => {
    const { h, s, recovered } = await interruptedDuringDispatch(t, 'claimed', 'without-marker');
    assert.equal(recovered.quotaWait!.state, 'waiting'); assert.equal(recovered.error, undefined); assert.equal(recovered.status, 'interrupted');
    await h.advance(0);
    await h.idle(s.id);
    assert.equal((await h.runs()).length, 2);
  });
});

test('a Codex crash during the hand-over is reconciled with the thread’s own turns', async t => {
  const reset = Math.floor((Date.now() + hour) / 1000);
  const limits = JSON.stringify({ limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: reset } });
  for (const arrived of [true, false]) {
    const h1 = await harness(t, { PAL_FIXTURE_CODEX_SCENARIO: 'quota', PAL_FIXTURE_CODEX_LIMITS: limits });
    const s = await h1.core.create({ provider: 'codex', cwd: h1.project, trusted: true, title: 'Codex reconcile' });
    await h1.core.send({ id: s.id, text: 'Do the task' });
    await h1.paused(s.id);
    const wait = h1.session(s.id).quotaWait!, attemptId = randomUUID();
    h1.core.store.saveSession({ ...h1.session(s.id), status: 'starting', quotaWait: { ...wait, state: 'dispatched', attemptId, attemptTurnId: randomUUID(), attempts: 1, claimedAt: h1.now, dispatchedAt: h1.now } });
    if (arrived) {
      const state = JSON.parse(await readFile(h1.files.state, 'utf8')), key = 'codex-turns:' + wait.nativeId;
      state[key] = [...state[key], 'PAL automatic continuation ' + continuationMarker(attemptId)];
      await (await import('node:fs/promises')).writeFile(h1.files.state, JSON.stringify(state));
    }
    await h1.close();
    const h2 = await harness(t, { PAL_FIXTURE_CODEX_SCENARIO: 'quota', PAL_FIXTURE_CODEX_LIMITS: limits }, { directory: h1.directory, now: reset * 1000 + hour });
    h2.core.quota.start();
    if (arrived) {
      await until(() => !h2.session(s.id).quotaWait, 20000, 'reconciled');
      assert.match(h2.session(s.id).error!, /The continuation reached Codex/);
      await h2.advance(hour);
      assert.equal((await h2.runs()).length, 1, 'not sent again');
    } else {
      await until(() => h2.session(s.id).status === 'idle', 20000, 'sent once');
      const runs = await h2.runs();
      assert.equal(runs.length, 2); assert.equal(runs[1].threadId, runs[0].threadId);
    }
    await h2.close();
  }
});

test('Stop, Cancel auto-resume, the setting, a manual message and deletion each win before dispatch, and stay won after a restart', async t => {
  const reset = Date.now() + hour;
  const actions: [string, (h: Harness, id: string) => Promise<unknown>][] = [
    ['stop', (h, id) => h.core.stop(id)],
    ['cancel', (h, id) => h.core.rpc('session.cancelResume', { id })],
    ['setting off', h => h.core.updateSettings({ autoResume: false })],
  ];
  for (const [name, act] of actions) {
    const h1 = await harness(t, { PAL_FIXTURE_RESETS: resets(reset / 1000) });
    const s = await h1.conversation();
    await h1.core.send({ id: s.id, text: 'Do the task' });
    await h1.paused(s.id);
    // The deadline has passed and a pass is due when the person acts: their action is applied first.
    h1.core.quota.now = () => reset + hour;
    await act(h1, s.id);
    h1.core.quota.tick(); await new Promise(r => setTimeout(r, 50));
    assert.equal(h1.session(s.id).quotaWait, undefined, name); assert.equal((await h1.runs()).length, 1, name);
    assert.match(h1.session(s.id).error!, /Automatic resume (cancelled|is off)/, name);
    if (name === 'setting off') {
      await h1.core.updateSettings({ autoResume: true });
      assert.equal(h1.session(s.id).quotaWait, undefined, 'turning it on again does not revive a cancelled wait');
    }
    await h1.close();
    const h2 = await harness(t, {}, { directory: h1.directory, now: reset + 2 * hour });
    h2.core.quota.start(); await h2.advance(hour);
    assert.equal(h2.session(s.id).quotaWait, undefined, name + ' after restart'); assert.equal((await h2.runs()).length, 1, name + ' after restart');
    await h2.close();
  }
  // A manual message is a newer turn: it replaces the continuation, and the person's own words go to the provider.
  const h = await harness(t, { PAL_FIXTURE_RESETS: resets(reset / 1000) });
  const s = await h.conversation();
  await h.core.send({ id: s.id, text: 'Do the task' });
  await h.paused(s.id);
  await h.core.send({ id: s.id, text: 'Please continue, and also update the changelog.' });
  await h.idle(s.id);
  await h.advance(3 * hour);
  const runs = await h.runs();
  assert.equal(runs.length, 2); assert.equal(runs[1].input.includes('[pal-continuation'), false);
  assert.equal(h.session(s.id).quotaWait, undefined);
  // Deleting a waiting conversation leaves nothing to send.
  const d = await h.conversation({ title: 'Deleted while waiting' });
  await h.core.send({ id: d.id, text: 'Do the task' });
  await h.paused(d.id);
  await h.core.deleteSession({ id: d.id, confirmed: true });
  await h.advance(3 * hour);
  assert.equal((await h.runs()).filter(r => r.session === runs[0].session).length, 2);
  assert.equal((await h.runs()).length, 3, 'only the deleted conversation’s first run');
});

test('Stop during the hand-over stops the continuation before it reaches the provider', async t => {
  const reset = Date.now() + hour;
  const h = await harness(t, { PAL_FIXTURE_RESETS: resets(reset / 1000) });
  const s = await h.conversation();
  await h.core.send({ id: s.id, text: 'Do the task' });
  await h.paused(s.id);
  // A slow provider start keeps the attempt in hand-over long enough to stop it there.
  const actual = h.core.factory;
  let release!: () => void; const gate = new Promise<void>(r => { release = r; });
  h.core.factory = (session, hooks) => { const adapter = actual(session, hooks); return { ...adapter, send: async (...args) => { await gate; return adapter.send(...args); }, interrupt: () => adapter.interrupt(), close: () => adapter.close() }; };
  await h.advance(hour + quotaLimits.graceMs);
  await until(() => h.session(s.id).status === 'starting', 5000, 'hand-over');
  const stopping = h.core.stop(s.id);
  release();
  await stopping;
  await h.idle(s.id);
  assert.equal((await h.runs()).length, 1, 'nothing reached the provider');
  assert.equal(h.session(s.id).quotaWait, undefined); assert.equal(h.session(s.id).status, 'interrupted');
  // No row for a continuation that never left: neither PAL's card nor its prompt as a message of the person's.
  const rows = h.core.store.messages(s.id).filter(m => m.role === 'user');
  assert.deepEqual(rows.map(m => [m.kind ?? 'text', m.text]), [['text', 'Do the task']]);
});

test('two waiting conversations in one folder each continue their own native session', async t => {
  const start = Date.now();
  const h = await harness(t, { PAL_FIXTURE_RESETS: resets((start + hour) / 1000) });
  const a = await h.conversation({ title: 'A' });
  await h.core.send({ id: a.id, text: 'Task A' });
  await h.paused(a.id);
  withEnv(t, { PAL_FIXTURE_RESETS: resets((start + 2 * hour) / 1000) });
  const b = await h.conversation({ title: 'B' });
  await h.core.send({ id: b.id, text: 'Task B' });
  await h.paused(b.id);
  assert.notEqual(h.session(a.id).nativeId, h.session(b.id).nativeId);
  await h.advance(hour + quotaLimits.graceMs);
  await h.idle(a.id);
  assert.equal(h.session(b.id).quotaWait?.state, 'waiting');
  await h.advance(hour);
  await h.idle(b.id);
  const runs = await h.runs();
  assert.equal(runs.length, 4);
  assert.deepEqual(runs.slice(2).map(r => r.session), [h.session(a.id).nativeId, h.session(b.id).nativeId]);
});

test('a delegated task paused at its limit waits on its parent’s card, continues, and reports back when it finishes', async t => {
  for (const ending of ['continued', 'cancelled'] as const) {
    const h = await harness(t, { PAL_FIXTURE_RESETS: resets((Date.now() + hour) / 1000) });
    const parent = await h.conversation({ title: 'Parent' }), child = await h.conversation({ title: 'Delegated task' });
    h.core.updateSession(child.id, { parentId: parent.id });
    const ping = h.core.pings.register(h.session(parent.id), h.session(child.id), 'sessions.start', { prompt: 'Do the delegated task' })!;
    const record = () => h.core.store.get<any[]>('pings:' + parent.id, []).find(p => p.id === ping.id);
    const card = () => h.session(parent.id).agents?.find(a => a.id === child.id);
    const rows = () => { h.core.flush(); return h.core.store.messages(parent.id).filter(m => m.kind === 'agent' && m.id.endsWith(':' + child.id)); };
    await h.core.send({ id: child.id, text: 'Do the delegated task' });
    await h.paused(child.id);
    assert.equal(card()?.status, 'waiting', ending); assert.equal(card()?.detail, 'Usage limit reached; continues after the reset');
    assert.equal(record()?.state, 'registered', 'the pause is not the end of the delegated turn');
    if (ending === 'continued') {
      await h.advance(hour + quotaLimits.graceMs);
      await h.idle(child.id);
      assert.equal(card()?.status, 'completed');
      assert.equal(record()?.outcome?.status, 'completed'); assert.equal(record()?.outcome?.reply, 'Checked the edit; the task is finished.');
    } else {
      await h.core.rpc('session.cancelResume', { id: child.id });
      assert.equal(record()?.outcome?.status, 'interrupted');
      assert.match(record()?.outcome?.error, /Automatic resume cancelled/);
    }
    assert.equal(rows().length, 1, 'the parent keeps one card for the logical turn');
    await h.close();
  }
});

test('a temporary conversation waits only in the volatile store and keeps no durable copy', async t => {
  const h = await harness(t, { PAL_FIXTURE_RESETS: resets((Date.now() + hour) / 1000) });
  const s = await h.conversation({ temporary: true, title: 'Private quota task' });
  await h.core.send({ id: s.id, text: 'Private task text' });
  await h.paused(s.id);
  assert.ok(h.core.store.temporary(s.id));
  const durable = new DatabaseSync(join(h.directory, 'state', 'pal.sqlite'), { readOnly: true });
  try {
    const rows = durable.prepare("SELECT data FROM sessions UNION ALL SELECT value FROM meta UNION ALL SELECT data FROM messages").all().map(r => String(Object.values(r)[0]));
    assert.equal(rows.some(text => text.includes(s.id) || text.includes('Private task text')), false);
  } finally { durable.close(); }
  await h.advance(hour + quotaLimits.graceMs);
  await h.idle(s.id);
  assert.equal(h.session(s.id).status, 'idle');
});

test('a phone-started task may continue while the phone is away, and not once its access is revoked or the desktop takes it back', async t => {
  for (const outcome of ['authorized', 'revoked', 'detached'] as const) {
    const revoked = outcome === 'revoked';
    const reset = Date.now() + hour;
    const h = await harness(t, { PAL_FIXTURE_RESETS: resets(reset / 1000) });
    let authorized = true;
    h.core.remoteAuthority = () => authorized;
    const execution: RemoteExecution = { deviceId: randomUUID(), projectId: randomUUID(), scopeVersion: '1', expiresAt: Date.now() + 24 * hour, role: 'limited', caps: ['chat.read', 'chat.write', 'providers.execute'], categories: [], scriptIds: [] };
    const s = await h.core.create({ provider: 'claude', cwd: h.project, trusted: true, title: 'Phone task' }, undefined, { remote: execution, effectivePolicy: 'restricted' });
    await h.core.sendRemote({ id: s.id, text: 'Do the task from the phone', expectedDraftRevision: '0', expectedConfigRevision: h.session(s.id).configRevision || '0', turnId: randomUUID() }, execution, undefined, undefined, () => {});
    await h.paused(s.id);
    assert.deepEqual(h.session(s.id).quotaWait!.remote, execution);
    assert.equal(h.session(s.id).quotaWait!.recorded, true, 'Claude named the recorded message');
    if (revoked) authorized = false;
    if (outcome === 'detached') {
      // Detaching the phone on the desktop ends the phone's pending continuation at once.
      await h.core.rpc('session.detachRemote', { id: s.id });
      assert.equal(h.session(s.id).quotaWait, undefined);
      assert.match(h.session(s.id).error!, /Automatic resume cancelled: control of this conversation changed/);
    }
    await h.advance(hour + quotaLimits.graceMs);
    await h.idle(s.id);
    const runs = await h.runs();
    if (outcome === 'detached') assert.equal(runs.length, 1, 'detached: nothing is sent for the phone');
    else if (!revoked) {
      assert.equal(runs.length, 2, 'authorized: it continues');
      assert.deepEqual(h.session(s.id).remote, execution, 'still the phone’s turn, never a desktop request');
      assert.ok((await readFile(h.files.log, 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.args).at(-1).args.includes('--restricted'));
    } else {
      assert.equal(runs.length, 1, 'revoked: it cannot launch');
      assert.equal(h.session(s.id).quotaWait, undefined); assert.match(h.session(s.id).error!, /the phone that started this task no longer has access/);
    }
    await h.close();
  }
});

test('a message the provider refused before recording it is sent once more, as the person wrote it, with its files', async t => {
  const reset = Date.now() + hour;
  // Run 1 finishes; run 2 is refused before Claude records its prompt; run 3 is the resume.
  const h = await harness(t, { PAL_FIXTURE_RESETS: resets(0, reset / 1000), PAL_FIXTURE_COMPLETE_RUNS: '[1,3]', PAL_FIXTURE_UNRECORDED_RUNS: '[2]' });
  const s = await h.conversation();
  await h.core.send({ id: s.id, text: 'First task' });
  await h.idle(s.id);
  const notes = join(h.project, 'notes.txt');
  await (await import('node:fs/promises')).writeFile(notes, 'Attached note contents');
  const asset = await h.core.rpc('attachments.import', { sessionId: s.id, path: notes });
  await h.core.send({ id: s.id, text: 'Second task', attachmentIds: [asset.id] });
  await h.paused(s.id);
  await until(() => h.session(s.id).quotaWait?.recorded === false, 5000, 'transcript check');
  await h.advance(hour + quotaLimits.graceMs);
  await h.idle(s.id);
  const runs = await h.runs();
  assert.equal(runs.length, 3);
  assert.ok(runs[2].input.startsWith('Second task'), 'the person’s own words, not a continuation request');
  assert.ok(runs[2].input.includes('Attached note contents'), 'with the file it had');
  assert.equal(runs[2].input.includes('Attached files:'), false, 'without the note PAL adds to the transcript row');
  assert.equal(runs[2].session, runs[1].session);
  const users = h.core.store.messages(s.id).filter(m => m.role === 'user');
  assert.deepEqual(users.map(m => m.kind ?? 'text'), ['text', 'text', 'continuation'], 'no duplicated bubble');
  assert.match(users[2].text, /had not recorded your message before the limit stopped it, so PAL sent it again/);
  assert.equal(h.session(s.id).status, 'idle');
});

test('a message changed since the pause is not sent again by itself', async t => {
  const h = await harness(t, { PAL_FIXTURE_RESETS: resets(0, (Date.now() + hour) / 1000), PAL_FIXTURE_COMPLETE_RUNS: '[1]', PAL_FIXTURE_UNRECORDED_RUNS: '[2]' });
  const s = await h.conversation();
  await h.core.send({ id: s.id, text: 'First task' });
  await h.idle(s.id);
  await h.core.send({ id: s.id, text: 'Second task' });
  await h.paused(s.id);
  await until(() => h.session(s.id).quotaWait?.recorded === false, 5000, 'transcript check');
  // A memory erasure scrubs the message after the pause.
  const row = h.core.store.messages(s.id).filter(m => m.role === 'user').at(-1)!;
  h.core.putMessage({ ...row, text: '[Content removed by memory erasure]' });
  await h.advance(hour + quotaLimits.graceMs);
  await h.idle(s.id);
  assert.equal((await h.runs()).length, 2, 'nothing sent');
  assert.equal(h.session(s.id).quotaWait, undefined);
  assert.match(h.session(s.id).error!, /will not send it again by itself/);
});

test('changing the model while waiting ends the pending continuation at once', async t => {
  const h = await harness(t, { PAL_FIXTURE_RESETS: resets((Date.now() + hour) / 1000) });
  h.core.capabilities = { claude: { available: true, modelsStatus: 'ready', models: ['fixture-a', 'fixture-b'].map((id, index) => ({ id, displayName: id, description: '', efforts: [], defaultEffort: '', isDefault: index === 0 })) } } as any;
  const s = await h.conversation({ model: 'fixture-a' });
  await h.core.send({ id: s.id, text: 'Do the task' });
  await h.paused(s.id);
  const configured = await h.core.configureSession({ id: s.id, model: 'fixture-b', expectedConfigRevision: h.session(s.id).configRevision });
  assert.equal(configured.quotaWait, undefined, 'the caller sees the ended wait');
  assert.equal(h.session(s.id).quotaWait, undefined);
  assert.match(h.session(s.id).error!, /provider, model or native session changed/);
  await h.advance(2 * hour);
  assert.equal((await h.runs()).length, 1);
});

test('PAL’s own monthly budget refuses a paid request before it starts: no usage-limit pause, no continuation', async t => {
  const h = await harness(t);
  await h.core.rpc('provider.credentials', { provider: 'openai', key: 'fixture-key' });
  const s = await h.core.create({ provider: 'openai', model: 'custom-model', cwd: h.project });
  h.core.usage.recordTurn(s.id, { schema: 1, turnId: 'spent', time: Date.now(), provider: 'openai', model: 'gpt-test', boundary: 'pal-managed', estimator: 'utf8-bytes/2', contextSize: null, rounds: 1, layers: [], unknown: [], reported: { inputTokens: 1_000_000, outputTokens: 0, source: 'openai' } } as any);
  h.core.usage.setPolicy({ expectedRevision: '0', prices: { 'openai:*': { input: 5, output: 15 } }, monthlyLimit: 1 });
  await assert.rejects(h.core.send({ id: s.id, text: 'Do a paid task' }), (error: any) => error.code === 'LIMIT_EXCEEDED');
  assert.equal(h.session(s.id).quotaWait, undefined); assert.equal(h.session(s.id).status, 'idle');
  await h.advance(6 * hour);
  assert.equal(h.session(s.id).quotaWait, undefined); assert.equal(h.notices.length, 0);
});

test('a Codex task stopped at its account’s usage limit continues on the same thread after the window resets', async t => {
  const reset = Math.floor((Date.now() + 2 * hour) / 1000);
  const limits = { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: reset }, secondary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: reset + 86400 } };
  for (const update of ['1', '0']) {
    const h = await harness(t, { PAL_FIXTURE_CODEX_SCENARIO: 'quota', PAL_FIXTURE_CODEX_LIMITS: JSON.stringify(limits), PAL_FIXTURE_CODEX_UPDATE: update });
    const s = await h.core.create({ provider: 'codex', cwd: h.project, trusted: true, title: 'Codex quota task' });
    await h.core.send({ id: s.id, text: 'Edit the file, then check it.' });
    await h.paused(s.id);
    const wait = h.session(s.id).quotaWait!;
    assert.equal(wait.window, 'five_hour', update); assert.equal(wait.resetAt, reset * 1000, update); assert.equal(wait.recorded, true);
    assert.equal(h.session(s.id).error, undefined);
    await h.advance(2 * hour + quotaLimits.graceMs);
    await h.idle(s.id);
    const runs = await h.runs();
    assert.equal(runs.length, 2, update); assert.equal(runs[1].threadId, runs[0].threadId);
    assert.match(runs[1].input, /Continue the interrupted task/);
    assert.deepEqual(await h.effects(), ['edited']);
    const resumed = (await readFile(h.files.log, 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(m => m.method === 'thread/resume');
    assert.equal(resumed.at(-1).params.threadId, runs[0].threadId, 'thread/resume targets the exact thread');
    assert.equal(h.session(s.id).status, 'idle');
    await h.close();
  }
});

test('existing preferences get automatic resume on, and the desktop and phone settings stay one value', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pal-quota-settings-'));
  const before = new Store(directory);
  before.set('settings', { assistantName: 'PAL', delegationUpdates: false });
  before.close();
  const core = new Core(new Store(directory));
  // Closed before its directory goes: closing writes memory files, which would otherwise be left behind.
  t.after(async () => { await core.close(); await rm(directory, { recursive: true, force: true, maxRetries: 10 }); });
  assert.equal(core.settings.autoResume, true, 'the default after an upgrade');
  assert.equal(core.settings.delegationUpdates, false, 'other choices are kept');
  await core.updateSettings({ expectedRevision: core.store.get('settingsRevision', '0'), autoResume: false });
  assert.equal((core.snapshot().settings as any).autoResume, false);
  await assert.rejects(core.updateSettings({ autoResume: 'yes' }), /Invalid autoResume/);
  await core.updateSettings({ autoResume: true });
  const after = new Store(directory);
  assert.equal(after.settings().autoResume, true);
  after.close();
});

test('a session shows waiting for its limit, which is not waiting for an approval', async t => {
  const h = await harness(t, { PAL_FIXTURE_RESETS: resets((Date.now() + hour) / 1000) });
  const s = await h.conversation();
  await h.core.send({ id: s.id, text: 'Do the task' });
  await h.paused(s.id);
  const row = h.core.snapshot().sessions.find((r: any) => r.id === s.id) as any;
  assert.equal(row.status, 'interrupted'); assert.equal(row.quotaWait.state, 'waiting');
  assert.equal(h.core.snapshot().approvals.length, 0);
  assert.equal(h.core.approvals.size, 0);
});

test('T18 (PAL-023) claudeResetText resolves wall times by exact calendar round-trip across DST gap, repeated fall-back hour, invalid dates and year rollover', () => {
  const horizon = 8 * 24 * 3_600_000;
  // 1) Spring-forward gap: 2026-03-08 05:20 UTC = 00:20 EST in America/New_York. 02:30 does not exist -> undefined (must NOT become 01:30!).
  const beforeGap = Date.UTC(2026, 2, 8, 5, 20, 0);
  assert.equal(claudeResetText('resets 2:30am (America/New_York)', beforeGap, horizon), undefined);
  assert.equal(claudeResetText('resets Mar 8, 2:30am (America/New_York)', beforeGap, horizon), undefined);

  // 2) Fall-back repeated hour: 2026-11-01 05:45 UTC = 01:45 EDT (first 01:30 at 05:30 UTC already passed; second 01:30 EST is 06:30 UTC!).
  const duringFallback = Date.UTC(2026, 10, 1, 5, 45, 0);
  assert.equal(claudeResetText('resets 1:30am (America/New_York)', duringFallback, horizon), Date.UTC(2026, 10, 1, 6, 30, 0));
  assert.equal(claudeResetText('resets Nov 1, 1:30am (America/New_York)', duringFallback, horizon), Date.UTC(2026, 10, 1, 6, 30, 0));
  // Earlier on 2026-11-01 at 05:10 UTC = 01:10 EDT: first 01:30 EDT is still upcoming at 05:30 UTC!
  assert.equal(claudeResetText('resets 1:30am (America/New_York)', Date.UTC(2026, 10, 1, 5, 10, 0), horizon), Date.UTC(2026, 10, 1, 5, 30, 0));

  // 3) Invalid calendar date rejected: February 30 must NEVER roll over to March 2!
  assert.equal(claudeResetText('resets Feb 30, 9am (America/New_York)', Date.UTC(2026, 1, 27, 12, 0, 0), horizon), undefined);
  assert.equal(claudeResetText('resets Feb 29, 9am (UTC)', Date.UTC(2026, 1, 27, 12, 0, 0), horizon), undefined);

  // 4) Ordinary reset, next-day passed reset, and December -> January year rollover still work.
  assert.equal(claudeResetText('resets 2:15pm (America/New_York)', Date.UTC(2026, 5, 10, 15, 0, 0), horizon), Date.UTC(2026, 5, 10, 18, 15, 0));
  assert.equal(claudeResetText('resets 9am (UTC)', Date.UTC(2026, 5, 10, 15, 0, 0), horizon), Date.UTC(2026, 5, 11, 9, 0, 0));
  assert.equal(claudeResetText('resets Jan 2, 9am (UTC)', Date.UTC(2026, 11, 31, 20, 0, 0), horizon), Date.UTC(2027, 0, 2, 9, 0, 0));
});
