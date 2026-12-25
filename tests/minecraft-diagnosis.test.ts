/** MC-06: a run read from its own files. The logs here are made up in the layouts Forge, NeoForge and Fabric write. */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { linkageOf, rangeFromWords, unmetIn } from '../broker/minecraft/diagnostics/causes.ts';
import { readLogDocument } from '../broker/minecraft/diagnostics/ingest.ts';
import { mixinFailure } from '../broker/minecraft/diagnostics/mixins.ts';
import { startOf } from '../broker/minecraft/diagnostics/triage.ts';
import { JarIndex } from '../broker/minecraft/index.ts';
import { runOperation } from '../broker/minecraft/operations.ts';
import { ConfinedRoot, scopeOf } from '../broker/minecraft/reader.ts';
import type { AnalysisReport } from '../broker/minecraft/types.ts';
import { forgeJar, forgeProject, instance, neoJar, put } from './fixtures/minecraft-project.ts';

const day = '24Dec2026', launch = (time: string, forge = '47.3.0') => `[${day} ${time}.100] [main/INFO] [cpw.mods.modlauncher.Launcher/MODLAUNCHER]: ModLauncher running: args [--launchTarget, forgeclient, --fml.forgeVersion, ${forge}, --fml.mcVersion, 1.20.1]`;
const line = (time: string, level: string, text: string, thread = 'main', logger = 'net.minecraft/') => `[${day} ${time}.200] [${thread}/${level}] [${logger}]: ${text}`;
const valid = (file: string, id: string, version: string) => line('10:00:02', 'DEBUG', `Found valid mod file ${file} with {${id}} mods - versions {${version}}`);
const crash = (description: string, trace: string, more = '', time = '2026-12-24 10:00:30') => `---- Minecraft Crash Report ----\n// Hi. I'm Minecraft, and I'm a crashaholic.\n\nTime: ${time}\nDescription: ${description}\n\n${trace}\n\n\nA detailed walkthrough of the error, its code path and all known details is as follows:\n---------------------------------------------------------------------------------------\n\n${more}-- System Details --\nDetails:\n\tMinecraft Version: 1.20.1\n\tJava Version: 17.0.8, Microsoft\n\tMemory: 1000 bytes (0 MiB) / 2000 bytes (0 MiB) up to 4294967296 bytes (4096 MiB)\n\tModLauncher: 10.0.9`;
const at = (time: string) => new Date(2026, 11, 24, ...time.split(':').map(Number) as [number, number, number]);

function world(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'pal runs-')), index = new JarIndex(join(directory, 'index.sqlite')), root = join(directory, 'My Pack'); t.after(() => { index.close(); rmSync(directory, { recursive: true, force: true }); });
  put(root, { 'minecraftinstance.json': instance('My Pack', '1.20.1', 'forge-47.3.0'), 'mods/.keep': '' });
  const write = (rel: string, text: string | Buffer, time: string) => { put(root, { [rel]: text }); utimesSync(join(root, rel), at(time), at(time)); }, mod = (id: string, version = '1.0.0', entries = {}, time = '09:00:00', make = forgeJar) => { const file = `mods/${id}-${version}.jar`; make(join(root, file), id, version, entries); utimesSync(join(root, file), at(time), at(time)); };
  const triage = async (more: any = {}) => { const input = { target: await scopeOf(more.target || root), ...more, ...(more.mod ? { mod: await scopeOf(more.mod) } : {}) }; if (more.target) input.target = await scopeOf(more.target); return await runOperation(index, 'triageRun', input, AbortSignal.timeout(30_000)) as AnalysisReport; };
  const document = async (rel: string, watch?: string[]) => { const opened = await ConfinedRoot.open(await scopeOf(root)); try { return (await readLogDocument(opened, rel, { watch })).document; } finally { await opened.close(); } };
  return { directory, root, write, mod, triage, document };
}
const rows = (report: AnalysisReport, id: string) => report.tables.find(table => table.id === id)?.rows || [], first = (report: AnalysisReport) => report.findings[0];

