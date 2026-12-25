/** The verdicts of the 2026-07 audit, kept as regressions: PAL-007 to PAL-016, PAL-037, PAL-047, PAL-048 and PAL-068. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyAuxiliaryJar } from '../broker/minecraft/jars.ts';
import { detectMinecraftTarget, quickMinecraftMarkers } from '../broker/minecraft/detect.ts';
import { targetIdentitySchema } from '../broker/minecraft/types.ts';
import { forgeJar, forgeProject, instance, jar, minecraftFixture, modsToml, neoJar, neoProject, put } from './fixtures/minecraft-project.ts';

const pack = (root: string, version = '1.20.1', loader = 'forge-47.3.0') => put(root, { 'minecraftinstance.json': instance('Pack', version, loader), 'mods/.keep': '' });

test('PAL-007: parity compares the mod that was asked for, never a sibling', async t => {
  const f = minecraftFixture(t), mod = f.at('suite'), target = f.at('pack'); pack(target);
  put(mod, { 'settings.gradle': "include 'a','b'\n", 'gradle.properties': 'minecraft_version=1.20.1\nforge_version=47.3.0\n', 'build.gradle': '' });
  for (const id of ['a_mod', 'b_mod']) { const folder = join(mod, id[0]); put(folder, { 'build.gradle': "plugins { id 'net.minecraftforge.gradle' }\n", 'src/main/resources/META-INF/mods.toml': modsToml(id) }); forgeJar(join(folder, `build/libs/${id}-1.0.0.jar`), id); }
  forgeJar(join(target, 'mods/b_mod-1.0.0.jar'), 'b_mod');
  const check = (modId?: string) => f.core.minecraft.checkParity({ modRoot: mod, packRoot: target, modId });
  assert.equal((await check('a_mod')).verdict, 'not_installed');
  forgeJar(join(target, 'mods/a_mod-1.0.0.jar'), 'a_mod');
  const both = await check('a_mod'); assert.equal(both.verdict, 'exact_match'); assert.deepEqual(both.installedArtifacts.map(v => v.modIds), [['a_mod']]);
  const open = await check(); assert.equal(open.verdict, 'selection_required'); assert.deepEqual([...new Set(open.choices!.map(v => v.modId))].sort(), ['a_mod', 'b_mod']);
  forgeJar(join(target, 'mods/a_mod-copy.jar'), 'a_mod', '0.9.0'); assert.equal((await check('a_mod')).verdict, 'duplicate_mod_id');
});

test('PAL-007: the loader of the pack decides between two builds with one mod id, and an older identical build is named as such', async t => {
  const f = minecraftFixture(t), mod = f.at('multi'), target = f.at('pack'); pack(target, '1.21.1', 'neoforge-21.1.148');
  put(mod, { 'settings.gradle': "include 'forge','neoforge'\n", 'gradle.properties': 'minecraft_version=1.21.1\nmod_id=dual\n', 'build.gradle': '' });
  forgeProject(join(mod, 'forge'), 'dual'); neoProject(join(mod, 'neoforge'), 'dual');
  forgeJar(join(mod, 'forge/build/libs/dual-forge-1.0.0.jar'), 'dual'); neoJar(join(mod, 'neoforge/build/libs/dual-neoforge-1.0.0.jar'), 'dual', '1.0.0', { 'a.txt': 'neo' });
  neoJar(join(target, 'mods/dual-neoforge-1.0.0.jar'), 'dual', '1.0.0', { 'a.txt': 'neo' });
  const report = await f.core.minecraft.checkParity({ modRoot: mod, packRoot: target });
  assert.equal(report.verdict, 'exact_match'); assert.deepEqual(report.builtArtifacts.map(v => v.loader), ['neoforge']);
  const newer = join(mod, 'neoforge/build/libs/dual-neoforge-1.1.0.jar'); neoJar(newer, 'dual', '1.1.0', { 'a.txt': 'newer' });
  const later = Date.now() / 1000 + 60; utimesSync(newer, later, later);
  put(join(mod, 'neoforge'), { 'gradle.properties': 'minecraft_version=1.21.1\nneo_version=21.1.148\nmod_id=dual\nmod_version=1.1.0\n', 'src/main/resources/META-INF/neoforge.mods.toml': modsToml('dual', '1.1.0') });
  assert.equal((await f.core.minecraft.checkParity({ modRoot: mod, packRoot: target })).verdict, 'older_build_installed');
});

test('PAL-008: a rewrite that keeps size and modification time is still a different file', async t => {
  const f = minecraftFixture(t), mod = f.at('mod'), target = f.at('pack'); pack(target); forgeProject(mod);
  const built = join(mod, 'build/libs/example-1.0.0.jar'), installed = join(target, 'mods/example-1.0.0.jar');
  forgeJar(built, 'example', '1.0.0', { 'x.txt': 'AAAA' }); forgeJar(installed, 'example', '1.0.0', { 'x.txt': 'AAAA' });
  assert.equal((await f.core.minecraft.checkParity({ modRoot: mod, packRoot: target })).verdict, 'exact_match');
  const before = statSync(installed), other = f.at('other.jar'); forgeJar(other, 'example', '1.0.0', { 'x.txt': 'BBBB' });
  writeFileSync(installed, readFileSync(other)); utimesSync(installed, before.atimeMs / 1000, before.mtimeMs / 1000);
  assert.equal(statSync(installed).size, before.size); assert.equal(statSync(installed).ino, before.ino);
  const after = await f.core.minecraft.checkParity({ modRoot: mod, packRoot: target });
  assert.equal(after.verdict, 'same_name_sha_mismatch'); assert.equal(after.installedArtifacts[0].hashState, 'fresh');
});

test('PAL-009: only an enabled pack can win', async t => {
  const f = minecraftFixture(t), target = f.at('pack'); pack(target);
  put(target, { 'options.txt': 'resourcePacks:["vanilla"]\n', 'resourcepacks/Off/pack.mcmeta': { pack: { pack_format: 15, description: '' } }, 'resourcepacks/Off/assets/t/lang/en_us.json': { a: 'off' } });
  const ask = () => f.core.minecraft.resolveResource({ targetRoot: target, resourceId: 't:lang/en_us.json', domain: 'assets' });
  const off = await ask(); assert.equal(off.winner, null); assert.equal(off.layers[0].state, 'disabled');
  jar(join(target, 'mods/t-1.jar'), { 'META-INF/mods.toml': modsToml('t'), 'resourcepacks/extra/pack.mcmeta': { pack: { pack_format: 15, description: '' } }, 'resourcepacks/extra/assets/t/lang/en_us.json': { a: 'builtin' } });
  const builtin = await ask(); assert.equal(builtin.winner, null); assert.ok(builtin.layers.every(layer => layer.state !== 'active'));
  put(target, { 'options.txt': 'resourcePacks:["vanilla","file/Off"]\n' });
  const on = await ask(); assert.equal(on.winner?.sourceName, 'Off'); assert.equal(on.layers.find(v => v.sourceName === 'Off')?.state, 'active');
});
test('PAL-009: two mods that supply one file are a tie, not a winner', async t => {
  const f = minecraftFixture(t), target = f.at('pack'); pack(target);
  for (const id of ['one', 'two']) forgeJar(join(target, `mods/${id}.jar`), id, '1.0.0', { 'data/shared/recipes/x.json': { type: 'minecraft:crafting_shapeless', from: id } });
  const result = await f.core.minecraft.resolveResource({ targetRoot: target, resourceId: 'data/shared/recipes/x.json' });
  assert.equal(result.winner, null); assert.equal(result.layers.length, 2); assert.notEqual(result.confidence, 'verified_static');
});

test('PAL-010: source files are a preview beside the installed answer', async t => {
  const f = minecraftFixture(t), target = f.at('pack'), mod = f.at('mod'); pack(target); forgeProject(mod, 'example', { 'src/main/resources/data/example/recipes/x.json': { type: 'a', source: true } });
  const none = await f.core.minecraft.resolveResource({ targetRoot: target, resourceId: 'data/example/recipes/x.json', modRoot: mod });
  assert.equal(none.winner, null); assert.equal(none.layers.length, 0); assert.equal(none.sourcePreview?.length, 1);
  forgeJar(join(target, 'mods/example.jar'), 'example', '1.0.0', { 'data/example/recipes/x.json': { type: 'a' } });
  const both = await f.core.minecraft.resolveResource({ targetRoot: target, resourceId: 'data/example/recipes/x.json', modRoot: mod });
  assert.equal(both.winner?.sourceKind, 'mod_jar'); assert.equal(both.sourcePreview?.length, 1);
});

test('PAL-011: a tag that cannot be read is a problem, never an empty merge', async t => {
  const f = minecraftFixture(t), root = f.at('datapack'); put(root, { 'pack.mcmeta': { pack: { pack_format: 15, description: '' } }, 'data/t/tags/items/one.json': '{oops', 'data/t/tags/items/two.json': '{"values":["a:b","a:b//not_a_comment",{"id":"c:d","required":false}]}', 'data/t/tags/items/three.json': '{"replace":true,"values":[]}' });
  const ask = (name: string) => f.core.minecraft.resolveResource({ targetRoot: root, resourceId: `data/t/tags/items/${name}.json` });
  const bad = await ask('one'); assert.equal(bad.mergedTagValues, null); assert.equal(bad.layers[0].syntaxNote, 'invalid_json'); assert.match(bad.layers[0].problem || '', /line 1/i); assert.notEqual(bad.confidence, 'verified_static');
  const good = await ask('two'); assert.deepEqual(good.contributors?.map(v => [v.value, v.required]), [['a:b', true], ['a:b//not_a_comment', true], ['c:d', false]]);
  const empty = await ask('three'); assert.deepEqual(empty.mergedTagValues, []); assert.notEqual(empty.confidence, 'unknown'); assert.equal(empty.layers[0].problem, undefined);
});

test('PAL-012: a pack in a ZIP answers like the same pack in a folder', async t => {
  const f = minecraftFixture(t), files = { 'pack.mcmeta': { pack: { pack_format: 15, description: '' } }, 'assets/t/lang/en_us.json': { a: 'b' } };
  put(f.at('folder'), files); jar(f.at('packed.zip'), files);
  const [loose, zipped] = await Promise.all(['folder', 'packed.zip'].map(name => f.core.minecraft.resolveResource({ targetRoot: f.at(name), resourceId: 'assets/t/lang/en_us.json' })));
  assert.equal(loose.layers.length, 1); assert.deepEqual(zipped.layers.map(v => [v.sha256, v.state]), loose.layers.map(v => [v.sha256, v.state])); assert.equal(zipped.confidence, loose.confidence);
  jar(f.at('export.mrpack'), { 'modrinth.index.json': { formatVersion: 1, game: 'minecraft', versionId: '1', name: 'Export', files: [], dependencies: { minecraft: '1.20.1', forge: '47.3.0' } }, 'overrides/config/a.toml': 'x=1\n' });
  forgeProject(f.at('mod')); await assert.rejects(f.core.minecraft.checkParity({ modRoot: f.at('mod'), packRoot: f.at('export.mrpack') }), /only lists its mods/);
});

test('PAL-013: a launcher folder is not its game folder', async t => {
  const f = minecraftFixture(t), root = f.at('Prism – Überpack'), prism = { formatVersion: 1, components: [{ uid: 'net.minecraft', version: '1.20.1' }, { uid: 'net.minecraftforge', version: '47.3.0' }] }; forgeProject(f.at('mod')); forgeJar(f.at('mod/build/libs/example-1.0.0.jar'), 'example');
  put(root, { 'mmc-pack.json': prism, 'instance.cfg': 'name=Nested\n' }); forgeJar(join(root, '.minecraft/mods/example-1.0.0.jar'), 'example');
  const identity = await f.core.minecraft.detect(root); assert.equal(identity.gameRoot, '.minecraft');
  assert.equal((await f.core.minecraft.checkParity({ modRoot: f.at('mod'), packRoot: root })).verdict, 'exact_match');
  mkdirSync(join(root, 'minecraft/mods'), { recursive: true });
  await assert.rejects(f.core.minecraft.checkParity({ modRoot: f.at('mod'), packRoot: root }), (error: any) => error.code === 'GAME_ROOT_AMBIGUOUS' && error.choices.length === 2);
  assert.equal((await f.core.minecraft.checkParity({ modRoot: f.at('mod'), packRoot: root, gameRoot: '.minecraft' })).verdict, 'exact_match');
});

test('PAL-014: one recognition answers both the loader and whether tools are offered', async t => {
  const f = minecraftFixture(t), moddev = f.at('moddev'), parent = f.at('parent');
  put(moddev, { 'build.gradle': "plugins { id 'net.neoforged.moddev' version '2.0.78' }\n// net.minecraftforge.gradle was here\n", 'gradle.properties': 'neoforge_version=21.1.148\nminecraft_version=1.21.1\n' });
  assert.equal((await detectMinecraftTarget(moddev)).loader, 'neoforge'); assert.equal(await f.core.minecraft.recognize(moddev), true);
  put(parent, { 'settings.gradle': "include 'neoforge'\n", 'build.gradle': '' }); neoProject(join(parent, 'neoforge'));
  assert.equal((await detectMinecraftTarget(parent)).loader, 'neoforge'); assert.equal(quickMinecraftMarkers(parent), null); assert.equal(await f.core.minecraft.recognize(parent), true);
  put(f.at('plain'), { 'build.gradle': "plugins { id 'java' }\nversion = loader_version\n", 'gradle.properties': 'loader_version=1\n' });
  assert.equal((await detectMinecraftTarget(f.at('plain'))).kind, 'general_folder'); assert.equal(await f.core.minecraft.recognize(f.at('plain')), false);
});

test('PAL-015: dependency fields may come in any order and keep their owner', async t => {
  const f = minecraftFixture(t), mod = f.at('parent'), target = f.at('pack'); pack(target, '1.21.1', 'neoforge-21.1.148');
  const toml = modsToml('owner', '1.0.0', '[[dependencies.owner]]\nversionRange="[1.21.1,1.22)"\nmodId="minecraft"\ntype="required"\n[[dependencies.owner]]\nversionRange="[2,)"\nside="CLIENT"\ntype="optional"\nmodId="soft"\n');
  put(mod, { 'settings.gradle': "include 'neoforge'\n", 'build.gradle': '' }); neoProject(join(mod, 'neoforge'), 'owner', { 'src/main/resources/META-INF/neoforge.mods.toml': toml });
  const identity = await detectMinecraftTarget(mod); assert.equal(identity.mcVersion, '1.21.1');
  jar(join(mod, 'neoforge/build/libs/owner-1.0.0.jar'), { 'META-INF/neoforge.mods.toml': toml }); jar(join(target, 'mods/owner-1.0.0.jar'), { 'META-INF/neoforge.mods.toml': toml }); neoJar(join(target, 'mods/soft-1.5-sources.jar'), 'soft', '1.5');
  const soft = async () => (await f.core.minecraft.checkParity({ modRoot: mod, packRoot: target })).optionalDependencies!.find(v => v.modId === 'soft')!;
  assert.equal((await soft()).optionalStatus, 'absent', 'a sources JAR does not provide a mod');
  neoJar(join(target, 'mods/soft-1.5.jar'), 'soft', '1.5'); const present = await soft();
  assert.deepEqual([present.optionalStatus, present.owner, present.range], ['present', 'owner', 'unsatisfied']);
});

test('PAL-016: a mention in the log is not a loaded mod', async t => {
  const f = minecraftFixture(t), mod = f.at('mod'), target = f.at('pack'); pack(target); forgeProject(mod); forgeJar(join(mod, 'build/libs/example-1.0.0.jar'), 'example'); forgeJar(join(target, 'mods/example-1.0.0.jar'), 'example');
  const status = async (text: string) => { put(target, { 'logs/latest.log': text }); const later = Date.now() / 1000 + 5; utimesSync(join(target, 'logs/latest.log'), later, later); return (await f.core.minecraft.checkParity({ modRoot: mod, packRoot: target })).logCorrelation; };
  const line = (text: string) => `[12:00:00] [main/INFO] [net.minecraftforge.fml.loading.LoadingModList/LOADING]: ${text}\n`, start = '[12:00:00] [main/INFO] [cpw.mods.modlauncher.Launcher/MODLAUNCHER]: ModLauncher running: args [--fml.forgeVersion, 47.3.0, --fml.mcVersion, 1.20.1]\n';
  const missing = await status(start + '[12:00:01] [main/ERROR] [net.minecraftforge.fml.loading.ModSorter/LOADING]: Missing or unsupported mandatory dependencies:\n\tMod ID: \'example\', Requested by: \'other\', Expected range: \'[2,)\', Actual version: \'[MISSING]\'\n');
  assert.ok(!['matched'].includes(missing.status), missing.status); assert.notEqual((await f.core.minecraft.checkParity({ modRoot: mod, packRoot: target })).checks!.launchLoaded.result, 'yes');
  const mention = await status(start + line('I like example very much')); assert.equal(mention.status, 'mentioned');
});

test('PAL-037: launcher metadata of the wrong type never crosses the typed boundary', async t => {
  const f = minecraftFixture(t), root = f.at('prism');
  for (const version of [1211, null, {}, ['1.21.1']]) { put(root, { 'mmc-pack.json': { formatVersion: 1, components: [{ uid: 'net.minecraft', version }] }, '.minecraft/mods/.keep': '' }); const identity = await f.core.minecraft.detect(root); targetIdentitySchema.parse(identity); assert.equal(identity.mcVersion, null); assert.notEqual(identity.confidence, 'verified'); }
  put(root, { 'mmc-pack.json': '{}' }); assert.notEqual((await f.core.minecraft.detect(root)).confidence, 'verified');
});

test('PAL-047: a JAR that cannot be read stays visible and lowers the answer', async t => {
  const f = minecraftFixture(t), mod = f.at('mod'), target = f.at('pack'); pack(target); forgeProject(mod); forgeJar(join(mod, 'build/libs/example-1.0.0.jar'), 'example');
  put(target, { 'mods/example-1.0.0.jar': 'not a zip', 'mods/other.jar': 'PK\x03\x04broken' });
  const report = await f.core.minecraft.checkParity({ modRoot: mod, packRoot: target });
  assert.notEqual(report.verdict, 'exact_match'); assert.notEqual(report.confidence, 'verified'); assert.ok(report.otherArtifacts!.some(v => v.fileName === 'example-1.0.0.jar' && v.archiveState === 'unreadable'));
  forgeJar(join(target, 'mods/readable.jar'), 'readable', '1.0.0', { 'data/x/recipes/a.json': {} });
  const resource = await f.core.minecraft.resolveResource({ targetRoot: target, resourceId: 'data/x/recipes/a.json' }); assert.notEqual(resource.confidence, 'verified_static'); assert.equal(resource.coverage?.complete, false);
  // The bytes decide: a renamed copy of the build is the build.
  put(target, { 'mods/example-1.0.0.jar': '' }); renameSync(join(target, 'mods/example-1.0.0.jar'), join(target, 'old.txt')); writeFileSync(join(target, 'mods/Renamed By User.jar'), readFileSync(join(mod, 'build/libs/example-1.0.0.jar')));
  assert.equal((await f.core.minecraft.checkParity({ modRoot: mod, packRoot: target })).verdict, 'exact_match_renamed');
});

test('PAL-048: only the folder the game version reads can be effective', async t => {
  const f = minecraftFixture(t), files = { 'data/t/recipes/a.json': { type: 'x' }, 'data/t/recipe/a.json': { type: 'x', new: true } };
  for (const [name, version, loader, wins] of [['old', '1.20.1', 'forge-47.3.0', 'data/t/recipes/a.json'], ['new', '1.21.1', 'neoforge-21.1.148', 'data/t/recipe/a.json']] as const) {
    pack(f.at(name), version, loader); (name === 'old' ? forgeJar : neoJar)(f.at(name, 'mods/t.jar'), 't', '1.0.0', files);
    const result = await f.core.minecraft.resolveResource({ targetRoot: f.at(name), resourceId: 't:recipe/a.json', domain: 'data' }); assert.equal(result.winner?.entryPath, wins, name); assert.equal(result.layers.filter(v => v.state === 'legacy_path').length, 1, name);
  }
  for (const bad of ['data/../x.json', 'data/T/recipes/A.json', 't:a//b.json', '']) await assert.rejects(f.core.minecraft.resolveResource({ targetRoot: f.at('old'), resourceId: bad }), bad || 'empty');
});

test('PAL-068: the longest classifier wins, and a mod whose name ends in one keeps its place', () => {
  assert.match(classifyAuxiliaryJar('x-1.0-shadow-dev.jar').reason!, /shadow-dev/); assert.match(classifyAuxiliaryJar('x-1.0-all-dev.jar').reason!, /all-dev/); assert.match(classifyAuxiliaryJar('x-1.0-sources.jar').reason!, /sources/);
  assert.equal(classifyAuxiliaryJar('game-api.jar', ['game-api', 'game_api']).isAuxiliary, false); assert.equal(classifyAuxiliaryJar('x-1.0.jar').isAuxiliary, false);
});
