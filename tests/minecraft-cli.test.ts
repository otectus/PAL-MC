/** `pal-mc mc`, run as its own process against a broker socket on a private runtime folder: PAL-066. */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { join, resolve } from 'node:path';
import { forgeJar, forgeProject, instance, minecraftFixture, put } from './fixtures/minecraft-project.ts';

type Answer = { code: number | null; out: string; err: string; json: any };
async function setup(t: TestContext, held: (method: string) => boolean = () => false) {
  const f = minecraftFixture(t), runtime = f.at('run'), calls: { method: string; params: any }[] = []; mkdirSync(runtime, { mode: 0o700 });
  const server = net.createServer(socket => { let text = ''; socket.on('error', () => {}); socket.on('data', chunk => { text += chunk; const end = text.indexOf('\n'); if (end < 0) return;
    const { id, method, params } = JSON.parse(text.slice(0, end)); text = text.slice(end + 1); calls.push({ method, params }); if (held(method)) return;
    const answer = (value: object) => { if (!socket.destroyed) socket.write(JSON.stringify({ id, ...value }) + '\n'); };
    f.core.rpc(method, params).then(result => answer({ result }), error => answer({ error: { code: error.code || 'INVALID_ARGUMENT', message: error.message } })); }); });
  await new Promise<void>(done => server.listen(join(runtime, 'broker.sock'), done)); chmodSync(join(runtime, 'broker.sock'), 0o600); t.after(() => server.close());
  const start = (args: string[], cwd = f.directory, script = 'broker/minecraft/cli.ts') => {
    const child = spawn(process.execPath, [resolve(script), ...args], { cwd, env: { ...process.env, PAL_RUNTIME_DIR: runtime, PAL_MC_RUNTIME_DIR: runtime } }); let out = '', err = ''; child.stdout.on('data', data => { out += data; }); child.stderr.on('data', data => { err += data; });
    return { child, done: new Promise<Answer>(finish => child.on('close', code => { let json: any; try { json = JSON.parse(out); } catch { /* Text for a person. */ } finish({ code, out, err, json }); })) };
  };
  const run = (args: string[], cwd?: string, script?: string) => start(args, cwd, script).done;
  forgeProject(f.at('My Mod')); forgeJar(f.at('My Mod/build/libs/example-1.0.0.jar'), 'example'); put(f.at('My Pack'), { 'minecraftinstance.json': instance('Pack', '1.20.1', 'forge-47.3.0') }); forgeJar(f.at('My Pack/mods/example-1.0.0.jar'), 'example');
  return { ...f, calls, run, start };
}

test('PAL-066: a check takes named arguments, quoted and relative folders, and answers in one JSON object', async t => {
  const f = await setup(t), found = await f.run(['run', 'check-parity', '--packRoot', '../My Pack', '--loader=forge', '--project', '.'], f.at('My Mod'));
  assert.equal(found.code, 0, found.err + found.out); assert.deepEqual([found.json.status, found.json.operation, found.json.result.verdict], ['complete', 'mc_check_parity', 'exact_match']); assert.match(found.json.reportId, /^mcr-/);
  const sent = f.calls.find(call => call.method === 'mc.run')!; assert.deepEqual(sent.params.args, { packRoot: f.at('My Pack'), loader: 'forge' }); assert.equal(sent.params.cwd, f.at('My Mod'));
  const [kind, page, json, listed, status] = await Promise.all([f.run(['detect', 'My Pack']), f.run(['page', found.json.reportId, 'installedArtifacts']), f.run(['run', 'mc_resolve_resource', '--args', JSON.stringify({ resourceId: 'example:recipes/a.json', targetRoot: f.at('My Pack') })]), f.run(['list']), f.run(['status'])]);
  assert.equal(kind.code, 0, kind.out); assert.match(JSON.stringify(kind.json.result), /1\.20\.1/); assert.equal(page.json.result.items.length, 1); assert.equal(json.json.operation, 'mc_resolve_resource'); assert.notEqual(json.json.status, 'failed', json.out);
  assert.ok(listed.json.result.some((item: any) => item.name === 'mc_trace_content' && item.required.includes('subject'))); assert.equal(status.json.result.enabled, true); assert.deepEqual((await f.run(['running'])).json.result, []);
  assert.match((await f.run(['help', 'trace-content'])).out, /--subject VALUE \(required\)/); assert.match((await f.run([])).out, /^Usage: pal-mc mc/);
});

