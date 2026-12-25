/** The Minecraft worker, its index and what leaves it: PAL-017, 019, 020, 021, 023, 044, 045 and 069. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RepositoryCollector } from '../broker/graph-memory/adapters/workspace.ts';
import { MinecraftWorkerClient } from '../broker/minecraft/worker.ts';
import { scopeOf } from '../broker/minecraft/reader.ts';
import { MobileGateway } from '../broker/remote/server.ts';
import { forgeJar, forgeProject, instance, jar, minecraftFixture, modsToml, put } from './fixtures/minecraft-project.ts';
import { pairPhone } from './fixtures/phone.ts';

const local = { remote: false, cloud: false }, cloud = { remote: true, cloud: true };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
function pack(f: ReturnType<typeof minecraftFixture>, name: string, jars = 1) { put(f.at(name), { 'minecraftinstance.json': instance('Pack', '1.20.1', 'forge-47.3.0') }); mkdirSync(f.at(name, 'mods')); for (let i = 0; i < jars; i++) forgeJar(f.at(name, `mods/mod-${i}.jar`), `mod${i}`); return realpathSync(f.at(name)); }
function client(t: any, f: ReturnType<typeof minecraftFixture>) { const worker = new MinecraftWorkerClient(f.at('index', 'jars.sqlite')); t.after(() => worker.destroy()); return worker; }
const rows = (path: string, where = '1=1', ...args: string[]) => { const db = new DatabaseSync(path, { readOnly: true }); try { return db.prepare(`SELECT path FROM jar_cache WHERE ${where} ORDER BY path`).all(...args).map(row => String(row.path)); } finally { db.close(); } };

test('PAL-020: the end of an old worker rejects its own calls and none that a newer worker accepted', async t => {
  const f = minecraftFixture(t), folder = pack(f, 'pack', 40), worker = client(t, f), mods = join(folder, 'mods');
  const old = worker.scanDirJars(mods), failed = old.then(() => null, error => error); while (!(worker as any).current?.pending.size) await new Promise(r => setImmediate(r));
  const generation = (worker as any).current, gone = (worker as any).discard(generation), next = await worker.scanDirJars(join(folder, 'mods'), { includeEntries: true });
  assert.equal(next.jars.length, 40); assert.equal((await failed)?.code, 'WORKER_STOPPED'); await gone; assert.notEqual((worker as any).current, generation); assert.equal((worker as any).current.pending.size, 0);
  // A request that cannot even be sent leaves nothing waiting.
  await assert.rejects(worker.run('scan', { target: await scopeOf(mods), includeEntries: (() => {}) as any })); assert.equal((worker as any).current.pending.size, 0); await worker.idle(); assert.equal(worker.active, 0);
  // Stopping and starting at once shares no index between two workers.
  const stopping = worker.destroy(); assert.equal((await worker.scanDirJars(mods)).jars.length, 40); await stopping;
});

test('PAL-019: unlinking during a scan, with two projects on one pack, keeps what one may still use and leaves nothing after the last', async t => {
  const f = minecraftFixture(t), folder = pack(f, 'pack', 30), mc = f.core.minecraft; forgeProject(f.at('one'), 'one'); forgeProject(f.at('two'), 'two');
  const first = await mc.addLink({ sourceCwd: f.at('one'), targetPath: folder, policy: local }), second = await mc.addLink({ sourceCwd: f.at('two'), targetPath: folder, policy: local });
  const scanning = mc.scanDirJars(join(folder, 'mods')).then(value => value.jars.length, error => error.name); assert.equal(await mc.removeLink(first.id), true); assert.ok([30, 'AbortError'].includes(await scanning as any));
  assert.equal((await mc.checkParity({ modRoot: f.at('two'), linkId: second.id })).verdict !== undefined, true); assert.ok(rows(mc.worker.indexPath).length >= 30);
  // The last link goes at different moments of an allowed run: before its scan starts, and while it reads.
  let last = second; const seen = new Set<string>();
  for (const wait of [0, 2, 5, 10, 20, 40, 80, 160]) {
    const again = mc.checkParity({ modRoot: f.at('two'), linkId: last.id }).then(() => 'answered', () => 'refused'); await new Promise(r => setTimeout(r, wait)); assert.equal(await mc.removeLink(last.id), true); seen.add(await again); await mc.worker.idle();
    assert.deepEqual(rows(mc.worker.indexPath, "substr(path,1,length(?))=?", folder, folder), [], `nothing written later (${wait} ms)`); assert.equal((await mc.status()).cleanup!.pending, 0);
    last = await mc.addLink({ sourceCwd: f.at('two'), targetPath: folder, policy: local });
  }
  assert.ok(seen.has('refused'));
});

test('PAL-019: an index that cannot be deleted is said, remembered and deleted later, also after turning Minecraft on again', { skip: process.getuid?.() === 0 }, async t => {
  const f = minecraftFixture(t), folder = pack(f, 'pack', 3), mc = f.core.minecraft; await mc.scanDirJars(join(folder, 'mods')); const state = dirname(mc.worker.indexPath); assert.ok(existsSync(mc.worker.indexPath));
  await mc.worker.destroy(); chmodSync(state, 0o500); t.after(() => { if (existsSync(state)) chmodSync(state, 0o700); });
  await f.core.updateSettings({ minecraft: { ...f.core.settings.minecraft!, enabled: false } }).catch(() => {}); if (mc.isEnabled()) await mc.setEnabled(false);
  const waiting = await mc.status(); assert.equal(waiting.cleanup!.pending, 1, JSON.stringify(waiting)); assert.match(waiting.cleanup!.problem!, /could not be deleted/); assert.equal(waiting.cachedJars, 3, 'counted although no worker runs');
  chmodSync(state, 0o700); assert.equal((await mc.status()).cleanup!.pending, 0); assert.equal(existsSync(mc.worker.indexPath), false);
  await f.core.updateSettings({ minecraft: { ...f.core.settings.minecraft!, enabled: true } }); assert.equal((await mc.scanDirJars(join(folder, 'mods'))).jars.length, 3);
});

test('PAL-045: purging a folder is literal, and a damaged or older row is read again', async t => {
  const f = minecraftFixture(t), names = ['my_pack', 'myXpack', 'MY_PACK', '100%', '100x', '100%/inner'], worker = client(t, f), at = Object.fromEntries(names.map(name => [name, pack(f, name)]));
  const scan = async (name: string) => await worker.scanDirJars(join(at[name], 'mods')); for (const name of names) await scan(name);
  assert.equal((await worker.purge(at.my_pack)).remaining, 0); await worker.purge(at['100%']); for (const [name, hits] of [['my_pack', 0], ['100%', 0], ['100%/inner', 0], ['myXpack', 1], ['MY_PACK', 1], ['100x', 1]] as const) assert.equal((await scan(name)).cacheHits, hits, name);
  await worker.destroy(); const db = new DatabaseSync(worker.indexPath), change = (sql: string, name: string) => assert.equal(Number(db.prepare(sql + ' WHERE dir_path=?').run(join(at[name], 'mods')).changes), 1);
  change("UPDATE jar_cache SET meta_json='{\"modIds\":'", 'my_pack'); change("UPDATE jar_cache SET meta_json=replace(meta_json,'mod0','fake')", 'myXpack'); change('UPDATE jar_cache SET parser=parser-1', 'MY_PACK'); db.close();
  for (const name of ['my_pack', 'myXpack', 'MY_PACK']) { const found = await scan(name); assert.deepEqual([found.cacheHits, found.cacheMisses, found.jars[0].meta.modIds], [0, 1, ['mod0']], name); assert.equal((await scan(name)).cacheHits, 1); }
  // An index that is no database at all is made anew.
  await worker.destroy(); for (const suffix of ['-wal', '-shm']) if (existsSync(worker.indexPath + suffix)) renameSync(worker.indexPath + suffix, worker.indexPath + suffix + '.old'); writeFileSync(worker.indexPath, 'not a database'.repeat(500)); assert.equal((await scan('100x')).jars.length, 1);
});

test('PAL-044: a lookup sends back the files that hold the resource, not what every JAR contains', async t => {
  const f = minecraftFixture(t), folder = pack(f, 'pack'), mc = f.core.minecraft; for (let i = 0; i < 60; i++) jar(join(folder, `mods/big-${i}.jar`), { 'META-INF/mods.toml': modsToml('big' + i), ...Object.fromEntries(Array.from({ length: 300 }, (_, n) => [`assets/big${i}/textures/a_long_enough_name_${n}.png`, ''])), ...(i === 7 ? { 'data/demo/recipes/wand.json': '{}' } : {}) });
  await mc.scanDirJars(join(folder, 'mods')); let bytes = 0; const worker = (mc.worker as any).current.worker; worker.on('message', (message: unknown) => { bytes += JSON.stringify(message).length; });
  const found = await mc.resolveResource({ targetRoot: folder, resourceId: 'data/demo/recipes/wand.json' }); assert.deepEqual(found.layers.map(layer => layer.sourceName), ['big7']); assert.ok(bytes > 0 && bytes < 30_000, `${bytes} characters for 18,000 names`);
  const plain = await mc.scanDirJars(join(folder, 'mods')); assert.equal(plain.jars.length, 61); assert.ok(!JSON.stringify(plain).includes('a_long_enough_name'));
});

test('PAL-023: comparing a build runs no program that the checkout names', async t => {
  const f = minecraftFixture(t), folder = pack(f, 'pack'), trap = f.at('trapped'); forgeProject(f.at('mod')); git(f.at('mod'), 'init', '-q'); git(f.at('mod'), 'add', '-A'); git(f.at('mod'), 'commit', '-qm', 'one');
  writeFileSync(f.at('trap.sh'), `#!/bin/sh\necho x >> '${trap}'\n`); chmodSync(f.at('trap.sh'), 0o755);
  for (const [key, value] of [['core.fsmonitor', f.at('trap.sh')], ['core.pager', f.at('trap.sh')], ['diff.external', f.at('trap.sh')], ['filter.x.clean', f.at('trap.sh')], ['core.hooksPath', f.directory]]) git(f.at('mod'), 'config', key, value);
  writeFileSync(f.at('mod/.gitattributes'), '*.gradle filter=x\n'); writeFileSync(f.at('mod/build.gradle'), readFileSync(f.at('mod/build.gradle'), 'utf8') + '// changed\n');
  const report = await f.core.minecraft.checkParity({ modRoot: f.at('mod'), packRoot: folder }); assert.equal(typeof report.verdict, 'string'); assert.equal(existsSync(trap), false, 'no program ran');
});

test('PAL-017: secrets, accounts and places written into a log or a remote reach no tool result, phone, memory or output', async t => {
  const f = minecraftFixture(t), folder = pack(f, 'pack', 0), mod = f.at('mod'), said: string[] = []; forgeProject(mod); forgeJar(join(mod, 'build/libs/example-1.0.0.jar'), 'example'); forgeJar(join(folder, 'mods/example-1.0.0.jar'), 'example');
  const canaries = { token: 'canaryTOKEN0123456789abcd', query: 'canaryQUERY987', player: 'CanaryPlayer', uuid: '0f0e0d0c-0b0a-4908-8706-050403020100', mail: 'canary@example.invalid', address: '203.0.113.77:25599', chat: 'canary words said in chat', home: join(homedir(), 'canary-folder/secret.txt') };
  git(mod, 'init', '-q', '-b', 'main'); git(mod, 'add', '-A'); git(mod, 'commit', '-qm', 'one'); git(mod, 'remote', 'add', 'origin', `https://${canaries.player}:${canaries.token}@git.example.invalid/x/mod.git?access=${canaries.query}#${canaries.query}`);
  const line = (thread: string, text: string) => `[24Dec2026 10:00:01.000] [${thread}/ERROR] [example/]: ${text}\n`;
  writeFileSync(join(folder, 'minecraftinstance.json'), JSON.stringify(instance('Pack', '1.20.1', 'forge-47.3.0'))); put(folder, { 'logs/latest.log': [
    `[24Dec2026 10:00:00.000] [main/INFO] [cpw.mods.modlauncher.Launcher/MODLAUNCHER]: ModLauncher running: args [--username, ${canaries.player}, --version, forge-47.3.0, --accessToken, ${canaries.token}, --uuid, ${canaries.uuid}, --fml.forgeVersion, 47.3.0, --fml.mcVersion, 1.20.1]\n`,
    line('main', `example failed: token=${canaries.token} for ${canaries.mail} in ${canaries.home}`), line('main', `example could not reach https://x.example.invalid/a?key=${canaries.query} at /${canaries.address}`), line('Render thread', `[CHAT] <${canaries.player}> example ${canaries.chat}`), line('main', `example says Authorization: Bearer ${canaries.token} UUID of player ${canaries.player} is ${canaries.uuid}`),
  ].join('') });
  const keep = { log: console.log, warn: console.warn, error: console.error }; for (const name of ['log', 'warn', 'error'] as const) console[name] = (...parts: unknown[]) => { said.push(parts.map(String).join(' ')); }; t.after(() => Object.assign(console, keep));
  const clean = (where: string, value: unknown) => { const text = JSON.stringify(value); for (const [name, secret] of Object.entries(canaries)) assert.ok(!text.includes(name === 'home' ? homedir() + '/canary' : secret), `${where} holds the ${name}: ${text.slice(Math.max(0, text.indexOf(secret) - 80), text.indexOf(secret) + 60)}`); return text; };
  const link = await f.core.minecraft.addLink({ sourceCwd: mod, targetPath: folder, policy: cloud }), session = f.session(realpathSync(mod));
  const model: any = await f.core.minecraft.runTool(session.id, 'mc_check_parity', { linkId: link.id }); assert.equal(model.ok, true); assert.match(clean('the tool result', model), /exact_match/);
  const triage: any = await f.core.minecraft.runTool(session.id, 'mc_triage_run', { linkId: link.id }); assert.match(clean('the diagnosis', triage), /example/); clean('the desktop report', await f.core.minecraft.checkParity({ modRoot: mod, packRoot: folder }));
  const gateway = new MobileGateway(f.core); t.after(() => gateway.close()); const phone = await pairPhone(gateway, { role: 'limited', projects: [realpathSync(mod)] } as any); t.after(() => phone.ws.close());
  const projectId = (await phone.req('projects.list')).result[0].id, onPhone = await phone.req('mc.run', { projectId, name: 'mc_check_parity', args: { linkId: link.id }, requestId: crypto.randomUUID() }); assert.ok(onPhone.result, JSON.stringify(onPhone.error)); clean('the phone', onPhone);
  const observed: unknown[] = [], collector = new RepositoryCollector([mod]); await collector.start(item => observed.push(item)); await collector.stop(); assert.match(clean('memory', observed), /git\.example\.invalid\/x\/mod\.git/);
  clean('PAL’s output', said); clean('the index', existsSync(f.core.minecraft.worker.indexPath) ? readFileSync(f.core.minecraft.worker.indexPath, 'latin1') : ''); if (userInfo().username.length >= 4) assert.ok(!JSON.stringify(model).includes(`/home/${userInfo().username}/`));
});

test('PAL-069: only the reviewed change service writes into a project, and nothing in Minecraft goes around it', () => {
  const broker = resolve(new URL('../broker', import.meta.url).pathname), files = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(join(folder, entry.name)) : entry.name.endsWith('.ts') ? [join(folder, entry.name)] : []);
  assert.equal(existsSync(join(broker, 'file-proposals.ts')), false); const all = files(broker), text = new Map(all.map(path => [relative(broker, path), readFileSync(path, 'utf8')]));
  for (const [path, code] of text) assert.ok(!/file-proposals/.test(code), path);
  // The helper that writes below an approved folder is reached by these alone.
  const writers = [...text].filter(([, code]) => /\brun(?:<[^>]*>)?\(\[\s*'(?:write|copy|rename|unlink|rmdir|mkdir|trash|restore)'/.test(code)).map(([path]) => path); assert.deepEqual(writers.filter(path => !path.startsWith('workspace/')), []); assert.ok(writers.includes('workspace/changes.ts'), writers.join());
  // Minecraft code writes only PAL's own files: its index and the copies it builds in.
  const own = ['minecraft/builds.ts', 'minecraft/gradle.ts', 'minecraft/index.ts', 'minecraft/worker.ts'], writes = /\b(?:writeFile|appendFile|copyFile|cp|rename|rm|rmdir|unlink|mkdir|symlink|link|truncate|createWriteStream)(?:Sync)?\b(?=[^;\n]*from 'node:fs)|\bfrom 'node:fs[^\n]*\bwriteFile/;
  assert.deepEqual([...text].filter(([path, code]) => path.startsWith('minecraft/') && !own.includes(path) && code.split('\n').some(row => /^import/.test(row) && writes.test(row))).map(([path]) => path), []);
  assert.deepEqual([...text].filter(([path, code]) => path.startsWith('minecraft/') && /workspace\/fsclient/.test(code)).map(([path]) => path), []);
  const proposes = [...text].filter(([path, code]) => path.startsWith('minecraft/') && /changes\.(?!propose\b|get\b|list\b)\w+\(/.test(code)).map(([path]) => path); assert.deepEqual(proposes, [], 'Minecraft proposes; a person applies');
});
