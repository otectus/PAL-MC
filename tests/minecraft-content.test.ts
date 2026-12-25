/** MC-04 and MC-05: recipes, scripts, quests, configs, shortcuts and texts, checked on small made-up packs. */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { followScripts } from '../broker/minecraft/content/kubejs.ts';
import { outOfBounds, readSettings, shown } from '../broker/minecraft/content/configs.ts';
import { collide, readKeyLines } from '../broker/minecraft/content/keybinds.ts';
import { placeholders } from '../broker/minecraft/content/language.ts';
import { parseSnbt } from '../broker/minecraft/content/parse.ts';
import { gains, progress, readQuests, structure } from '../broker/minecraft/content/quests.ts';
import { JarIndex } from '../broker/minecraft/index.ts';
import { runOperation } from '../broker/minecraft/operations.ts';
import { scopeOf } from '../broker/minecraft/reader.ts';
import type { AnalysisReport } from '../broker/minecraft/types.ts';
import { forgeJar, forgeProject, instance, jar, minecraftFixture, modsToml, neoJar, neoProject, put } from './fixtures/minecraft-project.ts';

const classes = JSON.parse(readFileSync(new URL('./fixtures/minecraft-classes.json', import.meta.url), 'utf8')) as Record<string, Record<string, string>>;
const compiled = (group: string) => Object.fromEntries(Object.entries(classes[group]).map(([name, data]) => [name, Buffer.from(data, 'base64')]));
const cube = { parent: 'item/generated' }, items = (space: string, ...names: string[]) => Object.fromEntries(names.map(name => [`assets/${space}/models/item/${name}.json`, cube]));
const shapeless = (result: string, ...needs: string[]) => ({ type: 'minecraft:crafting_shapeless', ingredients: needs.map(id => id[0] === '#' ? { tag: id.slice(1) } : { item: id }), result: { item: result } });
const id = (number: number) => number.toString(16).toUpperCase().padStart(16, '0');
type Q = { id: number; title?: string; deps?: number[]; task?: string; reward?: string; more?: string; rewards?: string };
const chapter = (quests: Q[], own = 0xC0, more = '') => `{
  id: "${id(own)}"
  title: "Chapter"
  ${more}
  quests: [${quests.map(quest => `
    {
      id: "${id(quest.id)}"
      title: "${quest.title || 'Quest ' + quest.id}"
      ${quest.deps ? `dependencies: [${quest.deps.map(dep => `"${id(dep)}"`).join(', ')}]` : ''}
      ${quest.more || ''}
      tasks: [${quest.task ? `{ id: "${id(quest.id + 0x1000)}", type: "item", item: "${quest.task}" }` : `{ id: "${id(quest.id + 0x1000)}", type: "checkmark" }`}]
      rewards: [${quest.rewards || (quest.reward ? `{ id: "${id(quest.id + 0x2000)}", type: "item", item: "${quest.reward}", count: 2 }` : '')}]
    }`).join('')}
  ]
}`;
const book = (quests: Q[], tables = '') => readQuests([{ path: 'a.snbt', rel: 'chapters/a.snbt', parsed: parseSnbt(chapter(quests)) }, ...(tables ? [{ path: 't.snbt', rel: 'reward_tables/t.snbt', parsed: parseSnbt(tables) }] : [])]);

