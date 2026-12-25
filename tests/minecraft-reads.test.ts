/** What the Minecraft reader refuses, what it says when it could not look, and that neither costs memory or time. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { ConfinedRoot, ReadBudget, ReadRefusal, scopeOf } from '../broker/minecraft/reader.ts';
import { ZIP_LIMITS, ZipArchive, ZipSecurityError } from '../broker/minecraft/zip-reader.ts';
import { forgeJar, forgeProject, instance, jar, minecraftFixture, modsToml, put } from './fixtures/minecraft-project.ts';
import { buildZipBuffer, type ZipFixtureEntry } from './fixtures/minecraft-zip.ts';

/** An open file that answers like `bytes` but claims any size, and remembers every buffer it was asked to fill. */
function device(bytes: Buffer, size = bytes.length) {
  const asked: number[] = [];
  const handle: any = { async read(buffer: Buffer, offset: number, length: number, position: number) { asked.push(length); const bytesRead = position < bytes.length ? bytes.copy(buffer, offset, position, Math.min(bytes.length, position + length)) : 0; return { bytesRead, buffer }; } };
  return { handle, size, asked };
}
const archive = async (entries: ZipFixtureEntry[]) => { const file = device(buildZipBuffer(entries)); return { zip: await ZipArchive.open(file.handle, file.size), asked: file.asked }; };
const refused = async (work: Promise<unknown>, code: string) => await assert.rejects(work, (error: any) => { assert.ok(error instanceof ZipSecurityError || error instanceof ReadRefusal, String(error)); assert.equal(error.code, code); return true; });
const pack = (root: string) => put(root, { 'minecraftinstance.json': instance('Pack', '1.20.1', 'forge-47.3.0') });

test('PAL-004: an oversized declaration is refused before memory for it is asked for', async () => {
  const huge = 3 * 1024 ** 3;
  for (const [entry, code] of [
    [{ name: 'a', content: 'x', spoofUncompressedSize: huge }, 'member_too_large'],
    [{ name: 'a', content: 'x', spoofCompressedSize: huge }, 'member_too_large'],
    [{ name: 'a', content: 'x', compress: true, spoofCompressedSize: huge }, 'member_too_large'],
    [{ name: 'a', content: 'x', spoofUncompressedSize: 5 }, 'size_mismatch'],
    [{ name: 'a', content: 'x', compress: true, spoofUncompressedSize: 2 * 1024 * 1024 }, 'inflate_ratio_exceeded'],
  ] as [ZipFixtureEntry, string][]) {
    const { zip, asked } = await archive([entry]); await refused(zip.read('a'), code);
    assert.ok(Math.max(...asked) <= 66_000, `${code} asked for ${Math.max(...asked)} bytes`);
  }
  // A directory that claims to be huge, inside a file that claims to be large enough for it.
  const bytes = buildZipBuffer([{ name: 'a', content: 'x' }]); bytes.writeUInt32LE(ZIP_LIMITS.maxCentralDirBytes + 1, bytes.length - 10);
  const file = device(bytes); await refused(ZipArchive.open(file.handle, file.size), 'central_dir_too_large'); assert.ok(Math.max(...file.asked) <= 66_000);
  // The declared size is honest-looking but the data keeps growing.
  const bomb = deflateRawSync(Buffer.alloc(1024 * 1024));
  const { zip } = await archive([{ name: 'a', content: bomb, method: 8, spoofUncompressedSize: 1000 }]);
  await assert.rejects(zip.read('a'), (error: any) => error instanceof ZipSecurityError);
  // One job has one budget, however many files it reads.
  const budget = new ReadBudget(100, 10); budget.charge(60); assert.throws(() => budget.charge(60), (error: any) => error.code === 'budget');
});

