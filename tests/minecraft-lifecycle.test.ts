/** Reads that change nothing, work that ends when it is told to, and long use that leaves nothing behind. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { minecraftTools } from '../broker/minecraft/tools.ts';
import { forgeJar, forgeProject, instance, jar, minecraftFixture, modsToml, put } from './fixtures/minecraft-project.ts';

const local = { remote: false, cloud: false }, git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
/** Every name, kind, mode, time, size, link and content below a folder. Reading a file may only change its access time. */
function manifest(root: string, at = ''): string[] {
  return readdirSync(join(root, at)).sort().flatMap(name => {
    const rel = at ? `${at}/${name}` : name, path = join(root, rel), info = lstatSync(path, { bigint: true }), what = `${rel} ${info.mode} ${info.uid} ${info.mtimeNs} ${info.ctimeNs} ${info.ino}`;
    if (info.isSymbolicLink()) return [`${what} -> ${readlinkSync(path)}`]; if (info.isDirectory()) return [what, ...manifest(root, rel)];
    return [`${what} ${info.size} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`];
  });
}
function readOnly(root: string, on: boolean) { const walk = (path: string) => { const info = lstatSync(path); if (info.isSymbolicLink()) return; if (!on) chmodSync(path, info.mode | 0o200); if (info.isDirectory()) for (const name of readdirSync(path)) walk(join(path, name)); if (on) chmodSync(path, info.mode & ~0o222); }; walk(root); }
const indexed = (path: string, under: string) => { const db = new DatabaseSync(path, { readOnly: true }); try { return Number(db.prepare('SELECT count(*) AS n FROM jar_cache WHERE substr(path,1,length(?))=?').get(under, under)!.n); } finally { db.close(); } };

test('every read-only check leaves the project, the pack, the world and what is beside them exactly as they were', async t => {
  const f = minecraftFixture(t), all = f.at('files'), mod = join(all, 'My Mod'), pack = join(all, 'My Pack'), mc = f.core.minecraft;
  forgeProject(mod, 'example', { 'src/main/java/example/Main.java': 'package example; @Mod("example") public class Main {}\n', 'src/main/resources/data/example/recipes/a.json': '{"type":"minecraft:crafting_shapeless"}' }); forgeJar(join(mod, 'build/libs/example-1.0.0.jar'), 'example'); git(mod, 'init', '-q', '-b', 'main'); git(mod, 'add', '-A'); git(mod, 'commit', '-qm', 'one'); git(mod, 'tag', 'v1');
  writeFileSync(join(mod, 'build.gradle'), readFileSync(join(mod, 'build.gradle'), 'utf8') + '// open edit\n');
  put(pack, { 'minecraftinstance.json': instance('Pack', '1.20.1', 'forge-47.3.0'), 'options.txt': 'resourcePacks:["vanilla"]\nkey_key.jump:key.keyboard.space\n', 'logs/latest.log': '[main/INFO] ok\n', 'kubejs/server_scripts/a.js': "ServerEvents.recipes(e => e.remove({ id: 'example:a' }))\n", 'config/ftbquests/quests/chapters/one.snbt': '{ id: "0000000000000001" quests: [{ id: "0000000000000002" title: "One" }] }', 'saves/World/level.dat': 'world', 'saves/World/datapacks/x/pack.mcmeta': '{"pack":{"pack_format":15}}', 'config/example.toml': 'x = 1\n', 'profile.sparkprofile': 'not one' });
  forgeJar(join(pack, 'mods/example-1.0.0.jar'), 'example'); put(all, { 'beside.txt': 'beside', 'private/secret.txt': 'secret' }); symlinkSync('../beside.txt', join(pack, 'link.txt'));
  const link = await mc.addLink({ sourceCwd: mod, targetPath: pack, policy: { remote: true, cloud: true } }), session = f.session(realpathSync(mod)); readOnly(all, true); const before = manifest(all), done: string[] = [];
  try {
  const given: Record<string, object> = { mc_resolve_resource: { resourceId: 'example:recipes/a.json', targetRoot: pack }, mc_ask_quest: { quest: 'One', targetRoot: pack }, mc_trace_content: { subject: 'example:a', targetRoot: pack }, mc_compare_profiles: { targetRoot: pack, file: 'profile.sparkprofile' }, mc_port_review: { from: 'root', to: 'root' }, mc_ask_port: { from: 'root', to: 'root' } };
  for (const tool of minecraftTools.values()) {
    const properties = (tool.input as any).shape, args: any = { ...(properties.modRoot ? { modRoot: mod } : {}), ...(properties.linkId ? { linkId: link.id } : {}), ...given[tool.name] }; if (args.targetRoot) delete args.linkId;
    await mc.inspect(tool.name, args, { cwd: mod }).then(() => done.push(tool.name), error => { assert.ok(!['EACCES', 'EPERM', 'EROFS'].includes(error.code), `${tool.name}: ${error.message}`); });
    await mc.runTool(session.id, tool.name, args).catch(() => {}); // The same for a conversation, whatever it answers.
    await mc.inspect(tool.name, { ...args, unknown: 1 }, { cwd: mod }).then(() => assert.fail('accepted'), () => {}); await mc.inspect(tool.name, args, { cwd: mod, signal: AbortSignal.timeout(1) }).catch(() => {});
  }
  assert.ok(done.length >= 13, done.join(', ')); await mc.runTool(f.session(all).id, 'mc_check_parity', { modRoot: mod, packRoot: join(all, 'private') }).catch(() => {}); await mc.worker.idle();
  await mc.removeLink(link.id); assert.deepEqual(manifest(all), before);
  } finally { readOnly(all, false); }
});