function world(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'pal content-')), index = new JarIndex(join(directory, 'index.sqlite')); t.after(() => { index.close(); rmSync(directory, { recursive: true, force: true }); });
  const root = join(directory, 'My Pack'), run = async (operation: string, input: any) => { for (const key of ['target', 'mod', 'snapshot']) if (typeof input[key] === 'string') input[key] = await scopeOf(input[key]); return await runOperation(index, operation, input, AbortSignal.timeout(30_000)) as AnalysisReport; };
  const forge = (files: Record<string, string | object> = {}) => put(root, { 'minecraftinstance.json': instance('My Pack', '1.20.1', 'forge-47.3.0'), 'mods/.keep': '', ...files });
  const neo = (files: Record<string, string | object> = {}) => put(root, { 'minecraftinstance.json': instance('My Pack', '1.21.1', 'neoforge-21.1.148'), 'mods/.keep': '', ...files });
  return { directory, root, forge, neo, at: (...parts: string[]) => join(directory, ...parts), review: (areas?: string[], more: any = {}) => run('contentReview', { target: root, areas, ...more }), trace: (subject: string, more: any = {}) => run('traceContent', { target: root, subject, ...more }) };
}
const rules = (report: AnalysisReport) => report.findings.map(item => item.rule), find = (report: AnalysisReport, rule: string, text = '') => { const found = report.findings.filter(item => item.rule === rule && (item.title + item.detail).includes(text)); assert.ok(found.length, `${rule} ${text} in ${report.findings.map(item => `${item.rule}: ${item.title}`).join('\n')}`); return found[0]; };
const rowsOf = (report: AnalysisReport, table: string) => report.tables.find(item => item.id === table)?.rows || [];

test('quests: a cycle with another way in is open, a closed one names everything waiting behind it', () => {
  const open = book([{ id: 1 }, { id: 2, deps: [1, 3], more: 'dependency_requirement: "one_completed"' }, { id: 3, deps: [2] }]), one = structure(open);
  assert.equal(one.cycles.length, 1); assert.equal(one.cycles[0].closed, false); assert.equal(progress(open).done.size, 3);
  const closed = structure(book([{ id: 1 }, { id: 2, deps: [3] }, { id: 3, deps: [2] }, { id: 4, deps: [3] }]));
  assert.equal(closed.cycles[0].closed, true); assert.equal(closed.cycles[0].behind, 1);
  // Two of three prerequisites are enough, so the pair that waits for this quest does not block it.
  const two = book([{ id: 1 }, { id: 2 }, { id: 3, deps: [1, 2, 4], more: 'min_required_dependencies: 2' }, { id: 4, deps: [3] }]); assert.equal(structure(two).cycles[0].closed, false); assert.equal(progress(two).done.size, 4);
});

test('quests: an ID used twice is a duplicate, a reference to it is not', () => {
  const once = structure(book([{ id: 1 }, { id: 2, deps: [1] }, { id: 3, deps: [1] }])); assert.equal(once.duplicates.length, 0); assert.equal(once.missing.length, 0);
  const twice = structure(book([{ id: 1 }, { id: 1 }, { id: 2, deps: [9] }])); assert.deepEqual(twice.duplicates.map(item => [item.id, item.definitions.length]).sort(), [[id(1), 2], [id(0x1001), 2]]); assert.deepEqual(twice.missing.map(item => item.id), [id(9)]);
});

test('quests: chances, choices and fixed amounts are never added up', () => {
  const table = `{ id: "${id(0x77)}", loot_size: 2, empty_weight: 6.0f, rewards: [{ id: "${id(0x78)}", type: "item", item: "minecraft:diamond", count: 3, weight: 1.0f }, { id: "${id(0x79)}", type: "item", item: "minecraft:coal", weight: 3.0f }] }`;
  const of = (type: string) => { const all = book([{ id: 1, more: 'can_repeat: true', rewards: `{ id: "${id(5)}", type: "${type}", table_id: ${0x77}L }, { id: "${id(6)}", type: "item", item: "minecraft:diamond" }` }], table); return gains(all, all.quests.get(id(1))!); };
  const random = of('random'), choice = of('choice'), loot = of('loot'), diamonds = (list: typeof random, how: string) => list.find(item => item.item === 'minecraft:diamond' && item.how === how)!;
  assert.deepEqual([diamonds(random, 'random').sure, diamonds(random, 'random').mean], [0, 2 * 3 / 4]); assert.equal(diamonds(random, 'fixed').sure, 1);
  assert.ok(Math.abs(diamonds(loot, 'random').mean! - 2 * 3 / 10) < 1e-9); assert.deepEqual([diamonds(choice, 'choice').sure, diamonds(choice, 'choice').most, diamonds(choice, 'choice').mean], [0, 3, null]);
});