test('PAL-004: the broker stays responsive and small while several scans run', async t => {
  const f = minecraftFixture(t), names = ['a', 'b', 'c'];
  const filler = Buffer.alloc(1024 * 1024, 7);
  for (const name of names) { pack(f.at(name)); for (let i = 0; i < 40; i++) jar(f.at(name, `mods/m${i}.jar`), { 'META-INF/mods.toml': modsToml(`m${i}`), 'big.bin': filler, [`data/m${i}/recipes/a.json`]: '{}' }); }
  forgeProject(f.at('mod'), 'm1'); forgeJar(f.at('mod/build/libs/m1-1.0.0.jar'), 'm1');
  const before = process.memoryUsage(); let last = performance.now(), worst = 0;
  const timer = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last - 10); last = now; }, 10);
  try { await Promise.all(names.map(name => f.core.minecraft.checkParity({ modRoot: f.at('mod'), packRoot: f.at(name) }))); } finally { clearInterval(timer); }
  const after = process.memoryUsage();
  assert.ok(worst < 150, `the broker was blocked for ${worst.toFixed(0)} ms`);
  // The 120 MiB of archives pass through the worker, never through the broker's own heap.
  assert.ok(after.heapUsed - before.heapUsed < 32 * 1024 * 1024, 'archive contents reached the broker heap');
});

test('PAL-005: links and special files below an approved folder have one fixed answer each', async t => {
  const f = minecraftFixture(t), root = f.at('approved'), outside = f.at('outside');
  put(root, { 'inside/real.txt': 'in', 'deep/a/b.txt': 'deep' }); put(outside, { 'secret.txt': 'CANARY-OUTSIDE', 'mods/foreign.jar': 'x' });
  symlinkSync('inside/real.txt', join(root, 'link-in')); symlinkSync(join(root, 'inside'), join(root, 'absolute-in')); symlinkSync(join(outside, 'secret.txt'), join(root, 'link-out')); symlinkSync('../outside', join(root, 'relative-out')); symlinkSync('nowhere', join(root, 'broken')); symlinkSync('loop-b', join(root, 'loop-a')); symlinkSync('loop-a', join(root, 'loop-b'));
  execFileSync('mkfifo', [join(root, 'pipe')]); writeFileSync(join(root, 'credentials.json'), 'CANARY-CREDENTIAL');
  const confined = await ConfinedRoot.open(await scopeOf(root)); t.after(() => confined.close());
  assert.equal(await confined.text('link-in'), 'in'); assert.equal(await confined.text('absolute-in/real.txt'), 'in'); assert.equal(await confined.text('deep/a/../../inside/real.txt'), 'in');
  for (const [path, code] of [['link-out', 'outside'], ['relative-out/secret.txt', 'outside'], ['../outside/secret.txt', 'outside'], ['/etc/passwd', 'outside'], ['broken', 'missing'], ['loop-a', 'too-deep'], ['pipe', 'special'], ['inside', 'not-a-file'], ['inside/real.txt/x', 'not-a-folder'], ['credentials.json', 'credential']]) await refused(confined.text(path), code);
  // What an approval left out stays out, by identity rather than by name.
  const partial = await scopeOf(root), hidden = await scopeOf(join(root, 'deep')); partial.exclude = [{ dev: hidden.dev, ino: hidden.ino }];
  const narrowed = await ConfinedRoot.open(partial); t.after(() => narrowed.close()); renameSync(join(root, 'deep'), join(root, 'renamed'));
  await refused(narrowed.text('renamed/a/b.txt'), 'excluded');
  // A folder put in the approved one's place is a different folder.
  const pinned = await scopeOf(join(root, 'inside')); renameSync(join(root, 'inside'), join(root, 'moved')); symlinkSync(outside, join(root, 'inside'));
  await assert.rejects(ConfinedRoot.open(pinned), (error: any) => error instanceof ReadRefusal); rmSync(join(root, 'inside')); mkdirSync(join(root, 'inside')); await refused(ConfinedRoot.open(pinned), 'changed');
});

