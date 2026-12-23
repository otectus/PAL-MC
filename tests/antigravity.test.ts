import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AntigravityAdapter, antigravityModels, antigravityPermissionPrompt } from '../broker/antigravity.ts';
import { Core } from '../broker/core.ts';
import { discoverProviderModels } from '../broker/models.ts';
import { orchestrate } from '../broker/orchestration.ts';
import { cliBypassArgs } from '../broker/permissions.ts';
import { antigravityLimit } from '../broker/quota.ts';
import { Store } from '../broker/store.ts';
import type { Session } from '../broker/types.ts';

// 1x1 valid PNG bytes
const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function fixture(t: any, extra: { temporary?: boolean; nativeId?: string | null; model?: string; effort?: string } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'pal-agy-'));
  const log = join(directory, 'acp.log');
  const old = process.env.PAL_ANTIGRAVITY_BIN;
  const oldLog = process.env.PAL_AGY_TEST_LOG;
  process.env.PAL_ANTIGRAVITY_BIN = resolve('tests/fixtures/antigravity.mjs');
  process.env.PAL_AGY_TEST_LOG = log;

  const session: Session = {
    id: 'agy',
    provider: 'antigravity',
    nativeId: extra.nativeId ?? null,
    title: 'Test',
    cwd: directory,
    mode: 'managed',
    status: 'idle',
    created: 0,
    updated: 0,
    draft: '',
    scroll: 0,
    model: extra.model ?? 'fixture-model',
    effort: extra.effort ?? 'high',
    ...(extra.temporary ? { temporary: true } : {}),
  };

  const events: any[] = [];
  const native: string[] = [];
  const approvals: any[] = [];
  let bypass = false;
  let nextChoice: any = { choice: 'allow' };
  let clockAllow = (_name: string, _args: Record<string, unknown>) => false;

  const adapter = new AntigravityAdapter(session, {
    token: 'test-token',
    event: e => events.push(e),
    native: id => native.push(id),
    approve: async req => {
      approvals.push(req);
      return typeof nextChoice === 'function' ? nextChoice(req) : nextChoice;
    },
    bypassCliPermissions: () => bypass,
    allowClockTool: (name, args) => clockAllow(name, args),
  });

  t.after(async () => {
    await adapter.close().catch(() => {});
    if (old === undefined) delete process.env.PAL_ANTIGRAVITY_BIN; else process.env.PAL_ANTIGRAVITY_BIN = old;
    if (oldLog === undefined) delete process.env.PAL_AGY_TEST_LOG; else process.env.PAL_AGY_TEST_LOG = oldLog;
    await rm(directory, { recursive: true, force: true });
  });

  return {
    adapter,
    session,
    events,
    native,
    approvals,
    log,
    directory,
    setBypass: (value = true) => { bypass = value; },
    setApproveResult: (value: any) => { nextChoice = value; },
    setClockAllow: (fn: (name: string, args: Record<string, unknown>) => boolean) => { clockAllow = fn; },
    readLog: async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)),
  };
}

test('AntiGravity ACP streams distinct replies, reuses persistent session, appends system prompt, injects PAL MCP, and honors CLI bypass', async t => {
  const f = await fixture(t);
  await f.adapter.send('hello');
  await f.adapter.task;
  assert.equal(f.events.at(-1).type, 'complete');
  assert.deepEqual(f.events.filter(e => e.type === 'message').map(e => e.text), ['Hello there', 'Finished']);
  assert.equal(f.native[0], 'fixture-conversation');

  const firstProcess = f.adapter.process;
  await f.adapter.send('again');
  await f.adapter.task;
  assert.equal(f.adapter.process, firstProcess, 'idle ACP process should be reused across turns');

  f.setBypass(true);
  await f.adapter.send('with bypass');
  await f.adapter.task;
  assert.notEqual(f.adapter.process, firstProcess, 'bypass toggle should relaunch ACP with bypass flag');

  const entries = await f.readLog();
  const argvs = entries.filter(e => e.argv).map(e => e.argv);
  assert.equal(argvs[0][0], 'acp');
  assert.ok(!argvs[0].includes('--dangerously-skip-permissions'));
  assert.ok(argvs[1].includes('--dangerously-skip-permissions'));

  const newSess = entries.find(e => e.method === 'session/new');
  assert.ok(newSess.params._meta?.antigravity?.systemPrompt?.append, 'systemPrompt.append should be sent on session/new');
  assert.equal(newSess.params.mcpServers[0].name, 'pal');
  assert.ok(newSess.params.mcpServers[0].env.some((e: any) => e.name === 'PAL_MCP_NO_APPROVE' && e.value === '1'));

  const resumeSess = entries.find(e => e.method === 'session/resume');
  assert.equal(resumeSess.params.sessionId, 'fixture-conversation');
});