test('scripts are read in order and under their conditions, and never run', t => {
  const f = world(t), marker = f.at('ran');
  const { edits, problems } = followScripts([
    { path: 'kubejs/server_scripts/b.js', kind: 'server', text: `// priority: 1\nconst metals = ['iron', 'gold']\nServerEvents.recipes(event => {\n  for (const metal of metals) event.shapeless('kubejs:' + metal + '_plate', ['minecraft:' + metal + '_ingot']).id('kubejs:' + metal)\n  if (Platform.isLoaded('create')) event.remove({ output: 'minecraft:stick' })\n  if (Java.loadClass('a.Mode').hard) event.remove({ id: 'minecraft:torch' })\n  event.remove({ id: 'pack:' + Utils.random.nextInt(5) })\n})` },
    { path: 'kubejs/server_scripts/a.js', kind: 'server', text: `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x'); while (true) {}` },
    { path: 'kubejs/server_scripts/off.js', kind: 'server', text: `// ignored: true\nServerEvents.recipes(event => event.remove({}))` },
  ], { mods: new Set(['minecraft']) });
  assert.equal(existsSync(marker), false); const made = edits.filter(item => item.op === 'recipe'); assert.deepEqual(made.map(item => [item.recipe.id, item.recipe.out[0][0], item.line]), [['kubejs:iron', 'kubejs:iron_plate', 4], ['kubejs:gold', 'kubejs:gold_plate', 4]]);
  const removed = edits.filter(item => item.op === 'remove'); assert.ok(!removed.some(item => JSON.stringify(item.filter).includes('stick')), 'create is not installed, so its branch does not apply');
  assert.match(removed.find(item => JSON.stringify(item.filter).includes('torch'))!.when.join(), /hard/); assert.equal(removed.some(item => !Object.keys(item.filter).length), false); assert.ok(Array.isArray(problems));
});

test('a review follows names through mods, data packs, scripts and quests', async t => {
  const f = world(t); f.forge({
    'kubejs/startup_scripts/items.js': `StartupEvents.registry('item', event => {\n  event.create('gear')\n})\nStartupEvents.registry('entity_type', event => { event.create('orb', 'minecraft:eye_of_ender').item(i => {}) })`,
    'kubejs/server_scripts/main.js': `ServerEvents.recipes(event => {\n  event.shapeless('kubejs:gear', ['gear:cog', 'gear:nothing'])\n  event.shapeless('kubejs:gear', ['kubejs:orb'])\n  event.shapeless('kubejs:gear', [Item.of(getName())])\n  event.remove({ id: 'gear:cog' })\n  event.remove({ id: 'gear:not_here' })\n})\nServerEvents.tags('item', event => event.add('gear:parts', 'kubejs:gear'))`,
    'kubejs/data/gear/tags/items/tools.json': { replace: true, values: ['gear:wrench'] }, 'kubejs/data/gear/tags/items/parts.json': { values: ['gear:cog', { id: 'gear:absent', required: false }, 'gear:lost'] },
    'config/ftbquests/quests/chapters/a.snbt': chapter([{ id: 1, task: 'gear:cog' }, { id: 2, task: 'gear:ghost' }, { id: 3, task: 'kubejs:gear' }]),
  });
  forgeJar(join(f.root, 'mods/gear.jar'), 'gear', '1.0.0', { ...items('gear', 'cog', 'wrench', 'hammer'), 'data/gear/recipes/cog.json': shapeless('gear:cog', 'minecraft:iron_ingot'), 'data/gear/tags/items/tools.json': { values: ['gear:wrench', 'gear:hammer'] }, 'data/gear/tags/items/parts.json': { values: ['gear:wrench'] } });
  const report = await f.review(['data', 'scripts', 'quests']); assert.equal(report.verdict, 'problems_found');
  find(report, 'recipe-input-missing', 'gear:nothing'); find(report, 'script-removes-nothing', 'gear:not_here'); find(report, 'quest-name-missing', 'gear:ghost'); find(report, 'tag-entry-missing', 'gear:lost'); assert.match(find(report, 'tag-replaced', '#gear:tools').detail || '', /gear:hammer/);
  const text = JSON.stringify(report.findings); assert.doesNotMatch(text, /kubejs:orb/, 'a companion item is unknown, not missing'); assert.doesNotMatch(text, /gear:absent/, 'an optional entry may be absent'); assert.doesNotMatch(text, /getName/, 'a computed name is not reported as missing');
  assert.equal(find(report, 'quest-name-missing').evidence[0].path, 'config/ftbquests/quests/chapters/a.snbt'); assert.deepEqual([find(report, 'recipe-input-missing').evidence[0].path, find(report, 'recipe-input-missing').evidence[0].line], ['kubejs/server_scripts/main.js', 2]);
  const parts = await f.trace('#gear:parts'); assert.deepEqual(rowsOf(parts, 'members-item').map(row => row[0]).sort(), ['gear:absent', 'gear:cog', 'gear:lost', 'gear:wrench', 'kubejs:gear']);
  assert.deepEqual(rowsOf(await f.trace('#gear:tools'), 'members-item').map(row => row[0]), ['gear:wrench']);
});

