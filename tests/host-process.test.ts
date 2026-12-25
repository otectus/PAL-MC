/** Reviews that must show everything, what a host command inherits, and when it has really ended: PAL-006, PAL-042, PAL-059. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { commandEnvironment, credentialValues, looksLikeCredential, runHostProgram, Scrubber, terminalEnvironment } from '../broker/execution/host.ts';
import { autoApprove, reviewable, reviewComplete } from '../broker/permissions.ts';
import { defaultSettings } from '../broker/types.ts';
import { TerminalService } from '../broker/terminal/service.ts';
import { call, skipWithoutHelper, workbenchFixture } from './fixtures/workbench.ts';

const canary = 'canary-value-0123456789';
const run = (command: string, more: object = {}) => runHostProgram({ argv: ['/bin/sh', '-c', command], cwd: '/tmp', env: { PATH: '/usr/bin:/bin' }, timeoutMs: 20_000, signal: new AbortController().signal, secrets: [], ...more });

test('PAL-006: a review that says it is incomplete is never allowed, by a person or automatically', () => {
  const settings = { ...defaultSettings, bypassCliPermissions: true, bypassComputerPermissions: true }, choices = ['allow', 'deny'];
  for (const kind of ['cli', 'provider', 'permissions', 'desktop', 'image'] as const) {
    assert.equal(autoApprove(settings, { kind, choices }), true, kind); assert.equal(autoApprove(settings, { kind, choices, fields: { reviewComplete: false } }), false, kind);
    assert.equal(reviewComplete({ kind, fields: { reviewComplete: false } }), false);
  }
  assert.equal(reviewComplete({ kind: 'execution' }), false); assert.equal(autoApprove(settings, { kind: 'cli', choices, fields: { reviewComplete: true, explicit: true } }), false);
  assert.equal(reviewable('rm \u202e x\u200b\ty\n'), 'rm ⟨U+202E⟩ x⟨U+200B⟩\ty\n');
});
test('PAL-006: a long host command is reviewed whole, and an incomplete review runs nothing', { skip: skipWithoutHelper }, async t => {
  const tail = 'echo the-very-end', long = `: ${'x'.repeat(12_000)}\n${tail}`;
  for (const incomplete of [false, true]) {
    const f = await workbenchFixture(t, [() => call('host_run', { command: long, purpose: 'Long' }), () => ({ content: 'Done.' })]);
    const { session } = await f.session(); f.core.rpc('session.capabilities', { id: session.id, capabilities: { files: true, host: true } });
    let ran = 0; const original = f.core.workbench.execution.hostCommand.bind(f.core.workbench.execution); (f.core.workbench.execution as any).hostCommand = (...args: any[]) => { ran++; return (original as any)(...args); };
    const seen: any[] = [];
    f.core.on('state', () => { for (const { value } of f.core.approvals.values()) if (!seen.some(v => v.id === value.id)) {
      seen.push(value); if (incomplete) { value.fields!.reviewComplete = false; assert.throws(() => f.core.answer({ id: value.id, choice: 'allow' }), /cannot be reviewed/); f.core.answer({ id: value.id, choice: 'deny' }); } else f.core.answer({ id: value.id, choice: 'allow' });
    } });
    await f.core.rpc('session.send', { id: session.id, text: 'Run', expectedDraftRevision: session.draftRevision }); await f.finished(session.id);
    assert.equal(seen.length, 1); assert.ok(seen[0].detail.endsWith(tail) && seen[0].detail.includes(long)); assert.match(seen[0].fields.digest, /^[0-9a-f]{64}$/);
    assert.equal(ran, incomplete ? 0 : 1, 'a refused command never reaches the runner');
  }
});

test('PAL-042: a command that leaves programs behind is not finished', async () => {
  const clean = await run('echo ok'); assert.deepEqual([clean.settled, clean.exitCode, clean.stdout], ['ended', 0, 'ok\n']);
  const quick = await run('(sleep 0.3; echo late) & echo now', { drainMs: 3000 }); assert.equal(quick.settled, 'ended', 'a short background job is waited for'); assert.match(quick.stdout, /late/);
  const started = Date.now(), left = await run('sleep 4 & echo parent', { drainMs: 200 }); assert.deepEqual([left.exitCode, left.settled, left.outputOpen, left.stdout], [0, 'running', true, 'parent\n']); assert.ok(Date.now() - started < 2500, 'it does not wait for the pipe');
  const silent = await run('sleep 4 >/dev/null 2>&1 &', { drainMs: 200 }); assert.deepEqual([silent.settled, silent.outputOpen], ['running', false]);
  const escaped = await run('setsid sleep 4 & sleep 0.1', { drainMs: 200 }); assert.equal(escaped.settled, 'running', 'an inherited pipe shows it');
});
test('PAL-042: stopping ends the whole group, also one that ignores the first signal', async () => {
  const controller = new AbortController(), work = run('trap "" TERM; sleep 30 & wait; sleep 30', { signal: controller.signal, graceMs: 200 }); setTimeout(() => controller.abort(), 150);
  const result = await work; assert.deepEqual([result.cancelled, result.settled], [true, 'ended']);
  const slow = await run('sleep 30', { timeoutMs: 150 }); assert.deepEqual([slow.timedOut, slow.settled], [true, 'ended']);
});
test('PAL-042: a terminal whose helper never confirmed the stop is unknown', () => {
  const kept = new Map<string, unknown>(), service = new TerminalService({ get: (key: string, fallback: any) => (kept.get(key) as any) ?? fallback, set: (key, value) => { kept.set(key, value); } }) as any;
  for (const [report, reported, state] of [[undefined, false, 'unknown'], [{ remaining: 0 }, true, 'exited'], [{ remaining: 2 }, true, 'unknown']] as const) { const t: any = { state: 'stopping', stopReport: report }; service.settle(t, reported); assert.equal(t.state, state); if (state === 'unknown') assert.ok(t.note); }
});

test('PAL-059: a command gets ordinary variables, extra ones by name, and never PAL’s own', () => {
  const source = { PATH: '/usr/bin', HOME: '/h', JAVA_HOME: '/j', LC_ALL: 'C', XDG_RUNTIME_DIR: '/r', SSH_AUTH_SOCK: '/s', OPENAI_API_KEY: canary, GITHUB_TOKEN: canary, MY_FLAG: '1', PAL_MCP_TOKEN: 'x'.repeat(20), PAL_STATE_TOKEN: 'y'.repeat(20) };
  assert.deepEqual(Object.keys(commandEnvironment([], source)).sort(), ['HOME', 'JAVA_HOME', 'LC_ALL', 'PAL_HOST_COMMAND', 'PATH', 'SSH_AUTH_SOCK', 'XDG_RUNTIME_DIR']);
  const more = commandEnvironment(['GITHUB_TOKEN', 'PAL_MCP_TOKEN', 'MISSING'], source); assert.equal(more.GITHUB_TOKEN, canary); assert.ok(!('PAL_MCP_TOKEN' in more) && !('MISSING' in more));
  const terminal = terminalEnvironment(false, source); assert.deepEqual(terminal.withheld, ['GITHUB_TOKEN', 'OPENAI_API_KEY']); assert.equal(terminal.env.MY_FLAG, '1'); assert.ok(!('PAL_STATE_TOKEN' in terminalEnvironment(true, source).env));
  for (const name of ['AWS_SECRET_ACCESS_KEY', 'NPM_TOKEN', 'DB_PASSWORD', 'CURSEFORGE_APIKEY']) assert.ok(looksLikeCredential(name), name);
  for (const name of ['PWD', 'SSH_AUTH_SOCK', 'KEYBOARD', 'PATH', 'MONKEYS']) assert.ok(!looksLikeCredential(name), name);
});
test('PAL-059: known credential values are removed from output, also when split over chunks', async () => {
  const values = credentialValues(['saved-key-abcdefgh'], { GITHUB_TOKEN: canary, SHORT_KEY: 'abc' }); assert.deepEqual(values.sort(), ['saved-key-abcdefgh', canary].sort());
  for (let cut = 1; cut < canary.length; cut++) { const scrub = new Scrubber(values), text = `ä ${canary} end`, bytes = Buffer.from(text); assert.equal(scrub.push(bytes.subarray(0, cut + 1)) + scrub.push(bytes.subarray(cut + 1)) + scrub.end(), 'ä [credential removed] end'); }
  const partial = new Scrubber(values); assert.equal(partial.push(Buffer.from('x canary-val')) + partial.end(), 'x canary-val');
  const real = await run(`printf '${canary.slice(0, 9)}'; sleep 0.1; printf '${canary.slice(9)}\\n'; printf '${canary}' >&2`, { secrets: values }); assert.ok(!(real.stdout + real.stderr).includes(canary)); assert.equal(real.stdout, '[credential removed]\n');
});