test('AntiGravity omits PAL MCP servers for temporary conversations', async t => {
  const f = await fixture(t, { temporary: true });
  await f.adapter.send('hello');
  await f.adapter.task;
  const entries = await f.readLog();
  const newSess = entries.find(e => e.method === 'session/new');
  assert.deepEqual(newSess.params.mcpServers, []);
});

test('AntiGravity sends native image blocks via ACP and allows pasting images in Core', async t => {
  const f = await fixture(t);
  const imgPath = join(f.directory, 'pasted.png');
  await writeFile(imgPath, pngBytes);
  const badPath = join(f.directory, 'not-an-image.bin');
  await writeFile(badPath, Buffer.from('not-png'));

  await assert.rejects(() => f.adapter.preflight([badPath]), /Unsupported image attachment/);

  await f.adapter.send('describe this', [imgPath]);
  await f.adapter.task;
  assert.equal(f.events.at(-1).type, 'complete');
  assert.equal(f.events.filter(e => e.type === 'message').at(-1).text, 'Got 1 image(s): image/png');

  const entries = await f.readLog();
  const promptCall = entries.find(e => e.method === 'session/prompt');
  const imgBlock = promptCall.params.prompt.find((b: any) => b.type === 'image');
  assert.equal(imgBlock.mimeType, 'image/png');
  assert.equal(imgBlock.data, pngBytes.toString('base64'));

  // Full Core integration: attachments.import (paste) + core.send
  const coreDir = await mkdtemp(join(tmpdir(), 'pal-agy-img-core-'));
  const core = new Core(new Store(coreDir));
  t.after(async () => { await core.close(); await rm(coreDir, { recursive: true, force: true }); });
  await core.detect();
  assert.equal(core.capabilities.antigravity.available, true);
  assert.match(core.capabilities.antigravity.version, /ACP/);
  const session = await core.create({ provider: 'antigravity', cwd: f.directory, model: 'fixture-model', trusted: true });
  assert.equal(core.imageRefusal(session), '');
  const asset = await core.rpc('attachments.import', { sessionId: session.id, path: imgPath });
  assert.equal(asset.kind, 'image');
  await core.send({ id: session.id, text: 'what is in this image?', attachmentIds: [asset.id] });
  for (let i = 0; i < 100 && core.store.session(session.id).status !== 'idle'; i++) await new Promise(r => setTimeout(r, 20));
  const messages = core.store.messages(session.id);
  assert.ok(messages.some(m => m.role === 'assistant' && m.text.includes('Got 1 image(s): image/png')));
});

test('AntiGravity handles interactive session/request_permission and auto-approves valid PAL clock reads', async t => {
  const f = await fixture(t);
  f.setApproveResult({ choice: 'allow' });
  await f.adapter.send('ask-perm');
  await f.adapter.task;
  assert.equal(f.approvals.length, 1);
  assert.equal(f.approvals[0].kind, 'provider');
  assert.equal(f.approvals[0].title, 'Allow this command?');
  assert.match(f.approvals[0].detail, /echo approved/);
  assert.equal(f.events.filter(e => e.type === 'message').at(-1).text, 'perm:allow');

  f.approvals.length = 0;
  f.setApproveResult({ choice: 'deny' });
  await f.adapter.send('ask-perm');
  await f.adapter.task;
  assert.equal(f.events.filter(e => e.type === 'message').at(-1).text, 'perm:deny');

  // Clock tool auto-approval vs normal PAL MCP tool prompting
  f.approvals.length = 0;
  f.setClockAllow(name => name === 'mcp_pal_time_now');
  f.setApproveResult({ choice: 'deny' });
  await f.adapter.send('ask-clock');
  await f.adapter.task;
  assert.equal(f.approvals.length, 1, 'only mcp_pal_timer_start should prompt the user');
  assert.equal(f.approvals[0].kind, 'desktop');
  assert.equal(f.events.filter(e => e.type === 'message').at(-1).text, 'clock:allow,timer:deny');

  const mcpPrompt = antigravityPermissionPrompt({
    toolCall: { name: 'mcp_pal_script_run', args: { id: 's1' } },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
  });
  assert.equal(mcpPrompt.kind, 'cli');
});