test('a trace names the script line that removed a recipe and the condition that hides one', async t => {
  const f = world(t); f.forge({ 'kubejs/server_scripts/main.js': `ServerEvents.recipes(event => {\n\n  event.remove({ output: 'gear:cog' })\n})` });
  forgeJar(join(f.root, 'mods/gear.jar'), 'gear', '1.0.0', {
    ...items('gear', 'cog', 'plate', 'lens'), 'data/gear/recipes/cog.json': shapeless('gear:cog', 'minecraft:iron_ingot'),
    'data/gear/recipes/plate.json': { ...shapeless('gear:plate', 'minecraft:iron_ingot'), conditions: [{ type: 'forge:mod_loaded', modid: 'create' }] }, 'data/gear/recipes/lens.json': { ...shapeless('gear:lens', 'minecraft:glass'), conditions: [{ type: 'gear:config', key: 'lens' }] },
  });
  const cog = await f.trace('gear:cog'); assert.equal(cog.verdict, 'blocked'); const removed = find(cog, 'recipe-off', 'A script removes it'); assert.deepEqual([removed.evidence[0].path, removed.evidence[0].line], ['kubejs/server_scripts/main.js', 3]); assert.equal(removed.evidence[1].path, 'gear.jar!/data/gear/recipes/cog.json');
  const plate = await f.trace('gear:plate'); assert.equal(plate.verdict, 'blocked'); find(plate, 'recipe-off', 'create'); const lens = await f.trace('gear:lens'); assert.equal(lens.verdict, 'depends'); assert.equal(rowsOf(lens, 'recipes')[0][0], 'depends');
  // Vanilla items count as given, and no pack recipe is presented as the way to them.
  const iron = await f.trace('minecraft:iron_ingot'); assert.equal(iron.verdict, 'obtainable'); assert.equal(rowsOf(iron, 'route').length, 0); assert.equal((await f.trace('gear:unheard_of')).verdict, 'not_found');
});