test('PAL-066: a missing or unknown argument, and anything that writes, is refused before PAL is asked to do it', async t => {
  const f = await setup(t);
  for (const [args, said] of [
    [['run', 'resolve-resource'], /--resourceId is missing/], [['run', 'check-parity', '--pakRoot', 'x'], /Unknown option --pakRoot/], [['run', 'check-parity', '--packRoot'], /--packRoot needs a value/], [['run', 'check-parity', '--packRoot', '--fresh'], /--packRoot needs a value/],
    [['run', 'check-parity', '--loader', 'rift'], /one of: forge, neoforge/], [['run', 'triage-run', '--launch', 'x'], /whole number/], [['run', 'check-parity', 'extra'], /Unexpected argument: extra/], [['run', 'check-parity', '--args', '{"write":true}'], /no argument named write/], [['run', 'check-parity', '--args', '[]'], /one JSON object/],
    [['run', 'gradle-run'], /Unknown check/], [['run'], /CHECK is missing/], [['detect'], /PATH is missing/], [['link', 'add'], /Unknown command: link/], [['mc.link.remove'], /Unknown command/], [['status', '--all'], /Unknown option --all/], [['run', 'check-parity', '--timeout', '0'], /at least 1/], [['run', 'check-parity', '--testedSha256', 'x'], /Invalid arguments/],
  ] as const) { const answer = await f.run([...args]); assert.equal(answer.code, 2, args.join(' ') + answer.out + answer.err); assert.match(answer.err, said, args.join(' ')); assert.equal(answer.out, ''); }
  // The launcher's own small command passes nothing on, so it says so, and it changes nothing in Minecraft.
  const top = (...args: string[]) => f.run(args, resolve('.'), 'broker/cli.ts'); f.calls.length = 0;
  for (const args of [['mc.parity'], ['mc.invalidate'], ['mc.status', '--x'], ['state', 'more']]) { const answer = await top(...args); assert.equal(answer.code, 1); assert.match(answer.err, /pal-mc mc|takes no arguments/); }
  assert.deepEqual(f.calls, []); assert.equal((await top('mc.status')).json.enabled, true);
  assert.match(readFileSync(resolve('tools/pal-mc'), 'utf8'), /mc\)\n\s+shift\n\s+exec node "\$root\/broker\/minecraft\/cli\.ts" "\$@"/);
});

test('PAL-066: a check that takes too long, or is interrupted, is stopped in PAL and said', async t => {
  const f = await setup(t, method => method === 'mc.run'), args = ['run', 'check-parity', '--packRoot', f.at('My Pack')];
  const late = await f.run([...args, '--timeout', '1', '--request', 'mine']); assert.deepEqual([late.code, late.json.status, late.json.requestId, late.json.stopped], [5, 'timeout', 'mine', 'The check had already ended.']); assert.deepEqual(f.calls.at(-1), { method: 'mc.cancel', params: { requestId: 'mine' } });
  const running = f.start(args), before = f.calls.length; while (!f.calls.slice(before).some(call => call.method === 'mc.run')) await new Promise(r => setTimeout(r, 20)); running.child.kill('SIGINT');
  const ended = await running.done; assert.deepEqual([ended.code, ended.json.status], [130, 'cancelled']); assert.equal(f.calls.at(-1)!.method, 'mc.cancel'); assert.equal(f.calls.at(-1)!.params.requestId, ended.json.requestId);
});

test('PAL-066: a partial answer, tools that are off and a PAL that is not running each say so', async t => {
  const f = await setup(t); put(f.at('My Pack'), { 'mods/broken.jar': 'not a zip' });
  const partial = await f.run(['run', 'check-parity', '--packRoot', 'My Pack', '--project', 'My Mod']); assert.deepEqual([partial.code, partial.json.status, partial.json.result.coverage.complete], [0, 'partial', false], partial.out);
  const missing = await f.run(['detect', 'nowhere']); assert.deepEqual([missing.code, missing.json.status], [1, 'failed']);
  await f.core.updateSettings({ minecraft: { ...f.core.settings.minecraft!, enabled: false } }); const off = await f.run(['detect', 'My Pack']); assert.deepEqual([off.code, off.json.status], [4, 'disabled'], off.out); assert.equal((await f.run(['status'])).json.status, 'disabled');
  const gone = await new Promise<any>(done => { const child = spawn(process.execPath, [resolve('broker/minecraft/cli.ts'), 'status'], { env: { ...process.env, PAL_RUNTIME_DIR: f.at('empty'), PAL_MC_RUNTIME_DIR: f.at('empty') } }); let out = ''; child.stdout.on('data', data => { out += data; }); child.on('close', code => done({ ...JSON.parse(out), exit: code })); });
  assert.deepEqual([gone.exit, gone.status, gone.message], [1, 'failed', 'PAL is not running. Start it, then try again.']);
});
