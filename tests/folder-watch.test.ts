import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FolderWatch, type WatchFunction } from '../broker/folder-watch.ts';
import { FilesystemMetadataCollector } from '../broker/graph-memory/adapters/workspace.ts';
import { MemoryService } from '../broker/graph-memory/service.ts';

const until = async (check: () => unknown, ms = 5000) => { const end = Date.now() + ms; while (!(await check())) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); } };
const folder = async (t: any) => { const path = await realpath(await mkdtemp(join(tmpdir(), 'pal-watch-'))); t.after(() => rm(path, { recursive: true, force: true })); return path; };
/** Watches that exist only here: how many are open, and whether the next may be opened. */
function fake(limit = Infinity) {
  const open = new Map<string, { emit: (type: string, name: string | null) => void; fail: (error: any) => void }>(), state = { limit, open };
  const watch: WatchFunction = (path, _options, listener) => {
    if (open.size >= state.limit) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
    let fail: (error: any) => void = () => { throw new Error('no error listener'); };
    open.set(path, { emit: listener, fail: error => fail(error) });
    return { close: () => { open.delete(path); }, on: (_event, listen) => { fail = listen; } };
  };
  return Object.assign(state, { watch });
}

test('PAL-033 files and new folders are seen, build output and links out of the folder are not', async t => {
  const root = await folder(t), outside = await folder(t); await mkdir(join(root, 'src')); await mkdir(join(root, 'build')); await symlink(outside, join(root, 'away'));
  const seen: string[] = [], gone: string[] = [], watch = new FolderWatch([root], { changed: (_root, path, kind) => { seen.push(`${kind} ${path.slice(root.length + 1)}`); }, gone: (_root, path) => gone.push(path.slice(root.length + 1)) });
  t.after(() => watch.stop()); await watch.start(); assert.deepEqual(watch.coverage(), [{ root, state: 'watching', reason: '', folders: 2, retryAt: '' }]);
  await writeFile(join(root, 'src/a.txt'), 'a'); await until(() => seen.includes('change src/a.txt'));
  await mkdir(join(root, 'src/deep/er'), { recursive: true }); await writeFile(join(root, 'src/deep/er/b.txt'), 'b'); await until(() => seen.some(line => line.endsWith('src/deep/er/b.txt')));
  await until(() => watch.coverage()[0].folders === 4); await writeFile(join(root, 'src/deep/er/b.txt'), 'again'); await until(() => seen.includes('change src/deep/er/b.txt'));
  await writeFile(join(root, 'build/x.class'), 'x'); await writeFile(join(outside, 'y'), 'y'); await writeFile(join(root, 'src/last'), ''); await until(() => seen.some(line => line.endsWith('src/last')));
  assert.ok(!seen.some(line => /build\/|away\//.test(line)), seen.join('\n'));
  await rename(join(root, 'src/deep'), join(root, 'src/other')); await until(() => gone.includes('src/deep') && watch.coverage()[0].folders === 4);
  await rm(join(root, 'src/other'), { recursive: true }); await until(() => watch.coverage()[0].folders === 2);
});

test('PAL-033 without watches left the rest stays watched, the gap is said, and it recovers by itself', async t => {
  const root = await folder(t); for (const name of ['a', 'b', 'c', 'd']) await mkdir(join(root, name)); const said: string[] = [], system = fake(3);
  const watch = new FolderWatch([root], { changed: () => {}, covered: rows => said.push(`${rows[0].state} ${rows[0].reason}`), watch: system.watch, retryMs: 20, maxRetryMs: 60 });
  t.after(() => watch.stop()); await watch.start();
  assert.deepEqual([watch.coverage()[0].state, watch.coverage()[0].reason, watch.coverage()[0].folders, !!watch.coverage()[0].retryAt], ['partial', 'SYSTEM_LIMIT', 3, true]);
  await new Promise(r => setTimeout(r, 200)); assert.equal(system.open.size, 3); assert.deepEqual(said, ['partial SYSTEM_LIMIT'], 'said once, not at every attempt');
  system.limit = Infinity; await until(() => watch.coverage()[0].state === 'watching'); assert.equal(system.open.size, 5); assert.equal(watch.coverage()[0].retryAt, '');
  // An error that arrives later has a listener, costs only that folder, and is repaired.
  system.open.get(join(root, 'a'))!.fail(Object.assign(new Error('lost'), { code: 'EIO' })); assert.deepEqual([watch.coverage()[0].state, system.open.size], ['partial', 4]);
  await until(() => watch.coverage()[0].state === 'watching'); assert.equal(system.open.size, 5);
  await watch.stop(); assert.equal(system.open.size, 0);
});

test('PAL-033 a folder that is missing or goes away does not stop the others, and is watched again when it is back', async t => {
  const base = await folder(t), here = join(base, 'here'), missing = join(base, 'missing'); await mkdir(here); const seen: string[] = [];
  const watch = new FolderWatch([missing, here], { changed: (_root, path) => { seen.push(path.slice(base.length + 1)); }, retryMs: 20, maxRetryMs: 40 }); t.after(() => watch.stop()); await watch.start();
  const states = () => watch.coverage().map(item => item.state); assert.deepEqual(states(), ['unavailable', 'watching']); assert.equal(watch.coverage()[0].reason, 'MISSING');
  await mkdir(missing); await until(() => states()[0] === 'watching'); await writeFile(join(missing, 'x'), ''); await until(() => seen.includes('missing/x'));
  await rm(here, { recursive: true }); await until(() => states()[1] === 'unavailable'); await mkdir(here); await until(() => states()[1] === 'watching'); await writeFile(join(here, 'y'), ''); await until(() => seen.includes('here/y'));
});

test('PAL-033 a flood of changes is bounded and ends in one look at the folders as they are', async t => {
  const root = await folder(t), system = fake(); await mkdir(join(root, 'src')); let running = 0, most = 0, calls = 0;
  const watch = new FolderWatch([root], { changed: async () => { most = Math.max(most, ++running); calls++; await new Promise(r => setImmediate(r)); running--; }, watch: system.watch, maxPending: 100 }); t.after(() => watch.stop()); await watch.start();
  for (let i = 0; i < 1000; i++) system.open.get(root)!.emit('change', 'same.txt'); await until(() => calls === 1 && !running);
  for (let i = 0; i < 1050; i++) system.open.get(join(root, 'src'))!.emit('change', `f${i}`); await until(() => watch.coverage()[0].state === 'watching' && !running); await new Promise(r => setTimeout(r, 50));
  assert.equal(most, 1); assert.ok(calls <= 101, String(calls));
});

test('PAL-033 stopping during the first look leaves no watch behind', async t => {
  const root = await folder(t), system = fake(); for (let i = 0; i < 40; i++) await mkdir(join(root, `d${i}`)); const watch = new FolderWatch([root], { changed: () => {}, watch: system.watch });
  const starting = watch.start(); await until(() => system.open.size > 3); await watch.stop(); await starting; assert.equal(system.open.size, 0); assert.equal(await watch.rescan(), undefined); assert.equal(system.open.size, 0);
});

test('PAL-033 rebuilding the same files forever does not grow the collector, and a file made again is another file', async t => {
  const root = await folder(t); await mkdir(join(root, 'gen')); const seen: any[] = [], collector = new FilesystemMetadataCollector({ approvedRoots: [root] }); t.after(() => collector.stop()); await collector.start(item => seen.push(item));
  for (let round = 0; round < 8; round++) { await Promise.all(Array.from({ length: 40 }, (_, i) => writeFile(join(root, `gen/r${round}-${i}`), 'x'))); await until(() => collector.remembered >= 40); await rm(join(root, 'gen'), { recursive: true }); await until(() => collector.remembered === 0); await mkdir(join(root, 'gen')); await until(() => collector.coverage().roots[0].folders === 2); }
  await until(() => collector.remembered <= 1); // The folder itself.
  const path = join(root, 'one.txt'), of = () => seen.filter(item => item.properties.path === path); await writeFile(path, '1'); await until(() => of().some(item => item.properties.exists)); const first = of().at(-1).entityGeneration;
  await rm(path); await until(() => of().at(-1).properties.exists === false); assert.equal(of().at(-1).entityGeneration, first);
  await writeFile(path, '2'); await until(() => of().at(-1).properties.exists); assert.notEqual(of().at(-1).entityGeneration, first);
  // After a sleep each file it knew is said again, as it is now, and a folder made meanwhile is watched.
  const before = seen.length; await collector.reconcile(); assert.ok(seen.slice(before).some(item => item.properties.path === path && item.properties.eventType === 'seen' && item.properties.exists));
  await collector.stop(); const after = seen.length; await writeFile(path, '3'); await new Promise(r => setTimeout(r, 80)); assert.equal(seen.length, after); assert.equal(collector.remembered, 0);
});

test('PAL-033 memory says which approved folder it cannot watch, and a later choice starts clean', async t => {
  const directory = await folder(t), approved = join(directory, 'approved'), away = join(directory, 'away'), events: any[] = []; await mkdir(approved); await mkdir(away);
  const service = new MemoryService(directory, event => events.push(event)); t.after(() => service.close());
  await service.canonical.call('policy_update', { policy: { approved_roots: [approved, away], filesystem_enabled: true } }); await rm(away, { recursive: true });
  await service.configure({ enabled: true, paused: false, host: 'http://127.0.0.1:9', embedding_model: 'nomic-embed-text', extraction_model: '', allow_cloud_extraction: false, allow_cloud_memory: false } as any);
  const coverage = async () => ((await service.call('health')).coverage as any[]).map(item => [item.root, item.state, item.reason]);
  assert.deepEqual(await coverage(), [[approved, 'watching', ''], [away, 'unavailable', 'MISSING']]); assert.ok(events.some(event => event.type === 'collector_coverage' && event.coverage?.roots.length === 2));
  await writeFile(join(approved, 'note.md'), 'x'); await until(() => service.liveSnapshot().observations.some((item: any) => item.source === 'filesystem' && item.properties.path === join(approved, 'note.md')));
  // Two choices made at once: only the last one's collectors remain.
  await Promise.all([service.startCollectors(), service.startCollectors(), service.startCollectors()]); assert.equal(service.collectors.length, 2); assert.equal((await coverage()).length, 2);
  await service.call('policy_update', { policy: { filesystem_enabled: false } }); assert.deepEqual(await coverage(), []);
});

// The kernel's own limit, lowered only for a child process in a user namespace of its own.
const namespace = spawnSync('unshare', ['-Ur', 'sh', '-c', 'echo 20 > /proc/sys/user/max_inotify_watches'], { stdio: 'ignore' }).status === 0;
test('PAL-033 the real limit of the system ends neither the process nor the watching', { skip: namespace ? false : 'user namespaces are not available here' }, async t => {
  const root = await folder(t); for (let i = 0; i < 10; i++) await mkdir(join(root, `d${i}`));
  const module = pathToFileURL(resolve('broker/folder-watch.ts')).href, script = join(await folder(t), 'child.ts');
  await writeFile(script, `import { mkdirSync, writeFileSync } from 'node:fs';
import { FolderWatch } from ${JSON.stringify(module)};
const root = process.argv[2], seen = [], open = () => process.getActiveResourcesInfo().filter(name => /FSEvent/.test(name)).length;
const watch = new FolderWatch([root], { changed: (_root, path) => { seen.push(path); }, retryMs: 50 }); await watch.start(); const first = watch.coverage()[0];
for (let i = 0; i < 30; i++) mkdirSync(root + '/n' + i); writeFileSync(root + '/d1/file', 'x'); await new Promise(r => setTimeout(r, 400));
const later = watch.coverage()[0]; await watch.stop();
console.log(JSON.stringify({ first: [first.state, first.folders], later: [later.state, later.reason, later.folders <= 20], seen: seen.some(path => path.endsWith('/d1/file')), left: open() }));`);
  const output = execFileSync('unshare', ['-Ur', 'sh', '-c', 'echo 20 > /proc/sys/user/max_inotify_watches; exec "$0" "$1" "$2"', process.execPath, script, root], { encoding: 'utf8', timeout: 20_000 });
  assert.deepEqual(JSON.parse(output), { first: ['watching', 11], later: ['partial', 'SYSTEM_LIMIT', true], seen: true, left: 0 });
});

test('PAL-033 a folder that may not be read is named as a gap and not tried in a loop', { skip: process.getuid?.() === 0 ? 'permission bits do not bind root' : false }, async t => {
  const root = await folder(t), shut = join(root, 'shut'); await mkdir(shut); await chmod(shut, 0); t.after(() => chmod(shut, 0o700).catch(() => {}));
  const watch = new FolderWatch([root], { changed: () => {}, retryMs: 10 }); t.after(() => watch.stop()); await watch.start(); assert.deepEqual([watch.coverage()[0].state, watch.coverage()[0].reason, watch.coverage()[0].retryAt], ['partial', 'UNREADABLE', '']);
});