test('progression: a closed item cycle is an error, one with another source is not', async t => {
  const f = world(t), recipes = { 'data/gear/recipes/a.json': shapeless('gear:a', 'gear:b'), 'data/gear/recipes/b.json': shapeless('gear:b', 'gear:a') }, quests = 'config/ftbquests/quests/chapters/a.snbt';
  f.forge({ [quests]: chapter([{ id: 1, title: 'Start', task: 'gear:a' }, { id: 2, title: 'Next', deps: [1] }]) }); const mod = join(f.root, 'mods/gear.jar');
  forgeJar(mod, 'gear', '1.0.0', { ...items('gear', 'a', 'b'), ...recipes });
  // A mod's own pair of recipes says nothing about how the mod hands out the first one. A pack that made the pair does.
  assert.equal(find(await f.review(['progression']), 'progress-cycle').severity, 'warning'); assert.equal((await f.trace('quest:Start')).verdict, 'no_known_way'); f.forge({ 'kubejs/data/gear/recipes/a.json': shapeless('gear:a', 'gear:b', 'gear:b') });
  const closed = await f.review(['progression']), blocked = find(closed, 'progress-cycle'); assert.equal(blocked.severity, 'error'); assert.match(blocked.detail || '', /gear:a → gear:b|gear:b → gear:a/); assert.equal((await f.trace('quest:Start')).verdict, 'blocked');
  assert.equal((await f.review(['progression'], { external: ['gear:b'] })).verdict, 'nothing_found', 'the user can say where an item comes from');
  forgeJar(mod, 'gear', '1.0.1', { ...items('gear', 'a', 'b'), ...recipes, 'data/gear/loot_tables/chests/start.json': { pools: [{ rolls: 1, entries: [{ type: 'minecraft:item', name: 'gear:b' }] }] } });
  assert.equal((await f.review(['progression'])).verdict, 'nothing_found'); const route = rowsOf(await f.trace('gear:a'), 'route'); assert.deepEqual(route.map(row => row[1]), ['gear:b', 'gear:a']);
});

test('progression: an item only a quest behind it hands out is found', async t => {
  const f = world(t); f.forge({ 'config/ftbquests/quests/chapters/a.snbt': chapter([{ id: 1, title: 'Give key', deps: [2], reward: 'gear:key' }, { id: 2, title: 'Open door', task: 'gear:key' }, { id: 3, title: 'Free', reward: 'gear:map' }, { id: 4, title: 'Use map', task: 'gear:map' }]) });
  forgeJar(join(f.root, 'mods/gear.jar'), 'gear', '1.0.0', items('gear', 'key', 'map')); const report = await f.review(['quests', 'progression']);
  assert.equal(report.findings.filter(item => item.severity === 'error').length, 1); const text = JSON.stringify(report.findings); assert.match(text, /Open door/); assert.match(text, /Give key/); assert.doesNotMatch(text, /Use map/);
  assert.equal((await f.trace('quest:Use map')).verdict, 'completable'); assert.equal((await f.trace(id(2))).verdict, 'blocked');
});

test('a proposed file is checked in memory and nothing is written', async t => {
  const f = world(t), path = 'config/ftbquests/quests/chapters/a.snbt'; f.forge({ [path]: chapter([{ id: 1 }, { id: 2, deps: [1] }]) }); const before = readFileSync(join(f.root, path), 'utf8');
  assert.equal((await f.review(['quests'])).verdict, 'nothing_found'); const draft = await f.review(['quests'], { draft: [{ path, content: chapter([{ id: 1, deps: [2] }, { id: 2, deps: [1] }]) }] });
  find(draft, 'quest-cycle-closed'); assert.ok(draft.limitations.some(item => /Nothing was written/.test(item))); assert.equal(readFileSync(join(f.root, path), 'utf8'), before);
  const script = await f.review(['data'], { draft: [{ path: 'kubejs/server_scripts/new.js', content: "ServerEvents.recipes(event => { event.shapeless('minecraft:stick', ['minecraft:nope']) })" }] }); find(script, 'recipe-input-missing', 'minecraft:nope'); assert.equal(existsSync(join(f.root, 'kubejs')), false);
});

