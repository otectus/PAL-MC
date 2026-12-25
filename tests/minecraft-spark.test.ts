/** MC-07: Spark profiles. The profiles are written here field by field, after spark_sampler.proto. */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { costliestPath, decodeProfile, digest } from '../broker/minecraft/diagnostics/spark.ts';
import { JarIndex } from '../broker/minecraft/index.ts';
import { runOperation } from '../broker/minecraft/operations.ts';
import { scopeOf } from '../broker/minecraft/reader.ts';
import type { AnalysisReport } from '../broker/minecraft/types.ts';
import { instance, put } from './fixtures/minecraft-project.ts';
import { bytes, double, int, list, message, park, profile, refs, server, slow, text, thread } from './fixtures/spark-profile.ts';

function world(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'pal spark-')), index = new JarIndex(join(directory, 'index.sqlite')), root = join(directory, 'My Pack'); t.after(() => { index.close(); rmSync(directory, { recursive: true, force: true }); }); put(root, { 'minecraftinstance.json': instance('My Pack', '1.20.1', 'forge-47.3.0'), 'mods/.keep': '' });
  const run = async (input: any = {}) => await runOperation(index, 'compareProfiles', { ...input, target: await scopeOf(input.target || root), ...(input.other ? { other: await scopeOf(input.other) } : {}) }, AbortSignal.timeout(30_000)) as AnalysisReport;
  return { root, run, save: (name: string, data: Buffer) => put(root, { ['config/spark/' + name + '.sparkprofile']: data }) };
}
const rows = (report: AnalysisReport, id: string) => report.tables.find(table => table.id === id)?.rows || [];

test('own and inclusive time, recursion, waiting and mods add up', () => {
  const read = decodeProfile(profile({}, [server(8000)], slow)), item = digest(read, read.threads[0]), of = (name: string) => [...item.methods.values()].find(row => read.methods[row.method].name === name)!;
  assert.equal(item.waiting, 40_000); assert.equal(item.active, 10_100); assert.equal(of('think').inclusive, 8000); assert.equal(of('think').self, 6000); assert.equal(of('think').calls, 2); assert.equal(of('run').inclusive, 10_100);
  assert.deepEqual(item.mods.get('slowmod'), { own: 6000, caused: 8000 }); assert.equal(item.kinds.get('Pathfinding'), 2000); assert.equal(item.kinds.get('Entities'), 8000); assert.deepEqual(costliestPath(read, item).text.slice(0, 3), ['MinecraftServer.run', 'Mob.tick', 'Brain.think']);
  assert.deepEqual(read.flags, ['-XX:+UseG1GC', '-Xmx4G']); assert.deepEqual(read.settings, { 'view-distance': '10' }); assert.equal(read.mspt.last5m?.p95, 20);
});

test('one profile: busy share, private values left out, compressed files, calls of one method', async t => {
  const { run, save } = world(t); save('a', gzipSync(profile({ mspt: [10, 20, 340] }, [server(8000)], slow))); const report = await run({ drill: 'findPath' });
  assert.equal(report.verdict, 'spikes'); assert.match(report.summary, /Server thread was busy 20% of 60 s; ticks took 10\.0 ms in the middle and 340 ms at most\. The largest mod share is slowmod with 79%/);
  assert.equal(rows(report, 'self:Server thread')[0][0], 'com.slow.Brain.think'); assert.match(rows(report, 'drill')[0][3], /Brain\.think › Brain\.think › PathFinder\.findPath|Brain\.think › PathFinder\.findPath/); const all = JSON.stringify(report); for (const secret of ['SecretPlayer', 'hunter2', 'somebody']) assert.ok(!all.includes(secret), secret);
  assert.ok(report.limitations.some(text => /99th percentile is not recorded/.test(text)) && report.limitations.some(text => /graphics card/.test(text)));
});

test('idle, spike-only, client-only and mixed recordings each say what they cannot show', async t => {
  const { run, save } = world(t), render = thread('Render thread', { at: 'net.minecraft.client.main.Main.main', calls: [{ at: 'net.minecraft.client.renderer.GameRenderer.render', own: [30_000] }] });
  save('idle', profile({ mspt: [1, 2, 3] }, [thread('Server thread', { at: 'net.minecraft.server.MinecraftServer.run', own: [200], calls: [park] })])); assert.equal((await run({ file: 'config/spark/idle.sparkprofile' })).verdict, 'idle');
  save('spikes', profile({ threshold: 50, included: 500, mspt: [10, 20, 300] }, [server(8000)], slow)); const spikes = await run({ file: 'config/spark/spikes.sparkprofile' }); assert.ok(spikes.limitations.some(text => /Only ticks over 50 ms were kept \(500 of 1200\)/.test(text)) && spikes.limitations.some(text => /normal ticks are among them/.test(text)));
  save('client', profile({ side: 1, mspt: [0, 0, 0] }, [render])); const client = await run({ file: 'config/spark/client.sparkprofile' }); assert.match(client.summary, /^Render thread was busy 100%/); assert.ok(client.limitations.some(text => /Only the client was recorded/.test(text)) && client.limitations.some(text => /No tick times were recorded/.test(text))); assert.deepEqual(rows(client, 'kinds:Render thread')[0][0], 'Rendering');
  save('mixed', profile({ side: 1 }, [render, server(1000)], slow)); const mixed = await run({ file: 'config/spark/mixed.sparkprofile' }); assert.ok(rows(mixed, 'self:Server thread').length && rows(mixed, 'self:Render thread').length); assert.ok(!mixed.limitations.some(text => /Only the client was recorded/.test(text)));
  const windows = [{ id: 1, max: 20 }, { id: 2, max: 25 }, { id: 3, max: 400 }]; save('minutes', profile({ windows }, [thread('Server thread', { at: 'net.minecraft.server.MinecraftServer.run', own: [1000, 1000, 1000], calls: [{ at: 'com.slow.Brain.think', own: [10, 10, 1000] }] })], slow)); const minutes = await run({ file: 'config/spark/minutes.sparkprofile' }); assert.deepEqual(rows(minutes, 'spikes')[0], ['com.slow.Brain.think', '50%', '1.0%']);
});