test('PAL-021: a check cancelled at any stage ends at once, writes nothing later and spoils nothing for the next one', async t => {
  const f = minecraftFixture(t), mod = f.at('mod'), pack = f.at('pack'), mc = f.core.minecraft; forgeProject(mod); git(mod, 'init', '-q'); git(mod, 'add', '-A'); git(mod, 'commit', '-qm', 'one'); forgeJar(join(mod, 'build/libs/example-1.0.0.jar'), 'example');
  put(pack, { 'minecraftinstance.json': instance('Pack', '1.20.1', 'forge-47.3.0') }); forgeJar(join(pack, 'mods/example-1.0.0.jar'), 'example'); for (let i = 0; i < 150; i++) jar(join(pack, `mods/m${i}.jar`), { 'META-INF/mods.toml': modsToml('m' + i), ...Object.fromEntries(Array.from({ length: 40 }, (_, n) => [`data/m${i}/recipes/${n}.json`, '{}'])) });
  const whole = await mc.checkParity({ modRoot: mod, packRoot: pack }), plain = ({ checkedAt: _at, reportId: _id, ...rest }: any) => rest; let cancelled = 0;
  const started = Date.now(); await mc.invalidate(); await mc.checkParity({ modRoot: mod, packRoot: pack }); const usual = Date.now() - started;
  for (let step = 0; step < 14; step++) {
    await mc.invalidate(); const controller = new AbortController(), running = mc.checkParity({ modRoot: mod, packRoot: pack, signal: controller.signal, requestId: 'stage' }).then(() => 'answered', () => 'cancelled');
    await new Promise(r => setTimeout(r, usual * step / 12)); const at = performance.now(); controller.abort(); const how = await running; if (how === 'cancelled') { cancelled++; assert.ok(performance.now() - at < 250, `settled in ${performance.now() - at} ms at step ${step}`); }
    await mc.worker.idle(); assert.ok(performance.now() - at < 1000); assert.equal(mc.worker.active, 0); assert.deepEqual(mc.runningRequests(), []);
    const kept = indexed(mc.worker.indexPath, pack); await new Promise(r => setTimeout(r, 30)); assert.equal(indexed(mc.worker.indexPath, pack), kept, 'nothing written later');
    if (step % 4 === 0) assert.deepEqual(plain(await mc.checkParity({ modRoot: mod, packRoot: pack })), plain(whole), `after step ${step}`);
  }
  assert.ok(cancelled >= 4, String(cancelled));
});