test('NeoForge 1.21.1: singular folders, components and quest texts by ID', async t => {
  const f = world(t); f.neo({
    'config/ftbquests/quests/chapters/a.snbt': chapter([{ id: 1, title: ' ', task: 'gear:cog' }]).replace('title: " "', ''), 'config/ftbquests/quests/lang/en_us.snbt': `{ quest.${id(1)}.title: "First steps", quest.${id(0x99)}.title: "Gone" }`, 'config/ftbquests/quests/lang/de_de.snbt': '{ }',
    'kubejs/data/gear/recipes/old.json': shapeless('gear:cog', 'minecraft:stick'),
  });
  neoJar(join(f.root, 'mods/gear.jar'), 'gear', '1.0.0', { ...items('gear', 'cog'), 'data/gear/recipe/cog.json': { type: 'minecraft:crafting_shapeless', ingredients: [{ item: 'minecraft:iron_ingot' }], result: { id: 'gear:cog', count: 2 } } });
  const report = await f.review(['data', 'quests', 'progression', 'language']); find(report, 'data-folder-version', 'recipe'); find(report, 'quest-text-stale'); assert.ok(!rules(report).includes('progress-no-source'));
  const quest = await f.trace('quest:First steps'); assert.equal(quest.verdict, 'completable'); assert.deepEqual(rowsOf(await f.trace('gear:cog'), 'recipes').map(row => row[1]), ['gear:cog'], 'the plural folder is not read by 1.21.1');
});

test('shortcuts: overlapping contexts collide, separate ones do not', () => {
  const key = (context: any, modifier = 'NONE', name = 'key.keyboard.r') => ({ key: name, modifier, context });
  assert.equal(collide(key('IN_GAME'), key('IN_GAME')), 'yes'); assert.equal(collide(key('IN_GAME'), key('GUI')), 'no'); assert.equal(collide(key('UNIVERSAL'), key('GUI')), 'yes'); assert.equal(collide(key('GUI'), key('GUI', 'CONTROL')), 'no'); assert.equal(collide(key('IN_GAME'), key('IN_GAME', 'CONTROL')), 'yes');
  assert.equal(collide(key('unknown'), key('GUI')), 'unknown'); assert.equal(collide(key('IN_GAME', 'CONTROL'), key('IN_GAME', 'NONE', 'key.keyboard.left.control')), 'chord'); assert.equal(collide({ ...key('IN_GAME'), key: null }, key('IN_GAME')), 'no');
  assert.deepEqual([...readKeyLines('lastServer:secret.example\nkey_key.jump:key.keyboard.space\nresourcePacks:["a"]\nkey_key.x:key.keyboard.x:SHIFT\n').entries()], [['key.jump', { key: 'key.keyboard.space', modifier: 'NONE', line: 2 }], ['key.x', { key: 'key.keyboard.x', modifier: 'SHIFT', line: 4 }]]);
});

test('shortcuts are found in compiled mods and in source, and only key lines of options.txt are used', async t => {
  const f = world(t), mod = f.at('mod'); f.forge({ 'options.txt': 'lastServer:private.example.net\nkey_key.gear.ability:key.keyboard.g\n' }); jar(join(f.root, 'mods/gear.jar'), { 'META-INF/mods.toml': modsToml('gear'), ...compiled('keys') });
  forgeProject(mod, 'dash', { 'src/main/java/dash/client/Keys.java': `package dash.client;\npublic class Keys {\n  static final KeyMapping DASH = new KeyMapping("key.dash.go", KeyConflictContext.IN_GAME, InputConstants.Type.KEYSYM, GLFW.GLFW_KEY_R, "c");\n  static final KeyMapping LIST = new KeyMapping("key.dash.list", KeyConflictContext.IN_GAME, InputConstants.Type.KEYSYM, GLFW.GLFW_KEY_Z, "c");\n}\n` });
  const pack = await f.review(['keybinds']); assert.deepEqual(rowsOf(pack, 'keys').map(row => row.slice(0, 4)), [['key.gear.ability', 'key.keyboard.r', '—', 'IN_GAME'], ['key.gear.sort', 'key.keyboard.z', '—', 'GUI'], ['key.gear.map', 'key.keyboard.m', 'CONTROL', 'IN_GAME']]);
  assert.deepEqual(rowsOf(pack, 'keys-set')[0], ['key.gear.ability', 'key.keyboard.r', 'key.keyboard.g', 'options.txt:2']); assert.doesNotMatch(JSON.stringify(pack), /private\.example/);
  const both = await f.review(['keybinds'], { mod }); const clash = find(both, 'key-conflict', 'key.dash.go'); assert.match(clash.detail || '', /key\.gear\.ability/); assert.equal(clash.evidence[0].line, 3); find(both, 'key-shared-apart', 'key.dash.list'); assert.equal(both.findings.filter(item => item.rule === 'key-conflict').length, 1);
});