test('two profiles: a change is measured per tick, and every other difference is named first', async t => {
  const { root, run, save } = world(t), at = (name: string) => `config/spark/${name}.sparkprofile`; save('before', profile({ mspt: [14, 25, 60] }, [server(8000)], slow)); save('after', profile({ mspt: [9, 18, 50], mods: { slowmod: '1.1' } }, [server(2000)], slow));
  const report = await run({ file: at('before'), otherFile: at('after') }); assert.equal(report.verdict, 'faster'); assert.match(report.summary, /8\.42 ms per tick before, 3\.42 ms per tick after \(-59%\); median tick 14\.0 and 9\.0 ms/); assert.deepEqual(rows(report, 'mods'), [['slowmod', '1.0', '1.1']]); assert.deepEqual(rows(report, 'byMod')[0], ['slowmod', '6.667', '1.667', '-5.000']); assert.ok(!report.findings.some(item => item.rule === 'other-differences'));
  save('crowd', profile({ mspt: [9, 18, 50], players: 9, entities: 900, settings: { 'view-distance': 20 }, args: '-Xmx8G' }, [server(2000)], slow)); const crowd = await run({ file: at('before'), other: join(root, at('crowd')) }), others = crowd.findings.find(item => item.rule === 'other-differences')!; for (const word of ['2 and 9 players', '300 and 900 entities', 'view-distance 10 and 20', 'other memory options']) assert.ok(others.detail!.includes(word), word); assert.ok(crowd.findings.filter(item => item.rule === 'mod-costs-less').every(item => item.confidence === 'possible'));
  save('filtered', profile({ threshold: 50 }, [server(2000)], slow)); const filtered = await run({ file: at('before'), otherFile: at('filtered') }); assert.equal(filtered.verdict, 'not_comparable'); assert.equal(filtered.confidence, 'unknown'); assert.equal(rows(filtered, 'methods').length, 0);
});

test('damaged and foreign files are refused with a way to get a supported one', async t => {
  const { root, run, save } = world(t); await assert.rejects(run(), /no saved Spark profile.*--save-to-file/); const good = profile({}, [server(100)], slow), node = (...parts: Buffer[]) => message(3, text(3, 'a.B'), text(4, 'c'), ...parts), bad = (body: Buffer) => profile({}, [message(2, text(1, 'Server thread'), body)]);
  for (const [name, data, why] of [
    ['cut', good.subarray(0, good.length - 40), /longer than the file|middle of a number/], ['text', Buffer.from('{"not":"a profile, but quite long text"}'), /not a Spark profile/], ['health', Buffer.concat([message(1, message(2, text(2, 'Forge'), text(3, 'a longer version'))), message(2, int(1, 5))]), /which program it came from/], ['nothreads', profile({}, []), /holds no threads/],
    ['outside', bad(Buffer.concat([node(list(8, [1])), refs(5, [7])])), /one that does not exist/], ['twice', bad(Buffer.concat([node(list(8, [1])), node(list(8, [1]), refs(9, [0, 0])), refs(5, [1])])), /two callers/], ['loop', bad(Buffer.concat([node(list(8, [1]), refs(9, [1])), node(list(8, [1]), refs(9, [0])), node(list(8, [1])), refs(5, [2])])), /nothing calls/], ['old', bad(message(3, double(1, 5), text(3, 'a.B'))), /before 1\.9/], ['nan', bad(Buffer.concat([node(list(8, [NaN])), refs(5, [0])])), /impossible time/], ['short', bad(node(bytes(8, Buffer.alloc(9)))), /wrong length/],
  ] as [string, Buffer, RegExp][]) { save(name, data); await assert.rejects(run({ file: `config/spark/${name}.sparkprofile` }), why, name); }
  // A tree deeper than any stack is refused, not followed.
  const deep = 5000; save('deep', bad(Buffer.concat([...Array.from({ length: deep }, (_, at) => node(list(8, [1]), ...(at ? [refs(9, [at - 1])] : []))), refs(5, [deep - 1])]))); await assert.rejects(run({ target: join(root, 'config/spark/deep.sparkprofile') }), /too deep/);
});