test('PAL-005: a scan neither reads nor remembers what lies outside the approved folder', async t => {
  const f = minecraftFixture(t), target = f.at('pack'), store = f.at('store'); pack(target);
  forgeJar(join(store, 'shared.jar'), 'outsider', '9.9.9', { 'data/x/recipes/a.json': { canary: 'CANARY-OUTSIDE' } }); forgeJar(join(target, 'mods/own.jar'), 'own');
  symlinkSync(join(store, 'shared.jar'), join(target, 'mods/shared.jar')); symlinkSync(store, join(target, 'resourcepacks')); put(target, { 'logs/.keep': '' }); put(store, { 'latest.log': 'CANARY-LOG' }); symlinkSync(join(store, 'latest.log'), join(target, 'logs/latest.log'));
  forgeProject(f.at('mod'), 'outsider'); forgeJar(f.at('mod/build/libs/outsider-1.0.0.jar'), 'outsider');
  const parity = await f.core.minecraft.checkParity({ modRoot: f.at('mod'), packRoot: target }), resource = await f.core.minecraft.resolveResource({ targetRoot: target, resourceId: 'data/x/recipes/a.json' });
  for (const report of [parity, resource]) { assert.doesNotMatch(JSON.stringify(report), /CANARY|9\.9\.9/); assert.match(JSON.stringify(report.coverage), /outside/); }
  assert.notEqual(parity.verdict, 'exact_match'); assert.equal(resource.winner, null);
});

test('PAL-046: every member is what the archive says it is, or has a reason', async () => {
  const text = 'héllo '.repeat(2000);
  const { zip } = await archive([{ name: 'stored', content: text }, { name: 'deflated', content: text, compress: true }, { name: 'ünï/コード.json', content: '{}' }, { name: 'large', content: text, compress: true, zip64: true }, { name: 'twice', content: 'same' }, { name: 'twice', content: 'same' }, { name: 'split', content: 'one' }, { name: 'split', content: 'two' }]);
  for (const name of ['stored', 'deflated', 'large']) assert.equal((await zip.read(name)).toString('utf8'), text, name);
  assert.equal((await zip.read('ünï/コード.json')).toString(), '{}'); assert.equal((await zip.read('twice')).toString(), 'same'); assert.deepEqual(zip.ambiguous(), ['split']); await refused(zip.read('split'), 'duplicate_entry'); await refused(zip.read('absent'), 'entry_not_found');
  for (const [entry, code] of [
    [{ name: 'a', content: 'x', crc: 1 }, 'crc_mismatch'], [{ name: 'a', content: text, compress: true, crc: 1 }, 'crc_mismatch'], [{ name: 'a', content: 'x', flags: 0x0801 }, 'encrypted'],
    [{ name: 'a', content: 'x', method: 12 }, 'unsupported_method'], [{ name: 'a', content: 'x', localName: 'b' }, 'header_mismatch'], [{ name: 'a', content: 'not deflate', method: 8 }, 'corrupt_deflate'], [{ name: 'a', content: text, compress: true, spoofUncompressedSize: 5 }, 'size_mismatch'],
  ] as [ZipFixtureEntry, string][]) { const made = await archive([entry]); await refused(made.zip.read('a'), code); }
  const whole = buildZipBuffer([{ name: 'a', content: text }]);
  for (const cut of [0, 10, whole.length - 1, whole.length - 30]) { const file = device(whole.subarray(0, cut)); await refused(ZipArchive.open(file.handle, file.size), 'invalid_zip'); }
  // The file shrinks between being measured and being read.
  const shrunk = device(whole.subarray(0, 40), whole.length); await refused(ZipArchive.open(shrunk.handle, shrunk.size), 'truncated_zip');
});

test('PAL-049: what a pack scan could not read is part of its answer', async t => {
  const f = minecraftFixture(t), target = f.at('pack'), id = 'assets/x/textures/a.png'; pack(target);
  put(target, { 'resourcepacks/Large/pack.mcmeta': ' '.repeat(300 * 1024) + '{"pack":{"pack_format":15}}', ['resourcepacks/Large/' + id]: 'x', 'resourcepacks/Closed/pack.mcmeta': { pack: { pack_format: 15 } }, ['resourcepacks/Closed/' + id]: 'x', 'options.txt': 'resourcePacks:["vanilla","file/Closed","file/Large"]\n' });
  chmodSync(join(target, 'resourcepacks/Closed'), 0);
  const result = await f.core.minecraft.resolveResource({ targetRoot: target, resourceId: id }).finally(() => chmodSync(join(target, 'resourcepacks/Closed'), 0o755));
  assert.equal(result.coverage?.complete, false); assert.notEqual(result.confidence, 'verified_static');
  assert.ok(result.coverage!.examples.some(item => /Closed/.test(item.path) && item.reason === 'unreadable'), JSON.stringify(result.coverage)); assert.match(JSON.stringify(result), /too-large/);
  // Oversized settings are refused by size, not read.
  put(target, { 'options.txt': 'resourcePacks:["file/Large"]\n' + 'x'.repeat(3 * 1024 * 1024) });
  assert.match(JSON.stringify((await f.core.minecraft.resolveResource({ targetRoot: target, resourceId: id })).coverage), /options\.txt/);
});