test('texts: missing keys, fallbacks and arguments are told apart', async t => {
  assert.deepEqual([placeholders('%s of %s')?.needs, placeholders('%2$s')?.needs, placeholders('100%%')?.needs, placeholders('50% off'), placeholders('%x')], [2, 2, 0, null, null]);
  const f = world(t), mod = f.at('mod'); forgeProject(mod, 'dash', {
    'src/main/java/dash/Texts.java': `package dash;\npublic class Texts {\n  static final String KEY = "dash.named";\n  void show(int amount, String tier) {\n    Component.translatable("dash.missing");\n    Component.translatableWithFallback("dash.absent", "Fallback");\n    Component.translatable("dash.two", amount);\n    Component.translatable("dash.one", amount);\n    Component.translatable("dash.tier." + tier);\n    Component.translatable(KEY);\n    Component.translatable("entity.minecraft.villager");\n    String key = "dash.local"; Component.translatable(key);\n  }\n}\n`,
    'src/main/resources/assets/dash/lang/en_us.json': { 'dash.two': '%s of %s', 'dash.one': 'Got %s', 'dash.named': 'Named' }, 'src/main/resources/assets/dash/lang/de_de.json': { 'dash.two': 'nur %s', 'dash.one': 'Hat %s', 'dash.old': 'Alt' },
  });
  const report = await f.review(['language'], { target: mod, locale: 'de_de' }), missing = find(report, 'lang-key-missing'); assert.match(missing.detail || '', /^dash\.missing\. /); find(report, 'lang-fallback', 'dash.absent'); assert.equal(find(report, 'lang-argument-missing', 'dash.two').severity, 'error');
  find(report, 'lang-placeholder-differs', 'dash.two'); find(report, 'lang-key-stale', 'dash.old'); find(report, 'lang-untranslated'); assert.equal(rules(report).filter(rule => rule === 'lang-argument-missing').length, 1); assert.ok(report.limitations.some(item => /run time/.test(item)));
});

test('configs: limits come from the file, secrets stay hidden and copies are compared by meaning', async t => {
  const toml = '[general]\n\t#How many\n\t#Range: 1 ~ 10\n\tcount = 40\n\t#Range: > 0\n\tspeed = 3\n\t#Allowed Values: EASY, HARD\n\tmode = "MEDIUM"\n\t#The world must be restarted\n\tapi_token = "abc123"\n', { settings } = readSettings(toml, 'a.toml');
  assert.deepEqual(settings.map(item => [item.key, item.line, outOfBounds(item)]), [['general.count', 4, 'outside 1 to 10'], ['general.speed', 6, null], ['general.mode', 8, 'not one of EASY, HARD'], ['general.api_token', 10, null]]); assert.equal(shown(settings[3]), '[hidden]');
  const f = world(t), old = f.at('old copy'); f.forge({ 'config/a.toml': toml, 'config/b.toml': 'x = 1\ny = "a"\n', 'config/broken.toml': 'x = = 2\n', 'defaultconfigs/b.toml': '# another comment\ny = "a"\nx = 2\n' }); put(old, { 'minecraftinstance.json': instance('Old', '1.20.1', 'forge-47.3.0'), 'mods/.keep': '', 'config/a.toml': toml.replace('abc123', 'zzz999').replace('speed = 3', 'speed = "3"') });
  const report = await f.review(['configs'], { snapshot: old }); assert.equal(rules(report).filter(rule => rule === 'config-out-of-range').length, 2); find(report, 'config-invalid', 'broken.toml'); find(report, 'config-type-differs', 'general.speed');
  assert.deepEqual(rowsOf(report, 'config-defaults'), [['b.toml', 'x', '2', '1', '—']]); assert.deepEqual(rowsOf(report, 'config-snapshot').map(row => row[1]), ['general.speed', 'general.api_token']); assert.doesNotMatch(JSON.stringify(report), /abc123|zzz999/); assert.ok(report.limitations.some(item => /Existing worlds keep their own copy/.test(item)));
});