test('dependency words of the loaders become ranges, and unknown words stay words', () => {
  assert.equal(rangeFromWords('4.8.3 or above, and below 5'), '[4.8.3,5)'); assert.equal(rangeFromWords('above 1.2, and 2.0 or below'), '(1.2,2.0]'); assert.equal(rangeFromWords('between 1 and 2 (inclusive)'), '[1,2]'); assert.equal(rangeFromWords('between 1 and 2 (exclusive)'), '(1,2)');
  assert.equal(rangeFromWords('9.1 or above'), '[9.1,)'); assert.equal(rangeFromWords('below 3'), '(,3)'); assert.equal(rangeFromWords('7.7.5+1.20.1'), '[7.7.5+1.20.1]'); assert.equal(rangeFromWords('any'), null); assert.equal(rangeFromWords('something else entirely'), undefined);
  assert.deepEqual(unmetIn('Mod townstead requires mca 7.7.5 or above\nCurrently, mca is not installed', 4), { by: 'townstead', needs: 'mca', range: '7.7.5 or above', found: null, line: 4 });
  assert.equal(unmetIn('Mod compat only supports guards \nCurrently, guards is 1.6.19', 1)?.found, '1.6.19');
  assert.deepEqual(unmetIn("Mod 'Thing' (thing) 1.0.0 requires version 1.2 or later of 'Lib' (lib), but only the wrong version is present: 1.0!", 1), { by: 'thing', needs: 'lib', range: '1.2 or later', found: '1.0', line: 1 });
  assert.equal(unmetIn("Mod 'Thing' (thing) 1.0.0 requires any version of fabric-api, which is missing!", 1)?.found, null);
});

test('linkage messages of Java 17 and 21 name what is missing', () => {
  assert.deepEqual(linkageOf('java.lang.NoSuchMethodError', "'net.minecraft.world.item.Item$Properties net.minecraft.world.item.Item$Properties.stacksTo(int)'"), { type: 'method', owner: 'net.minecraft.world.item.Item$Properties', member: 'stacksTo', user: null });
  assert.equal(linkageOf('java.lang.NoClassDefFoundError', 'com/other/Api')?.owner, 'com.other.Api'); assert.equal(linkageOf('java.lang.NoClassDefFoundError', 'Could not initialize class com.a.B')?.type, 'init');
  assert.deepEqual(linkageOf('java.lang.NoSuchFieldError', "Class com.a.Kind does not have member field 'com.a.Kind GUARD'"), { type: 'field', owner: 'com.a.Kind', member: 'GUARD', user: null });
  const missing = linkageOf('java.lang.AbstractMethodError', "Missing implementation of resolved method 'abstract net.minecraft.resources.ResourceLocation getIconTexture()' of abstract class com.a.TabBase."); assert.equal(missing?.member, 'getIconTexture'); assert.equal(missing?.user, 'com.a.TabBase');
  assert.equal(linkageOf('java.lang.RuntimeException', 'Attempted to load class net/minecraft/client/Minecraft for invalid dist DEDICATED_SERVER')?.type, 'side'); assert.equal(linkageOf('java.lang.IllegalStateException', 'x'), null);
  const mixin = mixinFailure("org.spongepowered.asm.mixin.injection.throwables.InvalidInjectionException: Critical injection failure: @Inject annotation on onUse could not find any targets matching 'releaseUsing' in com.lib.Bow. Using refmap runic.refmap.json [PREINJECT Applicator Phase -> runic.mixins.json:compat.BowMixin -> Prepare Injections]");
  assert.deepEqual([mixin?.config, mixin?.mixin, mixin?.injector, mixin?.handler, mixin?.selector, mixin?.refmap], ['runic.mixins.json', 'compat.BowMixin', 'Inject', 'onUse', 'releaseUsing', 'runic.refmap.json']);
});

