/** Opening the source a report names, its step reports, a fresh read, and attaching only chosen findings. */
import assert from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { releaseCredentialIds } from '../broker/credentials.ts';
import { methods } from '../broker/remote/schemas.ts';
import { forgeJar, forgeProject, instance, minecraftFixture, put } from './fixtures/minecraft-project.ts';

function fixture(t: TestContext) {
  const f = minecraftFixture(t), mod = f.at('my mod'), pack = f.at('My Pack'); forgeProject(mod, 'example');
  put(pack, { 'minecraftinstance.json': instance('My Pack', '1.20.1', 'forge-47.3.0'), 'kubejs/server_scripts/a.js': Array.from({ length: 200 }, (_, i) => `// line ${i + 1}`).join('\n') + '\n' });
  return { ...f, mod, pack, rpc: (method: string, params: Record<string, unknown>) => f.core.rpc(method, params) as Promise<any> };
}

test('a place a report names is shown with the lines around it, from that report’s own targets only', async t => {
  const f = fixture(t); forgeJar(join(f.pack, 'mods/example-1.0.0.jar'), 'example', '1.0.0', { 'data/example/tags/items/a.json': '{\n  "values": []\n}\n', 'dev/A.class': 'x' });
  put(f.pack, { 'logs/latest.log': 'a\nSetting user: Somebody\nc\n', 'icon.png': 'x\0y', '.env': 'TOKEN=abc', 'one-line.json': '{"a":"' + 'b'.repeat(3_000_000) + '"}' }); put(f.directory, { 'outside.txt': 'private' }); symlinkSync(join(f.directory, 'outside.txt'), join(f.pack, 'link.txt'));
  const { reportId } = await f.rpc('mc.run', { name: 'mc_check_parity', args: { modRoot: f.mod, packRoot: f.pack }, cwd: f.mod }), source = (path: string, more = {}) => f.rpc('mc.source', { reportId, path, cwd: f.mod, ...more });
  const script = await source('kubejs/server_scripts/a.js', { target: 'My Pack', line: 100 }); assert.equal(script.from, 88); assert.equal(script.lines[12], '// line 100'); assert.equal(script.more, true); assert.equal(script.file, join(f.pack, 'kubejs/server_scripts/a.js')); assert.equal(script.opens, false, 'a script is only shown in its folder');
  const build = await source('build.gradle', { target: 'project' }); assert.equal(build.opens, true); assert.equal(build.file, join(f.mod, 'build.gradle')); assert.equal(build.from, 1);
  const inside = await source('mods/example-1.0.0.jar', { target: 'My Pack', member: 'data/example/tags/items/a.json', line: 2 }); assert.deepEqual([inside.lines[1], inside.archive, inside.opens], ['  "values": []', true, false]);
  assert.match((await source('mods/example-1.0.0.jar', { member: 'dev/A.class' })).note, /compiled/); assert.match((await source('icon.png')).note, /not text/); assert.match((await source('kubejs')).note, /folder/);
  assert.equal((await source('kubejs/server_scripts/a.js', { line: 200 })).more, false); assert.match((await source('kubejs/server_scripts/a.js', { line: 9000 })).note, /shorter now/);
  assert.equal((await source('one-line.json')).lines[0].length, 400); assert.match((await source('logs/latest.log')).lines[1], /\[hidden\]/, 'names in a log are not shown');
  put(f.pack, { 'logs/old.log': '' }); const { writeFileSync } = await import('node:fs'); writeFileSync(join(f.pack, 'logs/old.log.gz'), gzipSync('first\nsecond\n')); assert.deepEqual((await source('logs/old.log.gz', { line: 2 })).lines, ['first', 'second']);
  for (const path of ['link.txt', '../outside.txt', '/etc/hostname', '.env', 'nothing.txt']) await assert.rejects(source(path), path);
  await assert.rejects(f.rpc('mc.source', { reportId: 'mcr-' + '0'.repeat(24), path: 'build.gradle' }), /no longer kept/);
});

test('a step of an answer opens whole, a fresh read hashes again, and phones have neither these nor publishing', async t => {
  const f = fixture(t); for (const root of [join(f.mod, 'build/libs'), join(f.pack, 'mods')]) forgeJar(join(root, 'example-1.0.0.jar'), 'example');
  const ask = (more = {}) => f.rpc('mc.run', { name: 'mc_ask_installed', args: { packRoot: f.pack }, cwd: f.mod, ...more }), report = await ask(), whole = await f.rpc('mc.report', { reportId: report.data.steps[0].reportId, cwd: f.mod });
  assert.equal(whole.operation, 'mc_check_parity'); assert.equal(whole.verdict, 'exact_match'); assert.ok(whole.checkedAt); assert.equal(whole.installedArtifacts.length, 1);
  // Parity hashes the files it compares every time; a fresh read also forgets what the index knows about the others.
  const forgotten: (string | undefined)[] = [], { worker } = f.core.minecraft, purge = worker.purge.bind(worker); worker.purge = async path => { forgotten.push(path); return await purge(path); };
  await ask(); assert.deepEqual(forgotten, []); await ask({ fresh: true }); assert.deepEqual(forgotten, [f.mod, f.pack]);
  const reachable = Object.keys(methods).filter(name => name.startsWith('mc.')); assert.ok(reachable.includes('mc.run'));
  for (const name of reachable) assert.doesNotMatch(name, /^mc\.(?:release|source|report$|build|profile)/, name);
  const key = (provider: string) => methods['owner.credentials.set'].safeParse({ provider, key: 'x' }).success; assert.equal(key('openai'), true);
  for (const provider of releaseCredentialIds) assert.equal(key(provider), false, 'a phone does not save ' + provider);
});

test('only the findings the user chose are stored and sent', async t => {
  const f = fixture(t); put(f.mod, { 'src/main/java/dev/A.java': 'package dev;\nimport net.minecraft.client.Minecraft;\npublic class A {}\n' });
  const session = f.session(f.mod), kept = f.core.minecraft.reports;
  const finding = (n: number) => ({ rule: 'r', severity: 'info', confidence: 'verified', title: 'Finding ' + n, evidence: [], fingerprint: String(n).repeat(24) });
  const run = await f.rpc('mc.run', { name: 'mc_inspect_target', args: { path: f.mod }, cwd: f.mod }), base = kept.get(run.reportId)!; const report = { ...base, id: 'mcr-' + 'a'.repeat(24), operation: 'mc_x', payload: { schema: 1, operation: 'mc_x', targets: [], verdict: 'v', confidence: 'partial', summary: 's', findings: [finding(1), finding(2), finding(3)], tables: [{ id: 't' }], limitations: ['not all'], next: [] } };
  const { ref } = await f.core.minecraft.evidence.attach(session.id, report, [finding(2).fingerprint]); assert.match(ref.label, /1 of 3 findings/);
  const { text } = await f.rpc('mc.evidence.preview', { sessionId: session.id, id: ref.id }); assert.match(text, /Finding 2/); assert.doesNotMatch(text, /Finding [13]/); assert.match(text, /the others are not shown/); assert.match(text, /not all/);
  await assert.rejects(f.core.minecraft.evidence.attach(session.id, report, ['nope']), /not in this report/); await assert.rejects(f.core.minecraft.evidence.attach(session.id, report, []), /at least one/);
});