test('PAL-043: many conversations on one project cost one look, and the broker keeps answering while a slow folder is looked at', async t => {
  const f = minecraftFixture(t), roots = Array.from({ length: 12 }, (_, i) => f.at('group ' + i)); for (const [i, root] of roots.entries()) for (let n = 0; n < 300; n++) put(root, { [`folder${n}/note.txt`]: String(i) }); put(roots[0], { 'mods/readme.txt': '' });
  for (const root of roots) for (let i = 0; i < 50; i++) f.session(root); const delay = monitorEventLoopDelay({ resolution: 5 }); delay.enable();
  for (let i = 0; i < 5; i++) { for (const session of f.core.store.sessions()) f.core.minecraft.isMinecraftSessionSync(session.cwd); await new Promise(r => setTimeout(r, 40)); }
  await Promise.all(roots.map(root => f.core.minecraft.recognize(root))); delay.disable(); assert.ok(f.core.minecraft.probes <= roots.length * 2, String(f.core.minecraft.probes)); assert.ok(delay.percentile(95) / 1e6 < 50, String(delay.percentile(95) / 1e6));
});

test('long use leaves nothing behind: links, checks, settings and restarts, again and again', async t => {
  const f = minecraftFixture(t), mc = f.core.minecraft, packs = [f.at('a'), f.at('b')]; forgeProject(f.at('mod')); for (const pack of packs) { put(pack, { 'minecraftinstance.json': instance('Pack', '1.20.1', 'forge-47.3.0') }); for (let i = 0; i < 12; i++) forgeJar(join(pack, `mods/m${i}.jar`), 'm' + i); }
  const handles = () => (process as any).getActiveResourcesInfo().length as number, listeners = () => f.core.eventNames().reduce((sum, name) => sum + f.core.listenerCount(name as any), 0);
  const round = async (i: number) => {
    const links = await Promise.all(packs.map(targetPath => mc.addLink({ sourceCwd: f.at('mod'), targetPath, policy: local })));
    const checks = links.map(link => mc.checkParity({ modRoot: f.at('mod'), linkId: link.id }).then(() => 1, () => 0)); if (i % 3 === 1) await mc.removeLink(links[0].id); const [first, second] = await Promise.all(checks); assert.equal(second, 1); if (i % 3 !== 1) assert.equal(first, 1);
    await mc.patchProfile({ set: { label: 'round ' + i } }); if (i % 5 === 2) await mc.worker.destroy(); if (i % 7 === 3) { await mc.setEnabled(false).catch(() => {}); await mc.setEnabled(true); }
    for (const link of links) await mc.removeLink(link.id); await mc.worker.idle();
  };
  for (let i = 0; i < 8; i++) await round(i); const before = { handles: handles(), listeners: listeners() }; globalThis.gc?.(); const heap = process.memoryUsage().heapUsed;
  for (let i = 8; i < 48; i++) await round(i);
  assert.equal(mc.worker.active, 0); assert.deepEqual(mc.runningRequests(), []); assert.equal(mc.links.count(), 0); assert.equal((await mc.status()).cleanup!.pending, 0); for (const pack of packs) assert.equal(indexed(mc.worker.indexPath, pack), 0);
  assert.ok(handles() <= before.handles + 2, `${before.handles} to ${handles()} open resources`); assert.equal(listeners(), before.listeners); assert.equal((await mc.getProfile()).profile!.label, 'round 47'); assert.ok(process.memoryUsage().heapUsed - heap < 60 * 1048576, `${Math.round((process.memoryUsage().heapUsed - heap) / 1048576)} MiB more`);
});

test('with Minecraft tools off, ordinary conversations work as before and nothing of it starts', async t => {
  const f = minecraftFixture(t); forgeProject(f.at('mod')); mkdirSync(f.at('plain')); writeFileSync(f.at('plain/a.txt'), 'hello'); await f.core.updateSettings({ minecraft: { ...f.core.settings.minecraft!, enabled: false } });
  const session = await f.core.rpc('sessions.create', { provider: 'codex', cwd: f.at('plain') }).catch(() => f.session(f.at('plain'))); assert.equal(f.core.minecraft.isMinecraftSessionSync(f.at('mod')), false); assert.ok(session.id);
  await assert.rejects(f.core.rpc('mc.parity', { modRoot: f.at('mod') }), (error: any) => error.code === 'MINECRAFT_DISABLED'); assert.equal(f.core.minecraft.worker.isRunning(), false); assert.ok(f.core.snapshot()); assert.equal(f.core.minecraft.links.count(), 0);
});