test('one file with an earlier good launch: only the failed one is judged, and nothing private is quoted', async t => {
  const { write, mod, triage, document } = world(t); mod('runic', '2.0.0'); mod('other');
  const home = homedir(), text = [
    launch('09:30:00'), valid('runic-2.0.0.jar', 'runic', '2.0.0'), line('09:30:20', 'INFO', 'Sound engine started', 'Render thread'),
    launch('10:00:00'), valid('runic-1.9.0.jar', 'runic', '1.9.0'), line('10:00:03', 'WARN', "Couldn't parse data file other:recipes/gone from other:recipes/gone.json", 'Worker-Main-1'),
    line('10:00:04', 'INFO', '[CHAT] <Somebody> runic is missing, error, crash!', 'Render thread'), line('10:00:04', 'INFO', 'Connecting to play.example.org, 25565', 'Render thread'),
    line('10:00:05', 'ERROR', `Could not read ${home}/games/secret-folder/options.txt token=abcdef123456`, 'Render thread'),
    line('10:00:06', 'FATAL', 'Reported exception thrown!', 'Render thread'),
    'java.lang.RuntimeException: Ticking screen', '\tat net.minecraft.client.Minecraft.tick(Minecraft.java:10) ~[client.jar:?] {}',
    'Caused by: java.lang.IllegalStateException: runic state', '\tat com.runic.Core.start(Core.java:42) ~[runic-2.0.0.jar%23100!/:2.0.0] {}', '\tat net.minecraft.Util.run(Util.java:3) ~[client.jar:?] {}', '\t... 12 more', '',
  ].join('\n');
  write('logs/latest.log', text, '10:00:30'); const parsed = await document('logs/latest.log', ['runic']);
  assert.equal(parsed.launches.length, 2); assert.deepEqual([parsed.launches[0].ready, parsed.launches[1].ready], [true, false]); assert.equal(parsed.launches[1].mods.runic.version, '1.9.0'); assert.equal(parsed.exceptions[0].line, 11); assert.equal(parsed.exceptions[0].chain[1].frameCount, 14);
  assert.equal(text.slice(0, parsed.exceptions[0].offset).split('\n').length, 11);
  const report = await triage(); assert.equal(report.verdict, 'cause_found'); const cause = first(report); assert.equal(cause.rule, 'crash'); assert.equal(cause.severity, 'error'); assert.match(cause.title, /^runic: IllegalStateException: runic state/); assert.equal(cause.evidence[0].line, 13); assert.match(cause.detail!, /Core\.start \(Core\.java:42\)/);
  assert.deepEqual(rows(report, 'launches').map(row => [row[0], row[6], row[7]]), [['0', 'yes', 'no'], ['1', 'no', 'yes']]); assert.deepEqual(rows(report, 'versions'), [['runic', '1.9.0', '2.0.0', '5']]);
  const skipped = report.findings.find(item => item.rule === 'data-skipped')!; assert.equal(skipped.severity, 'info'); assert.match(skipped.title, /^other: 1 file/);
  const all = JSON.stringify(report); for (const secret of ['Somebody', 'play.example.org', 'abcdef123456', home + '/games']) assert.ok(!all.includes(secret), secret);
  const earlier = await triage({ launch: 0 }); assert.equal(earlier.verdict, 'no_failure'); assert.equal((earlier.data as any).ready, true); await assert.rejects(triage({ launch: 5 }), /numbered from 0/);
});

test('an unmet dependency is checked against what is installed now', async t => {
  const { root, write, mod, triage } = world(t); mod('needy'); mod('lib', '1.0.0');
  const section = `-- MOD needy --\nDetails:\n\tMod File: /somewhere/mods/needy-1.0.0.jar\n\tFailure message: Mod needy requires lib 2.0 or above\n\t\tCurrently, lib is 1.0.0\n\tMod Version: 1.0.0\n\tMod Issue URL: NOT PROVIDED\n\tException message: MISSING EXCEPTION MESSAGE\nStacktrace:\n\tat net.minecraftforge.logging.CrashReportExtender.x(CrashReportExtender.java:63) ~[forge.jar:?] {}\n\n`;
  write('crash-reports/crash-2026-12-24_10.00.30-fml.txt', crash('Mod loading error has occurred', 'java.lang.Exception: Mod Loading has failed\n\tat net.minecraftforge.logging.CrashReportExtender.y(CrashReportExtender.java:55) ~[forge.jar:?] {}', section), '10:00:30');
  const report = await triage(); assert.equal(first(report).rule, 'dependency-unmet'); assert.equal(first(report).confidence, 'verified'); assert.match(first(report).title, /needy needs lib 2\.0 or above, and found 1\.0\.0/); assert.equal(report.findings.length, 1); assert.ok(!JSON.stringify(report.limitations).includes('may be cut off'));
  // The same report after the library was replaced no longer describes the instance.
  rmSync(join(root, 'mods/lib-1.0.0.jar')); mod('lib', '2.1.0', {}, '11:00:00'); const later = await triage();
  assert.equal(first(later).confidence, 'likely'); assert.match(first(later).detail!, /Against this: lib-2\.1\.0\.jar \(2\.1\.0\) is installed now and meets this/); assert.ok(later.limitations.some(text => /1 mod file changed after this run/.test(text))); assert.equal(later.confidence, 'partial');
});

