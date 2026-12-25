/** MC-01 and MC-02: the module map, the dependency matrix, loading without an optional mod, mixins and access rules. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseClass } from '../broker/minecraft/jvm-index.ts';
import { parseSelector, parseTransformer, parseWidener } from '../broker/minecraft/transforms.ts';
import type { AnalysisReport } from '../broker/minecraft/types.ts';
import { forgeJar, forgeProject, instance, jar, minecraftFixture, modsToml, neoJar, neoProject, put } from './fixtures/minecraft-project.ts';

const compiled = JSON.parse(readFileSync(new URL('./fixtures/minecraft-classes.json', import.meta.url), 'utf8')) as Record<string, Record<string, string>>;
const classes = (group: string, without: string[] = []) => Object.fromEntries(Object.entries(compiled[group]).filter(([name]) => !without.some(part => name.includes(part))).map(([name, data]) => [name, Buffer.from(data, 'base64')]));
const pack = (root: string, version = '1.21.1', loader = 'neoforge-21.1.148') => put(root, { 'minecraftinstance.json': instance('Pack', version, loader), 'mods/.keep': '' });
const dependency = (owner: string, modId: string, relation: string, range: string, more = '') => `[[dependencies.${owner}]]\n${more}versionRange="${range}"\ntype="${relation}"\nmodId="${modId}"\n`;
const rules = (report: AnalysisReport) => report.findings.map(item => item.rule);
const rows = (report: AnalysisReport, id: string) => { const table = report.tables.find(item => item.id === id); return (table?.rows || []).map(row => Object.fromEntries(table!.columns.map((column, at) => [column, row[at]]))); };

test('MC-01: a multi-loader project maps every module with the source of each value', async t => {
  const f = minecraftFixture(t), root = f.at('suite');
  put(root, {
    'settings.gradle': "include 'common', 'forge'\ninclude(':neoforge')\ninclude providers.gradleProperty('extra').get()\nproject(':forge').projectDir = file('platforms/forge')\n", 'build.gradle': '', 'gradle.properties': 'minecraft_version=1.21.1\nmod_id=suite\nmod_version=2.0.0\n',
    'gradle/libs.versions.toml': '[versions]\nneo="21.1.148"\n[plugins]\nneogradle={id="net.neoforged.moddev",version.ref="neo"}\n',
    'common/build.gradle': '', 'common/src/main/java/a/A.java': 'class A {}', 'platforms/forge/build.gradle': "plugins { id 'net.minecraftforge.gradle' }\njava.toolchain.languageVersion = JavaLanguageVersion.of(17)\n", 'platforms/forge/gradle.properties': 'minecraft_version=1.20.1\nforge_version=47.3.0\nmod_id=forge_only_value\n',
    'platforms/forge/src/main/resources/META-INF/mods.toml': modsToml('suite', '${file.jarVersion}'), 'neoforge/build.gradle': 'plugins { alias(libs.plugins.neogradle) }\n', 'neoforge/gradle.properties': 'neoforge_version=21.1.148\n', 'neoforge/src/main/resources/META-INF/neoforge.mods.toml': modsToml('${mod_id}', '${mod_version}'),
  });
  const report = await f.core.minecraft.inspect('mc_module_map', { modRoot: root }) as unknown as AnalysisReport, modules = Object.fromEntries(rows(report, 'modules').map(row => [row.Module, row]));
  assert.deepEqual(Object.keys(modules).sort(), [':', ':common', ':forge', ':neoforge']); assert.equal(modules[':forge'].Folder, 'platforms/forge'); assert.equal(modules[':forge'].Loader, 'forge'); assert.equal(modules[':forge'].Minecraft, '1.20.1'); assert.equal(modules[':forge'].Java, '17');
  assert.equal(modules[':neoforge'].Loader, 'neoforge'); assert.equal(modules[':neoforge'].Minecraft, '1.21.1'); assert.equal(modules[':neoforge']['Loader version'], '21.1.148'); assert.equal(modules[':neoforge']['Mod IDs'], 'suite', 'a sibling module’s properties never fill this one in'); assert.equal(modules[':common'].Role, 'common');
  assert.ok(report.limitations.some(text => /settings\.gradle:3.*computed/.test(text)), report.limitations.join('\n')); assert.ok(rows(report, 'evidence').some(row => row.Module === ':neoforge' && row.Value === 'Loader version' && row.From === 'neoforge/gradle.properties:1'));
  assert.equal(report.confidence, 'partial'); assert.doesNotMatch(JSON.stringify(report.findings), new RegExp(f.directory));
});

test('MC-01: the dependency matrix tells every state apart', async t => {
  const f = minecraftFixture(t), mod = f.at('mod'), target = f.at('pack'); pack(target);
  const declared = [['lib', 'required', '[2,)'], ['gone', 'required', '[1,)'], ['extra', 'optional', '[1,2)'], ['nice', 'optional', '[1,)'], ['foe', 'incompatible', '[1,)'], ['twin', 'optional', '[1,)'], ['odd', 'optional', 'about 3'], ['Lib', 'optional', '[1,)'], ['neoforge', 'required', '[21,)'], ['minecraft', 'required', '[1.21.1,1.22)']].map(([id, relation, range]) => dependency('example', id, relation, range)).join('') + dependency('example', 'inside', 'required', '[1,)', 'side="CLIENT"\n');
  neoProject(mod, 'example', { 'src/main/resources/META-INF/neoforge.mods.toml': modsToml('example', '1.0.0', declared) });
  jar(join(mod, 'build/libs/example-1.0.0.jar'), { 'META-INF/neoforge.mods.toml': modsToml('example', '1.0.0', declared), 'META-INF/jarjar/metadata.json': { jars: [{ identifier: { group: 'g', artifact: 'inside' }, version: { artifactVersion: '1.0' }, path: 'META-INF/jarjar/inside.jar' }] } });
  neoJar(join(target, 'mods/lib.jar'), 'lib', '1.5'); neoJar(join(target, 'mods/extra.jar'), 'extra', '3.0'); neoJar(join(target, 'mods/foe.jar'), 'foe', '1.0'); neoJar(join(target, 'mods/twin-a.jar'), 'twin', '1.0'); neoJar(join(target, 'mods/twin-b.jar'), 'twin', '1.1'); neoJar(join(target, 'mods/odd.jar'), 'odd', '1.0'); forgeJar(join(target, 'mods/nice-forge.jar'), 'nice', '1.0');
  const report = await f.core.minecraft.inspect('mc_module_map', { modRoot: mod, packRoot: target }) as unknown as AnalysisReport, matrix = Object.fromEntries(rows(report, 'dependencies').map(row => [row.Dependency, row]));
  assert.deepEqual(Object.fromEntries(Object.entries(matrix).map(([id, row]) => [id, row.Server])), { lib: 'required incompatible', gone: 'required missing', extra: 'optional incompatible', nice: 'optional absent', foe: 'conflict present', twin: 'duplicate', odd: 'unresolved', Lib: 'optional absent', neoforge: 'satisfied', minecraft: 'satisfied', inside: 'not needed' });
  assert.equal(matrix.inside.Client, 'embedded'); assert.equal(report.verdict, 'dependencies_unmet'); assert.equal(matrix.lib.Installed, '1.5'); assert.match(matrix.lib['Declared in'], /packaged.*source/);
  const missing = report.findings.find(item => item.rule === 'required-missing')!; assert.match(missing.title, /gone/); assert.ok(missing.evidence.some(span => span.path === 'src/main/resources/META-INF/neoforge.mods.toml' && span.line));
});

test('MC-01: the packaged descriptor is compared with the template and the generated one', async t => {
  const f = minecraftFixture(t), mod = f.at('mod');
  neoProject(mod, 'example', { 'src/main/resources/META-INF/neoforge.mods.toml': modsToml('example', '${mod_version}', dependency('example', 'jei', 'optional', '[19,)') + dependency('example', 'patchouli', 'optional', '[1,)')), 'gradle.properties': 'minecraft_version=1.21.1\nneo_version=21.1.148\nmod_version=1.1.0\n', 'build/resources/main/META-INF/neoforge.mods.toml': modsToml('example', '1.1.0', dependency('example', 'jei', 'optional', '[19,)')) });
  neoJar(join(mod, 'build/libs/example-1.0.0.jar'), 'example', '1.0.0'); jar(join(mod, 'build/libs/example-1.0.0.jar'), { 'META-INF/neoforge.mods.toml': modsToml('example', '1.0.0', dependency('example', 'jei', 'required', '[19,)') + dependency('example', 'curios', 'optional', '${curios_range}')) });
  const report = await f.core.minecraft.inspect('mc_module_map', { modRoot: mod }) as unknown as AnalysisReport, found = new Set(rules(report));
  for (const rule of ['packaged-version-differs', 'packaged-dependency-differs', 'packaged-dependency-missing', 'packaged-dependency-extra', 'placeholder-shipped']) assert.ok(found.has(rule), `${rule}: ${[...found].join(', ')}`);
  assert.ok(report.next.some(text => /Link an instance/.test(text))); assert.equal(rows(report, 'dependencies').find(row => row.Dependency === 'jei')!.Client, 'not checked'); assert.equal(rows(report, 'dependencies').find(row => row.Dependency === 'curios')!.Client, 'unresolved');
  await assert.rejects(f.core.minecraft.inspect('mc_module_map', { modRoot: mod, module: ':absent' }), /has no module/); put(f.at('notes'), { 'README.md': 'x' }); await assert.rejects(f.core.minecraft.inspect('mc_module_map', { modRoot: f.at('notes') }), /not a Minecraft mod project/);
});

const mixinConfig = (more: object = {}) => ({ required: true, package: 'com.example.addon.mixin', mixins: ['WorkerMixin', 'ScreenMixin'], client: [], injectors: { defaultRequire: 1 }, ...more });
const addon = (root: string, entries: Record<string, string | Buffer | object> = {}, without: string[] = []) => {
  const toml = modsToml('addon', '1.0.0', dependency('addon', 'townstead', 'optional', '[1,2)') + '[[mixins]]\nconfig="addon.mixins.json"\n'); neoProject(root, 'addon', { 'src/main/resources/META-INF/neoforge.mods.toml': toml });
  jar(join(root, 'build/libs/addon-1.0.0.jar'), { 'META-INF/neoforge.mods.toml': toml, 'addon.mixins.json': mixinConfig(), ...classes('addon', without), ...entries });
};
test('MC-02: an optional mod that loads too early is found, and a guarded adapter is not', async t => {
  const f = minecraftFixture(t), mod = f.at('addon'), target = f.at('pack'); addon(mod); pack(target); jar(join(target, 'mods/townstead.jar'), { 'META-INF/neoforge.mods.toml': modsToml('townstead', '1.4.0'), ...classes('townstead') });
  for (const packRoot of [undefined, target]) {
    const report = await f.core.minecraft.inspect('mc_linkage_review', { modRoot: mod, ...(packRoot ? { packRoot } : {}) }) as unknown as AnalysisReport, optional = report.findings.filter(item => item.rule === 'optional-class-unguarded');
    assert.deepEqual(optional.map(item => item.title), ['com.example.addon.EagerChoreListener needs townstead as soon as it loads']); assert.equal(optional[0].severity, 'error'); assert.equal(optional[0].confidence, packRoot ? 'verified' : 'likely'); assert.match(optional[0].detail!, /AddonMod.*Registration.*EagerChoreListener/); assert.match(optional[0].next!, /own class/);
    assert.equal(optional[0].evidence[0].member, 'com/example/addon/EagerChoreListener.class');
    const guarded = rows(report, 'paths').filter(row => /compat/.test(row['Reached from'])); assert.ok(guarded.length >= 2 && guarded.every(row => row.Guard === 'checked first'), JSON.stringify(guarded));
    const side = report.findings.filter(item => item.rule === 'client-class-on-server'); assert.deepEqual(side.map(item => item.title.split(' ')[0]), ['com.example.addon.CommonEvents'], 'the client-only listener is allowed to use client classes');
  }
  // Absence alone is expected: without the early listener nothing is wrong.
  addon(mod, { 'com/example/addon/Registration.class': Buffer.from('x') }); const partial = await f.core.minecraft.inspect('mc_linkage_review', { modRoot: mod }) as unknown as AnalysisReport;
  assert.deepEqual(partial.findings.filter(item => item.rule === 'optional-class-unguarded').map(item => item.detail), []); assert.ok(partial.coverage!.examples.some(item => /Registration\.class/.test(item.path) && item.reason === 'INVALID_CLASS')); assert.equal(partial.confidence, 'partial');
});
test('MC-02: side checks, packet directions, caught failures and helper methods are understood', async t => {
  const f = minecraftFixture(t), mod = f.at('sides'), toml = modsToml('sides', '1.0.0', dependency('sides', 'townstead', 'optional', '[1,2)')); neoProject(mod, 'sides', { 'src/main/resources/META-INF/neoforge.mods.toml': toml });
  jar(join(mod, 'build/libs/sides-1.0.0.jar'), { 'META-INF/neoforge.mods.toml': toml, ...classes('sides') });
  const report = await f.core.minecraft.inspect('mc_linkage_review', { modRoot: mod }) as unknown as AnalysisReport, named = (rule: string) => report.findings.filter(item => item.rule === rule).map(item => item.title.split(' ')[0]);
  assert.deepEqual(named('client-class-on-server'), ['com.example.sides.client.ServerScreen'], 'only the handler a server runs'); assert.deepEqual(named('optional-class-unguarded'), ['com.example.sides.Backwards'], 'only the class used when the mod is absent');
});
test('MC-01: a module’s own properties, scripted templates and a build for another game are kept apart', async t => {
  const f = minecraftFixture(t), mod = f.at('mod'), target = f.at('pack'); put(target, { 'minecraftinstance.json': instance('Pack', '1.20.1', 'forge-47.3.0'), 'mods/.keep': '' });
  forgeProject(mod, 'example'); forgeJar(join(mod, 'build/libs/example-1.0.0.jar'), 'example', '1.0.0');
  const neo = (body: string) => modsToml('example', '1.0.0', dependency('example', 'minecraft', 'required', '${minecraft_range}') + body);
  put(join(mod, 'neo'), { 'settings.gradle': '', 'build.gradle': "plugins { id 'net.neoforged.moddev' }\n", 'gradle.properties': 'minecraft_version=1.21.1\nminecraft_range=[1.21.1]\nneo_version=21.1.148\nsecret_token=canary-91\n', 'src/main/resources/META-INF/neoforge.mods.toml': neo('<% extras.each { dep -> %>\n' + dependency('example', '${dep.id}', 'optional', '${dep.range}') + '<% } %>\n') });
  put(mod, { 'gradle.properties': 'minecraft_version=1.20.1\nminecraft_range=[1.20.1,1.21)\nforge_version=47.3.0\n' }); jar(join(mod, 'neo/build/libs/example-neo-1.0.0.jar'), { 'META-INF/neoforge.mods.toml': modsToml('example', '1.0.0', dependency('example', 'minecraft', 'required', '[1.21.1]') + dependency('example', 'jei', 'optional', '[19,)')) });
  const report = await f.core.minecraft.inspect('mc_module_map', { modRoot: mod, packRoot: target }) as unknown as AnalysisReport;
  assert.deepEqual(report.findings.filter(item => /descriptor-|packaged-|required-/.test(item.rule)).map(item => item.title), []); assert.ok(report.limitations.some(text => /:neo is built for neoforge 1\.21\.1/.test(text)), report.limitations.join('\n')); assert.doesNotMatch(JSON.stringify(report), /canary-91/);
});
test('MC-02: mixins are checked against the class they change', async t => {
  const f = minecraftFixture(t), mod = f.at('addon'), target = f.at('pack'); addon(mod, { 'META-INF/accesstransformer.cfg': 'public town.stead.entity.Worker energy\npublic town.stead.entity.Worker wages\nprotected-f town.stead.entity.Worker energy\npublic town/stead/entity/Worker\npublic net.minecraft.world.item.Item f_41378_\n' });
  pack(target); jar(join(target, 'mods/townstead.jar'), { 'META-INF/neoforge.mods.toml': modsToml('townstead', '1.4.0'), ...classes('townstead') });
  const other = { ...classes('addon', ['AddonMod', 'Events', 'ScreenMixin', 'Forgotten', 'compat', 'Registration', 'Eager', 'addon/Compat']) }; jar(join(target, 'mods/rival.jar'), { 'META-INF/neoforge.mods.toml': modsToml('rival', '1.0.0', '[[mixins]]\nconfig="rival.json"\n'), 'rival.json': mixinConfig({ mixins: ['WorkerMixin'] }), ...other });
  const report = await f.core.minecraft.inspect('mc_linkage_review', { modRoot: mod, packRoot: target }) as unknown as AnalysisReport, titles = (rule: string) => report.findings.filter(item => item.rule === rule).map(item => item.title);
  assert.match(titles('mixin-method-missing').join(), /has no method sleep/); assert.match(titles('mixin-ordinal-out-of-range').join(), /late asks for occurrence 2, and work has 2/); assert.equal(titles('mixin-ordinal-out-of-range').length, 1); assert.match(titles('mixin-overload-ambiguous').join(), /tick names 2 overloads/); assert.match(titles('mixin-shadow-missing').join(), /wages/); assert.equal(titles('mixin-shadow-missing').length, 1);
  assert.match(titles('mixin-client-target-common').join(), /ScreenMixin/); assert.match(titles('mixin-unlisted').join(), /ForgottenMixin/); assert.match(titles('mixin-collision').join(), /rival/);
  assert.match(titles('access-target-missing').join(), /no field wages/); assert.match(titles('access-contradiction').join(), /energy/); assert.match(titles('access-syntax').join(), /dots/); assert.match(titles('access-namespace').join(), /f_41378_/);
  addon(mod, { 'addon.mixins.json': mixinConfig({ mixins: ['Absent'], plugin: 'a.Plugin' }) }); const broken = await f.core.minecraft.inspect('mc_linkage_review', { modRoot: mod }) as unknown as AnalysisReport; assert.ok(rules(broken).includes('mixin-class-missing') && rules(broken).includes('mixin-plugin-missing'));
  put(f.at('empty'), {}); neoProject(f.at('empty')); assert.equal((await f.core.minecraft.inspect('mc_linkage_review', { modRoot: f.at('empty') })).verdict, 'unbuilt');
});
test('MC-02: class files, selectors and access grammars are read exactly', () => {
  const worker = parseClass(Buffer.from(compiled.townstead['town/stead/entity/Worker.class'], 'base64')); assert.equal(worker.name, 'town/stead/entity/Worker'); assert.deepEqual(worker.methods.map(method => method.name + method.desc), ['<init>()V', 'rest()V', 'work()V', 'tick()V', 'tick(I)V']); assert.equal(worker.methods[2].calls.filter(call => call.name === 'rest').length, 2); assert.equal(worker.source, 'Worker.java'); assert.equal(worker.methods[1].line, 4);
  for (const [name, data] of Object.entries({ ...compiled.addon, ...compiled.townstead })) { const bytes = Buffer.from(data, 'base64'); assert.equal(parseClass(bytes).name + '.class', name); for (let cut = 0; cut < bytes.length; cut += 7) assert.throws(() => parseClass(bytes.subarray(0, cut)), (error: any) => error.code === 'INVALID_CLASS'); }
  assert.deepEqual(parseSelector('Lnet/minecraft/A;tick(I)V'), { owner: 'net/minecraft/A', name: 'tick', desc: '(I)V', every: false }); assert.deepEqual(parseSelector('net.minecraft.A.tick'), { owner: 'net/minecraft/A', name: 'tick', desc: null, every: false }); assert.equal(parseSelector('tick*')!.every, true); assert.equal(parseSelector('/^tick/'), null); assert.deepEqual(parseSelector('Lnet/minecraft/A;field:I'), { owner: 'net/minecraft/A', name: 'field', desc: 'I', every: false });
  const transformer = parseTransformer('# note\npublic-f a.B$C name # why\npublic a.B <init>(ILa/D;)V\npublic a.B m(X)V\nopen a.B\npublic a.B *()\n', 'x.cfg'); assert.equal(transformer.rules.length, 3); assert.deepEqual(transformer.problems.map(item => item.line), [4, 5]);
  const widener = parseWidener('accessWidener v1 named\naccessible class a/B\nmutable field a/B x I\ntransitive-accessible class a/B\nextendable field a/B x I\naccessible method a/B m (I)V\n', 'x'); assert.equal(widener.namespace, 'named'); assert.equal(widener.rules.length, 3); assert.deepEqual(widener.problems.map(item => item.line), [4, 5]); assert.equal(parseWidener('accessible class a/B', 'x').problems[0].line, 1);
});