test('AntiGravity catalog uses tab-separated CLI format and pins efforts cleanly', async t => {
  await fixture(t);
  const models = await discoverProviderModels('antigravity');
  assert.equal(models[0].id, 'fixture-model');
  assert.equal(models[0].displayName, 'Fixture Model');
  assert.deepEqual(models[0].inputModalities, ['text', 'image']);
  assert.deepEqual(antigravityModels('Fetching available models...\n'), []);

  const parsed = antigravityModels('gemini-3.1-pro-high\tGemini 3.1 Pro (High)\ngemini-3.1-pro-low\tGemini 3.1 Pro (Low)\ngpt-oss-120b-medium\tGPT-OSS 120B (Medium)\nclaude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)\n');
  assert.deepEqual(parsed.map(m => m.efforts.map(e => e.id)), [['high'], ['low'], ['medium'], ['low', 'medium', 'high']]);
  assert.deepEqual(parsed.map(m => m.defaultEffort), ['high', 'low', 'medium', '']);
  const xhigh = antigravityModels('gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\n');
  assert.deepEqual(xhigh[0].efforts.map(e => e.id), ['xhigh']);
  assert.equal(xhigh[0].efforts[0].displayName, 'Extra high');
  assert.equal(xhigh[0].defaultEffort, 'xhigh');
  assert.deepEqual(cliBypassArgs('antigravity'), ['--dangerously-skip-permissions']);
});

test('AntiGravity rejects saved conflicting effort before dispatch and accepts model default or matching effort', async t => {
  const f = await fixture(t, { model: 'gemini-4-neon-high', effort: 'medium' });
  let dispatched = false;
  await assert.rejects(f.adapter.send('hello', [], { onDispatched: () => { dispatched = true; } }), /selects high effort.*cannot use medium.*Open Model/);
  assert.equal(dispatched, false);
  assert.equal(f.adapter.process, undefined);
  assert.equal(f.events.length, 0);

  for (const effort of ['', 'high']) {
    f.session.effort = effort;
    await f.adapter.send('hello');
    await f.adapter.task;
    assert.equal(f.events.at(-1).type, 'complete');
  }
  const entries = await f.readLog();
  const setConfigs = entries.filter(e => e.method === 'session/set_config_option');
  assert.equal(setConfigs.length, 0, 'pinned-effort models should not override thought_level');
});

test('AntiGravity provider errors retain useful details, redact credentials, and tolerate missing details', async t => {
  const f = await fixture(t);
  await f.adapter.send('fail');
  await f.adapter.task;
  assert.equal(f.events.at(-1).type, 'error');
  assert.match(f.events.at(-1).text, /provider failure/);

  await f.adapter.send('fail-details');
  await f.adapter.task;
  assert.equal(f.events.at(-1).type, 'error');
  assert.match(f.events.at(-1).text, /model conflicts with effort/);
  assert.ok(!/test-secret|test-key|\x1b/.test(f.events.at(-1).text));

  await f.adapter.send('fail-empty');
  await f.adapter.task;
  assert.match(f.events.at(-1).text, /no error details/);
});

test('unconfirmed cleanup leaves retryable ownership and never silently drops process', async t => {
  const f = await fixture(t);
  await f.adapter.send('hello');
  await f.adapter.task;
  const child = f.adapter.process!;
  const stop = child.close.bind(child);
  const mock = t.mock.method(child, 'close', async () => { await stop(); throw new Error('fixture cleanup verification'); });
  await assert.rejects(f.adapter.close(), /fixture cleanup verification/);
  await assert.rejects(f.adapter.send('next'), /closed|previous AntiGravity process/);
  mock.mock.restore();
  await f.adapter.interrupt();
  assert.equal(f.adapter.process, undefined);
});

test('AntiGravity has no turn timer, stays active past ten minutes, and cancels cleanly via session/cancel', async t => {
  const f = await fixture(t);
  await f.adapter.send('hang', [], { onAccepted: () => {} });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.timers.tick(60 * 60 * 1000);
  assert.equal(f.events.some(e => e.type === 'error'), false);
  assert.ok(f.adapter.task);
  assert.ok(f.adapter.process);
  t.mock.timers.reset();
  await f.adapter.interrupt();
  assert.equal(f.events.at(-1).type, 'interrupted');
  assert.ok(f.adapter.process && !f.adapter.process.closed, 'session/cancel should preserve persistent ACP process');
});