test('a crash report belongs to a log only when its time lies in that launch', async t => {
  const { write, mod, triage } = world(t); mod('runic', '1.0.0');
  const trace = 'java.lang.NoClassDefFoundError: com/gone/Api\n\tat com.runic.Screen.open(Screen.java:7) ~[runic-1.0.0.jar%23100!/:1.0.0] {}\nCaused by: java.lang.ClassNotFoundException: com.gone.Api\n\t... 3 more';
  write('crash-reports/crash-2026-12-24_08.00.00-client.txt', crash('Ticking screen', trace), '08:00:00'); write('logs/latest.log', [launch('10:00:00'), valid('runic-1.0.0.jar', 'runic', '1.0.0'), line('10:00:20', 'INFO', 'Sound engine started', 'Render thread'), ''].join('\n'), '10:00:40');
  const old = await triage(); assert.equal(old.verdict, 'no_failure'); assert.ok(old.limitations.some(text => /belongs to an earlier launch/.test(text))); assert.equal((old.data as any).report, null);
  write('crash-reports/crash-2026-12-24_10.00.30-client.txt', crash('Ticking screen', trace), '10:00:30');
  const now = await triage(); assert.equal(first(now).rule, 'missing-class'); assert.match(first(now).title, /^runic uses com\.gone\.Api, which is not there/); assert.match(first(now).detail!, /No installed file has a class in that package/); assert.match(first(now).evidence[0].path, /10\.00\.30/);
  const named = await triage({ file: 'crash-reports/crash-2026-12-24_08.00.00-client.txt' }); assert.equal(first(named).rule, 'missing-class');
  assert.equal(startOf({ started: '23:59:50' }, at('00:00:10').getTime()), at('00:00:10').getTime() - 20_000);
});

test('a bare wrapper is explained by what it suppressed, and development builds are recognized', async t => {
  const { write, mod, triage } = world(t); mod('npcs');
  const trace = "java.lang.RuntimeException: null\n\tat net.minecraftforge.registries.GameData.postRegisterEvents(GameData.java:315) ~[forge.jar:?] {}\n\tSuppressed: net.minecraftforge.fml.ModLoadingException: NPCs (npcs) encountered an error during the common_setup event phase\n\t\tat net.minecraftforge.fml.javafmlmod.FMLModContainer.acceptEvent(FMLModContainer.java:123) ~[javafmllanguage.jar:?] {}\n\tCaused by: java.lang.NoSuchMethodError: 'net.minecraft.world.item.Item$Properties net.minecraft.world.item.Item$Properties.stacksTo(int)'\n\t\tat com.npcs.Items.make(Items.java:23) ~[npcs-1.0.0.jar%23100!/:1.0.0] {}\n\tSuppressed: java.lang.IllegalStateException: second";
  write('crash-reports/crash-2026-12-24_10.00.30-client.txt', crash('Initializing game', trace), '10:00:30');
  const cause = first(await triage()); assert.equal(cause.rule, 'missing-member'); assert.match(cause.title, /^npcs uses Item\$Properties\.stacksTo/); assert.match(cause.detail!, /development build/); assert.match(cause.detail!, /1 further failure/);
});