test('a checkout with two editions is judged one edition at a time', async t => {
  const f = world(t), mod = f.at('dual'); put(mod, { 'settings.gradle': "include 'forge','neoforge'\n", 'build.gradle': '' }); const shared = { 'src/main/java/dual/K.java': 'package dual;\nclass K { void a() { Component.translatable("dual.text"); } }\n' };
  forgeProject(join(mod, 'forge'), 'dual', { ...shared, 'src/main/resources/assets/dual/lang/en_us.json': { 'dual.text': 'Hi' }, 'src/main/resources/data/dual/recipes/a.json': shapeless('dual:a', 'minecraft:stick') }); neoProject(join(mod, 'neoforge'), 'dual', { ...shared, 'src/main/resources/data/dual/recipe/a.json': shapeless('dual:a', 'minecraft:dirt') });
  const forge = await f.review(['data', 'language'], { target: mod, module: ':forge' }), neo = await f.review(['data', 'language'], { target: mod, module: ':neoforge' });
  assert.ok(!rules(forge).includes('recipe-id-conflict')); assert.ok(!rules(forge).includes('lang-key-missing')); find(neo, 'lang-key-missing', 'dual.text'); assert.ok(neo.limitations.some(item => /several editions/.test(item)));
  // With an instance the edition that fits it is taken.
  f.neo(); neoJar(join(f.root, 'mods/dual.jar'), 'dual', '1.0.0', items('dual', 'a')); const fitted = await f.review(['data'], { mod }); assert.ok(fitted.limitations.some(item => /Only :neoforge/.test(item)));
});

test('rewards: a repeatable free reward and one ahead of its tier are shown, with what each really guarantees', async t => {
  const f = world(t); f.forge({ 'config/ftbquests/quests/chapters/a.snbt': chapter([{ id: 1, title: 'Free', more: 'can_repeat: true', reward: 'gear:late' }, { id: 2, title: 'Late', task: 'gear:late', deps: [1], reward: 'gear:early' }]) }); forgeJar(join(f.root, 'mods/gear.jar'), 'gear', '1.0.0', items('gear', 'early', 'middle', 'late'));
  const report = await f.review(['rewards'], { tiers: ['gear:early', 'gear:middle', 'gear:late'] }); find(report, 'reward-repeat-free', 'Free'); find(report, 'reward-ahead-of-tier', 'gear:late'); assert.ok(!report.findings.some(item => item.rule === 'reward-ahead-of-tier' && /gear:early/.test(item.title)));
});

test('both checks are offered through the tool table, with permissions, drafts and pages', async t => {
  const f = minecraftFixture(t), root = f.at('pack'); put(root, { 'minecraftinstance.json': instance('Pack', '1.20.1', 'forge-47.3.0'), 'mods/.keep': '', 'config/ftbquests/quests/chapters/a.snbt': chapter([{ id: 1, deps: [2] }, { id: 2, deps: [1] }]) });
  const names = f.core.minecraft.catalog().map(item => item.name); assert.ok(names.includes('mc_content_review') && names.includes('mc_trace_content'));
  const report = await f.core.minecraft.inspect('mc_content_review', { targetRoot: root, areas: ['quests'] }) as unknown as AnalysisReport; find(report, 'quest-cycle-closed');
  await assert.rejects(f.core.minecraft.inspect('mc_content_review', { targetRoot: root, draft: [{ path: '../out.js', content: '' }] }), /path inside the target/); await assert.rejects(f.core.minecraft.inspect('mc_trace_content', { targetRoot: root }), /subject/);
});