test('AntiGravity tracks subagents, manage_subagents, normalized tool calls, and completes Core turns cleanly', async t => {
  const f = await fixture(t);
  await f.adapter.send('subagents');
  await f.adapter.task;
  assert.equal(f.events.at(-1).type, 'complete');
  assert.equal(f.events.some(e => e.type === 'activity' && e.text === 'delegating'), true);
  assert.equal(f.events.some(e => e.type === 'activity' && e.text === 'planning'), true);
  assert.equal(f.events.some(e => e.type === 'activity' && e.text === 'thinking'), true);
  const subA = f.events.filter(e => e.type === 'agent' && e.id === 'sub-a').map(e => e.data.status);
  const subB = f.events.filter(e => e.type === 'agent' && e.id === 'sub-b').map(e => e.data.status);
  assert.deepEqual(subA, ['running', 'closed']);
  assert.deepEqual(subB, ['running', 'completed']);
  const cmdEvents = f.events.filter(e => e.type === 'tool' && e.toolActivity?.name === 'run_command');
  assert.deepEqual(cmdEvents.map(e => e.toolActivity.status), ['started', 'completed']);
  assert.equal(cmdEvents[0].toolActivity.target, 'npm test');
  assert.equal(cmdEvents[1].toolActivity.durationMs, 250);
  assert.equal(cmdEvents[1].toolActivity.exitCode, 0);

  const coreDir = await mkdtemp(join(tmpdir(), 'pal-agy-core-'));
  const core = new Core(new Store(coreDir));
  t.after(async () => { await core.close(); await rm(coreDir, { recursive: true, force: true }); });
  await core.detect();
  assert.equal(core.capabilities.antigravity.subagents, true);
  const session = await core.create({ provider: 'antigravity', cwd: f.directory, model: 'fixture-model', trusted: true });
  await core.send({ id: session.id, text: 'subagents' });
  for (let i = 0; i < 100 && core.store.session(session.id).status !== 'idle'; i++) await new Promise(r => setTimeout(r, 20));
  const finished = core.store.session(session.id);
  assert.equal(finished.status, 'idle');
  assert.deepEqual((finished.agents || []).map(a => [a.id, a.name, a.status]), [['sub-a', 'Worker A', 'closed'], ['sub-b', 'Worker B', 'completed']]);
  const toolRow = core.store.messages(session.id).find(m => m.kind === 'tool' && m.toolActivity?.name === 'run_command');
  assert.equal(toolRow?.toolActivity?.target, 'npm test');
  assert.equal(toolRow?.toolActivity?.status, 'completed');
  assert.equal(toolRow?.toolActivity?.durationMs, 250);
  assert.equal(toolRow?.toolActivity?.exitCode, 0);
});