test('NeoForge load failures are read in their own layout, and a folder without runs says so', async t => {
  const { directory, root, write, mod, triage } = world(t); put(root, { 'minecraftinstance.json': instance('My Pack', '1.21.1', 'neoforge-21.1.148') });
  const neo = (id: string, version: string, entries = {}, time = '09:00:00') => mod(id, version, entries, time, neoJar); neo('crime', '1.0.1');
  const text = `---- Minecraft Crash Report ----\n// Oops.\n\nTime: 2026-12-24 10:00:30\nDescription: Mod loading failures have occurred; consult the issue messages for more details\n\nnet.neoforged.neoforge.logging.CrashReportExtender$ModLoadingCrashException: Mod loading has failed\n\n\nA detailed walkthrough of the error, its code path and all known details is as follows:\n---------------------------------------------------------------------------------------\n\n-- Mod loading issue for: crime --\nDetails:\n\tMod file: /x/mods/crime-1.0.1.jar\n\tFailure message: Mod crime requires geckolib 4.8.3 or above, and below 5\n\t\tCurrently, geckolib is not installed\n\tMod version: 1.0.1\n\tMod issues URL: <No issues URL found>\n\tException message: <No associated exception found>\n\n-- System Details --\nDetails:\n\tMinecraft Version: 1.21.1\n\tNeoForge: 21.1.148`;
  write('crash-reports/crash-2026-12-24_10.00.30-fml.txt', text, '10:00:30');
  const report = await triage(); assert.equal(first(report).confidence, 'verified'); assert.match(first(report).title, /crime needs geckolib 4\.8\.3 or above, and below 5, and it was not there/); assert.equal((report.data as any).loader, 'neoforge'); assert.equal((report.data as any).mcVersion, '1.21.1');
  const later = join(directory, 'nothing'); put(later, { 'logs/x.txt': '' }); assert.equal((await triage({ target: later })).verdict, 'nothing_to_read');
});

test('a class that failed to set up, and a mod file replaced while the game ran', async t => {
  const { write, mod, triage } = world(t); const classes = JSON.parse(readFileSync(new URL('./fixtures/minecraft-classes.json', import.meta.url), 'utf8')) as Record<string, Record<string, string>>, group = Object.values(classes).find(item => Object.keys(item).some(name => /^com\/.*\.class$/.test(name)))!, name = Object.keys(group).find(item => /^com\/.*\.class$/.test(item))!, className = name.slice(0, -6).replaceAll('/', '.');
  mod('swapped', '1.0.0', Object.fromEntries(Object.entries(group).map(([path, data]) => [path, Buffer.from(data, 'base64')])), '09:59:30');
  write('crash-reports/crash-2026-12-24_10.00.30-client.txt', crash('Rendering screen', `java.lang.NoClassDefFoundError: ${name.slice(0, -6)}\n\tat net.minecraft.client.Minecraft.tick(Minecraft.java:1) ~[client.jar:?] {}`), '10:00:30');
  const replaced = first(await triage()); assert.equal(replaced.rule, 'missing-class'); assert.ok(replaced.title.includes(className)); assert.match(replaced.detail!, /written 1 minute before the crash: replacing a mod while the game runs/);
  write('logs/latest.log', [launch('10:00:00'), line('10:00:05', 'ERROR', 'Failed', 'Render thread'), 'java.lang.ExceptionInInitializerError: null', `\tat ${className}.<clinit>(X.java:5) ~[swapped-1.0.0.jar%23100!/:1.0.0] {}`, 'Caused by: java.lang.ArithmeticException: / by zero', `\tat ${className}.<clinit>(X.java:5) ~[swapped-1.0.0.jar%23100!/:1.0.0] {}`, line('10:00:06', 'FATAL', 'Reported exception thrown!', 'Render thread'), `java.lang.NoClassDefFoundError: Could not initialize class ${className}`, '\tat net.minecraft.client.Minecraft.tick(Minecraft.java:1) ~[client.jar:?] {}', ''].join('\n'), '10:00:10');
  const twice = await triage({ file: 'logs/latest.log' }), repeat = twice.findings.find(item => item.rule === 'class-failed-earlier')!; assert.match(repeat.detail!, /first failure is on line 3: ArithmeticException/);
});