test('PAL-049: a hook late in a large source tree is found', async t => {
  const f = minecraftFixture(t), mod = f.at('mod'); forgeProject(mod);
  put(mod, Object.fromEntries(Array.from({ length: 450 }, (_v, i) => [`src/main/java/a/C${String(i).padStart(3, '0')}.java`, `class C${i} {}\n`]))); put(mod, { 'src/main/java/z/Late.java': '// AddPackFindersEvent is only named here\nclass Late {\n  void on(AddPackFindersEvent event) {}\n}\n', 'src/main/resources/data/x/recipes/a.json': '{}' });
  pack(f.at('pack')); const result = await f.core.minecraft.resolveResource({ targetRoot: f.at('pack'), modRoot: mod, resourceId: 'data/x/recipes/a.json' });
  assert.ok(result.programmaticHooks.some(hook => /Late\.java/.test(hook.file) && hook.line === 3), JSON.stringify(result.programmaticHooks)); assert.ok(!result.programmaticHooks.some(hook => hook.line === 1));
});

test('a cancelled scan stops at the next file', async t => {
  const f = minecraftFixture(t), root = f.at('r'); put(root, { a: 'x' }); const controller = new AbortController(); controller.abort();
  const confined = await ConfinedRoot.open(await scopeOf(root)); t.after(() => confined.close()); await assert.rejects(confined.text('a', 10, controller.signal), (error: any) => error.name === 'AbortError');
  const handle = await open(join(root, 'a')); await handle.close();
});

test('PAL-036: the profile fields that claim an effect have one', async t => {
  const f = minecraftFixture(t), target = f.at('pack'), mod = f.at('mod'), { minecraft } = f.core;
  put(target, { 'options.txt': '', 'logs/latest.log': '' });
  jar(join(target, 'mods/other.jar'), { 'META-INF/mods.toml': modsToml('other', '1.0.0', 'authors="Someone Else"\n') }); jar(join(target, 'mods/own.jar'), { 'META-INF/mods.toml': modsToml('own', '1.0.0', 'authors="Someone Else, Ada"\n') });
  assert.match(await minecraft.protectedJar(join(target, 'mods/other.jar')), /not marked as yours/); assert.match(await minecraft.protectedJar(join(target, 'mods/own.jar')), /not marked as yours/); assert.equal(await minecraft.protectedJar(join(target, 'mods/new.jar')), ''); assert.equal(await minecraft.protectedJar(f.at('mod/build/libs/own.jar')), '');
  await minecraft.saveProfile({ schema: 1, firstPartyAuthors: ['ada'], aliases: { short: 'example' }, defaultLoader: 'forge' });
  assert.equal(await minecraft.protectedJar(join(target, 'mods/own.jar')), ''); assert.match(await minecraft.protectedJar(join(target, 'mods/other.jar')), /not marked as yours/);
  assert.deepEqual(await minecraft.unalias({ modId: 'short', resourceId: 'x' }), { modId: 'example', resourceId: 'x' });
  // The usual loader decides only where the instance itself does not say which one it runs.
  forgeProject(mod); jar(join(mod, 'build/libs/example-1.0.0.jar'), { 'META-INF/mods.toml': modsToml('example') }); jar(join(target, 'mods/example-1.0.0.jar'), { 'META-INF/mods.toml': modsToml('example') });
  const usual = await minecraft.checkParity({ modRoot: mod, packRoot: target }); assert.equal(usual.verdict, 'exact_match');
  await minecraft.patchProfile({ set: { thirdPartyReadOnlyGuard: false } }); assert.equal(await minecraft.protectedJar(join(target, 'mods/other.jar')), '');
});