test('AntiGravity supports history import, native fork, terminal linking, and orchestration with delegation pings', async t => {
  const f = await fixture(t);
  process.env.PAL_AGY_TEST_HISTORY_CWD = f.directory;
  t.after(() => { delete process.env.PAL_AGY_TEST_HISTORY_CWD; });

  const coreDir = await mkdtemp(join(tmpdir(), 'pal-agy-full-'));
  const core = new Core(new Store(coreDir));
  t.after(async () => { await core.close(); await rm(coreDir, { recursive: true, force: true }); });
  await core.detect();

  const history = await core.rpc('session.history', { provider: 'antigravity' });
  assert.equal(history.length, 1);
  assert.equal(history[0].nativeId, 'hist-agy-1');
  assert.equal(history[0].cwd, f.directory);

  const imported = await core.create({ provider: 'antigravity', nativeId: history[0].nativeId, handoffConfirmed: true, cwd: history[0].cwd, title: history[0].title, trusted: true });
  const forked = await core.rpc('session.nativeFork', { id: imported.id });
  assert.equal(forked.provider, 'antigravity');
  assert.equal(forked.nativeId, 'hist-agy-1-fork');

  const linked = await core.rpc('session.link', { provider: 'antigravity', cwd: f.directory, pid: 12345, title: 'agy · terminal' });
  assert.equal(linked.mode, 'linked');

  // Orchestration + automatic delegation ping
  await core.updateSettings({ bypassCliPermissions: true, profile: 'broad', categories: ['providers'], delegationUpdates: true });
  core.modelLoader = async provider => provider === 'ollama'
    ? [{ id: 'llama', displayName: 'llama', description: '', efforts: [], defaultEffort: '', isDefault: true, capabilities: ['tools'] }]
    : [];
  await core.refreshProviderModels('ollama');
  const parent = await core.create({ provider: 'ollama', cwd: f.directory, model: 'llama', tools: true, trusted: true });
  const list = await orchestrate(core, parent.id, 'providers.list', {}, new AbortController().signal) as any[];
  assert.ok(list.some(p => p.provider === 'antigravity'));

  const started = await orchestrate(core, parent.id, 'sessions.start', { provider: 'antigravity', prompt: 'hello' }, new AbortController().signal) as any;
  assert.equal(started.provider, 'antigravity');
  core.updateSession(parent.id, { status: 'working' });
  for (let i = 0; i < 100 && core.store.session(started.id).status !== 'idle'; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(core.store.session(started.id).status, 'idle');
  const ready = core.pings.ready(parent.id);
  assert.equal(ready.length, 1);
  assert.equal(ready[0].provider, 'antigravity');
  core.updateSession(parent.id, { status: 'idle' });
});

test('AntiGravity quota parsing detects depleted buckets and emits quota event for auto-resume', async t => {
  const f = await fixture(t);
  const depletedJson = {
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9, reset_time: '2026-12-11T14:00:00Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0, reset_time: '2026-12-04T19:00:00Z' },
            ],
          },
        ],
      },
    },
  };
  const parsed = antigravityLimit(depletedJson, 'gemini-4-neon-high', 'RESOURCE_EXHAUSTED');
  assert.ok(parsed && 'windows' in parsed);
  assert.equal(parsed.windows.length, 1);
  assert.equal(parsed.windows[0].kind, 'five_hour');
  assert.equal(parsed.windows[0].resetAt, Date.parse('2026-12-04T19:00:00Z'));

  assert.deepEqual(antigravityLimit(undefined, 'gemini-4-neon-high', 'Spending limit reached'), { refused: 'a spending or credit limit was reached' });

  process.env.PAL_AGY_TEST_USAGE = JSON.stringify(depletedJson);
  t.after(() => { delete process.env.PAL_AGY_TEST_USAGE; });

  await f.adapter.send('quota');
  await f.adapter.task;
  const last = f.events.at(-1);
  assert.equal(last.type, 'quota');
  assert.equal(last.data.provider, 'antigravity');
  assert.equal(last.data.windows[0].kind, 'five_hour');
});

test('AntiGravity survives large multilingual/escaped run_command without crashing ACP or failing turn', async t => {
  const f = await fixture(t);
  const coreDir = await mkdtemp(join(tmpdir(), 'pal-agy-large-cmd-'));
  const core = new Core(new Store(coreDir));
  t.after(async () => { await core.close(); await rm(coreDir, { recursive: true, force: true }); });
  await core.detect();

  const session = await core.create({ provider: 'antigravity', cwd: f.directory, model: 'fixture-model', trusted: true });
  await core.send({ id: session.id, text: 'large-command' });
  for (let i = 0; i < 100 && ['starting', 'working', 'waiting', 'stopping'].includes(core.store.session(session.id).status); i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  const finished = core.store.session(session.id);
  assert.equal(finished.status, 'idle');
  assert.equal(finished.error, undefined);

  const messages = core.store.messages(session.id);
  assert.ok(messages.some(m => m.role === 'assistant' && m.text.includes('Large command done')));
  const cmdRow = messages.find(m => m.kind === 'tool' && m.toolActivity?.name === 'run_command');
  assert.equal(cmdRow?.toolActivity?.status, 'completed');
  assert.equal(cmdRow?.toolActivity?.exitCode, 0);

  const results = (await core.workflows.dispatch('results.list', { sessionId: session.id })) as any[];
  const obs = results.flatMap(r => r.observed || []).find((o: any) => o.name === 'Provider-reported command');
  assert.ok(obs, 'expected Provider-reported command observation');
  assert.equal(obs.exitCode, 0);
  assert.equal(typeof obs.args?.command, 'string');
  assert.ok(obs.args.command.length > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(obs.args)) <= 8_000);

  // Persistent ACP process remains alive for a follow-up turn.
  await core.send({ id: session.id, text: 'hello' });
  for (let i = 0; i < 100 && ['starting', 'working', 'waiting', 'stopping'].includes(core.store.session(session.id).status); i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  const followUp = core.store.session(session.id);
  assert.equal(followUp.status, 'idle');
  assert.equal(followUp.error, undefined);

  // Other non-observable metadata (e.g. out-of-range exit code) must not throw out of Core.event either.
  assert.doesNotThrow(() => core.event(session.id, { type: 'tool', id: 'bad-exit', text: 'cmd', data: { command: 'echo hi', exitCode: 100000 } }));
});