test('damaged, rotated, repeated and cut-off files stay usable and say what is missing', async t => {
  const { root, write, mod, triage, document } = world(t); mod('runic');
  const group = [line('10:00:05', 'ERROR', 'Error in handler', 'Render thread'), 'java.lang.IllegalStateException: again', '\tat com.runic.Core.tick(Core.java:9) ~[runic-1.0.0.jar%23100!/:1.0.0] {}'].join('\n');
  write('logs/latest.log', Buffer.concat([Buffer.from([launch('10:00:00'), group, group, group, ''].join('\n')), Buffer.from([0x5b, 0xff, 0xfe, 0x80, 0x0a]), Buffer.from(line('10:00:09', 'FATAL', 'Reported exception thrown!', 'Render thread') + '\njava.lang.RuntimeException: cut')]), '10:00:30');
  const parsed = await document('logs/latest.log'); assert.equal(parsed.exceptions[0].count, 3); assert.equal(parsed.exceptions.length, 2); assert.equal(parsed.exceptions[0].line, 3); assert.equal(parsed.exceptions[0].lastLine, 9);
  assert.ok(parsed.limitations.some(text => /not valid text/.test(text)) && parsed.limitations.some(text => /no end/.test(text)) && parsed.limitations.some(text => /no stack trace/.test(text)));
  const report = await triage(); assert.equal(report.confidence, 'partial'); assert.equal(first(report).confidence, 'possible'); assert.equal(report.verdict, 'cause_unclear'); assert.ok(report.findings.some(item => item.severity === 'warning' && /3 times/.test(item.title)));
  write('logs/2026-12-23-1.log.gz', gzipSync([launch('10:00:00'), line('10:00:04', 'INFO', 'Sound engine started', 'Render thread'), ''].join('\n')), '09:00:00'); assert.equal((await triage({ file: 'logs/2026-12-23-1.log.gz' })).verdict, 'no_failure');
  write('logs/2026-12-23-2.log.gz', Buffer.from('not gzip'), '09:00:00'); assert.equal((await triage({ file: 'logs/2026-12-23-2.log.gz' })).verdict, 'unreadable');
  // Rotation while reading: the old file moves away and a new one takes its name.
  const big = join(root, 'logs/latest.log'); writeFileSync(big, launch('10:00:00') + '\n' + (line('10:00:01', 'INFO', 'x'.repeat(200)) + '\n').repeat(40_000)); const opened = await ConfinedRoot.open(await scopeOf(root));
  try { const locate = opened.locate.bind(opened); let turned = false;
    opened.locate = async (rel, signal) => { const found = await locate(rel, signal); if (!turned) { turned = true; renameSync(big, big + '.old'); writeFileSync(big, 'new\n'); } return found; };
    assert.ok((await readLogDocument(opened, 'logs/latest.log')).document.limitations.some(text => /rotated or replaced/.test(text))); } finally { await opened.close(); }
  appendFileSync(big, ''); assert.equal(readFileSync(big, 'utf8'), 'new\n');
});

test('stack frames of the user’s own mod lead to lines of the project', async t => {
  const { directory, write, mod, triage } = world(t); mod('example'); const project = join(directory, 'My Mod'); forgeProject(project, 'example', { 'src/main/java/com/example/Core.java': 'package com.example;\nclass Core {\n  void tick() { throw new IllegalStateException(); }\n}\n' });
  write('crash-reports/crash-2026-12-24_10.00.30-client.txt', crash('Ticking entity', 'java.lang.IllegalStateException: no\n\tat com.example.Core.tick(Core.java:3) ~[example-1.0.0.jar%23100!/:1.0.0] {}'), '10:00:30');
  const report = await triage({ mod: project }), span = first(report).evidence.find(item => item.path.endsWith('.java')); assert.equal(span?.path, 'src/main/java/com/example/Core.java'); assert.equal(span?.line, 3); assert.equal(span?.target, 'My Mod');
  write('hs_err_pid99.log', '#\n# A fatal error has been detected by the Java Runtime Environment:\n#\n#  SIGSEGV (0xb) at pc=0x0, pid=99, tid=1\n#\n# Problematic frame:\n# C  [libnvidia-glcore.so.550+0x1234]\n#\n', '10:00:31'); write('logs/latest.log', launch('10:00:00') + '\n', '10:00:20');
  const native = await triage(); assert.equal(first(native).rule, 'java-crashed'); assert.match(first(native).title, /libnvidia-glcore/);
});
